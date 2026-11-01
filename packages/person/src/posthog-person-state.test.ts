/**
 * PostHog's own person-state scenarios, run against Plovent.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 *
 *   nodejs/tests/ingestion/person-state-batch.serial.test.ts
 *   nodejs/src/ingestion/common/steps/event-processing/process-personless-step.test.ts
 *   nodejs/src/ingestion/common/steps/event-processing/normalize-process-person-flag-step.ts
 *   nodejs/tests/ingestion/person-updates-e2e.test.ts               (last_seen_at)
 *   nodejs/tests/ingestion/common/steps/event-processing/process-persons-step.integration.test.ts
 *                                                                    (last_seen_at)
 *
 * Each `it` names the PostHog test it ports, with the same fixtures: the same
 * distinct ids, timestamps, properties and identified flags, seeded the way
 * PostHog's `createPerson` seeds them — straight into storage. The difference
 * is where the scenario runs: PostHog calls its merge and property services
 * directly; these send the same events through Plovent's whole ingest
 * pipeline, into real Durable Objects, and check what ends up stored.
 *
 * Where PostHog's test stops early (its merge-service tests do not run the
 * event's own person processing) the port asserts the whole outcome, and says
 * so. Where Plovent deliberately differs, the test says how and why.
 *
 * Not ported, because they test PostHog's machinery rather than its semantics:
 * Postgres race injection, the batch store's cache internals, Kafka and
 * ClickHouse emission, merge modes and move limits, tombstone mode, and feature
 * flag hash-key overrides.
 */

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	type IngestDeps,
	type IngestResult,
	ingest,
	personIdFor,
	type Tenant,
} from "@plovent/ingest";
import {
	type Event,
	type PersonOverride,
	personKeyFor,
	type PersonVersion,
	type Properties,
} from "@plovent/schema";
import type { WireEvent } from "@plovent/wire-posthog";
import { beforeEach, describe, expect, it } from "vitest";
import { CellStorage, PoolTables } from "./cell.ts";
import type { PersonDO } from "./do.ts";
import { personCell, poolName } from "./pool.ts";
import { __clearLocalCache, DOPersonResolver } from "./resolver.ts";

const TOKEN = "phc_person_state";

// PostHog's fixtures.
const newUserDistinctId = "new-user";
const oldUserDistinctId = "old-user";
const firstUserDistinctId = "first";
const secondUserDistinctId = "second";
const timestamp = Date.parse("2020-01-01T12:00:05.200Z");
const timestamp2 = Date.parse("2020-02-02T12:00:05.200Z");

/** A team per test, so no test can see another's persons. */
let project = "";
let teams = 0;
/** The team's settings, PostHog's per-team switches. Off unless a test sets them. */
let settings: Partial<Tenant> = {};

beforeEach(() => {
	teams++;
	project = `team${teams}x${Math.floor(Math.random() * 1e9)}`;
	settings = {};
	__clearLocalCache();
});

const uuidFor = (distinctId: string) => personIdFor(project, distinctId);

function event(
	name: string,
	distinctId: string,
	properties: Properties = {},
	at = timestamp,
): WireEvent {
	return {
		event: name,
		distinct_id: distinctId,
		properties,
		uuid: crypto.randomUUID(),
		timestamp: new Date(at).toISOString(),
	};
}

interface Captured {
	result: IngestResult;
	events: Event[];
	/** Overrides this request wrote, from the outboxes of every id it named. */
	overrides: PersonOverride[];
	touches: number;
}

/**
 * The overrides waiting in these distinct ids' outboxes. No stream is bound in
 * this test worker, so each PersonDO keeps them — and they can be read back.
 */
async function outbox(...distinctIds: string[]): Promise<PersonOverride[]> {
	const all: PersonOverride[] = [];
	for (const id of distinctIds) {
		all.push(
			...(await personCell(env.PERSON, project, await uuidFor(id)).describe()).pending_overrides,
		);
	}
	return all;
}

function namedIds(events: WireEvent[]): string[] {
	const ids = new Set<string>();
	for (const e of events) {
		const props = e.properties ?? {};
		for (const id of [e.distinct_id, props.$anon_distinct_id, props.alias]) {
			if (typeof id === "string" && id.trim() !== "") ids.add(id);
		}
	}
	return [...ids];
}

/** One request to the ingest pipeline, with real PersonDOs behind it. */
async function capture(...events: WireEvent[]): Promise<Captured> {
	const stored: Event[] = [];
	const people = new DOPersonResolver({ namespace: env.PERSON, waitUntil: () => {} });
	const deps: IngestDeps = {
		tenants: {
			byToken: async (token) =>
				token === TOKEN ? { project_id: project, enabled: true, quota: null, ...settings } : null,
		},
		people,
		sink: { emit: async (batch) => void stored.push(...batch) },
		meter: { record: () => {} },
		// After both fixture timestamps, so neither is treated as clock skew.
		clock: { now: () => Date.parse("2020-03-01T00:00:00.000Z") },
	};
	const ids = namedIds(events);
	const key = (o: PersonOverride) => `${o.distinct_id} ${o.version}`;
	const before = new Set((await outbox(...ids)).map(key));
	const result = await ingest({ token: TOKEN, events, sent_at: null, bytes: 0 }, deps);
	const overrides = (await outbox(...ids)).filter((o) => !before.has(key(o)));
	return { result, events: stored, overrides, touches: people.touches };
}

