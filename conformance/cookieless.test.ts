/**
 * PostHog's cookieless mode as posthog-js sends it, replayed through
 * Plovent (API.md §5.46): posthog-js 1.435.6 in headless Chrome
 * (`adapters/chrome/posthog-cookieless.js`), in both of its cookieless
 * modes, every request it sent kept with its bytes as sent.
 *
 * Five visitors: `always` (`cookieless_mode: 'always'`, two pages, a flag
 * read, an event of the site's own); `signs_in` (the same, identified on
 * their first page by `identify`, anonymous again on their second);
 * `refuses` (`'on_reject'`: refused on their first page, counted cookieless
 * there and on the next, then accepted, and a third page with the identity
 * posthog-js then keeps in its cookie); `accepts` (`'on_reject'`, accepted on
 * their first page before anything was sent cookieless); `undecided`
 * (`'on_reject'` with `opt_out_capturing_by_default`, which posthog-js reads
 * as a refusal until an answer: counted cookieless on two pages without
 * answering, then accepted).
 *
 * Each request goes through Plovent's router as sent, at the time it was
 * sent, to a deployment with `COOKIELESS` (stateful, the default) and flags,
 * each visitor from an address of their own (one of them IPv6), placed
 * where no one is asked: the project's `consent_before_answer` is the
 * default, `hash`, which keeps every event PostHog's cookieless mode keeps.
 * Each is replayed twice: on a day whose salt was made before hash schemes
 * were kept, which hashes PostHog's exact inputs with the day's salt as
 * PostHog does, so the ids are PostHog's own; and on a day of the current
 * scheme, which reads the address and user agent its own way and keys the
 * hash with the project's salt (API.md §5.46), so the ids differ from
 * PostHog's and hold through a visitor's day all the same. Then once more
 * for a project that counts by country (`consent_before_answer:
 * "by_country"`, Plovent's own), from France and from Germany, where capture
 * and `/flags` must read the visitor alike.
 *
 * What PostHog does with the same requests, from its ingestion's cookieless
 * step (`cookieless-manager.ts` at d89edf9, as `@plovent/cookieless`'s
 * `step.ts` ports it), its flags service's (`cookieless.rs` at e9f815a9, as
 * `flags.ts` ports it) and posthog-js's own (`posthog-core.ts`,
 * `consent.ts`):
 *
 * - An event with `$cookieless_mode` under the sentinel `$posthog_cookieless`
 *   is stored under the hash of the project, the request's address, its
 *   `$host`'s root domain, its `$raw_user_agent`, and `n`, the visitor's
 *   identifies that day, keyed with the day's salt: one id a visitor a day,
 *   never the sentinel. Its `$device_id`, null as sent, is the base hash's
 *   (`cookielessd_`), the same before and after an identify; its
 *   `$session_id`, none as sent, a UUIDv7 the server keeps a visitor and `n`,
 *   until 30 minutes pass without an event. It keeps neither `$ip` nor
 *   `$raw_user_agent`.
 * - An `$identify` sent cookieless has its `$anon_distinct_id`, the sentinel,
 *   replaced by the hash, so the visitor's id joins the person identified;
 *   events under the identified id keep it; and the visitor anonymous again
 *   is someone new, `n` one higher. `n` counts the identifies that happened
 *   before an event, by the device's clock, where PostHog counts those that
 *   arrived before it: posthog-js sends `$identify` at once and the rest in
 *   batches, so an event the page captured before the identify and sent
 *   after it is the new visitor's in PostHog, and here the visitor's who
 *   captured it, under the id `/flags` evaluated it for.
 * - `/flags` asked for the sentinel evaluates the hash its events are under,
 *   from the request's address, `Origin`, `User-Agent` and the body's
 *   `timezone` and `sent_at`.
 * - `on_reject` sends no event before an answer, but asks `/flags` under a
 *   uuid it keeps in memory alone, which a yes then keeps; a refusal, or
 *   `opt_out_capturing_by_default` before an answer, sends cookieless; a yes
 *   after that resets posthog-js to a new uuid in its cookie, with its own
 *   device and session, and sends nothing that links it to the cookieless
 *   id: no `$identify`, alias or merge. PostHog makes no link, and neither
 *   does Plovent.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import {
	baseHashToDeviceId,
	CURRENT_SCHEME,
	DEFAULT_COOKIELESS_POLICY,
	doHash,
	extractRootDomain,
	type HashScheme,
	hashToDistinctId,
	inputsForHash,
	MemoryCookielessStore,
	POSTHOG_SCHEME,
	saltForHash,
	toYYYYMMDDInTimezoneSafe,
	truncatedAddress,
} from "../packages/cookieless/src/portable.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import type { Definitions, FlagsPort, StoredFlag } from "../packages/flags/src/portable.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import { EVENTS_VIEW, type Event } from "../packages/schema/src/index.ts";

type Visitor = "always" | "signs_in" | "refuses" | "accepts" | "undecided";

interface Recorded {
	sdk: { name: string; version: string };
	token: string;
	/** Each visitor's posthog-js configuration, beside `api_host`. */
	configs: Record<Visitor, Record<string, unknown>>;
	did: Record<Visitor, Array<{ step: string; path?: string; arg?: unknown; result?: unknown }>>;
	requests: Array<{
		at: number;
		visitor: Visitor;
		/** The address the recorder saw: this machine's own, for every visitor. */
		ip: string;
		method: string;
		path: string;
		query: string;
		headers: Record<string, string>;
		body: string;
	}>;
}

