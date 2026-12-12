import {
	type Event,
	NO_PERSON_ID,
	NO_PERSON_KEY,
	type PersonStep,
	type RollupRow,
	UNLINKED_PREFIX,
} from "@plovent/schema";
import type { WirePayload } from "@plovent/wire-posthog";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isDistinctIdIllegal, personIdFor } from "./identity.ts";
import { applyPersonSteps } from "./person-ops.ts";
import { IngestError, ingest, rollupRows, STAMPED_MAX_BYTES, withAdAnswer } from "./pipeline.ts";
import { keepsVisitor } from "./sampling.ts";
import type {
	Deduplicator,
	ErasedIds,
	IngestDeps,
	PersonOutcome,
	PersonRef,
	Tenant,
	UsageRecord,
} from "./ports.ts";

const NOW = Date.parse("2026-09-17T12:00:00.000Z");
const TOKEN = "phc_test";

/**
 * Records what the pipeline hands the person layer. The layer's own semantics
 * are tested against real objects in packages/person; this is about the
 * pipeline's side of the contract. It answers from `known` as the real layer's
 * cache would: without a touch when nothing is worth writing.
 */
class FakePeople {
	readonly calls: Array<{ distinctId: string; steps: PersonStep[] }> = [];
	readonly lookups: string[] = [];
	touches = 0;
	private readonly known = new Map<string, PersonRef>();

	seed(
		distinctId: string,
		personId: string,
		properties: Record<string, unknown> = {},
		createdAt = NOW,
	) {
		this.known.set(distinctId, { person_id: personId, properties, created_at: createdAt });
	}

	async process(_project: string, distinctId: string, steps: PersonStep[]): Promise<PersonOutcome> {
		this.calls.push({ distinctId, steps });
		const known = this.known.get(distinctId);
		const applied = applyPersonSteps(
			steps.map((s) => s.ops),
			known?.properties ?? {},
		);
		if (known && !applied.write && steps.every((s) => !s.merge)) {
			return {
				results: applied.snapshots.map((properties) => ({ ...known, properties })),
				cached: true,
			};
		}
		this.touches++;
		const person = known ?? { person_id: `person_${distinctId}`, properties: {}, created_at: NOW };
		this.known.set(distinctId, { ...person, properties: applied.properties });
		return {
			results: applied.snapshots.map((properties) => ({ ...person, properties })),
			cached: false,
		};
	}

	/** Always asks the object, as the real layer does on a cache miss. */
	async lookup(_project: string, distinctId: string): Promise<PersonRef | null> {
		this.lookups.push(distinctId);
		this.touches++;
		return this.known.get(distinctId) ?? null;
	}
}

function deps(overrides: { tenant?: Tenant | null; people?: FakePeople } = {}) {
	const people = overrides.people ?? new FakePeople();
	const emitted: Event[] = [];
	const usage: UsageRecord[] = [];
	const tenant =
		overrides.tenant === undefined
			? { project_id: "proj_1", enabled: true, quota: null }
			: overrides.tenant;

	const d: IngestDeps = {
		tenants: { byToken: async (t) => (t === TOKEN ? tenant : null) },
		people,
		sink: { emit: async (events) => void emitted.push(...events) },
		meter: { record: (_p, u) => usage.push(u) },
		clock: { now: () => NOW },
		geo: { country: "GB", region: "England", city: "London" },
	};
	return { deps: d, people, emitted, usage };
}

function payload(events: WirePayload["events"], sentAt: string | null = null): WirePayload {
	return { token: TOKEN, events, sent_at: sentAt, bytes: 512 };
}

function pageview(distinctId: string, extra: Record<string, unknown> = {}) {
	return {
		event: "$pageview",
		properties: {
			distinct_id: distinctId,
			$current_url: "https://example.com/pricing?utm_source=hn",
			$session_id: "sess_1",
			$lib: "web",
			$lib_version: "1.200.0",
			...extra,
		},
	};
}

/** An event with nothing the server lifts onto the person. */
function plain(name: string, distinctId: string, properties: Record<string, unknown> = {}) {
	return { event: name, properties: { distinct_id: distinctId, ...properties } };
}