/** PostHog's createPerson fixture: a person written straight into storage. */
async function createPerson(options: {
	createdAt: number;
	properties: Properties;
	isIdentified: boolean;
	distinctId: string;
	extraDistinctIds?: string[];
	lastSeenAt?: number;
}): Promise<string> {
	const personId = await uuidFor(options.distinctId);
	const extra = options.extraDistinctIds ?? [];
	await runInDurableObject(
		env.PERSON.getByName(poolName(project, personId)),
		(_instance, state) => {
			const store = new CellStorage(
				state.storage.sql,
				personId,
				project,
				new PoolTables(state.storage.sql),
			);
			store.writePerson({
				project_id: project,
				properties_json: JSON.stringify(options.properties),
				is_identified: options.isIdentified,
				created_at: options.createdAt,
				last_seen_at: options.lastSeenAt ?? null,
				version: 0,
				merged_into: null,
			});
			store.writeHome({
				project_id: project,
				distinct_id: options.distinctId,
				person_id: personId,
				version: 0,
			});
			store.addDistinctIds([options.distinctId, ...extra]);
		},
	);
	for (const id of extra) {
		const cell = await uuidFor(id);
		await runInDurableObject(env.PERSON.getByName(poolName(project, cell)), (_instance, state) => {
			new CellStorage(
				state.storage.sql,
				cell,
				project,
				new PoolTables(state.storage.sql),
			).writeHome({
				project_id: project,
				distinct_id: id,
				person_id: personId,
				version: 1,
			});
		});
	}
	return personId;
}

interface PersonView {
	uuid: string;
	properties: Properties;
	is_identified: boolean;
	created_at: number;
	version: number;
	distinct_ids: string[];
}

/** The live person a distinct id belongs to, or null if it has none. */
async function personOf(distinctId: string): Promise<PersonView | null> {
	const home = (await personCell(env.PERSON, project, await uuidFor(distinctId)).describe()).home;
	if (!home) return null;
	let personId = home.person_id;
	for (let hop = 0; hop < 8; hop++) {
		const { person } = await personCell(env.PERSON, project, personId).describe();
		if (!person) throw new Error(`${distinctId} points at ${personId}, which holds no person`);
		if (person.merged_into) {
			personId = person.merged_into;
			continue;
		}
		return {
			uuid: personId,
			properties: JSON.parse(person.properties_json) as Properties,
			is_identified: person.is_identified,
			created_at: person.created_at,
			version: person.version,
			distinct_ids: person.distinct_ids,
		};
	}
	throw new Error("merge chain too long");
}

/**
 * The live person's `last_seen_at`. Kept out of `personOf`, as PostHog's
 * person-state tests leave it out of what they compare.
 */
async function lastSeenOf(distinctId: string): Promise<number | null | undefined> {
	const person = await personOf(distinctId);
	if (!person) return undefined;
	return (await personCell(env.PERSON, project, person.uuid).describe()).person?.last_seen_at;
}

async function mergedInto(personId: string): Promise<string | null> {
	return (await personCell(env.PERSON, project, personId).describe()).person?.merged_into ?? null;
}

/**
 * The version of a person the `persons` table would get next. No stream is
 * bound in this test worker, so it waits in the object — and can be read.
 */
async function pendingVersion(personId: string): Promise<PersonVersion | null> {
	return (await personCell(env.PERSON, project, personId).describe()).pending_person;
}

function stored(captured: Captured, name: string): Event {
	const found = captured.events.find((e) => e.event === name);
	if (!found) throw new Error(`no stored ${name}`);
	return found;
}