type RecordedRequest = Recorded["requests"][number];

/** An event as posthog-js sent it. */
interface Sent {
	uuid: string;
	event: string;
	timestamp: string;
	properties: Record<string, unknown>;
}

/** A `/flags` request's body as posthog-js sent it. */
interface FlagsBody {
	distinct_id: string;
	$anon_distinct_id?: string;
	$device_id?: string;
	timezone?: string;
	person_properties: Record<string, unknown>;
}

const SENTINEL = "$posthog_cookieless";
const PROJECT = "p1";
const CAPTURE = new Set(["/e/", "/i/v0/e/"]);
const FLAGS = new Set(["/flags/", "/flags"]);
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Where Cloudflare would see each visitor (`cf-connecting-ip`): five people,
 * five addresses, from the ranges kept for documentation. The recorder saw
 * its own machine for all five.
 */
const ADDRESS: Record<Visitor, string> = {
	always: "203.0.113.10",
	signs_in: "198.51.100.20",
	refuses: "2001:db8:30:1::7",
	accepts: "192.0.2.40",
	undecided: "203.0.113.50",
};

/** The region and city Cloudflare places every visitor in, beside their country. */
const PLACE = { region: "Oregon", city: "Portland" };

/** The day's salt, fixed so a failure reads the same each run. */
const SALT = Uint8Array.from({ length: 16 }, (_, i) => (i * 37 + 11) % 256);

/** The posthog-js the adapters install: its cookieless modes are recorded again when it moves. */
const VERSION = (
	JSON.parse(readFileSync(join(import.meta.dirname, "adapters", "package.json"), "utf8")) as {
		dependencies: Record<string, string>;
	}
).dependencies["posthog-js"];

const recorded = JSON.parse(
	readFileSync(join(import.meta.dirname, "cookieless", `posthog-js@${VERSION}.json`), "utf8"),
) as Recorded;

/** A body's bytes: posthog-js gzips capture and `/flags` alike, saying so nowhere but the bytes. */
function bytesOf(request: RecordedRequest): Buffer {
	const body = Buffer.from(request.body, "base64");
	return body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body;
}

function eventsOf(request: RecordedRequest): Sent[] {
	if (!CAPTURE.has(request.path)) return [];
	const parsed = JSON.parse(bytesOf(request).toString("utf8")) as Sent[] | { batch: Sent[] };
	return Array.isArray(parsed) ? parsed : parsed.batch;
}

const flagsBodyOf = (request: RecordedRequest) =>
	JSON.parse(bytesOf(request).toString("utf8")) as FlagsBody;

const requestsOf = (visitor: Visitor) => recorded.requests.filter((r) => r.visitor === visitor);
const sentBy = (visitor: Visitor) => requestsOf(visitor).flatMap(eventsOf);
const flagsAskedBy = (visitor: Visitor) => requestsOf(visitor).filter((r) => FLAGS.has(r.path));

/** One user agent for all: one Chrome. */
const AGENT = recorded.requests[0]?.headers["user-agent"] as string;
/** The site, as `$host` names it and `Origin` names it to `/flags`. */
const HOST = sentBy("always")[0]?.properties.$host as string;