describe("ingest", () => {
	let ctx: ReturnType<typeof deps>;
	beforeEach(() => {
		ctx = deps();
	});

	it("rejects an unknown token with 401 rather than dropping silently", async () => {
		await expect(
			ingest({ ...payload([pageview("a")]), token: "phc_wrong" }, ctx.deps),
		).rejects.toBeInstanceOf(IngestError);
	});

	it("reads the token from the event when the envelope has none", async () => {
		const result = await ingest(
			{ ...payload([{ ...pageview("a"), api_key: TOKEN }]), token: null },
			ctx.deps,
		);
		expect(result.accepted).toBe(1);
	});

	it("promotes hot properties to columns and leaves the rest in JSON", async () => {
		await ingest(
			payload([pageview("a", { plan: "pro", $host: "example.com", $pathname: "/pricing" })]),
			ctx.deps,
		);
		const event = ctx.emitted[0];
		expect(event?.url).toBe("https://example.com/pricing?utm_source=hn");
		expect(event?.host).toBe("example.com");
		expect(event?.pathname).toBe("/pricing");
		expect(event?.session_id).toBe("sess_1");
		expect(event?.lib).toBe("web");
		expect(event?.country).toBe("GB");

		const props = JSON.parse(event?.properties ?? "{}");
		expect(props.plan).toBe("pro");
		// Promoted keys must not be duplicated into the JSON blob.
		expect(props.$current_url).toBeUndefined();
		expect(props.$pathname).toBeUndefined();
		expect(props.distinct_id).toBeUndefined();
	});

	it("keeps `$host` and `$pathname` as the SDK sent them, not as the URL has them", async () => {
		await ingest(payload([pageview("a")]), ctx.deps);
		// A URL alone says neither: PostHog's event would have no `$pathname`.
		expect([ctx.emitted[0]?.host, ctx.emitted[0]?.pathname]).toEqual([null, null]);
	});

	// react-native autocapture sends only $elements; posthog-android sends both.
	it("builds the element chain from $elements, as PostHog's server does", async () => {
		const elements = [{ tag_name: "button", nth_child: 1, nth_of_type: 1, $el_text: "Buy" }];
		await ingest(
			payload([
				plain("$autocapture", "a", { $elements: elements }),
				plain("$autocapture", "b", { $elements: elements, $elements_chain: 'a:nth-child="1"' }),
			]),
			ctx.deps,
		);
		expect(ctx.emitted.map((e) => e.elements_chain)).toEqual([
			'button:nth-child="1"nth-of-type="1"text="Buy"',
			'a:nth-child="1"',
		]);
		for (const e of ctx.emitted) expect(JSON.parse(e.properties).$elements).toBeUndefined();
	});

	it("hands the person layer one visitor's events at once, in order", async () => {
		const events = Array.from({ length: 50 }, (_, i) => pageview("visitor_1", { n: i }));
		const result = await ingest(payload(events), ctx.deps);

		expect(result.accepted).toBe(50);
		expect(ctx.people.calls).toHaveLength(1);
		expect(ctx.people.calls[0]?.steps).toHaveLength(50);
		expect(result.do_touches).toBe(1);
	});

	// PostHog's personInitialAndUTMProperties, as the stored event shows it.
	it("copies page and campaign properties onto the person, as PostHog's server does", async () => {
		await ingest(payload([pageview("a", { $browser: "Chrome", utm_source: "hn" })]), ctx.deps);

		const ops = ctx.people.calls[0]?.steps[0]?.ops;
		expect(ops?.set).toMatchObject({
			$current_url: "https://example.com/pricing?utm_source=hn",
			$browser: "Chrome",
			utm_source: "hn",
		});
		expect(ops?.set_once).toMatchObject({
			$initial_current_url: "https://example.com/pricing?utm_source=hn",
			$initial_browser: "Chrome",
			$initial_utm_source: "hn",
		});
		// The copies drive the person; the stored event keeps only what the SDK
		// sent, which here was nothing.
		const stored = JSON.parse(ctx.emitted[0]?.properties ?? "{}");
		expect(stored.$set).toBeUndefined();
		expect(stored.$set_once).toBeUndefined();
		// `$browser` and the campaign in columns of their own.
		expect(ctx.emitted[0]?.browser).toBe("Chrome");
		expect(ctx.emitted[0]?.utm_source).toBe("hn");
		expect(stored.$browser).toBeUndefined();
		expect(stored.utm_source).toBeUndefined();
	});

	it("stamps each event with its own snapshot of the person", async () => {
		await ingest(
			payload([plain("a", "a"), plain("b", "a", { $set: { plan: "pro" } }), plain("c", "a")]),
			ctx.deps,
		);
		expect(ctx.emitted.map((e) => JSON.parse(e.person_properties).plan)).toEqual([
			undefined,
			"pro",
			"pro",
		]);
		expect(ctx.emitted.every((e) => e.person_id === "person_a" && e.person_mode === "full")).toBe(
			true,
		);
	});

	it("counts a visitor answered from cache, with no Durable Object touch", async () => {
		ctx.people.seed("visitor_1", "person_known");
		const result = await ingest(payload([plain("clicked", "visitor_1")]), ctx.deps);

		expect(result.do_touches).toBe(0);
		expect(result.cache_hits).toBe(1);
		expect(ctx.emitted[0]?.person_id).toBe("person_known");
	});

	// PostHog's write filtering: a new $current_url is not worth a write.
	it("stays on the cache when the only change is a filtered property", async () => {
		ctx.people.seed("visitor_1", "person_known", {
			$current_url: "https://example.com/",
			$initial_current_url: "https://example.com/",
		});
		const result = await ingest(payload([pageview("visitor_1")]), ctx.deps);

		expect(result.cache_hits).toBe(1);
		expect(result.do_touches).toBe(0);
		// The event still shows the page it was on.
		expect(JSON.parse(ctx.emitted[0]?.person_properties ?? "{}").$current_url).toBe(
			"https://example.com/pricing?utm_source=hn",
		);
	});

	it("passes an identify's merge and its writes as one step", async () => {
		await ingest(
			payload([
				{
					event: "$identify",
					uuid: "0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b",
					timestamp: "2026-09-17T11:00:00.000Z",
					properties: {
						distinct_id: "user_1",
						$anon_distinct_id: "anon_1",
						$set: { email: "a@example.com" },
						$set_once: { email: "ignored@example.com", source: "hn" },
					},
				},
			]),
			ctx.deps,
		);
		expect(ctx.people.calls[0]?.steps).toEqual([
			{
				timestamp: Date.parse("2026-09-17T11:00:00.000Z"),
				merge: { kind: "identify", other_distinct_id: "anon_1" },
				// A $set of the same key in the same event shadows the $set_once.
				ops: {
					set: { email: "a@example.com" },
					set_once: { source: "hn" },
					unset: [],
					denied: false,
					force: true,
				},
			},
		]);
	});

	it("reads alias merges from $create_alias and $merge_dangerously", async () => {
		await ingest(
			payload([
				plain("$create_alias", "user_1", { alias: "anon_1" }),
				plain("$merge_dangerously", "user_2", { alias: "anon_2" }),
			]),
			ctx.deps,
		);
		expect(ctx.people.calls.map((c) => c.steps[0]?.merge)).toEqual([
			{ kind: "alias", other_distinct_id: "anon_1" },
			{ kind: "merge_dangerously", other_distinct_id: "anon_2" },
		]);
	});

	it("stamps the events a person was the same after with one text, written once: never a copy an event", async () => {
		// 50 KB of a person, a hundred events of which are within what one request may be
		// stamped with: a text an event was 5 MB, held at once, and 50 MB at half a megabyte.
		const properties = { blob: "x".repeat(50_000) };
		ctx.people.seed("big", "person_big", properties);
		const written = vi.spyOn(JSON, "stringify");
		try {
			const events = [
				...Array.from({ length: 50 }, () => plain("viewed", "big")),
				// An AI event only reads its person, and is stamped with them too.
				...Array.from({ length: 50 }, () => plain("$ai_generation", "big", { $ai_model: "m" })),
			];
			const result = await ingest(payload(events), ctx.deps);
			expect(result.accepted).toBe(100);
			expect(written.mock.calls.filter(([value]) => value === properties)).toHaveLength(1);
		} finally {
			written.mockRestore();
		}
		expect(ctx.emitted).toHaveLength(100);
		expect(new Set(ctx.emitted.map((event) => event.person_properties)).size).toBe(1);
		expect(ctx.emitted[0]?.person_properties).toHaveLength(50_011);
		// A person an event changed is stamped as that event left them, as ever.
		await ingest(
			payload([plain("a", "big", { $set: { plan: "pro" } }), plain("b", "big")]),
			ctx.deps,
		);
		expect(
			ctx.emitted.slice(-2).map((event) => Object.keys(JSON.parse(event.person_properties))),
		).toEqual([
			["blob", "plan"],
			["blob", "plan"],
		]);
	});

	it("stamps one request's events with 8 MB of their persons at most: the events past it handed back, the rest stored", async () => {
		expect(STAMPED_MAX_BYTES).toBe(8_000_000);
		// `{"blob":"…"}`, a megabyte as stamped: eight events of this person are the 8 MB exactly.
		const properties = { blob: "x".repeat(1_000_000 - 11) };
		ctx.people.seed("big", "person_big", properties);
		ctx.people.seed("small", "person_small", { plan: "pro" });
		const uuid = (n: number) => `0199a1b2-0000-7000-8000-${String(n).padStart(12, "0")}`;
		const eight = Array.from({ length: 8 }, (_, n) => ({
			...plain("viewed", "big"),
			uuid: uuid(n),
		}));
		const within = await ingest(payload(eight), ctx.deps);
		expect(within).toMatchObject({ accepted: 8, too_many: 0, again: [], stamped_bytes: 8_000_000 });

		// A ninth is a byte past it, and so is every later event that carries a person at all.
		const ninth = { ...plain("viewed", "big"), uuid: uuid(8) };
		const reader = { ...plain("$ai_generation", "big", { $ai_model: "m" }), uuid: uuid(9) };
		const other = { ...plain("viewed", "small"), uuid: uuid(10) };
		const personless = {
			...plain("viewed", "anon", { $process_person_profile: false }),
			uuid: uuid(11),
		};
		const before = ctx.emitted.length;
		const over = await ingest(payload([...eight, ninth, reader, other, personless]), ctx.deps);
		expect(over).toMatchObject({ accepted: 9, too_many: 3, unsent: 0, too_big: 0 });
		expect(over.stamped_bytes).toBe(8_000_000);
		// Handed back as they came, to be sent again; each said `too_many`, the stored ones stored.
		expect(over.again).toEqual([ninth, reader, other]);
		expect([8, 9, 10].map((n) => over.outcomes.get(uuid(n)))).toEqual([
			"too_many",
			"too_many",
			"too_many",
		]);
		expect(over.outcomes.get(uuid(0))).toBe("stored");
		expect(over.outcomes.get(uuid(11))).toBe("stored");
		expect(ctx.emitted.slice(before).map((event) => event.distinct_id)).toEqual([
			...eight.map(() => "big"),
			"anon",
		]);
		// Sent again by themselves, they are stored.
		const again = await ingest(payload(over.again), ctx.deps);
		expect(again).toMatchObject({ accepted: 3, too_many: 0 });
	});

	it("always stores a request's first stamped event, so one that comes again never comes back whole", async () => {
		// More than a person can hold now: 9 MB, past the 8 MB by itself.
		ctx.people.seed("huge", "person_huge", { blob: "x".repeat(9_000_000) });
		const uuid = (n: number) => `0199a1b2-0000-7000-8000-${String(n).padStart(12, "0")}`;
		const two = [0, 1].map((n) => ({ ...plain("viewed", "huge"), uuid: uuid(n) }));
		const result = await ingest(payload(two), ctx.deps);
		expect(result).toMatchObject({ accepted: 1, too_many: 1 });
		expect(result.again).toEqual([two[1]]);
		expect(await ingest(payload(result.again), ctx.deps)).toMatchObject({
			accepted: 1,
			too_many: 0,
		});
	});

	it("leaves a site's batch as it was: a hundred events of a visitor of a few kilobytes is far within it", async () => {
		ctx.people.seed("u", "person_u", { plan: "pro", notes: "x".repeat(3_000) });
		const result = await ingest(
			payload(Array.from({ length: 100 }, (_, n) => pageview("u", { n }))),
			ctx.deps,
		);
		expect(result).toMatchObject({ accepted: 100, too_many: 0, again: [] });
		// Each row carries its person, some 3 KB: 0.3 MB of the 8 MB.
		expect(result.stamped_bytes).toBeGreaterThan(300_000);
		expect(result.stamped_bytes).toBeLessThan(STAMPED_MAX_BYTES / 20);
	});

	it("stores an event whose `$set` would take its person past their 512 KB, with the person as they were", async () => {
		ctx.people.seed("u", "person_u", { plan: "pro" });
		const result = await ingest(
			payload([
				plain("first", "u", { $set: { name: "Ada" } }),
				plain("flood", "u", { $set: { blob: "x".repeat(600_000) } }),
				plain("last", "u", { $set: { seen: true } }),
			]),
			ctx.deps,
		);
		// All three stored: the refusal is of the write, never of the event.
		expect(result).toMatchObject({ accepted: 3, rejected: 0, dropped: 0 });
		expect(ctx.emitted.map((event) => JSON.parse(event.person_properties))).toEqual([
			{ plan: "pro", name: "Ada" },
			{ plan: "pro", name: "Ada" },
			{ plan: "pro", name: "Ada", seen: true },
		]);
		// The event keeps what it sent; only its person's copy of it is refused.
		expect(JSON.parse(ctx.emitted[1]?.properties ?? "{}").$set.blob).toHaveLength(600_000);
	});

	it("reads an id to merge that cannot be written as text as any object's, an illegal one, and throws nothing", async () => {
		// JSON's `{"toString": 1}`: `String` throws on it, and the batch failed behind the queue.
		const unreadable = { toString: 1 };
		const result = await ingest(
			payload([
				plain("$identify", "user_1", { $anon_distinct_id: unreadable }),
				plain("$identify", "user_2", { $anon_distinct_id: [unreadable] }),
				plain("$create_alias", "user_3", { alias: unreadable }),
				plain("$merge_dangerously", "user_4", { alias: [[unreadable]] }),
			]),
			ctx.deps,
		);
		expect(result.accepted).toBe(4);
		expect(ctx.people.calls.map((c) => c.steps[0]?.merge)).toEqual([
			{ kind: "identify", other_distinct_id: "[object Object]" },
			{ kind: "identify", other_distinct_id: "[object Object]" },
			{ kind: "alias", other_distinct_id: "[object Object]" },
			{ kind: "merge_dangerously", other_distinct_id: "[object Object]" },
		]);
		// An id PostHog's list calls illegal: the person layer refuses to merge with it.
		expect(isDistinctIdIllegal("[object Object]")).toBe(true);
	});

	it("throws on nothing JSON can hold where an SDK sends text: each is read as no value, or as an object's text", async () => {
		const unreadable = { toString: 1 };
		const shapes = [unreadable, [unreadable], [[unreadable]], { a: unreadable }, {}, [], true, 7];
		const events = shapes.flatMap((shape) => [
			// A time kept from before capture refused one, as a batch already queued may hold.
			{ ...pageview("a"), timestamp: shape as unknown as string },
			{ ...plain("$autocapture", "a", { $elements_chain: shape }), event: "$autocapture" },
			plain("$autocapture", "a", {
				$elements: [{ tag_name: shape, attr__class: shape, attr__id: shape, nth_child: shape }],
			}),
			{ ...plain("named", "a"), event: shape as unknown as string },
			plain("custom", "a", {
				$session_id: shape,
				$current_url: shape,
				$lib: shape,
				$groups: shape,
			}),
		]);
		const result = await ingest(
			{ ...payload(events), sent_at: unreadable as unknown as string },
			ctx.deps,
		);
		expect(result.accepted).toBe(events.length);
		expect(ctx.emitted).toHaveLength(events.length);
		// A time that is none is now, the batch's `sent_at` unread.
		expect(ctx.emitted[0]?.timestamp).toBe(NOW);
		expect(ctx.emitted[1]?.elements_chain).toBe("[object Object]");
	});

	it("reads $unset as a list or as an object's keys, as PostHog does", async () => {
		await ingest(
			payload([
				plain("e", "a", { $unset: ["plan", "trial_ends"] }),
				plain("e", "b", { $unset: { plan: true } }),
			]),
			ctx.deps,
		);
		expect(ctx.people.calls.map((c) => c.steps[0]?.ops.unset)).toEqual([
			["plan", "trial_ends"],
			["plan"],
		]);
	});

	it("folds a top-level $set into properties, the top level winning", async () => {
		await ingest(
			payload([
				{
					...plain("e", "a", { $set: { plan: "free", seats: 1 } }),
					$set: { plan: "pro" },
				} as WirePayload["events"][number],
			]),
			ctx.deps,
		);
		expect(ctx.people.calls[0]?.steps[0]?.ops.set).toEqual({ plan: "pro", seats: 1 });
		expect(JSON.parse(ctx.emitted[0]?.properties ?? "{}").$set).toEqual({ plan: "pro", seats: 1 });
	});

	it("marks the events about the person, whose every change is written", async () => {
		await ingest(
			payload([plain("$set", "a", { $set: { plan: "pro" } }), plain("clicked", "b")]),
			ctx.deps,
		);
		expect(ctx.people.calls.map((c) => c.steps[0]?.ops.force)).toEqual([true, false]);
	});

	it("keeps the person writes an SDK sent on a stored personful event, as PostHog does", async () => {
		await ingest(
			payload([
				pageview("a", { $set: { plan: "pro" }, $unset: ["trial"] }),
				{
					event: "$identify",
					properties: { distinct_id: "b", $current_url: "https://example.com/" },
					$set: { email: "b@example.com" },
					$set_once: { first_seen: "today" },
				},
			]),
			ctx.deps,
		);
		const [pageview_, identify] = ctx.emitted.map((e) => JSON.parse(e.properties));
		// Not the copies of $current_url and friends the server made for the person.
		expect(pageview_.$set).toEqual({ plan: "pro" });
		expect(pageview_.$set_once).toBeUndefined();
		expect(pageview_.$unset).toEqual(["trial"]);
		// posthog-js puts an identify's at the top level.
		expect(identify.$set).toEqual({ email: "b@example.com" });
		expect(identify.$set_once).toEqual({ first_seen: "today" });
	});

	it("refuses person writes from $exception, but still shows them on the event", async () => {
		await ingest(
			payload([
				plain("$exception", "a", { $set: { plan: "pro" } }),
				// Never an event, nor a person's: heatmap points (`heatmaps.test.ts`).
				plain("$$heatmap", "b", { $set: { plan: "pro" } }),
			]),
			ctx.deps,
		);
		expect(ctx.people.calls.map((c) => c.steps[0]?.ops.denied)).toEqual([true]);
		// PostHog's snapshot overlays the event's own $set, applied or not.
		expect(ctx.emitted.map((e) => JSON.parse(e.person_properties).plan)).toEqual(["pro"]);
	});

	it("gives a $groupidentify the visitor's person but none of its person writes", async () => {
		const result = await ingest(
			payload([
				plain("$groupidentify", "user_1", {
					$group_type: "organization",
					$group_key: "org_42",
					$group_set: { name: "Acme" },
					$set: { should_not: "apply" },
				}),
			]),
			ctx.deps,
		);

		expect(result.accepted).toBe(1);
		expect(ctx.emitted[0]?.person_id).toBe("person_user_1");
		expect(ctx.people.calls[0]?.steps[0]?.ops).toEqual({
			set: {},
			set_once: {},
			unset: [],
			denied: false,
			force: false,
		});
		const props = JSON.parse(ctx.emitted[0]?.properties ?? "{}");
		expect(props.$set).toBeUndefined();
		expect(props.$group_set).toEqual({ name: "Acme" });
	});

	it("drops an identity event that asks for no person, as PostHog does", async () => {
		const result = await ingest(
			payload([
				plain("$identify", "user_1", {
					$anon_distinct_id: "anon_1",
					$process_person_profile: false,
				}),
			]),
			ctx.deps,
		);
		expect(result).toMatchObject({ accepted: 0, dropped: 1, rejected: 0 });
		expect(ctx.people.calls).toEqual([]);
	});

	it("rejects events with no distinct_id instead of corrupting person queries", async () => {
		const result = await ingest(payload([{ event: "$pageview", properties: {} }]), ctx.deps);
		expect(result.accepted).toBe(0);
		expect(result.rejected).toBe(1);
		expect(ctx.emitted).toHaveLength(0);
	});

	it("corrects clock skew across the whole batch from sent_at", async () => {
		const events = [
			{ ...pageview("a"), timestamp: "2026-09-17T13:59:00.000Z" },
			{ ...pageview("a"), timestamp: "2026-09-17T13:59:30.000Z" },
		];
		// Client clock is two hours fast.
		await ingest(payload(events, "2026-09-17T14:00:00.000Z"), ctx.deps);

		expect(ctx.emitted[0]?.timestamp).toBe(NOW - 60_000);
		expect(ctx.emitted[1]?.timestamp).toBe(NOW - 30_000);
		// The person layer sees corrected times: a person is created at them.
		expect(ctx.people.calls[0]?.steps.map((s) => s.timestamp)).toEqual([
			NOW - 60_000,
			NOW - 30_000,
		]);
	});

	it("accepts nothing and reports over_limit instead of erroring when out of quota", async () => {
		const over = deps({
			tenant: {
				project_id: "proj_1",
				enabled: true,
				quota: { events_remaining: 0, over_limit: true },
			},
		});
		const result = await ingest(payload([pageview("a")]), over.deps);

		expect(result.over_limit).toBe(true);
		expect(result.accepted).toBe(0);
		expect(over.emitted).toHaveLength(0);
	});

	it("carries the decision id through so exposures join to conversions", async () => {
		await ingest(payload([pageview("a", { $plovent_decision_id: "dec_abc" })]), ctx.deps);
		expect(ctx.emitted[0]?.decision_id).toBe("dec_abc");
	});

	describe("personless events", () => {
		// What posthog-js sends for every anonymous visitor under its default
		// person_profiles: 'identified_only'.
		const anonymous = (id: string, extra: Record<string, unknown> = {}) =>
			pageview(id, { $process_person_profile: false, ...extra });

		it("look the visitor up once, and derive the person id when there is none", async () => {
			const result = await ingest(payload([anonymous("anon_1"), anonymous("anon_1")]), ctx.deps);

			expect(result).toMatchObject({ accepted: 2, personless: 1, cache_hits: 0 });
			expect(ctx.people.calls).toEqual([]);
			expect(ctx.people.lookups).toEqual(["anon_1"]);

			const expected = await personIdFor("proj_1", "anon_1");
			expect(ctx.emitted.map((e) => e.person_id)).toEqual([expected, expected]);
			expect(ctx.emitted.every((e) => e.person_properties === "{}")).toBe(true);
			expect(ctx.emitted.every((e) => e.person_mode === "propertyless")).toBe(true);
		});

		// PostHog's process-personless-step: 'returns existing person with empty
		// properties when person exists', and the force_upgrade cases.
		it("take the existing person's id, and upgrade when it predates them by over a minute", async () => {
			ctx.people.seed("user_1", "person_known", { plan: "pro" }, NOW - 10 * 60_000);
			await ingest(
				payload([
					{ ...anonymous("user_1"), timestamp: new Date(NOW - 10 * 60_000 + 30_000).toISOString() },
					{ ...anonymous("user_1"), timestamp: new Date(NOW).toISOString() },
				]),
				ctx.deps,
			);
			expect(ctx.emitted.map((e) => [e.person_id, e.person_properties, e.person_mode])).toEqual([
				["person_known", "{}", "propertyless"],
				["person_known", "{}", "force_upgrade"],
			]);
		});

		it("store no person writes, and record that they asked for no person", async () => {
			await ingest(
				payload([anonymous("anon_1", { $set: { plan: "pro" }, $unset: ["trial"] })]),
				ctx.deps,
			);
			const props = JSON.parse(ctx.emitted[0]?.properties ?? "{}");
			expect(props.$set).toBeUndefined();
			expect(props.$set_once).toBeUndefined();
			expect(props.$unset).toBeUndefined();
			expect(props.$process_person_profile).toBe(false);
		});

		it("take the visitor's person, and no snapshot, beside a personful event", async () => {
			ctx.people.seed("user_1", "person_known", { plan: "pro" });
			const result = await ingest(
				payload([anonymous("user_1"), plain("clicked", "user_1")]),
				ctx.deps,
			);

			expect(result.personless).toBe(0);
			expect(ctx.people.lookups).toEqual([]);
			expect(ctx.emitted.map((e) => [e.person_id, e.person_properties, e.person_mode])).toEqual([
				["person_known", "{}", "propertyless"],
				["person_known", '{"plan":"pro"}', "full"],
			]);
		});
	});

	// PostHog's opt-in default, from process-personless-step.test.ts
	// ('$feature_flag_called personless default').
	describe("$feature_flag_called personless default", () => {
		let flags: ReturnType<typeof deps>;
		beforeEach(() => {
			flags = deps({
				tenant: { project_id: "proj_1", enabled: true, quota: null, flag_called_personless: true },
			});
		});
		const flagCalled = (id: string, extra: Record<string, unknown> = {}) =>
			plain("$feature_flag_called", id, {
				$feature_flag: "new-homepage",
				$feature_flag_response: "test",
				...extra,
			});

		it("defaults to personless when no person exists", async () => {
			await ingest(payload([flagCalled("u", { $set: { email: "user@example.com" } })]), flags.deps);
			const event = flags.emitted[0];
			expect(event?.person_mode).toBe("propertyless");
			expect(event?.person_id).toBe(await personIdFor("proj_1", "u"));
			// Re-normalized as personless: $set stripped, the stamp added.
			const props = JSON.parse(event?.properties ?? "{}");
			expect(props.$set).toBeUndefined();
			expect(props.$process_person_profile).toBe(false);
			expect(flags.people.calls).toEqual([]);
		});

		it("keeps the event personful when a person already exists", async () => {
			flags.people.seed("u", "person_known");
			await ingest(payload([flagCalled("u")]), flags.deps);
			expect(flags.emitted[0]?.person_mode).toBe("full");
		});

		it("keeps the event personful when it carries group keys", async () => {
			await ingest(payload([flagCalled("u", { $groups: { organization: "org-1" } })]), flags.deps);
			expect(flags.emitted[0]?.person_mode).toBe("full");
			expect(flags.people.lookups).toEqual([]);
		});

		it("still defaults to personless when $groups is empty", async () => {
			await ingest(payload([flagCalled("u", { $groups: {} })]), flags.deps);
			expect(flags.emitted[0]?.person_mode).toBe("propertyless");
		});

		it("keeps the event personful when the default is disabled", async () => {
			await ingest(payload([flagCalled("u")]), ctx.deps);
			expect(ctx.emitted[0]?.person_mode).toBe("full");
			expect(ctx.people.lookups).toEqual([]);
		});

		it("keeps the event personful when $process_person_profile was explicitly true", async () => {
			await ingest(payload([flagCalled("u", { $process_person_profile: true })]), flags.deps);
			expect(flags.emitted[0]?.person_mode).toBe("full");
			expect(flags.people.lookups).toEqual([]);
		});

		// Not a PostHog test, but PostHog's behaviour: it processes a batch in
		// order, so an earlier personful event has created the person by then.
		it("keeps the event personful behind an earlier personful event in the batch", async () => {
			await ingest(payload([plain("signed_up", "u"), flagCalled("u")]), flags.deps);
			expect(flags.emitted.map((e) => e.person_mode)).toEqual(["full", "full"]);
			expect(flags.people.lookups).toEqual([]);
		});
	});

	// PostHog's person_created_at: create-event.test.ts, and the persons
	// process-personless-step.test.ts hands createEvent.
	describe("person_created_at", () => {
		const created = Date.parse("2024-01-01T00:00:00.000Z");

		// 'uses person created_at'
		it("is the person's creation on a personful event", async () => {
			ctx.people.seed("user_1", "person_known", {}, created);
			await ingest(payload([plain("clicked", "user_1")]), ctx.deps);
			expect(ctx.emitted[0]?.person_created_at).toBe(created);
		});

		// 'returns fake person when no existing person found'. PostHog stamps its
		// fake person's 1970-01-01T00:00:05Z here, because its ClickHouse column
		// cannot be null; this one can.
		it("is null on a personless event with no person", async () => {
			await ingest(payload([pageview("anon_1", { $process_person_profile: false })]), ctx.deps);
			expect(ctx.emitted[0]?.person_created_at).toBeNull();
		});

		// 'returns existing person with empty properties when person exists'
		it("is the existing person's creation on a personless event", async () => {
			ctx.people.seed("user_1", "person_known", { plan: "pro" }, created);
			await ingest(payload([pageview("user_1", { $process_person_profile: false })]), ctx.deps);
			expect(ctx.emitted[0]?.person_created_at).toBe(created);
		});
	});

	// PostHog's per-project person_processing_opt_out, from
	// apply-person-processing-restrictions.test.ts and
	// process-personless-step.test.ts.
	describe("person processing opt-out", () => {
		let optedOut: ReturnType<typeof deps>;
		beforeEach(() => {
			optedOut = deps({
				tenant: {
					project_id: "proj_1",
					enabled: true,
					quota: null,
					person_processing_opt_out: true,
				},
			});
		});

		// 'should set $process_person_profile to false but not
		// force_disable_person_processing if team opted out of person processing'
		it("processes every event as if it had asked for no person", async () => {
			await ingest(payload([pageview("user_1", { $set: { plan: "pro" } })]), optedOut.deps);
			const event = optedOut.emitted[0];
			expect(event?.person_mode).toBe("propertyless");
			expect(event?.person_id).toBe(await personIdFor("proj_1", "user_1"));
			const props = JSON.parse(event?.properties ?? "{}");
			expect(props.$process_person_profile).toBe(false);
			expect(props.$set).toBeUndefined();
			// Nothing is created or written. The visitor is still looked up — the
			// header-driven skip in PostHog's step is what skips that, not this.
			expect(optedOut.people.calls).toEqual([]);
			expect(optedOut.people.lookups).toEqual(["user_1"]);
		});

		// 'should preserve existing properties when setting $process_person_profile'
		it("keeps the event's own properties", async () => {
			await ingest(
				payload([plain("clicked", "user_1", { customProp: "customValue" })]),
				optedOut.deps,
			);
			expect(JSON.parse(optedOut.emitted[0]?.properties ?? "{}")).toMatchObject({
				customProp: "customValue",
				$process_person_profile: false,
			});
		});

		it("overrides an SDK that asked for a person", async () => {
			await ingest(
				payload([plain("clicked", "user_1", { $process_person_profile: true })]),
				optedOut.deps,
			);
			expect(optedOut.emitted[0]?.person_mode).toBe("propertyless");
			expect(optedOut.people.calls).toEqual([]);
		});

		// normalize-process-person-flag-step.ts, reached through the opt-out.
		it.each(["$identify", "$create_alias", "$merge_dangerously", "$groupidentify"])(
			"drops %s",
			async (name) => {
				const result = await ingest(
					payload([plain(name, "user_1", { $anon_distinct_id: "anon_1", alias: "anon_1" })]),
					optedOut.deps,
				);
				expect(result).toMatchObject({ accepted: 0, dropped: 1 });
				expect(optedOut.people.calls).toEqual([]);
			},
		);

		// 'ignores force_upgrade when team.person_processing_opt_out=true'
		it("gives an existing person's id, but never upgrades", async () => {
			optedOut.people.seed("user_1", "person_known", { plan: "pro" }, NOW - 10 * 60_000);
			await ingest(payload([plain("clicked", "user_1")]), optedOut.deps);
			expect(
				optedOut.emitted.map((e) => [
					e.person_id,
					e.person_properties,
					e.person_mode,
					e.person_created_at,
				]),
			).toEqual([["person_known", "{}", "propertyless", NOW - 10 * 60_000]]);
		});
	});

	// PostHog's extra_settings.person_last_seen_at_enabled, as
	// PersonPropertyService.updatePersonProperties applies it. What the person
	// does with the hour is tested in packages/person, against
	// person-updates-e2e.test.ts.
	describe("last-seen", () => {
		let seen: ReturnType<typeof deps>;
		beforeEach(() => {
			seen = deps({
				tenant: {
					project_id: "proj_1",
					enabled: true,
					quota: null,
					person_last_seen_at_enabled: true,
				},
			});
		});
		const timed = (event: ReturnType<typeof plain>) => ({
			...event,
			timestamp: "2026-09-17T11:42:13.500Z",
		});
		const lastSeen = (d: ReturnType<typeof deps>) =>
			d.people.calls.flatMap((call) => call.steps.map((step) => step.ops.last_seen_at));

		it("hands the person layer the hour of each personful event", async () => {
			await ingest(payload([timed(plain("clicked", "u"))]), seen.deps);
			expect(lastSeen(seen)).toEqual([Date.parse("2026-09-17T11:00:00.000Z")]);
		});

		// 'should not update last_seen_at when $update_person_last_seen_at is false'
		it("leaves it out for an event that says not to", async () => {
			await ingest(
				payload([timed(plain("clicked", "u", { $update_person_last_seen_at: false }))]),
				seen.deps,
			);
			expect(lastSeen(seen)).toEqual([undefined]);
		});

		// 'should not update last_seen_at when person_last_seen_at_enabled is not set'
		it("leaves it out unless the project records last-seen", async () => {
			await ingest(payload([timed(plain("clicked", "u"))]), ctx.deps);
			expect(lastSeen(ctx)).toEqual([undefined]);
		});

		// 'denied ops still contribute their scalars'
		it("keeps it on an event whose property writes are refused", async () => {
			await ingest(payload([timed(plain("$exception", "u", { $set: { a: 1 } }))]), seen.deps);
			expect(seen.people.calls[0]?.steps[0]?.ops).toMatchObject({
				denied: true,
				last_seen_at: Date.parse("2026-09-17T11:00:00.000Z"),
			});
		});
	});

	it("drops the default $process_person_profile from a personful event", async () => {
		await ingest(payload([pageview("a", { $process_person_profile: true })]), ctx.deps);
		expect(JSON.parse(ctx.emitted[0]?.properties ?? "{}").$process_person_profile).toBeUndefined();
	});

	describe("distinct_id handling", () => {
		// PostHog stringifies non-string ids rather than rejecting them, and
		// server SDK users pass numbers constantly.
		it("accepts a numeric distinct_id instead of dropping the event", async () => {
			const result = await ingest(
				payload([{ event: "signed_up", distinct_id: 42 as unknown as string, properties: {} }]),
				ctx.deps,
			);
			expect(result.accepted).toBe(1);
			expect(ctx.emitted[0]?.distinct_id).toBe("42");
		});

		// Grouping by an unsanitized id used to send a padded id and its trimmed
		// twin to two different Durable Objects — two people for one visitor.
		it("treats a padded id and its trimmed form as the same visitor", async () => {
			await ingest(payload([pageview("  user_1  "), pageview("user_1")]), ctx.deps);

			expect(ctx.people.calls.map((c) => c.distinctId)).toEqual(["user_1"]);
			expect(ctx.emitted.map((e) => e.distinct_id)).toEqual(["user_1", "user_1"]);
		});

		// PostHog's extract_distinct_id: the top level first, properties only
		// when it is absent or null, and nothing else.
		it("prefers the top-level distinct_id, as PostHog's capture does", async () => {
			await ingest(
				payload([
					{ event: "a", distinct_id: "top", properties: { distinct_id: "nested" } },
					{
						event: "b",
						distinct_id: null as unknown as string,
						properties: { distinct_id: "nested" },
					},
				]),
				ctx.deps,
			);
			expect(ctx.emitted.map((e) => e.distinct_id)).toEqual(["top", "nested"]);
		});

		it("has no distinct id from anything else, such as $device_id", async () => {
			const result = await ingest(
				payload([{ event: "a", properties: { $device_id: "device" } }]),
				ctx.deps,
			);
			expect(result).toMatchObject({ accepted: 0, rejected: 1 });
		});

		it("refuses a whitespace-only distinct_id", async () => {
			const result = await ingest(
				payload([{ event: "a", distinct_id: " \t\n", properties: {} }]),
				ctx.deps,
			);
			expect(result.rejected).toBe(1);
		});

		// test_extract_distinct_id_checked_reports_truncation_only_when_chars_were_cut
		it.each([
			["short", "short"],
			["y".repeat(200), "y".repeat(200)],
			["x".repeat(250), "x".repeat(200)],
			["\u20AC".repeat(150), "\u20AC".repeat(150)],
			["\u20AC".repeat(250), "\u20AC".repeat(200)],
			// Characters, never UTF-16 units: an emoji is not cut in half.
			["\u{1F600}".repeat(250), "\u{1F600}".repeat(200)],
		])("cuts a distinct_id to 200 characters: %#", async (input, expected) => {
			await ingest(payload([{ event: "a", distinct_id: input, properties: {} }]), ctx.deps);
			expect(ctx.emitted[0]?.distinct_id).toBe(expected);
		});
	});

	it("lowercases a UUID $session_id, as PostHog does", async () => {
		await ingest(
			payload([pageview("a", { $session_id: "0199A1B2-3C4D-7E5F-8A9B-0C1D2E3F4A5B" })]),
			ctx.deps,
		);
		expect(ctx.emitted[0]?.session_id).toBe("0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b");
	});

	it("keeps $anon_distinct_id on the stored $identify, as PostHog does", async () => {
		await ingest(
			payload([plain("$identify", "user_1", { $anon_distinct_id: "anon_1" })]),
			ctx.deps,
		);
		expect(JSON.parse(ctx.emitted[0]?.properties ?? "{}").$anon_distinct_id).toBe("anon_1");
	});

	it("meters events, bytes and Durable Object touches together", async () => {
		await ingest(payload([pageview("a"), pageview("b")]), ctx.deps);
		// And the rows as the stream takes them: each event's properties and its person's as stamped.
		const rows = ctx.emitted.reduce(
			(sum, event) => sum + event.properties.length + event.person_properties.length,
			0,
		);
		expect(rows).toBeGreaterThan(0);
		expect(ctx.usage).toEqual([{ events: 2, bytes_in: 512, do_touches: 2, row_bytes: rows }]);
	});
});