describe("PersonState.processEvent()", () => {
	describe("on person creation", () => {
		it("creates deterministic person uuids that are different between teams", async () => {
			const primaryTeam = project;
			const first = await capture(event("$pageview", newUserDistinctId));
			const primaryUuid = await personIdFor(primaryTeam, newUserDistinctId);

			project = `${primaryTeam}other`;
			const second = await capture(event("$pageview", newUserDistinctId));
			const otherUuid = await personIdFor(project, newUserDistinctId);

			expect(stored(first, "$pageview").person_id).toBe(primaryUuid);
			expect(stored(second, "$pageview").person_id).toBe(otherUuid);
			expect(primaryUuid).not.toBe(otherUuid);
		});

		it("creates person if they are new", async () => {
			const pageview = event("$pageview", newUserDistinctId, { $set: { null_byte: "\u0000" } });
			const captured = await capture(pageview);

			// PostHog stores U+FFFD for the NUL, because Postgres jsonb cannot hold
			// one. Durable Object SQLite can, so Plovent keeps the value sent.
			// PostHog's person also gets $creator_event_uuid; this one does not.
			expect(await personOf(newUserDistinctId)).toEqual({
				uuid: await uuidFor(newUserDistinctId),
				properties: { null_byte: "\u0000" },
				is_identified: false,
				created_at: timestamp,
				version: 0,
				distinct_ids: [newUserDistinctId],
			});
			expect(JSON.parse(stored(captured, "$pageview").person_properties)).toEqual({
				null_byte: "\u0000",
			});
		});

		it("creates person with properties", async () => {
			const pageview = event("$pageview", newUserDistinctId, {
				$set_once: { a: 1, b: 2 },
				$set: { b: 3, c: 4 },
			});
			await capture(pageview);

			expect(await personOf(newUserDistinctId)).toMatchObject({
				uuid: await uuidFor(newUserDistinctId),
				properties: { a: 1, b: 3, c: 4 },
				created_at: timestamp,
				version: 0,
				is_identified: false,
			});
		});
	});

	describe("on person update", () => {
		it("updates person properties", async () => {
			await createPerson({
				createdAt: timestamp,
				properties: { b: 3, c: 4, toString: {} },
				isIdentified: false,
				distinctId: newUserDistinctId,
			});
			const captured = await capture(
				event("$pageview", newUserDistinctId, {
					$set_once: { c: 3, e: 4 },
					$set: { b: 4, toString: 1 },
				}),
			);

			const expected = { b: 4, c: 4, e: 4, toString: 1 };
			expect(await personOf(newUserDistinctId)).toMatchObject({
				uuid: await uuidFor(newUserDistinctId),
				created_at: timestamp,
				is_identified: false,
				properties: expected,
				version: 1,
			});
			expect(JSON.parse(stored(captured, "$pageview").person_properties)).toEqual(expected);
		});

		it("updates person properties - no update if not needed", async () => {
			await createPerson({
				createdAt: timestamp,
				properties: { $current_url: 123 },
				isIdentified: false,
				distinctId: newUserDistinctId,
			});
			const captured = await capture(
				event("$pageview", newUserDistinctId, { $set: { $current_url: 4 } }),
			);

			// "Here we keep 4 for passing forward to PoE"
			expect(JSON.parse(stored(captured, "$pageview").person_properties)).toEqual({
				$current_url: 4,
			});
			// "We didn't update this as it's auto added and it's not a person event"
			expect(await personOf(newUserDistinctId)).toMatchObject({
				properties: { $current_url: 123 },
				version: 0,
			});
		});

		it("writes to database when non-filtered properties change", async () => {
			await createPerson({
				createdAt: timestamp,
				properties: { name: "John" },
				isIdentified: false,
				distinctId: newUserDistinctId,
			});
			await capture(event("$pageview", newUserDistinctId, { $set: { name: "Jane" } }));

			expect(await personOf(newUserDistinctId)).toMatchObject({
				properties: { name: "Jane" },
				version: 1,
			});
		});

		it("updates person properties - always update for initial properties", async () => {
			await createPerson({
				createdAt: timestamp,
				properties: { $initial_current_url: 123 },
				isIdentified: false,
				distinctId: newUserDistinctId,
			});
			await capture(event("$pageview", newUserDistinctId, { $set: { $initial_current_url: 4 } }));

			expect(await personOf(newUserDistinctId)).toMatchObject({
				properties: { $initial_current_url: 4 },
				version: 1,
			});
		});

		it.each(["$$heatmap", "$exception"])(
			"does not update person properties for %s",
			async (name) => {
				const originalPersonProperties = { b: 3, c: 4, toString: {} };
				await createPerson({
					createdAt: timestamp,
					properties: originalPersonProperties,
					isIdentified: false,
					distinctId: newUserDistinctId,
				});
				await capture(
					event(name, newUserDistinctId, {
						$set_once: { c: 3, e: 4 },
						$set: { b: 4, toString: 1 },
					}),
				);

				expect(await personOf(newUserDistinctId)).toMatchObject({
					properties: originalPersonProperties,
					created_at: timestamp,
					version: 0,
					is_identified: false,
				});
			},
		);

		it("updates person properties - always update if undefined before", async () => {
			await createPerson({
				createdAt: timestamp,
				properties: {},
				isIdentified: false,
				distinctId: newUserDistinctId,
			});
			await capture(event("$pageview", newUserDistinctId, { $set: { $initial_current_url: 4 } }));

			expect(await personOf(newUserDistinctId)).toMatchObject({
				properties: { $initial_current_url: 4 },
				version: 1,
			});
		});

		it("does not update person if not needed", async () => {
			await createPerson({
				createdAt: timestamp,
				properties: { b: 3, c: 4 },
				isIdentified: false,
				distinctId: newUserDistinctId,
			});
			await capture(event("$pageview", newUserDistinctId, { $set_once: { c: 3 }, $set: { b: 3 } }));

			expect(await personOf(newUserDistinctId)).toMatchObject({
				properties: { b: 3, c: 4 },
				version: 0,
			});
		});
	});

	describe("on $identify event", () => {
		// PostHog's test stops at the merge service, which creates nothing. The
		// event then gets a person like any other event — not identified.
		it("no-op when $anon_distinct_id not passed", async () => {
			const identify = event("$identify", newUserDistinctId, { $set: { foo: "bar" } });
			const captured = await capture(identify);

			expect(captured.overrides).toEqual([]);
			expect(await personOf(newUserDistinctId)).toMatchObject({
				uuid: await uuidFor(newUserDistinctId),
				properties: { foo: "bar" },
				is_identified: false,
			});
		});

		it("creates person with both distinct_ids and marks user as is_identified when $anon_distinct_id passed", async () => {
			const identify = event("$identify", newUserDistinctId, {
				$set: { foo: "bar" },
				$anon_distinct_id: oldUserDistinctId,
			});
			const captured = await capture(identify);
			const newUserUuid = await uuidFor(newUserDistinctId);

			expect(await personOf(newUserDistinctId)).toEqual({
				uuid: newUserUuid,
				properties: { foo: "bar" },
				is_identified: true,
				created_at: timestamp,
				version: 0,
				distinct_ids: [newUserDistinctId, oldUserDistinctId],
			});
			expect((await personOf(oldUserDistinctId))?.uuid).toBe(newUserUuid);
			// The person is born on the identified id, so only the other needs an
			// override — PostHog's distinct id versions 0 and 1.
			expect(captured.overrides).toMatchObject([
				{
					project_id: project,
					distinct_id: oldUserDistinctId,
					// The id old-user's personless events were stamped with.
					from_person_id: await uuidFor(oldUserDistinctId),
					person_id: newUserUuid,
					version: 1,
				},
			]);
		});

		it("add distinct id and marks user is_identified when passed $anon_distinct_id person does not exists and distinct_id does", async () => {
			const newUserUuid = await createPerson({
				createdAt: timestamp,
				properties: {},
				isIdentified: false,
				distinctId: newUserDistinctId,
			});
			const captured = await capture(
				event("$identify", newUserDistinctId, { $anon_distinct_id: oldUserDistinctId }),
			);

			expect(await personOf(newUserDistinctId)).toMatchObject({
				uuid: newUserUuid,
				properties: {},
				created_at: timestamp,
				is_identified: true,
				distinct_ids: [newUserDistinctId, oldUserDistinctId],
			});
			expect((await personOf(oldUserDistinctId))?.uuid).toBe(newUserUuid);
			expect(captured.overrides).toMatchObject([
				{ distinct_id: oldUserDistinctId, person_id: newUserUuid, version: 1 },
			]);
		});

		it("merges two persons and applies $set properties from multiple $identify events in same batch", async () => {
			await capture(
				event("Application Installed", oldUserDistinctId),
				event("$screen", oldUserDistinctId, { $screen_name: "/welcome" }),
				event("$feature_flag_called", newUserDistinctId, {
					$feature_flag: "test-flag",
					$feature_flag_response: true,
				}),
				event("$identify", newUserDistinctId, {
					$anon_distinct_id: oldUserDistinctId,
					$set: {
						hasAddedInternship: false,
						hasAddedLanguages: false,
						isTempUser: true,
						wasOpenedOnMobileDevice: true,
					},
				}),
				event("$identify", newUserDistinctId, {
					$anon_distinct_id: oldUserDistinctId,
					$set: {
						email: null,
						firstName: null,
						onboardingStatus: { completed: false },
						isTempUser: true,
					},
				}),
				event("answer_onboarding_question", newUserDistinctId, {
					$set: {
						selectedAge: null,
						lastSearchResultCount: 37,
						selfAttributedReferrer: "C2",
						primarySelectedJobGroupType: "TRAINING",
					},
				}),
			);

			const person = await personOf(newUserDistinctId);
			expect(person?.is_identified).toBe(true);
			expect(person?.properties).toMatchObject({
				onboardingStatus: { completed: false },
				isTempUser: true,
				hasAddedInternship: false,
				wasOpenedOnMobileDevice: true,
				selectedAge: null,
				lastSearchResultCount: 37,
				selfAttributedReferrer: "C2",
				primarySelectedJobGroupType: "TRAINING",
			});
			expect(person?.distinct_ids).toEqual(
				expect.arrayContaining([oldUserDistinctId, newUserDistinctId]),
			);
			expect((await personOf(oldUserDistinctId))?.uuid).toBe(person?.uuid);
		});

		it("add distinct id and marks user as is_identified when passed $anon_distinct_id person exists and distinct_id does not", async () => {
			const oldUserUuid = await createPerson({
				createdAt: timestamp,
				properties: {},
				isIdentified: false,
				distinctId: oldUserDistinctId,
			});
			const captured = await capture(
				event("$identify", newUserDistinctId, { $anon_distinct_id: oldUserDistinctId }),
			);

			// The anonymous person survives with its own id: nothing is merged, the
			// identified id is attached to it.
			expect(await personOf(newUserDistinctId)).toMatchObject({
				uuid: oldUserUuid,
				properties: {},
				created_at: timestamp,
				is_identified: true,
				distinct_ids: [newUserDistinctId, oldUserDistinctId],
			});
			expect(stored(captured, "$identify").person_id).toBe(oldUserUuid);
			expect(captured.overrides).toMatchObject([
				{ distinct_id: newUserDistinctId, person_id: oldUserUuid, version: 1 },
			]);
		});

		it("merge into distinct_id person and marks user as is_identified when distinct_id user is identified and $anon_distinct_id user is not", async () => {
			const oldUserUuid = await createPerson({
				createdAt: timestamp,
				properties: {},
				isIdentified: false,
				distinctId: oldUserDistinctId,
			});
			const newUserUuid = await createPerson({
				createdAt: timestamp2,
				properties: {},
				isIdentified: true,
				distinctId: newUserDistinctId,
			});
			const captured = await capture(
				event("$identify", newUserDistinctId, { $anon_distinct_id: oldUserDistinctId }),
			);

			expect(await personOf(oldUserDistinctId)).toEqual({
				uuid: newUserUuid,
				properties: {},
				// The older of the two.
				created_at: timestamp,
				is_identified: true,
				version: 1,
				distinct_ids: [newUserDistinctId, oldUserDistinctId],
			});
			expect(await mergedInto(oldUserUuid)).toBe(newUserUuid);
			expect(captured.overrides).toMatchObject([
				{ distinct_id: oldUserDistinctId, person_id: newUserUuid, version: 1 },
			]);
		});

		it("does not merge people when distinct_id user is not identified and $anon_distinct_id user is", async () => {
			const oldUserUuid = await createPerson({
				createdAt: timestamp,
				properties: {},
				isIdentified: true,
				distinctId: oldUserDistinctId,
			});
			const newUserUuid = await createPerson({
				createdAt: timestamp2,
				properties: {},
				isIdentified: false,
				distinctId: newUserDistinctId,
			});
			const captured = await capture(
				event("$identify", newUserDistinctId, { $anon_distinct_id: oldUserDistinctId }),
			);

			// PostHog's getUpdateIsIdentified() is true here: the event still marks
			// its own person identified, it just does not take the other.
			expect(await personOf(newUserDistinctId)).toMatchObject({
				uuid: newUserUuid,
				created_at: timestamp2,
				is_identified: true,
				distinct_ids: [newUserDistinctId],
			});
			expect(await personOf(oldUserDistinctId)).toMatchObject({
				uuid: oldUserUuid,
				created_at: timestamp,
				version: 0,
				is_identified: true,
				distinct_ids: [oldUserDistinctId],
			});
			expect(captured.overrides).toEqual([]);
		});

		it("does not merge people when both users are identified", async () => {
			const oldUserUuid = await createPerson({
				createdAt: timestamp,
				properties: {},
				isIdentified: true,
				distinctId: oldUserDistinctId,
			});
			const newUserUuid = await createPerson({
				createdAt: timestamp2,
				properties: {},
				isIdentified: true,
				distinctId: newUserDistinctId,
			});
			const captured = await capture(
				event("$identify", newUserDistinctId, { $anon_distinct_id: oldUserDistinctId }),
			);

			expect(await personOf(oldUserDistinctId)).toMatchObject({ uuid: oldUserUuid, version: 0 });
			expect(await personOf(newUserDistinctId)).toMatchObject({ uuid: newUserUuid, version: 0 });
			expect(captured.overrides).toEqual([]);
		});

		it("merge into distinct_id person and updates properties with $set/$set_once", async () => {
			await createPerson({
				createdAt: timestamp,
				properties: { a: 1, b: 2 },
				isIdentified: false,
				distinctId: oldUserDistinctId,
			});
			const newUserUuid = await createPerson({
				createdAt: timestamp2,
				properties: { b: 3, c: 4, d: 5 },
				isIdentified: false,
				distinctId: newUserDistinctId,
			});
			const captured = await capture(
				event("$identify", newUserDistinctId, {
					$set: { d: 6, e: 7 },
					$set_once: { a: 8, f: 9 },
					$anon_distinct_id: oldUserDistinctId,
				}),
			);

			const expected = { a: 1, b: 3, c: 4, d: 6, e: 7, f: 9 };
			expect(await personOf(oldUserDistinctId)).toEqual({
				uuid: newUserUuid,
				properties: expected,
				created_at: timestamp,
				version: 1,
				is_identified: true,
				distinct_ids: [newUserDistinctId, oldUserDistinctId],
			});
			expect(JSON.parse(stored(captured, "$identify").person_properties)).toEqual(expected);
		});
	});

	describe("on $create_alias events", () => {
		it("calls merge on $create_alias as expected", async () => {
			await capture(event("$create_alias", newUserDistinctId, { alias: oldUserDistinctId }));
			const newUserUuid = await uuidFor(newUserDistinctId);

			expect(await personOf(newUserDistinctId)).toMatchObject({
				uuid: newUserUuid,
				is_identified: true,
			});
			expect((await personOf(oldUserDistinctId))?.uuid).toBe(newUserUuid);
		});

		it("calls merge on $merge_dangerously as expected", async () => {
			await capture(event("$merge_dangerously", newUserDistinctId, { alias: oldUserDistinctId }));
			const newUserUuid = await uuidFor(newUserDistinctId);

			expect(await personOf(newUserDistinctId)).toMatchObject({
				uuid: newUserUuid,
				is_identified: true,
			});
			expect((await personOf(oldUserDistinctId))?.uuid).toBe(newUserUuid);
		});
	});

	describe("on $merge_dangerously events", () => {
		it("merge_dangerously can merge people when alias id user is identified", async () => {
			const oldUserUuid = await createPerson({
				createdAt: timestamp,
				properties: {},
				isIdentified: true,
				distinctId: oldUserDistinctId,
			});
			const newUserUuid = await createPerson({
				createdAt: timestamp2,
				properties: {},
				isIdentified: true,
				distinctId: newUserDistinctId,
			});
			await capture(event("$merge_dangerously", newUserDistinctId, { alias: oldUserDistinctId }));

			expect(await personOf(oldUserDistinctId)).toEqual({
				uuid: newUserUuid,
				properties: {},
				created_at: timestamp,
				is_identified: true,
				version: 1,
				distinct_ids: [newUserDistinctId, oldUserDistinctId],
			});
			expect(await mergedInto(oldUserUuid)).toBe(newUserUuid);
		});
	});

	describe("illegal aliasing", () => {
		const illegalIds = [
			"",
			"   ",
			"null",
			"undefined",
			'"undefined"',
			"[object Object]",
			'"[object Object]"',
		];

		it.each(illegalIds)(
			"stops $identify if current distinct_id is illegal: `%s`",
			async (illegalId) => {
				const captured = await capture(
					event("$identify", illegalId, { $anon_distinct_id: "anonymous_id" }),
				);

				expect(captured.overrides).toEqual([]);
				expect(await personOf("anonymous_id")).toBeNull();
				if (illegalId.trim() === "") {
					// No distinct id at all: Plovent stores nothing it cannot attribute.
					expect(captured.result.rejected).toBe(1);
				} else {
					// The event still gets its own person, as in PostHog; it is just not
					// merged or identified.
					expect((await personOf(illegalId))?.is_identified).toBe(false);
				}
			},
		);

		it.each(illegalIds)(
			"stops $identify if $anon_distinct_id is illegal: `%s`",
			async (illegalId) => {
				const captured = await capture(
					event("$identify", "some_distinct_id", { $anon_distinct_id: illegalId }),
				);

				expect(captured.overrides).toEqual([]);
				expect((await personOf("some_distinct_id"))?.is_identified).toBe(false);
				if (illegalId !== "") expect(await personOf(illegalId)).toBeNull();
			},
		);

		it("stops $create_alias if current distinct_id is illegal", async () => {
			const captured = await capture(
				event("$create_alias", "false", { alias: "some_distinct_id" }),
			);

			expect(captured.overrides).toEqual([]);
			expect(await personOf("some_distinct_id")).toBeNull();
			expect((await personOf("false"))?.is_identified).toBe(false);
		});

		it("stops $create_alias if alias is illegal", async () => {
			const captured = await capture(event("$create_alias", "some_distinct_id", { alias: "null" }));

			expect(captured.overrides).toEqual([]);
			expect(await personOf("null")).toBeNull();
			expect((await personOf("some_distinct_id"))?.is_identified).toBe(false);
		});
	});

	describe("on persons merges", () => {
		it("no-op if persons already merged", async () => {
			const firstUserUuid = await createPerson({
				createdAt: timestamp,
				properties: {},
				isIdentified: true,
				distinctId: firstUserDistinctId,
				extraDistinctIds: [secondUserDistinctId],
			});
			const captured = await capture(
				event("$identify", firstUserDistinctId, { $anon_distinct_id: secondUserDistinctId }),
			);

			expect(await personOf(firstUserDistinctId)).toEqual({
				uuid: firstUserUuid,
				properties: {},
				created_at: timestamp,
				version: 0,
				is_identified: true,
				distinct_ids: [firstUserDistinctId, secondUserDistinctId],
			});
			// PostHog emits nothing here either. The merge that made them one person
			// wrote its override in the same write as the mapping, and its object
			// delivers it, so there is nothing to re-emit.
			expect(captured.overrides).toEqual([]);
		});
	});
});