/** The flags the deployment has: one released to everyone, and one for those whose plan is `pro`. */
const FLAG_SET: StoredFlag[] = [
	{
		id: 1,
		key: "checkout",
		name: "",
		active: true,
		deleted: false,
		version: 1,
		evaluation_runtime: "all",
		evaluation_contexts: [],
		created_at: 0,
		updated_at: 0,
		created_by: "admin",
		filters: {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				{
					id: "00000000-0000-4000-8000-000000000001",
					rule_type: "targeted_release",
					targeting: { properties: [] },
					value: true,
				},
			],
		},
	},
	{
		id: 2,
		key: "pro",
		name: "",
		active: true,
		deleted: false,
		version: 1,
		evaluation_runtime: "all",
		evaluation_contexts: [],
		created_at: 0,
		updated_at: 0,
		created_by: "admin",
		filters: {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				{
					id: "00000000-0000-4000-8000-000000000002",
					rule_type: "targeted_release",
					// A person's: answered only by reading the person evaluated, whose id `person` keeps.
					targeting: {
						properties: [{ type: "person", key: "plan", operator: "exact", value: "pro" }],
					},
					value: true,
				},
			],
		},
	},
] as unknown as StoredFlag[];

interface Answer {
	request: RecordedRequest;
	status: number;
	body: string;
	/** The ids `/flags` read a person for, evaluating this request. */
	evaluated: string[];
}

/**
 * Every request through a deployment whose days' salts were made under
 * `scheme`, from visitors in `country` (where no one is asked unless said),
 * the project counting before an answer as `beforeAnswer` says (`hash`, the
 * default, unless said).
 */
async function replay(
	scheme: HashScheme,
	country = "US",
	beforeAnswer: "hash" | "by_country" = "hash",
) {
	const store = new MemoryCookielessStore();
	for (const request of recorded.requests) {
		const day = toYYYYMMDDInTimezoneSafe(request.at, undefined, "UTC");
		store.salts.set(day, { salt: SALT, scheme });
	}
	const sink = new MemorySink();
	const people = new PersonLayer({ objects: new MemoryPersonObjects().get });
	let now = 0;
	const deps: IngestDeps = {
		tenants: {
			byToken: async (token) =>
				token === recorded.token ? { project_id: PROJECT, enabled: true, quota: null } : null,
		},
		people,
		sink,
		meter: new NoopMeter(),
		clock: { now: () => now },
		// Where Cloudflare places them; with `hash`, the default, an event is kept the same anywhere.
		geo: { country, region: PLACE.region, city: PLACE.city },
	};
	const evaluated: string[] = [];
	const port: FlagsPort = {
		definitions: async (at): Promise<Definitions> => ({
			flags: FLAG_SET,
			cohorts: [],
			tallies: [],
			tallyZone: "UTC",
			surveys: [],
			surveysOptIn: false,
			groupTypes: {},
			revision: 1,
			read_at: at,
			...(beforeAnswer === "by_country" ? { consentBeforeAnswer: "by_country" as const } : {}),
		}),
		person: async (distinctId) => {
			evaluated.push(distinctId);
			return null;
		},
		timezone: "UTC",
		geoip: { $geoip_country_code: country },
	};
	const cookieless = {
		store,
		mode: async () => 2 as const,
		timezone: () => "UTC",
		policy: async () => ({ ...DEFAULT_COOKIELESS_POLICY, beforeAnswer }),
	};
	const answers: Answer[] = [];
	// `/flags` reads the clock itself: each request at the time it was sent.
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		for (const request of recorded.requests) {
			now = request.at;
			vi.setSystemTime(request.at);
			const body = Buffer.from(request.body, "base64");
			const before = evaluated.length;
			const response = await handleRequest(
				new Request(`https://ingest.example.test/posthog${request.path}${request.query}`, {
					method: request.method,
					headers: {
						...request.headers,
						"cf-connecting-ip": ADDRESS[request.visitor],
						"cf-ipcountry": country,
					},
					body: request.method === "GET" || body.length === 0 ? undefined : body,
				}),
				{ deps, cookieless, flags: () => port },
			);
			answers.push({
				request,
				status: response.status,
				body: await response.text(),
				evaluated: evaluated.slice(before),
			});
		}
	} finally {
		vi.useRealTimers();
	}
	return { answers, stored: sink.events, people };
}

afterEach(() => {
	vi.useRealTimers();
});