// What v1 needs of the pipeline: its known-bad distinct ids processed without
// a person, an answer per event, and a sink failure it can pass back per event.
describe("a router's routes carried in links (`plv_rt`, API.md §5.62)", () => {
	it("are left out of every address an event keeps, its person's too, and the rest of the query kept", async () => {
		const ctx = deps();
		await ingest(
			payload([
				pageview("a", {
					$current_url: "https://example.com/pricing?plan=pro&plv_rt=40%3Dbrand.brand_hero",
					$referrer: "https://example.com/landing?plv_rt=40%3Dbrand.brand_hero",
					$set_once: {
						$initial_current_url: "https://example.com/pricing?plv_rt=40%3Dbrand.brand_hero",
					},
				}),
			]),
			ctx.deps,
		);
		const stored = JSON.stringify(ctx.emitted);
		expect(stored).not.toContain("plv_rt");
		expect(stored).toContain("https://example.com/pricing?plan=pro");
	});

	it("are left out of the links autocapture read, as a chain or as elements, the rest of each kept", async () => {
		const ctx = deps();
		await ingest(
			payload([
				plain("$autocapture", "a", {
					$event_type: "click",
					$elements_chain:
						'a.cta:attr__href="/pricing?plan=pro&plv_rt=40%3Dbrand.brand_hero%2641%3Dspring.~h"href="/pricing?plv_rt=40%3Dbrand.brand_hero&plan=pro"nth-child="1"nth-of-type="1"text="See plv_rt=pricing";div:attr__data-next="/checkout?plv_rt=40%3Dbrand.brand_hero#pay"nth-child="2"nth-of-type="1"',
				}),
				plain("$autocapture", "a", {
					$event_type: "click",
					$elements: [
						{
							tag_name: "a",
							$el_text: "Pricing",
							attr__href: "https://example.com/pricing?plv_rt=40%3Dbrand.brand_hero",
							nth_child: 1,
							nth_of_type: 1,
						},
						{ tag_name: "body", nth_child: 1, nth_of_type: 1 },
					],
				}),
			]),
			ctx.deps,
		);
		expect(ctx.emitted.map((event) => event.elements_chain)).toEqual([
			'a.cta:attr__href="/pricing?plan=pro"href="/pricing?plan=pro"nth-child="1"nth-of-type="1"text="See plv_rt=pricing";div:attr__data-next="/checkout#pay"nth-child="2"nth-of-type="1"',
			'a:attr__href="https://example.com/pricing"href="https://example.com/pricing"nth-child="1"nth-of-type="1"text="Pricing";body:nth-child="1"nth-of-type="1"',
		]);
	});
});