describe("createProcessPersonlessStep", () => {
	const distinctId = "test-user-123";
	const at = Date.parse("2020-02-23T02:15:00Z");
	const personless = () => event("$pageview", distinctId, { $process_person_profile: false }, at);

	describe("basic personless functionality", () => {
		it("returns fake person when no existing person found", async () => {
			const captured = await capture(personless());

			const pageview = stored(captured, "$pageview");
			expect(pageview.person_id).toBe(await uuidFor(distinctId));
			expect(pageview.person_properties).toBe("{}");
			expect(pageview.person_mode).toBe("propertyless");
			// Looked up, found nothing — and the lookup created nothing.
			expect(await personOf(distinctId)).toBeNull();
			expect(captured.touches).toBe(1);
		});

		it("returns existing person with empty properties when person exists", async () => {
			const personUuid = await createPerson({
				createdAt: at,
				properties: { name: "John" },
				isIdentified: false,
				distinctId,
			});
			const pageview = stored(await capture(personless()), "$pageview");

			expect(pageview.person_id).toBe(personUuid);
			expect(pageview.person_properties).toBe("{}");
			expect(pageview.person_mode).toBe("propertyless");
			expect(await personOf(distinctId)).toMatchObject({
				properties: { name: "John" },
				version: 0,
			});
		});
	});

	describe("force_upgrade logic", () => {
		it("sets force_upgrade=true when event timestamp > person.created_at + 1 minute", async () => {
			const personUuid = await createPerson({
				createdAt: Date.parse("2020-02-23T02:00:00Z"),
				properties: {},
				isIdentified: false,
				distinctId,
			});
			const pageview = stored(await capture(personless()), "$pageview");
			expect(pageview.person_id).toBe(personUuid);
			expect(pageview.person_mode).toBe("force_upgrade");
		});

		it("does NOT set force_upgrade when within 1-minute grace period", async () => {
			const personUuid = await createPerson({
				createdAt: Date.parse("2020-02-23T02:14:30Z"),
				properties: {},
				isIdentified: false,
				distinctId,
			});
			const pageview = stored(await capture(personless()), "$pageview");
			expect(pageview.person_id).toBe(personUuid);
			expect(pageview.person_mode).toBe("propertyless");
		});

		it("ignores force_upgrade when team.person_processing_opt_out=true", async () => {
			settings = { person_processing_opt_out: true };
			const personCreatedAt = Date.parse("2020-02-23T02:00:00Z");
			const personUuid = await createPerson({
				createdAt: personCreatedAt,
				properties: {},
				isIdentified: false,
				distinctId,
			});
			const pageview = stored(await capture(personless()), "$pageview");
			expect(pageview.person_id).toBe(personUuid);
			expect(pageview.person_mode).toBe("propertyless");
			expect(pageview.person_created_at).toBe(personCreatedAt);
		});
	});

	// Beyond PostHog's tests, but its behaviour: the lookup finds the person the
	// distinct id belongs to, even one born on another id.
	it("finds a person born on another distinct id", async () => {
		const ownerUuid = await createPerson({
			createdAt: at,
			properties: {},
			isIdentified: true,
			distinctId: "owner",
			extraDistinctIds: [distinctId],
		});
		const pageview = stored(await capture(personless()), "$pageview");
		expect(pageview.person_id).toBe(ownerUuid);
		expect(pageview.person_id).not.toBe(await uuidFor(distinctId));
	});
});