describe(`${recorded.sdk.name}@${recorded.sdk.version}'s cookieless modes, as recorded in Chrome`, () => {
	it("sent cookieless as its own code says it does", () => {
		// `always`: every event under the sentinel, with `$cookieless_mode`, no device, no session.
		for (const visitor of ["always", "signs_in"] as const) {
			for (const sent of sentBy(visitor)) {
				expect(sent.properties.$cookieless_mode).toBe(true);
				expect(sent.properties.$device_id).toBeNull();
				expect(sent.properties.$session_id).toBeUndefined();
				expect(sent.properties.$window_id).toBeUndefined();
				expect(sent.properties.$raw_user_agent).toBe(AGENT);
			}
		}
		// `on_reject`, before an answer: no event, and `/flags` under a uuid kept in memory.
		for (const visitor of ["refuses", "accepts"] as const) {
			const requests = requestsOf(visitor);
			const firstEvent = requests.findIndex((r) => CAPTURE.has(r.path));
			const firstFlags = requests.findIndex((r) => FLAGS.has(r.path));
			expect(firstFlags).toBeLessThan(firstEvent);
			const asked = flagsBodyOf(requests[firstFlags] as RecordedRequest);
			expect(asked.distinct_id).toMatch(UUID_V7);
			expect(asked.$device_id).toBe(asked.distinct_id);
		}
		// `opt_out_capturing_by_default`, before an answer: cookieless from the first page, flags too.
		const undecided = requestsOf("undecided").find((r) => CAPTURE.has(r.path));
		expect(eventsOf(undecided as RecordedRequest)[0]).toMatchObject({
			event: "$pageview",
			properties: { $cookieless_mode: true, distinct_id: SENTINEL },
		});
		expect(flagsBodyOf(flagsAskedBy("undecided")[0] as RecordedRequest).distinct_id).toBe(SENTINEL);
		// Cookieless, then a yes: the cookie's identity, and none of `$cookieless_mode`.
		for (const visitor of ["refuses", "undecided"] as const) {
			const sent = sentBy(visitor);
			const yes = sent.findIndex((event) => event.event === "$opt_in");
			expect(yes).toBeGreaterThan(0);
			expect(sent.slice(0, yes).every((event) => event.properties.$cookieless_mode === true)).toBe(
				true,
			);
			expect(sent.slice(yes).some((event) => "$cookieless_mode" in event.properties)).toBe(false);
		}
		// Nothing anyone sent links one identity to another but `signs_in`'s identify.
		const linking = recorded.requests
			.flatMap(eventsOf)
			.filter((sent) => ["$identify", "$create_alias", "$merge_dangerously"].includes(sent.event));
		expect(linking.map((sent) => sent.properties.distinct_id)).toEqual(["user-42"]);
	});
});