describe("for a protocol that answers per event", () => {
	let ctx: ReturnType<typeof deps>;
	beforeEach(() => {
		ctx = deps();
	});

	const withUuid = (uuid: string, event: ReturnType<typeof plain>) => ({ ...event, uuid });

	// PostHog's force_disable_person_processing: no lookup, no person, and —
	// unlike an event's own request — no identity event dropped.
	it("processes a forced distinct id without a person, and without looking one up", async () => {
		const result = await ingest(
			{
				...payload([
					withUuid("u1", plain("clicked", "null", { $set: { plan: "pro" } })),
					// Asked for no person itself, too: forced, it is still kept.
					withUuid(
						"u2",
						plain("$identify", "null", {
							$anon_distinct_id: "anon",
							$process_person_profile: false,
						}),
					),
				]),
				force_personless: new Set(["null"]),
			},
			ctx.deps,
		);
		expect(ctx.people.calls).toEqual([]);
		expect(ctx.people.lookups).toEqual([]);
		expect(result.dropped).toBe(0);
		const expected = await personIdFor("proj_1", "null");
		expect(ctx.emitted.map((e) => [e.event, e.person_id, e.person_mode])).toEqual([
			["clicked", expected, "propertyless"],
			["$identify", expected, "propertyless"],
		]);
		expect(JSON.parse(ctx.emitted[0]?.properties ?? "{}").$set).toBeUndefined();
	});

	// A strict country's events before consent, each under an id of its own:
	// no one's, so they are no visitor, and the rollup holds one row for them.
	it("gives events kept on their own no person, and looks none up", async () => {
		const ids = ["7d3e", "7d3f"].map(
			(tail) => `${UNLINKED_PREFIX}0192f3a1-5b2c-${tail}-8f40-a1b2c3d4e5f6`,
		);
		const kept = { $process_person_profile: false, $cookieless_unlinked: true };
		await ingest(
			payload(ids.map((id, i) => withUuid(`u${i}`, plain("$pageview", id, kept)))),
			ctx.deps,
		);
		expect(ctx.people.calls).toEqual([]);
		expect(ctx.people.lookups).toEqual([]);
		expect(
			ctx.emitted.map((e) => [e.distinct_id, e.person_id, e.person_key, e.person_mode]),
		).toEqual(ids.map((id) => [id, NO_PERSON_ID, NO_PERSON_KEY, "propertyless"]));
		const rows = rollupRows(ctx.emitted, 0);
		expect(rows.map((row) => [row.person_key, row.events])).toEqual([[NO_PERSON_KEY, 2]]);
	});

	it("says what became of each event, by its uuid", async () => {
		const result = await ingest(
			payload([
				withUuid("kept", plain("clicked", "a")),
				withUuid("contradiction", plain("$identify", "a", { $process_person_profile: false })),
				{ uuid: "nobody", event: "clicked", properties: {} },
			]),
			ctx.deps,
		);
		expect(Object.fromEntries(result.outcomes)).toEqual({
			kept: "stored",
			contradiction: "dropped",
			nobody: "dropped",
		});
		expect(result.unsent).toBe(0);
	});

	it("reports the events a failing sink did not take, rather than throwing", async () => {
		const failing = deps();
		failing.deps.sink = {
			emit: async () => {
				throw Object.assign(new Error("stream down after one chunk"), { delivered: 1 });
			},
		};
		const result = await ingest(
			payload([withUuid("first", plain("a", "x")), withUuid("second", plain("b", "y"))]),
			failing.deps,
		);
		expect(result).toMatchObject({ accepted: 1, unsent: 1 });
		expect(Object.fromEntries(result.outcomes)).toEqual({ first: "stored", second: "unsent" });
		expect(failing.usage[0]?.events).toBe(1);
	});

	it("drops an event the sink can never store, and never asks for it back", async () => {
		const sink = deps();
		const emitted: string[] = [];
		sink.deps.sink = {
			emit: async (events) => {
				emitted.push(...events.map((e) => e.event_id));
				return { too_big: new Set(["second"]) };
			},
		};
		const result = await ingest(
			payload([withUuid("first", plain("a", "x")), withUuid("second", plain("b", "y"))]),
			sink.deps,
		);
		expect(result).toMatchObject({ accepted: 1, unsent: 0, too_big: 1 });
		expect(Object.fromEntries(result.outcomes)).toEqual({ first: "stored", second: "too_big" });
		// Only what was stored is metered.
		expect(sink.usage[0]?.events).toBe(1);
	});

	it("keeps an event too big to store apart from those a failing sink did not take", async () => {
		const failing = deps();
		failing.deps.sink = {
			emit: async () => {
				throw Object.assign(new Error("stream down after one chunk"), {
					delivered: 2,
					too_big: new Set(["second"]),
				});
			},
		};
		const result = await ingest(
			payload([
				withUuid("first", plain("a", "x")),
				withUuid("second", plain("b", "y")),
				withUuid("third", plain("c", "z")),
			]),
			failing.deps,
		);
		expect(result).toMatchObject({ accepted: 1, unsent: 1, too_big: 1 });
		expect(Object.fromEntries(result.outcomes)).toEqual({
			first: "stored",
			second: "too_big",
			third: "unsent",
		});
		expect(failing.usage[0]?.events).toBe(1);
	});

	it("takes a sink that says nothing about how far it got to have landed nothing", async () => {
		const failing = deps();
		failing.deps.sink = {
			emit: async () => {
				throw new Error("down");
			},
		};
		const result = await ingest(payload([withUuid("only", plain("a", "x"))]), failing.deps);
		expect(result).toMatchObject({ accepted: 0, unsent: 1 });
	});
});

// normalize_timestamp in PostHog's v1 process.rs, as the v1 route sets the
// pipeline up: the request's own timestamp header as sent_at.
describe("v1 skew correction", () => {
	const at = (iso: string) => Date.parse(iso);

	async function stored(event: string, sentAt: string, ignore?: boolean) {
		const ctx = deps();
		ctx.deps.clock = { now: () => at("2026-03-19T12:00:00Z") };
		await ingest(
			{
				token: TOKEN,
				events: [
					{
						event: "e",
						distinct_id: "u",
						timestamp: event,
						properties: ignore === undefined ? {} : { $ignore_sent_at: ignore },
					},
				],
				sent_at: at(sentAt),
				bytes: 0,
			},
			ctx.deps,
		);
		return new Date(ctx.emitted[0]?.timestamp ?? 0).toISOString();
	}

	it("normalize_positive_skew_client_ahead", async () => {
		expect(await stored("2026-03-19T11:00:00Z", "2026-03-19T12:00:10Z")).toBe(
			"2026-03-19T10:59:50.000Z",
		);
	});

	it("normalize_negative_skew_client_behind", async () => {
		expect(await stored("2026-03-19T11:00:00Z", "2026-03-19T11:59:50Z")).toBe(
			"2026-03-19T11:00:10.000Z",
		);
	});

	it("normalize_clamps_far_future", async () => {
		expect(await stored("2026-03-21T12:00:00Z", "2026-03-19T12:00:00Z")).toBe(
			"2026-03-19T12:00:00.000Z",
		);
	});

	it("normalize_allows_near_future", async () => {
		expect(await stored("2026-03-20T10:00:00Z", "2026-03-19T12:00:00Z")).toBe(
			"2026-03-20T10:00:00.000Z",
		);
	});

	it("normalize_disable_skew_correction_skips_adjustment", async () => {
		expect(await stored("2026-03-19T11:00:00Z", "2026-03-19T12:00:10Z", true)).toBe(
			"2026-03-19T11:00:00.000Z",
		);
	});

	it("normalize_disable_skew_correction_false_still_adjusts", async () => {
		expect(await stored("2026-03-19T11:00:00Z", "2026-03-19T12:00:10Z", false)).toBe(
			"2026-03-19T10:59:50.000Z",
		);
	});
});

// The GeoIP transformation's tests, nodejs/src/cdp/templates/_transformations/
// geoip/geoip.template.test.ts and the legacy plugin's index.test.ts: where
// Plovent's geo comes from the request, not from $ip.
describe("$geoip_disable", () => {
	it("should skip processing when $geoip_disable is true", async () => {
		const { deps: d, emitted } = deps();
		await ingest(payload([plain("$pageview", "a", { $geoip_disable: true })]), d);
		expect(emitted[0]).toMatchObject({ country: null, region: null, city: null });
		// Kept on the event, as PostHog keeps it.
		expect(JSON.parse(emitted[0]?.properties ?? "{}")).toMatchObject({ $geoip_disable: true });
	});

	it("locates an event that does not ask, or asks with false", async () => {
		const { deps: d, emitted } = deps();
		await ingest(
			payload([plain("$pageview", "a"), plain("$pageview", "b", { $geoip_disable: false })]),
			d,
		);
		for (const event of emitted) {
			expect(event).toMatchObject({ country: "GB", region: "England", city: "London" });
		}
	});
});