// PostHog drops these in normalize-process-person-flag-step.ts with an
// `invalid_event_when_process_person_profile_is_false` warning.
describe("normalizeProcessPersonFlagStep", () => {
	it.each(["$identify", "$create_alias", "$merge_dangerously", "$groupidentify"])(
		"drops %s when it asks for no person",
		async (name) => {
			const captured = await capture(
				event(name, newUserDistinctId, {
					$process_person_profile: false,
					$anon_distinct_id: oldUserDistinctId,
					alias: oldUserDistinctId,
				}),
			);
			expect(captured.result.dropped).toBe(1);
			expect(captured.events).toEqual([]);
			expect(await personOf(newUserDistinctId)).toBeNull();
		},
	);
});

// Beyond PostHog's tests: what Plovent's protocol adds.
describe("across Durable Objects", () => {
	it("moves every distinct id of a merged person, not only the one named", async () => {
		const oldUserUuid = await createPerson({
			createdAt: timestamp,
			properties: {},
			isIdentified: false,
			distinctId: oldUserDistinctId,
			extraDistinctIds: ["old-user-2"],
		});
		const newUserUuid = await createPerson({
			createdAt: timestamp2,
			properties: {},
			isIdentified: false,
			distinctId: newUserDistinctId,
		});
		await capture(event("$identify", newUserDistinctId, { $anon_distinct_id: oldUserDistinctId }));

		expect((await personOf("old-user-2"))?.uuid).toBe(newUserUuid);
		expect(await mergedInto(oldUserUuid)).toBe(newUserUuid);
		// old-user-2 is named by no event; its override is in its own outbox.
		const overrides = await outbox("old-user", "old-user-2");
		expect(overrides.map((o) => [o.distinct_id, o.person_id, o.version]).sort()).toEqual([
			["old-user", newUserUuid, 1],
			["old-user-2", newUserUuid, 2],
		]);
	});

	// A shared browser, and no posthog.reset() between users. PostHog's rule
	// against merging identified persons only guards a merge of two persons
	// that both exist. An id with no person yet is attached to whoever the
	// anonymous id belongs to — which is why the SDKs say to reset on logout.
	it("attaches a first-seen id to an identified person, as PostHog does", async () => {
		await capture(event("$identify", "alice", { $anon_distinct_id: "device" }));
		await capture(event("$identify", "bob", { $anon_distinct_id: "device" }));

		const alice = await personOf("alice");
		expect((await personOf("device"))?.uuid).toBe(alice?.uuid);
		expect((await personOf("bob"))?.uuid).toBe(alice?.uuid);
	});

	it("never moves an identified person's ids to a person that already exists", async () => {
		await capture(event("$identify", "alice", { $anon_distinct_id: "device" }));
		// Bob already has a person of his own, from another device.
		await capture(event("$identify", "bob", { $anon_distinct_id: "laptop" }));
		await capture(event("$identify", "bob", { $anon_distinct_id: "device" }));

		const alice = await personOf("alice");
		const bob = await personOf("bob");
		expect((await personOf("device"))?.uuid).toBe(alice?.uuid);
		expect(bob?.uuid).not.toBe(alice?.uuid);
		expect(bob?.distinct_ids).toEqual(["bob", "laptop"]);
	});

	it("re-points anonymous personless events through the identify's override", async () => {
		const anonymous = await capture(
			event("$pageview", "device", { $process_person_profile: false }),
		);
		const identified = await capture(
			event("$identify", "user_42", { $anon_distinct_id: "device" }),
		);

		// Stamped at ingest with the id derived from the anonymous distinct id...
		expect(stored(anonymous, "$pageview").person_id).toBe(await uuidFor("device"));
		// ...and the override says whose they are: the identified person.
		const person = stored(identified, "$identify").person_id;
		expect(person).toBe(await uuidFor("user_42"));
		expect(identified.overrides).toMatchObject([
			{ distinct_id: "device", person_id: person, version: 1 },
		]);
	});

	it("touches four objects for a first identify and none for a cached repeat", async () => {
		const first = await capture(event("$identify", "user_42", { $anon_distinct_id: "device" }));
		expect(first.touches).toBe(4);

		const repeat = await capture(event("$pageview", "user_42"));
		expect(repeat.touches).toBe(0);
		expect(repeat.result.cache_hits).toBe(1);
	});
});