describe.each([
	{ name: "a day of PostHog's hash", scheme: POSTHOG_SCHEME },
	{ name: "a day of the current scheme", scheme: CURRENT_SCHEME },
])("through Plovent, on $name", ({ scheme }) => {
	let replayed: Awaited<ReturnType<typeof replay>>;
	beforeAll(async () => {
		replayed = await replay(scheme);
	});

	/** What the stored event of each event a visitor sent is, in the order sent; undefined where none was. */
	const storedOf = (visitor: Visitor): Array<Event | undefined> => {
		const byUuid = new Map(replayed.stored.map((event) => [event.event_id, event]));
		return sentBy(visitor).map((sent) => byUuid.get(sent.uuid));
	};
	const propertiesOf = (event: Event | undefined) =>
		JSON.parse(event?.properties ?? "{}") as Record<string, unknown>;

	/** The visitor's hash for the day, after `n` identifies, as PostHog computes it. */
	async function hashOf(visitor: Visitor, n: number) {
		const salt = await saltForHash({ salt: SALT, scheme }, PROJECT);
		const { ip, userAgent } = inputsForHash(scheme, ADDRESS[visitor], AGENT, null);
		if (scheme === POSTHOG_SCHEME) {
			// PostHog's inputs, exactly: the address and user agent as sent, keyed by the day's salt.
			expect({ ip, userAgent, salt }).toEqual({
				ip: ADDRESS[visitor],
				userAgent: AGENT,
				salt: SALT,
			});
		}
		const rootDomain = extractRootDomain(HOST);
		const base = doHash(salt, PROJECT, ip, rootDomain, userAgent, 0, "");
		const hash = n === 0 ? base : doHash(salt, PROJECT, ip, rootDomain, userAgent, n, "");
		return { distinctId: hashToDistinctId(hash), deviceId: baseHashToDeviceId(base) };
	}

	/** The ids `/flags` evaluated a visitor's requests under, in order. */
	const evaluatedFor = (visitor: Visitor) =>
		replayed.answers
			.filter((answer) => answer.request.visitor === visitor && FLAGS.has(answer.request.path))
			.map((answer) => answer.evaluated);

	it("answers every request as PostHog does", () => {
		expect(replayed.answers.map((answer) => [answer.request.path, answer.status])).toEqual(
			recorded.requests.map((request) => [request.path, 200]),
		);
		for (const answer of replayed.answers.filter((a) => FLAGS.has(a.request.path))) {
			const body = JSON.parse(answer.body) as { flags: Record<string, { enabled: boolean }> };
			expect(body.flags.checkout?.enabled).toBe(true);
		}
	});

	it("stores every event posthog-js sent, under its uuid", () => {
		const sent = recorded.requests.flatMap(eventsOf);
		expect(replayed.stored.map((event) => event.event_id).sort()).toEqual(
			sent.map((event) => event.uuid).sort(),
		);
	});

	it("`always`: every event under the visitor's daily hash, with PostHog's device and a session of the server's", async () => {
		const { distinctId, deviceId } = await hashOf("always", 0);
		const sent = sentBy("always");
		const stored = storedOf("always");
		expect(sent.map((event) => event.event)).toEqual([
			"$pageview",
			"$feature_flag_called",
			"signed_up",
			"$pageleave",
			"$pageview",
			"$feature_flag_called",
			"$pageleave",
		]);
		expect(stored.map((event) => event?.event)).toEqual(sent.map((event) => event.event));
		expect(new Set(stored.map((event) => event?.distinct_id))).toEqual(new Set([distinctId]));
		expect(distinctId).not.toBe(SENTINEL);
		expect(new Set(stored.map((event) => propertiesOf(event).$device_id))).toEqual(
			new Set([deviceId]),
		);
		// One session, the server's: a UUIDv7 of the visitor's first event, over both pages.
		const sessions = new Set(stored.map((event) => event?.session_id));
		expect(sessions.size).toBe(1);
		const session = String(stored[0]?.session_id);
		expect(session).toMatch(UUID_V7);
		expect(Number.parseInt(session.replaceAll("-", "").slice(0, 12), 16)).toBe(
			stored[0]?.timestamp,
		);
		expect(stored.every((event) => event?.window_id === null)).toBe(true);
		expect(stored.every((event) => propertiesOf(event).$cookieless_mode === true)).toBe(true);
	});

	it("keeps neither the address nor the user agent of any cookieless event, and what posthog-js read of the browser", () => {
		const cookieless = recorded.requests
			.flatMap(eventsOf)
			.filter((sent) => sent.properties.$cookieless_mode === true)
			.map((sent) => replayed.stored.find((event) => event.event_id === sent.uuid));
		expect(cookieless.length).toBeGreaterThan(10);
		for (const event of cookieless) {
			const properties = propertiesOf(event);
			expect(properties).not.toHaveProperty("$ip");
			expect(properties).not.toHaveProperty("$raw_user_agent");
			const whole = JSON.stringify(event);
			expect(whole).not.toContain(AGENT);
			for (const address of Object.values(ADDRESS)) expect(whole).not.toContain(address);
			// As PostHog keeps them: what posthog-js worked out of the user agent.
			expect(event?.browser).toBe("Chrome");
			expect(event?.os).toBe("Mac OS X");
			// Placed by country alone, where PostHog places it nowhere, having cut its address.
			expect([event?.country, event?.region, event?.city]).toEqual(["US", null, null]);
		}
		// An event sent with the cookie's identity is placed whole.
		const accepted = replayed.stored.find((event) => event.event_id === sentBy("accepts")[0]?.uuid);
		expect([accepted?.country, accepted?.region, accepted?.city]).toEqual([
			"US",
			PLACE.region,
			PLACE.city,
		]);
	});

	it("keeps the rest of each cookieless event as sent, as `hash`, the default, does", () => {
		// What the hash replaces or was made from (an identify's `$anon_distinct_id` among them); the
		// token, which names the project, kept apart from every event's properties as the distinct
		// id is; a personful event's `$process_person_profile`, which its `person_mode` records;
		// and what columns of their own hold.
		const replaced = new Set([
			"distinct_id",
			"$device_id",
			"$session_id",
			"$raw_user_agent",
			"$anon_distinct_id",
			"token",
			"$process_person_profile",
		]);
		const held = new Set(EVENTS_VIEW.flatMap((column) => column.holds ?? []));
		for (const sent of recorded.requests.flatMap(eventsOf)) {
			if (sent.properties.$cookieless_mode !== true) continue;
			const event = replayed.stored.find((stored) => stored.event_id === sent.uuid) as Event;
			const properties = propertiesOf(event);
			const kept = Object.fromEntries(
				Object.entries(sent.properties).filter(([key]) => !replaced.has(key) && !held.has(key)),
			);
			expect(event.person_mode === "propertyless").toBe(
				sent.properties.$process_person_profile === false,
			);
			expect(properties).toMatchObject(kept);
			expect([event.url, event.host, event.pathname, event.referrer]).toEqual([
				sent.properties.$current_url,
				sent.properties.$host,
				sent.properties.$pathname,
				sent.properties.$referrer,
			]);
		}
	});

	it("`/flags` evaluates a cookieless visitor under the id their events are stored under", async () => {
		const always = (await hashOf("always", 0)).distinctId;
		expect(flagsAskedBy("always").map((r) => flagsBodyOf(r).distinct_id)).toEqual([
			SENTINEL,
			SENTINEL,
		]);
		expect(evaluatedFor("always")).toEqual([[always], [always]]);
	});

	it("`signs_in`: the identify joins the visitor's hash to the person, and anonymous again they are someone new", async () => {
		const first = await hashOf("signs_in", 0);
		const again = await hashOf("signs_in", 1);
		expect(again.distinctId).not.toBe(first.distinctId);
		expect(again.deviceId).toBe(first.deviceId);
		const sent = sentBy("signs_in");
		const stored = storedOf("signs_in");
		const identify = sent.findIndex((event) => event.event === "$identify");
		const second = sent.findIndex((event, i) => i > identify && event.event === "$pageview");
		expect(identify).toBeGreaterThan(0);
		expect(second).toBeGreaterThan(identify);
		// Each event's `n`, the identifies that happened before it by the page's clock: an event
		// under the sentinel after the identify is the new visitor's, `n` 1; one under the id given,
		// the identified visitor's, `n` 0.
		const identifiedAt = sent
			.filter((event) => event.event === "$identify")
			.map((event) => Date.parse(event.timestamp));
		const ns = sent.map((event) => {
			const at = Date.parse(event.timestamp);
			const before = identifiedAt.filter((identified) => identified < at).length;
			if (event.event === "$identify" || event.properties.distinct_id === SENTINEL) return before;
			return identifiedAt.filter((identified) => identified <= at).length - 1;
		});
		expect(ns.slice(second).every((n) => n === 1)).toBe(true);
		// posthog-js sends `$identify` at once and the rest in batches: the flag the page read just
		// before the identify is sent after it, and is the visitor's who read it, where PostHog,
		// counting identifies as they arrive, makes it the next anonymous visitor's.
		const flagRead = sent.findIndex(
			(event, i) =>
				i > identify &&
				event.event === "$feature_flag_called" &&
				event.properties.distinct_id === SENTINEL,
		);
		expect(flagRead).toBeGreaterThan(identify);
		expect(flagRead).toBeLessThan(second);
		expect(ns[flagRead]).toBe(0);
		expect(
			stored.map((event) => [event?.event, event?.distinct_id, propertiesOf(event).$device_id]),
		).toEqual(
			sent.map((event, i) => [
				event.event,
				event.properties.distinct_id === SENTINEL
					? ns[i] === 0
						? first.distinctId
						: again.distinctId
					: "user-42",
				first.deviceId,
			]),
		);
		const identified = stored[identify] as Event;
		expect(propertiesOf(identified).$anon_distinct_id).toBe(first.distinctId);
		// A session a visitor and `n`: the identified visitor's is the one they began anonymous.
		const sessions = (n: number) =>
			new Set(stored.filter((_, i) => ns[i] === n).map((event) => event?.session_id));
		expect([sessions(0).size, sessions(1).size]).toEqual([1, 1]);
		expect([...sessions(1)][0]).not.toBe([...sessions(0)][0]);
		// The visitor's hash is the identified person's; the visitor anonymous again is no one yet.
		const person = await replayed.people.lookup(PROJECT, "user-42");
		expect(person).not.toBeNull();
		expect((await replayed.people.lookup(PROJECT, first.distinctId))?.person_id).toBe(
			person?.person_id,
		);
		expect(await replayed.people.lookup(PROJECT, again.distinctId)).toBeNull();
		// `/flags`: the hash, then the id given (whose plan posthog-js sends, so no person is read),
		// then the new visitor's hash.
		expect(flagsAskedBy("signs_in").map((r) => flagsBodyOf(r).distinct_id)).toEqual([
			SENTINEL,
			"user-42",
			SENTINEL,
		]);
		expect(evaluatedFor("signs_in")).toEqual([[first.distinctId], [], [again.distinctId]]);
	});

	/**
	 * A visitor counted cookieless, then saying yes: what they sent before it
	 * under their hash, with one device and one session; what they sent from
	 * it under posthog-js's own new identity, device, session and window, kept
	 * as sent; and nothing linking the two.
	 */
	async function switched(visitor: Visitor, cookielessEvents: string[]) {
		const { distinctId, deviceId } = await hashOf(visitor, 0);
		const sent = sentBy(visitor);
		const stored = storedOf(visitor);
		const yes = sent.findIndex((event) => event.event === "$opt_in");
		const cookie = sent[yes]?.properties.distinct_id as string;
		expect(cookie).toMatch(UUID_V7);
		const before = stored.slice(0, yes);
		expect(before.map((event) => event?.event)).toEqual(cookielessEvents);
		expect(new Set(before.map((event) => event?.distinct_id))).toEqual(new Set([distinctId]));
		expect(new Set(before.map((event) => propertiesOf(event).$device_id))).toEqual(
			new Set([deviceId]),
		);
		expect(new Set(before.map((event) => event?.session_id)).size).toBe(1);
		const after = stored.slice(yes);
		expect(after.map((event) => event?.event)).toEqual(sent.slice(yes).map((e) => e.event));
		for (const [i, event] of after.entries()) {
			const given = sent[yes + i] as Sent;
			expect(event?.distinct_id).toBe(cookie);
			expect(propertiesOf(event).$device_id).toBe(cookie);
			expect(event?.session_id).toBe(given.properties.$session_id);
			expect(event?.window_id).toBe(given.properties.$window_id);
			expect(propertiesOf(event)).not.toHaveProperty("$cookieless_mode");
		}
		// No link: neither id is anyone's person, and each event is its own id's.
		expect(await replayed.people.lookup(PROJECT, distinctId)).toBeNull();
		expect(await replayed.people.lookup(PROJECT, cookie)).toBeNull();
		expect(before[0]?.person_id).not.toBe(after[0]?.person_id);
		return { distinctId, cookie, stored };
	}

	it("`refuses`: nothing before the answer, cookieless after the refusal, and the cookie's own identity after a yes, linked to nothing", async () => {
		const { distinctId, cookie, stored } = await switched("refuses", [
			"$pageview",
			"$feature_flag_called",
			"signed_up",
			"$pageleave",
			"$pageview",
			"$feature_flag_called",
		]);
		// `/flags`: the uuid posthog-js held before the answer, as asked, and never stored under;
		// the hash on the refused second page; the cookie's id after the yes.
		const asked = flagsAskedBy("refuses").map((r) => flagsBodyOf(r).distinct_id);
		expect(asked.slice(1)).toEqual([SENTINEL, cookie, cookie]);
		expect(asked[0]).toMatch(UUID_V7);
		expect(asked[0]).not.toBe(cookie);
		expect(evaluatedFor("refuses")).toEqual([[asked[0]], [distinctId], [cookie], [cookie]]);
		expect(stored.some((event) => event?.distinct_id === asked[0])).toBe(false);
	});

	it("`undecided`: refusing by default, cookieless before any answer on both pages, and the cookie's own identity after a yes, linked to nothing", async () => {
		const { distinctId, cookie } = await switched("undecided", [
			"$pageview",
			"$feature_flag_called",
			"signed_up",
			"$pageleave",
			"$pageview",
		]);
		expect(flagsAskedBy("undecided").map((r) => flagsBodyOf(r).distinct_id)).toEqual([
			SENTINEL,
			SENTINEL,
			cookie,
		]);
		expect(evaluatedFor("undecided")).toEqual([[distinctId], [distinctId], [cookie]]);
	});

	it("`accepts`: a yes before anything was sent cookieless keeps the uuid posthog-js asked its flags with", () => {
		const sent = sentBy("accepts");
		const stored = storedOf("accepts");
		const [before] = flagsAskedBy("accepts").map((r) => flagsBodyOf(r).distinct_id);
		expect(sent[0]?.event).toBe("$opt_in");
		expect(sent.some((event) => "$cookieless_mode" in event.properties)).toBe(false);
		expect(new Set(stored.map((event) => event?.distinct_id))).toEqual(new Set([before]));
		expect(new Set(stored.map((event) => propertiesOf(event).$device_id))).toEqual(
			new Set([before]),
		);
		expect(evaluatedFor("accepts")).toEqual([[before], [before]]);
	});
});