// PostHog's AI lane (nodejs/src/ingestion/pipelines/ai/pipeline.ts and its
// pipeline.test.ts), with createEvent's person fields
// (steps/event-processing/create-event.ts): AI events only read their person.
describe("AI events", () => {
	it("fetches person data read-only and never writes persons or groups", async () => {
		const { deps: d, people, emitted } = deps();
		await ingest(payload([plain("$ai_generation", "user-1", { $ai_model: "m" })]), d);
		expect(people.calls).toEqual([]);
		expect(people.lookups).toEqual(["user-1"]);
		expect(emitted[0]).toMatchObject({
			person_id: await personIdFor("proj_1", "user-1"),
			person_properties: "{}",
			person_created_at: null,
			person_mode: "full",
		});
		// Nothing was created: the id is the one a person would get, later.
		expect(await people.lookup("proj_1", "user-1")).toBeNull();
	});

	it("takes the person and a snapshot of it when there is one", async () => {
		const { deps: d, people, emitted } = deps();
		people.seed("user-1", "person_known", { plan: "free" }, NOW - 86_400_000);
		await ingest(payload([plain("$ai_span", "user-1")]), d);
		expect(emitted[0]).toMatchObject({
			person_id: "person_known",
			person_properties: JSON.stringify({ plan: "free" }),
			person_created_at: NOW - 86_400_000,
			// Never upgraded, however old the person: nothing on the lane upgrades.
			person_mode: "full",
		});
	});

	it("drops the $set it carries, and the person does not change", async () => {
		const { deps: d, people, emitted } = deps();
		people.seed("user-1", "person_known", { plan: "free" });
		await ingest(
			payload([
				{
					event: "$ai_generation",
					distinct_id: "user-1",
					$set: { plan: "pro" },
					properties: { $set_once: { first: "x" }, $ai_model: "m" },
				},
			]),
			d,
		);
		expect(people.calls).toEqual([]);
		const stored = JSON.parse(emitted[0]?.properties ?? "{}");
		expect(stored).not.toHaveProperty("$set");
		expect(stored).not.toHaveProperty("$set_once");
		expect(stored.$ai_model).toBe("m");
		expect(emitted[0]?.person_properties).toBe(JSON.stringify({ plan: "free" }));
	});

	it("goes without a person when it asks to, and is never upgraded", async () => {
		const { deps: d, people, emitted } = deps();
		people.seed("user-1", "person_known", { plan: "free" }, NOW - 86_400_000);
		await ingest(
			payload([plain("$ai_generation", "user-1", { $process_person_profile: false })]),
			d,
		);
		// PostHog's personless path does the same for any event but upgrades
		// here; the AI lane's read-only fetch never marks a person for upgrade.
		expect(emitted[0]).toMatchObject({ person_id: "person_known", person_mode: "propertyless" });
	});

	it("reads the person the visitor's other events wrote, and writes nothing itself", async () => {
		const { deps: d, people, emitted } = deps();
		await ingest(
			payload([
				plain("$ai_generation", "user-1"),
				plain("$pageview", "user-1", { $set: { plan: "pro" } }),
			]),
			d,
		);
		expect(people.calls).toHaveLength(1);
		expect(people.calls[0]?.steps).toHaveLength(1);
		const ai = emitted.find((e) => e.event === "$ai_generation");
		expect(ai).toMatchObject({ person_id: "person_user-1", person_mode: "full" });
		expect(JSON.parse(ai?.person_properties ?? "{}")).toMatchObject({ plan: "pro" });
	});

	// PostHog's prefix rule (ai-event-types.ts): a custom `$ai_*` event sent
	// with capture() is an AI event, on its old list of names or not.
	it("is any event whose name starts with $ai_, and only that", async () => {
		const { deps: d, people, emitted } = deps();
		await ingest(payload([plain("$ai_call", "user-1", { $set: { plan: "pro" } })]), d);
		expect(people.calls).toEqual([]);
		expect(people.lookups).toEqual(["user-1"]);
		expect(JSON.parse(emitted[0]?.properties ?? "{}")).not.toHaveProperty("$set");

		for (const name of ["$AI_call", "$aicall", "ai_call"]) {
			const other = deps();
			await ingest(payload([plain(name, "user-1")]), other.deps);
			expect(other.people.calls, name).toHaveLength(1);
		}
	});

	it("creates no person ahead of a $feature_flag_called, so the flag call stays personless", async () => {
		const tenant = {
			project_id: "proj_1",
			enabled: true,
			quota: null,
			flag_called_personless: true,
		};
		const { deps: d, people, emitted } = deps({ tenant });
		await ingest(
			payload([plain("$ai_generation", "user-1"), plain("$feature_flag_called", "user-1")]),
			d,
		);
		expect(people.calls).toEqual([]);
		expect(emitted.find((e) => e.event === "$feature_flag_called")?.person_mode).toBe(
			"propertyless",
		);
	});
});

// PostHog's AI cost lane (nodejs/src/ingestion/pipelines/ai/costs), through
// `ingest()` against the real cost table: a call that cost money reaches the
// table with what it cost, or LLM analytics shows no spend.
describe("AI costs", () => {
	it("stores a $ai_generation with its cost, worked out from the table", async () => {
		const { deps: d, emitted } = deps();
		await ingest(
			payload([
				plain("$ai_generation", "user-1", {
					$ai_model: "gpt-4o",
					$ai_provider: "openai",
					$ai_input_tokens: 1000,
					$ai_output_tokens: 500,
				}),
			]),
			d,
		);

		// gpt-4o on openai: $2.50/M in, $10/M out.
		const stored = JSON.parse(emitted[0]?.properties ?? "{}");
		expect(stored.$ai_input_cost_usd).toBeCloseTo(0.0025, 9);
		expect(stored.$ai_output_cost_usd).toBeCloseTo(0.005, 9);
		expect(stored.$ai_total_cost_usd).toBeCloseTo(0.0075, 9);
		expect(stored.$ai_model_cost_used).toBe("openai/gpt-4o");
		expect(stored.$ai_cost_model_provider).toBe("openai");
	});

	it("keeps a cost the client already worked out", async () => {
		const { deps: d, emitted } = deps();
		await ingest(
			payload([
				plain("$ai_generation", "user-1", {
					$ai_model: "gpt-4o",
					$ai_provider: "openai",
					$ai_input_tokens: 1000,
					$ai_output_tokens: 500,
					$ai_input_cost_usd: 0.4,
					$ai_output_cost_usd: 0.1,
				}),
			]),
			d,
		);

		const stored = JSON.parse(emitted[0]?.properties ?? "{}");
		expect(stored.$ai_input_cost_usd).toBe(0.4);
		expect(stored.$ai_total_cost_usd).toBe(0.5);
		expect(stored.$ai_cost_model_source).toBe("passthrough");
	});

	it("stores no cost for an AI event that carries nothing to price", async () => {
		const { deps: d, emitted } = deps();
		await ingest(payload([plain("$ai_generation", "user-1", { $ai_model: "gpt-4o" })]), d);

		// Absent, not zero: nobody said this call was free.
		const stored = JSON.parse(emitted[0]?.properties ?? "{}");
		expect(stored).not.toHaveProperty("$ai_total_cost_usd");
	});

	// The costed events stay an exact list, as PostHog keeps them, however
	// wide what counts as an AI event: a custom `$ai_*` event is not priced.
	it.each(["$ai_span", "$ai_custom_call"])(
		"leaves an AI event that is not costed alone: %s",
		async (name) => {
			const { deps: d, emitted } = deps();
			await ingest(
				payload([
					plain(name, "user-1", {
						$ai_model: "gpt-4o",
						$ai_provider: "openai",
						$ai_input_tokens: 1000,
					}),
				]),
				d,
			);

			const stored = JSON.parse(emitted[0]?.properties ?? "{}");
			expect(stored).not.toHaveProperty("$ai_input_cost_usd");
		},
	);

	it("does not mutate the event the caller handed in, so a replay stores the same row", async () => {
		const { deps: d, emitted } = deps();
		const wire = plain("$ai_generation", "user-1", {
			$ai_model: "gpt-4o",
			$ai_provider: "openai",
			$ai_input_tokens: 1000,
			$ai_output_tokens: 500,
		});
		await ingest(payload([wire]), d);
		await ingest(payload([wire]), d);

		expect(wire.properties).not.toHaveProperty("$ai_total_cost_usd");
		const totals = emitted.map((e) => JSON.parse(e.properties ?? "{}").$ai_total_cost_usd);
		expect(totals[0]).toBe(totals[1]);
	});
});

// The rest of PostHog's `processAiEvent` this pipeline runs (API.md §5.34):
// a trace's ids stored as text, and the tools a generation called.
describe("AI trace properties and tool calls", () => {
	it("stores every AI event's trace ids as text, and drops one that names nothing", async () => {
		const { deps: d, emitted } = deps();
		await ingest(
			payload([
				plain("$ai_span", "user-1", {
					$ai_trace_id: 12345,
					$ai_parent_id: true,
					$ai_span_id: { not: "an id" },
				}),
			]),
			d,
		);

		const stored = JSON.parse(emitted[0]?.properties ?? "{}");
		expect(stored.$ai_trace_id).toBe("12345");
		expect(stored.$ai_parent_id).toBe("true");
		expect(stored).not.toHaveProperty("$ai_span_id");
	});

	it("stores the tools a generation called, from its output choices", async () => {
		const { deps: d, emitted } = deps();
		await ingest(
			payload([
				plain("$ai_generation", "user-1", {
					$ai_output_choices: [
						{ message: { content: [{ type: "tool_use", name: "web_search" }] } },
						{ type: "function_call", name: "get_weather" },
					],
				}),
			]),
			d,
		);

		const stored = JSON.parse(emitted[0]?.properties ?? "{}");
		expect(stored.$ai_tools_called).toBe("web_search,get_weather");
		expect(stored.$ai_tool_call_count).toBe(2);
	});
});

// PostHog's processGroupsStep (nodejs/src/ingestion/common/steps/
// event-processing/process-groups-step.ts) and its tests, and the groups a
// personless event carries in createEvent.
describe("group types", () => {
	it("tells the registry every group type a batch names, each once, for group flags", async () => {
		const { deps: d } = deps();
		const seen: [string, readonly string[]][] = [];
		d.groupTypes = { see: (projectId, names) => void seen.push([projectId, names]) };
		await ingest(
			payload([
				pageview("u1", { $groups: { company: "acme", team: "t-1" } }),
				pageview("u2", { $groups: { company: "globex" } }),
				pageview("u3", { $groups: ["not", "an", "object"] }),
				{
					event: "$groupidentify",
					properties: { distinct_id: "u1", $group_type: "workspace", $group_key: "w-1" },
				},
			]),
			d,
		);
		expect(seen).toEqual([["proj_1", ["company", "team", "workspace"]]]);
	});

	it("tells it nothing for a batch that names no group", async () => {
		const { deps: d } = deps();
		const seen: unknown[] = [];
		d.groupTypes = { see: (...args) => void seen.push(args) };
		await ingest(payload([pageview("u1")]), d);
		expect(seen).toEqual([]);
	});
});

// Realtime cohorts in flags count what questions count: the stored events.
describe("tallies", () => {
	const withUuid = (uuid: string, event: ReturnType<typeof plain>) => ({ ...event, uuid });

	it("are told the events stored, and not those the sink did not take or can never store", async () => {
		const { deps: d } = deps();
		const counted: [string, string[]][] = [];
		d.tallies = {
			count: (projectId, events) => void counted.push([projectId, events.map((e) => e.event_id)]),
		};
		d.sink = {
			emit: async () => {
				throw Object.assign(new Error("stream down after one chunk"), {
					delivered: 2,
					too_big: new Set(["second"]),
				});
			},
		};
		await ingest(
			payload([
				withUuid("first", plain("a", "x")),
				withUuid("second", plain("b", "y")),
				withUuid("third", plain("c", "z")),
			]),
			d,
		);
		expect(counted).toEqual([["proj_1", ["first"]]]);
	});

	it("are told nothing for a batch with nothing stored", async () => {
		const { deps: d } = deps();
		const counted: unknown[] = [];
		d.tallies = { count: (...args) => void counted.push(args) };
		d.sink = {
			emit: async () => {
				throw new Error("stream down");
			},
		};
		await ingest(payload([plain("a", "x")]), d);
		expect(counted).toEqual([]);
	});
});

describe("$groupidentify", () => {
	function withGroups() {
		const base = deps();
		const identified: Array<Record<string, unknown>> = [];
		base.deps.groups = {
			identify: async (projectId, groupType, groupKey, set, timestamp) => {
				identified.push({ projectId, groupType, groupKey, set, timestamp });
			},
		};
		return { ...base, identified };
	}

	const groupIdentify = (properties: Record<string, unknown>) => ({
		event: "$groupidentify",
		properties: { distinct_id: "someone", ...properties },
	});

	it("calls upsertGroup for $groupidentify events", async () => {
		const { deps: d, identified, emitted } = withGroups();
		await ingest(
			payload([
				groupIdentify({
					$group_type: "organization",
					$group_key: "org::5",
					$group_set: { foo: "bar" },
				}),
			]),
			d,
		);
		expect(identified).toEqual([
			{
				projectId: "proj_1",
				groupType: "organization",
				groupKey: "org::5",
				set: { foo: "bar" },
				timestamp: expect.any(Number),
			},
		]);
		// The event is stored too, as PostHog stores it.
		expect(emitted.map((e) => e.event)).toEqual(["$groupidentify"]);
	});

	it("upserts with empty properties when $group_set is null", async () => {
		const { deps: d, identified } = withGroups();
		await ingest(
			payload([groupIdentify({ $group_type: "organization", $group_key: "org::5" })]),
			d,
		);
		expect(identified[0]).toMatchObject({ set: {} });
	});

	it.each([
		["missing $group_type", { $group_key: "org::5", $group_set: { foo: "bar" } }],
		["missing $group_key", { $group_type: "organization", $group_set: { foo: "bar" } }],
	])("does not call upsertGroup for $groupidentify when %s", async (_name, properties) => {
		const { deps: d, identified, emitted } = withGroups();
		await ingest(payload([groupIdentify(properties)]), d);
		expect(identified).toEqual([]);
		expect(emitted).toHaveLength(1);
	});

	it.each([
		["a string", "some-random-token"],
		["a number", 42],
		["a boolean", true],
		["an array", ["a", "b"]],
	])("drops the event when $group_set is %s", async (_name, groupSet) => {
		const { deps: d, identified, emitted } = withGroups();
		const result = await ingest(
			payload([
				{
					uuid: "bad",
					...groupIdentify({
						$group_type: "organization",
						$group_key: "org::5",
						$group_set: groupSet,
					}),
				},
			]),
			d,
		);
		expect(emitted).toEqual([]);
		expect(identified).toEqual([]);
		expect(result.dropped).toBe(1);
		// PostHog's capture answered before its ingestion dropped this, so the
		// client is told what capture would have said.
		expect(result.outcomes.get("bad")).toBe("dropped_in_ingestion");
	});

	it("takes a group key that is not a string as its string form", async () => {
		const { deps: d, identified } = withGroups();
		await ingest(
			payload([groupIdentify({ $group_type: "organization", $group_key: 42, $group_set: {} })]),
			d,
		);
		expect(identified[0]).toMatchObject({ groupKey: "42" });
	});

	it("does not call upsertGroup for non-$groupidentify events", async () => {
		const { deps: d, identified } = withGroups();
		await ingest(payload([plain("$pageview", "a", { $groups: { organization: "org::5" } })]), d);
		expect(identified).toEqual([]);
	});

	it("writes no group for a personless $groupidentify, which is dropped anyway", async () => {
		const { deps: d, identified, emitted } = withGroups();
		const result = await ingest(
			payload([
				groupIdentify({
					$group_type: "organization",
					$group_key: "org::5",
					$group_set: { foo: "bar" },
					$process_person_profile: false,
				}),
			]),
			d,
		);
		// An identity event that asks for no person is a contradiction PostHog
		// drops, `$groupidentify` included — so it never reaches the group either.
		expect(identified).toEqual([]);
		expect(emitted).toEqual([]);
		expect(result.dropped).toBe(1);
	});

	it("stores an event's groups, and none for a personless one", async () => {
		const { deps: d, emitted } = withGroups();
		await ingest(
			payload([
				plain("$pageview", "a", { $groups: { organization: "org::5" } }),
				plain("$pageview", "b", {
					$groups: { organization: "org::5" },
					$process_person_profile: false,
				}),
			]),
			d,
		);
		expect(JSON.parse(emitted[0]?.groups ?? "{}")).toEqual({ organization: "org::5" });
		expect(JSON.parse(emitted[1]?.groups ?? "{}")).toEqual({});
	});

	it("keeps the group's events out of the person layer, as any $groupidentify is", async () => {
		const { deps: d, people } = withGroups();
		await ingest(
			payload([
				groupIdentify({ $group_type: "organization", $group_key: "org::5", $group_set: {} }),
			]),
			d,
		);
		// PostHog writes no person properties from a $groupidentify; the person
		// layer still sees the event, as it does there.
		expect(people.calls.flatMap((call) => call.steps.map((s) => s.ops.set))).toEqual([{}]);
	});
});