// person-updates-e2e.test.ts and process-persons-step.integration.test.ts,
// for last_seen_at. PostHog's use the current time and assert the hour it
// rounds to; these use a fixed hour.
describe("last_seen_at", () => {
	const HOUR = 3_600_000;
	const baseTime = Date.parse("2020-02-23T02:00:00Z");

	describe("person_last_seen_at_enabled", () => {
		beforeEach(() => {
			settings = { person_last_seen_at_enabled: true };
		});

		it("should create a new person on first event", async () => {
			await capture(event("test_event", "visitor", {}, baseTime + 25 * 60_000 + 1_234));
			// last_seen_at should be set to an hour-rounded timestamp
			expect(await lastSeenOf("visitor")).toBe(baseTime);
		});

		it("should set person properties with $identify and $set", async () => {
			await capture(
				event(
					"$identify",
					"visitor",
					{ $set: { name: "Initial Name", email: "test@example.com" } },
					baseTime + 17 * 60_000,
				),
			);
			expect((await personOf("visitor"))?.properties).toMatchObject({
				name: "Initial Name",
				email: "test@example.com",
			});
			// last_seen_at should be set to the hour-rounded event timestamp
			expect(await lastSeenOf("visitor")).toBe(baseTime);
		});

		it("should update last_seen_at when event timestamp is in a newer hour", async () => {
			await capture(event("$identify", "visitor", { $set: { initial: true } }, baseTime));
			expect(await lastSeenOf("visitor")).toBe(baseTime);

			await capture(event("pageview", "visitor", {}, baseTime + 2 * HOUR));
			expect(await lastSeenOf("visitor")).toBe(baseTime + 2 * HOUR);
		});

		it("should not update last_seen_at when $update_person_last_seen_at is false", async () => {
			await capture(event("$identify", "visitor", { $set: { initial: true } }, baseTime));
			await capture(
				event("pageview", "visitor", { $update_person_last_seen_at: false }, baseTime + 2 * HOUR),
			);
			// last_seen_at should remain unchanged
			expect(await lastSeenOf("visitor")).toBe(baseTime);
		});

		// Not PostHog tests, but its rules: a new hour is written as a version of
		// its own, an event late for its hour never moves it back, and a merge
		// keeps the later of the two persons' (PostHog's merge fold).
		it("writes a new hour as a new version, with nothing else changed", async () => {
			await capture(event("$identify", "visitor", { $set: { initial: true } }, baseTime));
			const before = await personOf("visitor");
			await capture(event("pageview", "visitor", {}, baseTime + HOUR));
			const after = await personOf("visitor");
			expect(after?.version).toBe((before?.version ?? 0) + 1);
			expect(after?.properties).toEqual(before?.properties);
		});

		// 'should set is_identified to true when merging via $identify with
		// $anon_distinct_id', which runs with last-seen on: the person a merge
		// creates for two new ids is last seen in the identify's hour.
		it("sets it on the person an identify creates for two new ids", async () => {
			await capture(
				event(
					"$identify",
					newUserDistinctId,
					{ $anon_distinct_id: oldUserDistinctId },
					baseTime + 90 * 60_000,
				),
			);
			expect((await personOf(newUserDistinctId))?.is_identified).toBe(true);
			expect(await lastSeenOf(newUserDistinctId)).toBe(baseTime + HOUR);
		});

		it("never moves back for an event late for its hour", async () => {
			await capture(event("pageview", "visitor", {}, baseTime + 2 * HOUR));
			await capture(event("pageview", "visitor", {}, baseTime + HOUR));
			expect(await lastSeenOf("visitor")).toBe(baseTime + 2 * HOUR);
		});

		it("keeps the later hour of two merged persons", async () => {
			await createPerson({
				createdAt: timestamp,
				properties: {},
				isIdentified: false,
				distinctId: oldUserDistinctId,
				lastSeenAt: baseTime + 5 * HOUR,
			});
			await createPerson({
				createdAt: timestamp2,
				properties: {},
				isIdentified: false,
				distinctId: newUserDistinctId,
				lastSeenAt: baseTime,
			});
			await capture(
				event("$identify", newUserDistinctId, { $anon_distinct_id: oldUserDistinctId }, baseTime),
			);
			expect(await lastSeenOf(newUserDistinctId)).toBe(baseTime + 5 * HOUR);
		});

		// What the hour's resolution buys: an active person's events cost the
		// Durable Object a write once an hour, and nothing in between.
		it("touches no object within the hour, and one for the next", async () => {
			await capture(event("$identify", "visitor", { $set: { initial: true } }, baseTime));
			expect(
				(await capture(event("pageview", "visitor", {}, baseTime + 40 * 60_000))).touches,
			).toBe(0);
			expect(
				(await capture(event("pageview", "visitor", {}, baseTime + 70 * 60_000))).touches,
			).toBe(1);
			expect(
				(await capture(event("pageview", "visitor", {}, baseTime + 80 * 60_000))).touches,
			).toBe(0);
		});
	});

	it("should not update last_seen_at when person_last_seen_at_enabled is not set", async () => {
		await capture(event("$identify", "visitor", { $set: { initial: true } }, baseTime));
		const initial = await lastSeenOf("visitor");
		// Set at creation whether or not the setting is on.
		expect(initial).toBe(baseTime);

		await capture(event("pageview", "visitor", {}, baseTime + 2 * HOUR));
		expect(await lastSeenOf("visitor")).toBe(initial);
	});
});