/**
 * A project that counts before an answer by each country's reading
 * (`consent_before_answer: "by_country"`, Plovent's own, API.md §5.46),
 * with posthog-js's own traffic: what capture keeps and what `/flags`
 * evaluates must agree, as each reads the policy on its own.
 */
describe("through Plovent, counting by country", () => {
	/** Every visitor's events counted cookieless, by uuid, as stored. */
	function cookielessStored(stored: Event[]) {
		const sent = recorded.requests
			.flatMap(eventsOf)
			.filter((event) => event.properties.$cookieless_mode === true);
		return sent.map((event) => ({
			sent: event,
			stored: stored.find((kept) => kept.event_id === event.uuid),
		}));
	}

	it("in France, asked and counted by the hash: the address cut, the event cut to what counting needs, and `/flags` under the same id", async () => {
		const { answers, stored } = await replay(CURRENT_SCHEME, "FR", "by_country");
		const salt = await saltForHash({ salt: SALT, scheme: CURRENT_SCHEME }, PROJECT);
		const idOf = (visitor: Visitor) => {
			const { ip, userAgent } = inputsForHash(
				CURRENT_SCHEME,
				truncatedAddress(ADDRESS[visitor]),
				AGENT,
				null,
			);
			return hashToDistinctId(doHash(salt, PROJECT, ip, extractRootDomain(HOST), userAgent, 0, ""));
		};
		for (const visitor of ["always", "refuses", "undecided"] as const) {
			const id = idOf(visitor);
			const uuids = new Set(sentBy(visitor).map((event) => event.uuid));
			const kept = cookielessStored(stored).filter(({ sent }) => uuids.has(sent.uuid));
			expect(kept.length).toBeGreaterThan(0);
			expect(new Set(kept.map(({ stored }) => stored?.distinct_id))).toEqual(new Set([id]));
			const flags = answers.filter(
				(answer) =>
					answer.request.visitor === visitor &&
					FLAGS.has(answer.request.path) &&
					flagsBodyOf(answer.request).distinct_id === SENTINEL,
			);
			expect(flags.length).toBeGreaterThan(0);
			expect(flags.map((answer) => answer.evaluated)).toEqual(flags.map(() => [id]));
		}
		// Nothing read of the device, and the page without its query, before a yes.
		for (const { stored: event } of cookielessStored(stored)) {
			const properties = JSON.parse(event?.properties ?? "{}") as Record<string, unknown>;
			for (const key of ["$screen_height", "$viewport_width", "$timezone", "$timezone_offset"]) {
				expect(properties).not.toHaveProperty(key);
			}
		}
		// After a yes, as sent.
		const yes = sentBy("refuses").find((event) => event.event === "$opt_in") as Sent;
		const accepted = stored.find((event) => event.event_id === yes.uuid);
		expect(JSON.parse(accepted?.properties ?? "{}")).toMatchObject({
			$screen_height: yes.properties.$screen_height,
			$timezone: yes.properties.$timezone,
		});
	});

	it("in Germany, read strictly: each cookieless event on its own, no identify joined, and `/flags` evaluating the sentinel", async () => {
		const { answers, stored } = await replay(CURRENT_SCHEME, "DE", "by_country");
		const kept = cookielessStored(stored).filter(({ stored }) => stored !== undefined);
		const anonymous = kept.filter(({ sent }) => sent.properties.distinct_id === SENTINEL);
		expect(anonymous.length).toBeGreaterThan(10);
		// An id of its own each, no device, no session, and no person made of any.
		expect(new Set(anonymous.map(({ stored }) => stored?.distinct_id)).size).toBe(anonymous.length);
		for (const { stored: event } of anonymous) {
			const properties = JSON.parse(event?.properties ?? "{}") as Record<string, unknown>;
			expect(properties.$cookieless_unlinked).toBe(true);
			expect(properties).not.toHaveProperty("$device_id");
			expect(event?.session_id).toBeNull();
		}
		// The identify is not kept: nothing of the visit may be joined to the person.
		const identify = sentBy("signs_in").find((event) => event.event === "$identify") as Sent;
		expect(stored.some((event) => event.event_id === identify.uuid)).toBe(false);
		const flags = answers.filter(
			(answer) =>
				FLAGS.has(answer.request.path) && flagsBodyOf(answer.request).distinct_id === SENTINEL,
		);
		expect(flags.map((answer) => answer.evaluated)).toEqual(flags.map(() => [SENTINEL]));
	});
});