describe("the rollup rows a batch produces", () => {
	/**
	 * The rollup is compared with the events table hour by hour, so it must hold
	 * exactly the events that table holds: what was stored, no more.
	 */
	function withRollup(sink: IngestDeps["sink"]) {
		const ctx = deps();
		const rows: RollupRow[] = [];
		ctx.deps.sink = sink;
		ctx.deps.rollup = { emit: async (emitted) => void rows.push(...emitted) };
		return { ...ctx, rows };
	}
	const total = (rows: RollupRow[]) => rows.reduce((sum, row) => sum + row.events, 0);
	const withUuid = (uuid: string, event: ReturnType<typeof plain>) => ({ ...event, uuid });
	const three = () =>
		payload([
			withUuid("first", plain("a", "x")),
			withUuid("second", plain("b", "y")),
			withUuid("third", plain("c", "z")),
		]);

	it("counts every event of a batch that was stored whole", async () => {
		const ctx = withRollup({ emit: async () => {} });
		await ingest(three(), ctx.deps);
		expect(total(ctx.rows)).toBe(3);
	});

	it("leaves out an event too big to store, which the events table never holds", async () => {
		const ctx = withRollup({ emit: async () => ({ too_big: new Set(["second"]) }) });
		await ingest(three(), ctx.deps);
		expect(total(ctx.rows)).toBe(2);
		expect(ctx.rows.map((row) => row.event).sort()).toEqual(["a", "c"]);
	});

	it("leaves out an event the sink did not take, so its retry is not counted twice", async () => {
		// The SDK sends the whole batch again after a 503. Counted here too, the
		// unsent event would be in the rollup twice and the events table once.
		const ctx = withRollup({
			emit: async () => {
				throw Object.assign(new Error("stream down after one chunk"), { delivered: 1 });
			},
		});
		await ingest(three(), ctx.deps);
		expect(total(ctx.rows)).toBe(1);
		expect(ctx.rows[0]?.event).toBe("a");
	});

	it("sends nothing when nothing was stored", async () => {
		const ctx = withRollup({
			emit: async () => {
				throw Object.assign(new Error("stream down"), { delivered: 0 });
			},
		});
		await ingest(three(), ctx.deps);
		expect(ctx.rows).toEqual([]);
	});

	it("stamps every row with the request's receive time, the clock ingested_at is on", async () => {
		// Reconciliation compares the two tables by arrival hour, so a row's
		// `slice` and its events' `ingested_at` must be the same instant.
		const ctx = withRollup({ emit: async () => {} });
		const at = NOW + 25 * 60_000 + 1_234;
		ctx.deps.clock = { now: () => at };
		await ingest(three(), ctx.deps);
		expect(new Set(ctx.rows.map((row) => row.slice))).toEqual(new Set([at]));
	});
});

describe("error tracking: `$exception` events", () => {
	const exception = (uuid: string, properties: Record<string, unknown>) => ({
		event: "$exception",
		uuid,
		distinct_id: "ada",
		timestamp: "2026-09-17T11:59:00.000Z",
		properties,
	});

	it("each is stored as error tracking made it, a dropped one not at all", async () => {
		const { deps: d, emitted } = deps();
		const seen: Array<{ uuid: string; timestamp: number }> = [];
		d.exceptions = {
			process: async (_project, events) =>
				events.map((one) => {
					seen.push({ uuid: one.uuid, timestamp: one.timestamp });
					return one.properties.drop === true
						? { kind: "dropped" as const }
						: {
								kind: "processed" as const,
								properties: { ...one.properties, $exception_issue_id: "issue-1" },
							};
				}),
		};
		const result = await ingest(
			payload([
				exception("e-1", { $exception_list: [], $set: { plan: "pro" }, $set_once: { a: 1 } }),
				exception("e-2", { $exception_list: [], drop: true }),
				{ event: "$pageview", uuid: "p-1", distinct_id: "ada", properties: {} },
			]),
			d,
		);
		expect(seen).toEqual([
			{ uuid: "e-1", timestamp: Date.parse("2026-09-17T11:59:00.000Z") },
			{ uuid: "e-2", timestamp: Date.parse("2026-09-17T11:59:00.000Z") },
		]);
		expect(emitted.map((event) => event.event_id)).toEqual(["e-1", "p-1"]);
		const stored = JSON.parse((emitted[0] as Event).properties) as Record<string, unknown>;
		expect(stored.$exception_issue_id).toBe("issue-1");
		// PostHog's pipeline takes them off: an exception writes no person.
		expect(stored).not.toHaveProperty("$set");
		expect(stored).not.toHaveProperty("$set_once");
		expect([result.outcomes.get("e-2"), result.outcomes.get("e-1"), result.dropped]).toEqual([
			"dropped_in_ingestion",
			"stored",
			1,
		]);
	});

	it("should processing fail, exceptions are stored as sent", async () => {
		const { deps: d, emitted } = deps();
		d.exceptions = {
			process: async () => {
				throw new Error("issue store down");
			},
		};
		const result = await ingest(
			payload([exception("e-1", { $exception_list: [{ type: "E" }] })]),
			d,
		);
		expect(result.outcomes.get("e-1")).toBe("stored");
		expect(JSON.parse((emitted[0] as Event).properties)).toMatchObject({
			$exception_list: [{ type: "E" }],
		});
	});

	it("tells the project's destinations of each issue made, reopened or spiking, once a batch", async () => {
		const { deps: d } = deps();
		const told = (uuid: string, event: string) => ({
			event,
			uuid,
			distinct_id: "issue-1",
			timestamp: "2026-09-17T11:59:00.000Z",
			properties: { name: "TypeError" },
		});
		const handed: Array<{ distinct_id?: string }> = [];
		d.exceptions = {
			process: async (_project, events) =>
				events.map((one, n) => {
					handed.push(one.distinct_id ? { distinct_id: one.distinct_id } : {});
					return {
						kind: "processed" as const,
						properties: one.properties,
						...(n === 0
							? {
									lifecycle: [
										told("n-1", "$error_tracking_issue_created"),
										told("n-2", "$error_tracking_issue_spiking"),
									],
								}
							: {}),
					};
				}),
		};
		const dispatched: Array<{ project: string; events: string[] }> = [];
		d.issueEvents = {
			dispatch: (project, events) =>
				void dispatched.push({ project, events: events.map((one) => one.event) }),
			hold: () => {},
			letGo: () => {},
		};
		const posthogJs = {
			event: "$exception",
			uuid: "e-2",
			timestamp: "2026-09-17T11:59:00.000Z",
			properties: { distinct_id: "grace", $exception_list: [] },
		};
		await ingest(payload([exception("e-1", { $exception_list: [] }), posthogJs]), d);
		expect(dispatched).toEqual([
			{
				project: "proj_1",
				events: ["$error_tracking_issue_created", "$error_tracking_issue_spiking"],
			},
		]);
		// Whoever saw it, as the SDK names them: at the top, or in its properties as posthog-js does.
		expect(handed).toEqual([{ distinct_id: "ada" }, { distinct_id: "grace" }]);
		dispatched.length = 0;
		await ingest(payload([exception("e-3", { $exception_list: [] })]), d);
		await ingest(
			payload([{ event: "$pageview", uuid: "p-1", distinct_id: "ada", properties: {} }]),
			d,
		);
		expect(dispatched).toEqual([
			{
				project: "proj_1",
				events: ["$error_tracking_issue_created", "$error_tracking_issue_spiking"],
			},
		]);
	});

	it("tells of each only once the sink has answered for its exception: sent where stored, held where not taken, let go where it never can be", async () => {
		const { deps: d } = deps();
		const told = (uuid: string) => ({
			event: "$error_tracking_issue_created",
			uuid,
			distinct_id: `issue-${uuid}`,
			timestamp: "2026-09-17T11:59:00.000Z",
			properties: {},
		});
		const order: string[] = [];
		d.exceptions = {
			process: async (_project, events) =>
				events.map((one) => ({
					kind: "processed" as const,
					properties: one.properties,
					lifecycle: [told(`n-${one.uuid}`)],
				})),
		};
		// The sink takes the first, can never store the third, and stops before the second.
		d.sink = {
			emit: async (events) => {
				order.push("sink");
				const third = events.find((event) => event.event_id === "e-3");
				throw Object.assign(new Error("stream down after one"), {
					delivered: 1,
					too_big: new Set(third ? ["e-3"] : []),
				});
			},
		};
		const sent: string[] = [];
		const held: Array<{ exception: string; events: string[] }> = [];
		const gone: string[] = [];
		d.issueEvents = {
			dispatch: (_project, events) => {
				order.push("dispatch");
				sent.push(...events.map((one) => one.uuid));
			},
			hold: (_project, some) =>
				void held.push(
					...some.map(({ exception, events }) => ({
						exception,
						events: events.map((one) => one.uuid),
					})),
				),
			letGo: (_project, events) => void gone.push(...events.map((one) => one.uuid)),
		};
		const result = await ingest(
			payload([
				exception("e-1", { $exception_list: [] }),
				exception("e-2", { $exception_list: [] }),
				exception("e-3", { $exception_list: [] }),
			]),
			d,
		);
		expect(Object.fromEntries(result.outcomes)).toEqual({
			"e-1": "stored",
			"e-2": "unsent",
			"e-3": "too_big",
		});
		expect(order).toEqual(["sink", "dispatch"]);
		expect(sent).toEqual(["n-e-1"]);
		expect(held).toEqual([{ exception: "e-2", events: ["n-e-2"] }]);
		expect(gone).toEqual(["n-e-3"]);
	});
});

describe("an exception handed back to come again", () => {
	const exception = (uuid: string, properties: Record<string, unknown>) => ({
		event: "$exception",
		uuid,
		properties: { distinct_id: "u", ...properties },
	});

	it("keeps what its link set off for when it returns: held, then sent once it is stored, never let go", async () => {
		const ctx = deps();
		const told = (uuid: string) => ({
			event: "$error_tracking_issue_created",
			uuid,
			distinct_id: `issue-${uuid}`,
			timestamp: "2026-09-17T11:59:00.000Z",
			properties: {},
		});
		// As error tracking answers: what a link set off the first time, and the
		// retry of an exception it holds a notice for with that again.
		const linked = new Set<string>();
		const holding = new Map<string, ReturnType<typeof told>[]>();
		ctx.deps.exceptions = {
			process: async (_project, events) =>
				events.map((one) => {
					const first = !linked.has(one.uuid);
					linked.add(one.uuid);
					const lifecycle = first ? [told(`n-${one.uuid}`)] : (holding.get(one.uuid) ?? []);
					return { kind: "processed" as const, properties: one.properties, lifecycle };
				}),
		};
		const sent: string[] = [];
		const gone: string[] = [];
		ctx.deps.issueEvents = {
			dispatch: (_project, events) => {
				for (const one of events) holding.delete(one.uuid.slice(2));
				sent.push(...events.map((one) => one.uuid));
			},
			hold: (_project, some) => {
				for (const { exception, events } of some) {
					holding.set(exception, events as ReturnType<typeof told>[]);
				}
			},
			letGo: (_project, events) => void gone.push(...events.map((one) => one.uuid)),
		};
		// Its visitor's person not asked for this time, the invocation out of calls.
		const real = ctx.people.process.bind(ctx.people);
		let asked = false;
		ctx.people.process = async (project, distinctId, steps) =>
			asked ? real(project, distinctId, steps) : { results: [], cached: false, later: true };
		const first = await ingest(payload([exception("e-1", { $exception_list: [] })]), ctx.deps);
		expect(first).toMatchObject({ accepted: 0, too_many: 1 });
		expect(first.outcomes.get("e-1")).toBe("too_many");
		// Held under the exception it comes again as, and nothing said or let go yet.
		expect([...holding.keys()]).toEqual(["e-1"]);
		expect(first.again.map((wire) => wire.uuid)).toEqual(["e-1"]);
		expect(sent).toEqual([]);
		expect(gone).toEqual([]);
		// It comes again: stored, and what was held is sent, once.
		asked = true;
		const second = await ingest(payload(first.again), ctx.deps);
		expect(second).toMatchObject({ accepted: 1, too_many: 0 });
		expect(sent).toEqual(["n-e-1"]);
		expect(gone).toEqual([]);
		expect(holding.size).toBe(0);
	});
});