// create-event.ts: `person_created_at: person?.created_at`, the person as the
// event left it.
describe("person_created_at", () => {
	it("is the merged person's: the older of the two", async () => {
		await createPerson({
			createdAt: timestamp,
			properties: {},
			isIdentified: false,
			distinctId: oldUserDistinctId,
		});
		await createPerson({
			createdAt: timestamp2,
			properties: {},
			isIdentified: false,
			distinctId: newUserDistinctId,
		});
		const captured = await capture(
			event("$identify", newUserDistinctId, { $anon_distinct_id: oldUserDistinctId }, timestamp2),
		);
		expect(stored(captured, "$identify").person_created_at).toBe(timestamp);
	});
});

// Beyond PostHog's tests, but its persons messages: what
// generateKafkaPersonUpdateMessage emits for a write, and tombstonePersons for
// a person merged away.
describe("the persons table", () => {
	it("gets a new person as it was created", async () => {
		await capture(event("signed_up", newUserDistinctId, { $set: { plan: "free" } }));
		const id = await uuidFor(newUserDistinctId);
		const version = await pendingVersion(id);
		expect(version).toMatchObject({
			project_id: project,
			id,
			created_at: timestamp,
			is_identified: false,
			is_deleted: false,
			version: 0,
			last_seen_at: Date.parse("2020-01-01T12:00:00.000Z"),
		});
		expect(JSON.parse(version?.properties ?? "{}")).toMatchObject({ plan: "free" });
	});

	it("gets only the latest version of a person written again before delivery", async () => {
		await capture(event("signed_up", newUserDistinctId, { $set: { plan: "free" } }));
		await capture(event("upgraded", newUserDistinctId, { $set: { plan: "pro" } }));
		const version = await pendingVersion(await uuidFor(newUserDistinctId));
		expect(version?.version).toBe(1);
		expect(JSON.parse(version?.properties ?? "{}")).toMatchObject({ plan: "pro" });
	});

	it("gets nothing new for an event that writes nothing", async () => {
		await capture(event("signed_up", newUserDistinctId, { $set: { plan: "free" } }));
		const id = await uuidFor(newUserDistinctId);
		const sent: PersonVersion[] = [];
		await runInDurableObject(env.PERSON.getByName(poolName(project, id)), async (object, state) => {
			await (object as unknown as PersonDO).deliver({
				persons: { send: async (records) => void sent.push(...(records as never[])) },
			});
			await state.storage.deleteAlarm();
		});
		expect(sent).toHaveLength(1);
		expect(await pendingVersion(id)).toBeNull();

		await capture(event("pageview", newUserDistinctId, { $set: { plan: "free" } }));
		expect(await pendingVersion(id)).toBeNull();
	});

	it("retires a merged-away person, and gets the survivor as merged", async () => {
		const oldUserUuid = await createPerson({
			createdAt: timestamp,
			properties: { a: 1, b: 2 },
			isIdentified: false,
			distinctId: oldUserDistinctId,
		});
		const newUserUuid = await createPerson({
			createdAt: timestamp2,
			properties: { b: 3, c: 4 },
			isIdentified: false,
			distinctId: newUserDistinctId,
		});
		await capture(
			event("$identify", newUserDistinctId, { $anon_distinct_id: oldUserDistinctId }, timestamp2),
		);

		// PostHog's tombstone: one version on, deleted, no properties.
		expect(await pendingVersion(oldUserUuid)).toEqual({
			project_id: project,
			id: oldUserUuid,
			key: personKeyFor(oldUserUuid),
			created_at: timestamp,
			properties: "{}",
			is_identified: false,
			is_deleted: true,
			version: 1,
			last_seen_at: null,
		});
		const survivor = await pendingVersion(newUserUuid);
		expect(survivor).toMatchObject({
			id: newUserUuid,
			created_at: timestamp,
			is_identified: true,
			is_deleted: false,
			version: 1,
		});
		expect(JSON.parse(survivor?.properties ?? "{}")).toEqual({ a: 1, b: 3, c: 4 });
	});
});