describe("the deduplicator", () => {
	const withUuid = (uuid: string, event: ReturnType<typeof plain>) => ({ ...event, uuid });

	/** Takes what it is told is taken; records each settle's released uuids. */
	function fakeDedupe(taken: Set<string>) {
		const released: string[][] = [];
		const dedupe: Deduplicator = {
			claim: async (_tenant, events) => {
				const copies = new Set<number>();
				for (const [index, wire] of events.entries()) {
					if (taken.has(wire.uuid ?? "")) copies.add(index);
				}
				return {
					copies,
					settle: async (indexes) => {
						released.push([...indexes].map((index) => events[index]?.uuid ?? ""));
						for (const [index, wire] of events.entries()) {
							if (!copies.has(index) && !indexes.has(index)) taken.add(wire.uuid ?? "");
						}
					},
				};
			},
		};
		return { dedupe, released };
	}

	it("drops an event already taken before anything is made of it, telling the client it was taken", async () => {
		const { deps: d, emitted, people } = deps();
		d.dedupe = fakeDedupe(new Set(["first"])).dedupe;
		const dispatched: string[] = [];
		d.destinations = {
			dispatch: (_p, events) => void dispatched.push(...events.map((e) => e.event)),
		};
		const result = await ingest(
			payload([
				withUuid("first", plain("a", "x", { $set: { plan: "pro" } })),
				withUuid("second", plain("b", "x")),
			]),
			d,
		);
		expect(result).toMatchObject({ accepted: 1, duplicates: 1 });
		expect(Object.fromEntries(result.outcomes)).toEqual({
			first: "dropped_in_ingestion",
			second: "stored",
		});
		expect(emitted.map((event) => event.event)).toEqual(["b"]);
		expect(dispatched).toEqual(["b"]);
		// The copy's person update is never applied again.
		expect(people.calls.flatMap((call) => call.steps)).toHaveLength(1);
	});

	it("tells conversions' email match what was stored, never a copy (API.md §5.61)", async () => {
		const { deps: d } = deps();
		d.dedupe = fakeDedupe(new Set(["first"])).dedupe;
		const seen: string[] = [];
		d.matches = {
			see: (project, events) => void seen.push(...events.map((e) => `${project}:${e.event}`)),
		};
		await ingest(
			payload([
				withUuid("first", plain("a", "x", { $set: { email: "a@b.co" } })),
				withUuid("second", plain("b", "x", { $set: { email: "b@b.co" } })),
			]),
			d,
		);
		expect(seen).toEqual(["proj_1:b"]);
	});

	it("tells the email match nothing of a batch the client will send again (API.md §5.61)", async () => {
		const failing = deps();
		failing.deps.sink = {
			emit: async () => {
				throw Object.assign(new Error("stream down after one chunk"), { delivered: 1 });
			},
		};
		const seen: string[] = [];
		failing.deps.matches = { see: (_p, events) => void seen.push(...events.map((e) => e.event)) };
		await ingest(
			payload([
				withUuid("first", plain("a", "x", { $set: { email: "a@b.co" } })),
				withUuid("second", plain("b", "y", { $set: { email: "b@b.co" } })),
			]),
			failing.deps,
		);
		// Sent again, its stored half is told then, once.
		expect(seen).toEqual([]);
	});

	it("says whether a request past what its events may carry of their persons gets further sent again", async () => {
		const big = { blob: "x".repeat(1_000_000 - 11) };
		const uuid = (n: number) => `0199a1b2-0000-7000-8000-${String(n).padStart(12, "0")}`;
		const ten = Array.from({ length: 10 }, (_, n) => withUuid(uuid(n), plain("viewed", "big")));

		// Without a deduplicator the same eight are stamped, and stored, each time.
		const without = deps();
		without.people.seed("big", "person_big", big);
		expect(await ingest(payload(ten), without.deps)).toMatchObject({
			accepted: 8,
			too_many: 2,
			advances: false,
		});

		// With one, the eight stored are copies the next time, and the two past it are stored.
		const kept = deps();
		kept.people.seed("big", "person_big", big);
		kept.deps.dedupe = fakeDedupe(new Set()).dedupe;
		expect(await ingest(payload(ten), kept.deps)).toMatchObject({
			accepted: 8,
			too_many: 2,
			advances: true,
		});
		expect(await ingest(payload(ten), kept.deps)).toMatchObject({
			accepted: 2,
			duplicates: 8,
			too_many: 0,
		});

		// An event stored that came without an id is let go with the rest, so it is stored again.
		const unnamed = deps();
		unnamed.people.seed("big", "person_big", big);
		unnamed.deps.dedupe = fakeDedupe(new Set()).dedupe;
		const [first, ...rest] = ten;
		const { uuid: _dropped, ...noId } = first as (typeof ten)[number];
		expect(await ingest(payload([noId, ...rest]), unnamed.deps)).toMatchObject({
			accepted: 8,
			too_many: 2,
			advances: false,
		});
	});

	it("lets go of what the sink did not take, so its send again is stored", async () => {
		const failing = deps();
		failing.deps.sink = {
			emit: async () => {
				throw Object.assign(new Error("stream down after one chunk"), { delivered: 1 });
			},
		};
		const taken = new Set<string>();
		const fake = fakeDedupe(taken);
		failing.deps.dedupe = fake.dedupe;
		const batch = payload([
			withUuid("first", plain("a", "x")),
			withUuid("second", plain("b", "y")),
		]);
		await ingest(batch, failing.deps);
		expect(fake.released).toEqual([["second"]]);
		failing.deps.sink = { emit: async (events) => void failing.emitted.push(...events) };
		const again = await ingest(batch, failing.deps);
		expect(Object.fromEntries(again.outcomes)).toEqual({
			first: "dropped_in_ingestion",
			second: "stored",
		});
	});

	it("sends on what was stored though some went unsent, where it answered", async () => {
		const failing = deps();
		failing.deps.sink = {
			emit: async () => {
				throw Object.assign(new Error("stream down after one chunk"), { delivered: 1 });
			},
		};
		failing.deps.dedupe = fakeDedupe(new Set()).dedupe;
		const dispatched: string[] = [];
		failing.deps.destinations = {
			dispatch: (_p, events) => void dispatched.push(...events.map((e) => e.event)),
		};
		await ingest(
			payload([withUuid("first", plain("a", "x")), withUuid("second", plain("b", "y"))]),
			failing.deps,
		);
		expect(dispatched).toEqual(["a"]);
	});

	it("leaves unsent an event another request is still storing, so it is asked about again", async () => {
		const { deps: d, emitted } = deps();
		const released: number[][] = [];
		d.dedupe = {
			claim: async () => ({
				copies: new Set(),
				held: new Set([0]),
				settle: async (indexes) => void released.push([...indexes]),
			}),
		};
		const result = await ingest(
			payload([withUuid("first", plain("a", "x")), withUuid("second", plain("b", "y"))]),
			d,
		);
		expect(result).toMatchObject({ accepted: 1, unsent: 1, duplicates: 0 });
		expect(Object.fromEntries(result.outcomes)).toEqual({ first: "unsent", second: "stored" });
		expect(emitted.map((event) => event.event)).toEqual(["b"]);
		// Not this request's claim, so never let go by it.
		expect(released).toEqual([[]]);
	});

	it("takes every event as new where it fails, holding the batch back as before", async () => {
		const failing = deps();
		failing.deps.sink = {
			emit: async () => {
				throw Object.assign(new Error("stream down after one chunk"), { delivered: 1 });
			},
		};
		failing.deps.dedupe = {
			claim: async () => {
				throw new Error("overloaded");
			},
		};
		const dispatched: string[] = [];
		failing.deps.destinations = {
			dispatch: (_p, events) => void dispatched.push(...events.map((e) => e.event)),
		};
		const result = await ingest(
			payload([withUuid("first", plain("a", "x")), withUuid("second", plain("b", "y"))]),
			failing.deps,
		);
		expect(result).toMatchObject({ accepted: 1, unsent: 1, duplicates: 0 });
		expect(dispatched).toEqual([]);
	});
});

describe("erased people's events", () => {
	const withUuid = (uuid: string, event: ReturnType<typeof plain>) => ({ ...event, uuid });

	/** Erased at these times, by distinct id; records what it was asked. */
	function erasedAt(erased: Record<string, number>) {
		const asked: string[][] = [];
		const port: ErasedIds = {
			erasedAt: async (_tenant, ids) => {
				asked.push([...ids]);
				return new Map(ids.flatMap((id) => (id in erased ? [[id, erased[id] as number]] : [])));
			},
		};
		return { port, asked };
	}

	it("drops an event captured before its person's erasure, by any id it names", async () => {
		const { deps: d, emitted, people } = deps();
		d.erased = erasedAt({ gone: NOW, anon: NOW + 1, old: NOW - 1 }).port;
		const result = await ingest(
			payload([
				withUuid("own", plain("a", "gone", { $set: { email: "x@example.com" } })),
				withUuid("identify", plain("$identify", "user", { $anon_distinct_id: "anon" })),
				withUuid("alias", plain("$create_alias", "user", { alias: "gone" })),
				withUuid("after", plain("b", "old")),
				withUuid("other", plain("c", "kept")),
			]),
			d,
		);
		expect(Object.fromEntries(result.outcomes)).toEqual({
			own: "dropped_in_ingestion",
			identify: "dropped_in_ingestion",
			alias: "dropped_in_ingestion",
			after: "stored",
			other: "stored",
		});
		expect(result).toMatchObject({ accepted: 2, dropped: 3 });
		expect(emitted.map((event) => event.event)).toEqual(["b", "c"]);
		// Nothing of the erased made again.
		expect(people.calls.map((call) => call.distinctId).sort()).toEqual(["kept", "old"]);
	});

	it("asks once a batch, each id once", async () => {
		const { deps: d } = deps();
		const fake = erasedAt({});
		d.erased = fake.port;
		await ingest(payload([plain("a", "x"), plain("b", "x"), plain("c", "y")]), d);
		expect(fake.asked).toEqual([["x", "y"]]);
	});

	it("throws where it can't tell, rather than store an erased person's events", async () => {
		const { deps: d, emitted } = deps();
		d.erased = {
			erasedAt: async () => {
				throw new Error("erasure queue down");
			},
		};
		await expect(ingest(payload([plain("a", "x")]), d)).rejects.toThrow("erasure queue down");
		expect(emitted).toEqual([]);
	});
});

describe("a project sampling its visitors past its budget", () => {
	const sampled = { project_id: "proj_1", enabled: true, quota: null, sample: 4 };
	const ids = Array.from({ length: 40 }, (_, i) => `v${i}`);
	const kept = ids.filter((id) => keepsVisitor("proj_1", id, 4));

	it("reads an event named by no text as any other of its visitor's, and throws nothing", async () => {
		const { deps: d, emitted } = deps({ tenant: sampled });
		const [visitor] = kept as [string];
		const named = (event: unknown) => ({ ...plain("x", visitor), event: event as string });
		const result = await ingest(payload([named({ toString: 1 }), named(["$exception"])]), d);
		expect(result.accepted).toBe(2);
		expect(emitted.map((event) => event.event)).toEqual(["$unknown", "$unknown"]);
	});

	it("keeps one visitor in n whole, each event weighted n, and tells the client all were taken", async () => {
		const { deps: d, emitted, people, usage } = deps({ tenant: sampled });
		const result = await ingest(payload(ids.flatMap((id) => [plain("a", id), plain("b", id)])), d);
		expect(kept.length).toBeGreaterThan(0);
		expect(kept.length).toBeLessThan(ids.length);
		expect(new Set(emitted.map((event) => event.distinct_id))).toEqual(new Set(kept));
		expect(emitted).toHaveLength(kept.length * 2);
		expect(emitted.every((event) => event.sample_interval === 4)).toBe(true);
		expect(result).toMatchObject({
			accepted: kept.length * 2,
			dropped: (ids.length - kept.length) * 2,
		});
		// Taken all the same: the day's quota holds what was dropped too.
		expect(usage).toEqual([
			expect.objectContaining({
				events: kept.length * 2,
				sampled_out: (ids.length - kept.length) * 2,
			}),
		]);
		// Nothing made of the visitors left out: no person looked up.
		expect(new Set(people.calls.map((call) => call.distinctId))).toEqual(new Set(kept));
	});

	it("never samples an exception: kept from anyone, weighted 1", async () => {
		const out = ids.find((id) => !keepsVisitor("proj_1", id, 4)) as string;
		const { deps: d, emitted } = deps({ tenant: sampled });
		await ingest(
			payload([
				plain("$exception", out, { $exception_list: [{ type: "Error", value: "boom" }] }),
				plain("a", out),
			]),
			d,
		);
		expect(emitted.map((event) => [event.event, event.sample_interval])).toEqual([
			["$exception", null],
		]);
	});

	it("keeps and weighs nothing differently for a project that keeps every visitor", async () => {
		const { deps: d, emitted } = deps({ tenant: { ...sampled, sample: 1 } });
		await ingest(payload(ids.map((id) => plain("a", id))), d);
		expect(emitted).toHaveLength(ids.length);
		expect(emitted.every((event) => event.sample_interval === null)).toBe(true);
	});
});

describe("the browser, system and device Plovent's browser client leaves to the deployment", () => {
	const CHROME_MAC =
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

	it("are named from its user agent and hints before anything reads the event, and the hints never kept", async () => {
		const ctx = deps();
		await ingest(
			payload([
				pageview("a", {
					$raw_user_agent: CHROME_MAC,
					$browser_hints: { vendor: "Google Inc." },
					$screen_width: 1440,
					$screen_height: 900,
				}),
			]),
			ctx.deps,
		);
		const [stored] = ctx.emitted;
		expect(stored).toMatchObject({ browser: "Chrome", os: "Mac OS X", device_type: "Desktop" });
		const properties = JSON.parse(stored?.properties ?? "{}") as Record<string, unknown>;
		expect(properties).toMatchObject({ $browser_version: 120, $os_version: "10.15.7" });
		expect(properties).not.toHaveProperty("$browser_hints");
		// Copied onto the person, as PostHog copies a page's browser.
		const ops = ctx.people.calls[0]?.steps[0]?.ops;
		expect(ops?.set).toMatchObject({ $browser: "Chrome", $os: "Mac OS X" });
		expect(ops?.set_once).toMatchObject({ $initial_browser: "Chrome", $initial_os: "Mac OS X" });
	});

	it("keeps what an event names of itself, as posthog-js's do", async () => {
		const ctx = deps();
		await ingest(
			payload([pageview("a", { $raw_user_agent: CHROME_MAC, $browser: "Safari", $os: "iOS" })]),
			ctx.deps,
		);
		expect(ctx.emitted[0]).toMatchObject({ browser: "Safari", os: "iOS" });
	});
});

describe("an event whose name holds a NUL", () => {
	it("is stored, counted, claimed and handed on under the name with U+FFFD in its place, so it can be asked for by it", async () => {
		const ctx = deps();
		const claimed: unknown[] = [];
		const rolled: RollupRow[] = [];
		const tallied: string[] = [];
		const dispatched: string[] = [];
		ctx.deps.dedupe = {
			claim: async (_tenant, events) => {
				claimed.push(...events.map((event) => event.event));
				return { copies: new Set<number>(), settle: async () => {} };
			},
		};
		ctx.deps.rollup = { emit: async (rows) => void rolled.push(...rows) };
		ctx.deps.tallies = { count: (_project, events) => tallied.push(...events.map((e) => e.event)) };
		ctx.deps.destinations = {
			dispatch: (_project, events) => dispatched.push(...events.map((e) => e.event)),
		};
		const sent = [plain("sign\0up", "u"), plain("signup", "u"), plain("\0", "u")];
		const result = await ingest(payload(sent), ctx.deps);
		expect(result).toMatchObject({ accepted: 3, dropped: 0 });
		const names = ["sign\uFFFDup", "signup", "\uFFFD"];
		expect(ctx.emitted.map((event) => event.event)).toEqual(names);
		expect(claimed).toEqual(names);
		expect(tallied).toEqual(names);
		expect(dispatched).toEqual(names);
		expect(rolled.map((row) => row.event).sort()).toEqual([...names].sort());
		// No name anywhere it went holds one; what was sent is not changed.
		expect([...claimed, ...tallied, ...dispatched].join("")).not.toContain("\0");
		expect(sent[0]?.event).toBe("sign\0up");
	});

	it("is the one event it would be without it: an identity event's name with one is no identity event", async () => {
		const ctx = deps();
		await ingest(payload([plain("$identify\0", "u", { $anon_distinct_id: "anon" })]), ctx.deps);
		expect(ctx.emitted.map((event) => event.event)).toEqual(["$identify\uFFFD"]);
		expect(ctx.people.calls.flatMap((call) => call.steps.map((step) => step.merge))).toEqual([
			null,
		]);
	});
});

describe("an invocation that counts its subrequests", () => {
	/** What it has left, as `@plovent/person`'s `Allowance` keeps it. */
	const allowance = (left: number) => ({
		left,
		take(n: number) {
			if (n > this.left) return false;
			this.left -= n;
			return true;
		},
		spend(n: number) {
			this.left = Math.max(0, this.left - n);
		},
	});
	const uuid = (n: number) => `0199a1b2-0000-7000-8000-${String(n).padStart(12, "0")}`;

	it("takes the deduplicator's calls before it claims, and leaves a request it cannot claim whole", async () => {
		const ctx = deps();
		const claimed: number[] = [];
		ctx.deps.dedupe = {
			// Two an object it asks, here one a visitor: the claim and its settling.
			cost: (_tenant, events) => 2 * new Set(events.map((e) => e.properties?.distinct_id)).size,
			claim: async (_tenant, events) => {
				claimed.push(events.length);
				return { copies: new Set<number>(), settle: async () => {} };
			},
		};
		const sent = [0, 1, 2].map((n) => ({ ...plain("viewed", `v${n}`), uuid: uuid(n) }));
		// Six calls to claim three visitors, and ten kept: with sixteen left, taken and stored.
		const calls = { allowance: allowance(16), keep: 10 };
		ctx.deps.calls = calls;
		expect(await ingest(payload(sent), ctx.deps)).toMatchObject({ accepted: 3, too_many: 0 });
		expect(claimed).toEqual([3]);
		expect(calls.allowance.left).toBe(10);
		// A call short: nothing claimed, nothing asked of a person, nothing stored, all handed back.
		const short = { allowance: allowance(15), keep: 10 };
		ctx.deps.calls = short;
		const again = [3, 4, 5].map((n) => ({ ...plain("viewed", `w${n}`), uuid: uuid(n) }));
		const touched = ctx.people.touches;
		const left = await ingest(payload(again), ctx.deps);
		expect(left).toMatchObject({ accepted: 0, too_many: 3, unsent: 0, dropped: 0 });
		expect(left.again).toEqual(again);
		expect([3, 4, 5].map((n) => left.outcomes.get(uuid(n)))).toEqual([
			"too_many",
			"too_many",
			"too_many",
		]);
		expect(claimed).toEqual([3]);
		expect(ctx.people.touches).toBe(touched);
		expect(ctx.emitted).toHaveLength(3);
		expect(short.allowance.left).toBe(15);
		expect(ctx.usage).toHaveLength(1);
	});

	it("stores no event whose person it had no calls left to ask, and stores the rest", async () => {
		const ctx = deps();
		// The layer's answer for a visitor it could not ask: no results, to come again.
		const real = ctx.people.process.bind(ctx.people);
		ctx.people.process = async (project, distinctId, steps) =>
			distinctId === "unasked"
				? { results: [], cached: false, later: true }
				: real(project, distinctId, steps);
		const lookup = ctx.people.lookup.bind(ctx.people);
		ctx.people.lookup = async (project, distinctId) =>
			distinctId === "unread"
				? { person_id: "", properties: {}, created_at: 0, later: true }
				: lookup(project, distinctId);
		const sent = [
			{ ...plain("viewed", "asked"), uuid: uuid(0) },
			{ ...plain("viewed", "unasked"), uuid: uuid(1) },
			{ ...plain("clicked", "unasked"), uuid: uuid(2) },
			{ ...plain("viewed", "unread", { $process_person_profile: false }), uuid: uuid(3) },
			{ ...plain("viewed", "anon", { $process_person_profile: false }), uuid: uuid(4) },
		];
		const result = await ingest(payload(sent), ctx.deps);
		expect(result).toMatchObject({ accepted: 2, too_many: 3 });
		expect(ctx.emitted.map((event) => event.distinct_id)).toEqual(["asked", "anon"]);
		// In their order, as they came: sent again, they are asked for again.
		expect(result.again).toEqual([sent[1], sent[2], sent[3]]);
		// Never stored as no one's: the one not looked up has no person id to be stored under.
		expect(ctx.emitted.some((event) => event.person_id === "")).toBe(false);
		// Nor counted as answered from cache, or as a visitor going without a person: only
		// the one that was looked up is.
		expect(result).toMatchObject({ cache_hits: 0, personless: 1 });
	});

	it("takes a call for each group it writes, and leaves the event of one it has none for", async () => {
		const ctx = deps();
		const written: string[] = [];
		ctx.deps.groups = {
			identify: async (_project, _type, key) => void written.push(key),
		} as IngestDeps["groups"];
		const group = (key: string, n: number) => ({
			event: "$groupidentify",
			uuid: uuid(n),
			properties: {
				distinct_id: "u",
				$group_type: "company",
				$group_key: key,
				$group_set: { plan: "pro" },
			},
		});
		ctx.deps.calls = { allowance: allowance(11), keep: 10 };
		const sent = [group("acme", 0), group("globex", 1), { ...plain("viewed", "u"), uuid: uuid(2) }];
		const result = await ingest(payload(sent), ctx.deps);
		expect(written).toEqual(["acme"]);
		expect(result).toMatchObject({ accepted: 2, too_many: 1 });
		expect(result.again).toEqual([sent[1]]);
		expect(ctx.emitted.map((event) => event.event)).toEqual(["$groupidentify", "viewed"]);
	});
});

describe("a visitor's answer about advertising (`ad_consent`, API.md §5.46, §5.63)", () => {
	const identified = { $process_person_profile: true };

	it("is kept on their person as their last answer, which a server's conversion for them then carries", async () => {
		const { deps: d, people, emitted } = deps();
		await ingest(
			payload([
				plain("viewed", "customer-1", { ...identified, ad_consent: true }),
				plain("viewed", "customer-1", { ...identified, ad_consent: "denied" }),
			]),
			d,
		);
		expect((await people.lookup("proj_1", "customer-1"))?.properties.$ad_consent).toBe(false);
		// The event's own word is stored as it was said.
		expect(emitted.map((event) => JSON.parse(event.properties).ad_consent)).toEqual([
			true,
			"denied",
		]);
		emitted.length = 0;
		await ingest(
			payload([
				plain("purchase", "customer-1", {
					$lib: "plovent-conversions",
					$conversion_event_id: "order-1",
					$process_person_profile: false,
				}),
			]),
			{ ...d, serverConversions: true },
		);
		expect(JSON.parse(emitted[0]?.person_properties ?? "{}").$ad_consent).toBe(false);
	});

	it("is not kept from what is no answer, for a visitor with no person, or from a server's conversion, which speaks for itself alone", async () => {
		const { deps: d, people } = deps();
		people.seed("customer-1", "person_known", { $ad_consent: true });
		await ingest(
			payload([
				plain("viewed", "customer-1", { ...identified, ad_consent: "maybe" }),
				plain("viewed", "customer-1", { ...identified }),
				plain("viewed", "anonymous-1", { $process_person_profile: false, ad_consent: false }),
			]),
			d,
		);
		expect((await people.lookup("proj_1", "customer-1"))?.properties.$ad_consent).toBe(true);
		expect(await people.lookup("proj_1", "anonymous-1")).toBeNull();
		await ingest(
			payload([
				plain("purchase", "customer-1", {
					$lib: "plovent-conversions",
					$conversion_event_id: "order-2",
					$process_person_profile: false,
					ad_consent: false,
				}),
			]),
			{ ...d, serverConversions: true },
		);
		expect((await people.lookup("proj_1", "customer-1"))?.properties.$ad_consent).toBe(true);
		// What the event sets of it itself stands.
		expect(
			withAdAnswer(plain("viewed", "a", { ad_consent: true, $set: { $ad_consent: false } }))
				.properties,
		).toMatchObject({ $set: { $ad_consent: false } });
	});
});

describe("a link click's marks (API.md §5.71)", () => {
	const click = (distinctId: string) =>
		plain("$link_click", distinctId, {
			$lib: "plovent-links",
			$link_id: "0192f3a0-0000-7000-8000-000000000001",
			$link_key: "spring",
			$link_host: "go.example.com",
			$link_url: "https://www.example.com/pricing",
			$referring_domain: "news.example.org",
			$process_person_profile: false,
			$cookieless_unlinked: true,
		});

	it("are stripped from any caller's events but the redirect's: a click sent with the public token names no link", async () => {
		const { deps: d, emitted } = deps();
		await ingest(
			payload([click("visitor-1"), plain("$pageview", "visitor-1", { $lib: "web" })]),
			d,
		);
		const [forged, page] = emitted;
		const said = JSON.parse(forged?.properties ?? "{}");
		expect(forged?.event).toBe("$link_click");
		expect(forged?.lib).toBeNull();
		expect(Object.keys(said).filter((key) => key.startsWith("$link_"))).toEqual([]);
		// What is no mark stays, and another library's `$lib` is its own.
		expect(forged?.referring_domain).toBe("news.example.org");
		expect(page?.lib).toBe("web");
		// The conversions endpoint is not the redirect: its events keep none either.
		emitted.length = 0;
		await ingest(payload([click("visitor-1")]), { ...d, serverConversions: true });
		expect(JSON.parse(emitted[0]?.properties ?? "{}")).not.toHaveProperty("$link_key");
	});

	it("are kept on the redirect's own, an event of no one: no person made, read or named", async () => {
		const { deps: d, people, emitted } = deps();
		const id = `cookieless_unlinked_${crypto.randomUUID()}`;
		await ingest(payload([click(id)]), {
			...d,
			serverLinks: true,
			geo: { country: "FR", region: null, city: null },
		});
		const [stored] = emitted;
		expect(stored).toMatchObject({
			event: "$link_click",
			lib: "plovent-links",
			distinct_id: id,
			person_id: NO_PERSON_ID,
			country: "FR",
			referring_domain: "news.example.org",
		});
		expect(JSON.parse(stored?.properties ?? "{}")).toMatchObject({
			$link_id: "0192f3a0-0000-7000-8000-000000000001",
			$link_key: "spring",
			$link_host: "go.example.com",
			$link_url: "https://www.example.com/pricing",
		});
		expect(stored?.session_id || null).toBeNull();
		expect(people.calls).toEqual([]);
		expect(await people.lookup("proj_1", id)).toBeNull();
	});
});

describe("the conversions endpoint's marks (API.md §5.61, §5.63)", () => {
	const marked = (distinctId: string) =>
		plain("purchase", distinctId, {
			$lib: "plovent-conversions",
			$conversion_event_id: "order-1",
			$conversion_matched_by: "distinct_id",
			$conversion_email_sha256: "a".repeat(64),
			$process_person_profile: false,
			revenue: 99,
		});

	it("are stripped from any caller's events but the endpoint's, a page's capture among them", async () => {
		const { deps: d, emitted } = deps();
		await ingest(
			payload([marked("visitor-1"), plain("$pageview", "visitor-1", { $lib: "web" })]),
			d,
		);
		const [forged, page] = emitted;
		const said = JSON.parse(forged?.properties ?? "{}");
		expect(forged?.lib).toBeNull();
		expect(Object.keys(said).filter((key) => key.startsWith("$conversion_"))).toEqual([]);
		expect(said.revenue).toBe(99);
		// Another library's `$lib` is its own.
		expect(page?.lib).toBe("web");
	});

	it("are kept on the endpoint's own, which only read their person: its snapshot, nothing made", async () => {
		const { deps: d, people, emitted } = deps();
		people.seed("customer-1", "person_known", { email: "ada@example.com", $initial_gclid: "g1" });
		await ingest(payload([marked("customer-1"), marked("nobody")]), {
			...d,
			serverConversions: true,
		});
		const [known, unknown] = emitted;
		expect(known?.lib).toBe("plovent-conversions");
		expect(JSON.parse(known?.properties ?? "{}")).toMatchObject({
			$conversion_event_id: "order-1",
			$conversion_email_sha256: "a".repeat(64),
		});
		expect(known).toMatchObject({
			person_id: "person_known",
			person_properties: JSON.stringify({ email: "ada@example.com", $initial_gclid: "g1" }),
		});
		// One whose distinct id has no person stays no one's: no person is made or changed.
		expect(unknown).toMatchObject({
			person_id: await personIdFor("proj_1", "nobody"),
			person_properties: "{}",
		});
		expect(people.calls).toEqual([]);
		expect(await people.lookup("proj_1", "nobody")).toBeNull();
	});
});
