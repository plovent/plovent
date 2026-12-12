/**
 * Cookieless mode end to end (API.md §5.46): posthog-js's cookieless events
 * through the router, every capture protocol, into the sink, with the
 * deployment's salts and state in the real `CookielessDO`; and `/flags`
 * evaluating a cookieless visitor under the id ingest stores for them.
 */

import { MemorySink, NoopMeter, StaticTenantResolver } from "@plovent/adapters";
import {
	type CookielessMode,
	forgetKeptSalts,
	objectCookielessStore,
	type VisitorNetwork,
} from "@plovent/cookieless";
import type { Config, Definitions, FlagsPort, Predicate, StoredFlag } from "@plovent/flags";
import type { IngestDeps, PersonRef } from "@plovent/ingest";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest } from "../src/router.ts";

const TOKEN = "phc_cookieless_test";
const ORIGIN = "https://ingest.example.test/posthog";
const SITE = "https://www.shop.example";
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36";
const ADDRESS = "203.0.113.42";
const SENTINEL = "$posthog_cookieless";
const DAY_MS = 86_400_000;

let projects = 0;
beforeEach(() => forgetKeptSalts());

interface Edge {
	call: (request: Request) => Promise<Response>;
	sink: MemorySink;
	project: string;
	clock: { at: number };
}

function edge(
	options: {
		mode?: CookielessMode;
		flags?: StoredFlag[];
		warnings?: string[];
		network?: VisitorNetwork | null;
		/** Where its visitors are placed: the US, where no one is asked and the hash counts, unless given. */
		country?: string;
	} = {},
): Edge {
	const sink = new MemorySink();
	const project = `cookieless-${++projects}-${Math.floor(Math.random() * 1e9)}`;
	// An hour into today, UTC: hours added stay in the day its salt is for, whenever the tests run.
	const clock = { at: Math.floor(Date.now() / 86_400_000) * 86_400_000 + 3_600_000 };
	const deps: IngestDeps = {
		tenants: new StaticTenantResolver(TOKEN, project),
		people: {
			touches: 0,
			process: async (_p, distinctId, steps) => ({
				results: steps.map((): PersonRef => ({
					person_id: `person-${distinctId}`,
					properties: {},
					created_at: 0,
				})),
				cached: true,
			}),
			lookup: async () => null,
		},
		sink,
		meter: new NoopMeter(),
		clock: { now: () => clock.at },
		geo: { country: options.country ?? "US", region: null, city: null },
	};
	const port: FlagsPort = {
		definitions: async (now): Promise<Definitions> => ({
			flags: options.flags ?? [],
			cohorts: [],
			tallies: [],
			tallyZone: "UTC",
			surveys: [],
			surveysOptIn: false,
			groupTypes: {},
			revision: 1,
			read_at: now,
		}),
		person: async () => null,
		timezone: "UTC",
		geoip: { $geoip_country_code: options.country ?? "US" },
	};
	const call = (request: Request) =>
		handleRequest(request, {
			deps,
			flags: () => port,
			cookieless: {
				store: objectCookielessStore(env.COOKIELESS),
				mode: async () => options.mode ?? 2,
				timezone: () => "UTC",
				warn: (_project, warnings) => options.warnings?.push(...warnings.map((w) => w.type)),
			},
			...(options.network !== undefined ? { network: options.network } : {}),
		});
	return { call, sink, project, clock };
}

/** posthog-js in cookieless mode: the sentinel, `$cookieless_mode`, and what it sends of the page. */
function pageEvent(at: number, extra: Record<string, unknown> = {}) {
	return {
		event: "$pageview",
		uuid: crypto.randomUUID(),
		timestamp: new Date(at).toISOString(),
		properties: {
			distinct_id: SENTINEL,
			$cookieless_mode: true,
			$host: "www.shop.example",
			$current_url: `${SITE}/pricing`,
			$raw_user_agent: UA,
			$timezone: "UTC",
			$lib: "web",
			...extra,
		},
	};
}

/** A browser's capture: from `ip`, with its own user agent, as posthog-js posts a batch. */
function capture(events: unknown[], ip = ADDRESS, userAgent = UA): Request {
	// Sent when the test's clock says, not the wall clock's: `_` is the batch's `sent_at`, and a
	// skew between them moves every timestamp, past midnight in the evening (UTC).
	const sentAt = Date.parse((events[0] as { timestamp?: string } | undefined)?.timestamp ?? "");
	return new Request(`${ORIGIN}/e/?ver=1.300.0&_=${Number.isNaN(sentAt) ? Date.now() : sentAt}`, {
		method: "POST",
		body: JSON.stringify({ api_key: TOKEN, batch: events }),
		headers: {
			"content-type": "application/json",
			"cf-connecting-ip": ip,
			"user-agent": userAgent,
			origin: SITE,
		},
	});
}

/** posthog-js's `/flags` for a cookieless visitor: the sentinel, its time zone, no device id. */
function flags(
	body: Record<string, unknown> = {},
	headers: Record<string, string | null> = {},
): Request {
	const sent: Record<string, string> = {
		"content-type": "application/json",
		"cf-connecting-ip": ADDRESS,
		"user-agent": UA,
		origin: SITE,
	};
	for (const [name, value] of Object.entries(headers)) {
		if (value === null) delete sent[name];
		else sent[name] = value;
	}
	return new Request(`${ORIGIN}/flags/?v=2`, {
		method: "POST",
		body: JSON.stringify({ token: TOKEN, distinct_id: SENTINEL, timezone: "UTC", ...body }),
		headers: sent,
	});
}

const ruleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function stored(id: number, key: string, filters: Config): StoredFlag {
	return {
		id,
		key,
		name: "",
		active: true,
		deleted: false,
		version: 1,
		evaluation_runtime: "all",
		evaluation_contexts: [],
		created_at: 0,
		updated_at: 0,
		created_by: "admin",
		filters,
	};
}

/** A flag on for exactly one distinct id: which id `/flags` evaluated with. */
const onlyFor = (id: number, key: string, distinctId: string) =>
	stored(id, key, {
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules: [
			{
				id: ruleId(id),
				rule_type: "targeted_release",
				targeting: {
					properties: [
						{
							type: "person",
							key: "distinct_id",
							operator: "exact",
							value: distinctId,
						} as Predicate,
					],
				},
				value: true,
			},
		],
	});

/** Half of everyone, by their distinct id. */
const half = (id: number, key: string) =>
	stored(id, key, {
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules: [
			{
				id: ruleId(id),
				rule_type: "percentage_rollout",
				targeting: { properties: [] },
				rollout_percentage: 50,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				seed: `seed-${id}`,
				value: true,
			},
		],
	});

const enabled = async (response: Response, key: string) => {
	expect(response.status).toBe(200);
	const body = (await response.json()) as { flags: Record<string, { enabled: boolean }> };
	return body.flags[key]?.enabled;
};

describe("cookieless capture", () => {
	it("gives a visitor a daily id and a session, the same all day, and stores neither address nor user agent", async () => {
		const { call, sink, clock } = edge();
		expect((await call(capture([pageEvent(clock.at)]))).status).toBe(200);
		clock.at += 10 * 60_000;
		expect(
			(await call(capture([pageEvent(clock.at, { $current_url: `${SITE}/cart` })]))).status,
		).toBe(200);
		const [first, second] = sink.events;
		expect(first?.distinct_id).toMatch(/^cookieless_[A-Za-z0-9+/]{22}$/);
		expect(second?.distinct_id).toBe(first?.distinct_id);
		expect(first?.session_id).toBeTruthy();
		expect(second?.session_id).toBe(first?.session_id);
		const properties = JSON.parse(second?.properties ?? "{}") as Record<string, unknown>;
		expect(properties.$device_id).toMatch(/^cookielessd_/);
		for (const event of sink.events) {
			const row = JSON.stringify(event);
			expect(row).not.toContain(ADDRESS);
			expect(row).not.toContain(UA);
			expect(row).not.toContain("$raw_user_agent");
			expect(row).not.toContain(SENTINEL);
		}
	});

	it("gives the same visitor a different id the next day, and another visitor another", async () => {
		const { call, sink, clock } = edge();
		await call(capture([pageEvent(clock.at)]));
		await call(capture([pageEvent(clock.at)], "198.51.100.7"));
		clock.at += DAY_MS;
		await call(capture([pageEvent(clock.at)]));
		const [today, someoneElse, tomorrow] = sink.events.map((event) => event.distinct_id);
		expect(someoneElse).not.toBe(today);
		expect(tomorrow).not.toBe(today);
		expect(tomorrow).toMatch(/^cookieless_/);
	});

	it("ends a session after 30 minutes without an event", async () => {
		const { call, sink, clock } = edge();
		await call(capture([pageEvent(clock.at)]));
		clock.at += 31 * 60_000;
		await call(capture([pageEvent(clock.at)]));
		const [first, second] = sink.events;
		expect(second?.distinct_id).toBe(first?.distinct_id);
		expect(second?.session_id).not.toBe(first?.session_id);
	});

	it("is one session a day in stateless mode", async () => {
		const { call, sink, clock } = edge({ mode: 1 });
		await call(capture([pageEvent(clock.at)]));
		clock.at += 3 * 3_600_000;
		await call(capture([pageEvent(clock.at)]));
		const [first, second] = sink.events;
		expect(second?.distinct_id).toBe(first?.distinct_id);
		expect(second?.session_id).toBe(first?.session_id);
	});

	it("drops cookieless events with mode 0, records the warning, and stores the rest", async () => {
		const warnings: string[] = [];
		const { call, sink, clock } = edge({ mode: 0, warnings });
		const plain = {
			...pageEvent(clock.at),
			properties: { distinct_id: "known-visitor", $lib: "web" },
		};
		expect((await call(capture([pageEvent(clock.at), plain]))).status).toBe(200);
		expect(sink.events.map((event) => event.distinct_id)).toEqual(["known-visitor"]);
		expect(warnings).toEqual(["cookieless_team_disabled"]);
	});

	it("is the same on PostHog's v1 protocol", async () => {
		const { call, sink, clock } = edge();
		await call(capture([pageEvent(clock.at)]));
		const v1 = new Request(`${ORIGIN}/i/v1/analytics/events`, {
			method: "POST",
			body: JSON.stringify({
				created_at: new Date(clock.at).toISOString(),
				// v1 carries the mode as the event's option, which capture makes `$cookieless_mode`.
				batch: [
					{ ...pageEvent(clock.at), distinct_id: SENTINEL, options: { cookieless_mode: true } },
				],
			}),
			headers: {
				authorization: `Bearer ${TOKEN}`,
				"content-type": "application/json",
				"cf-connecting-ip": ADDRESS,
				"user-agent": UA,
				"PostHog-Sdk-Info": "posthog-js/1.300.0",
				"PostHog-Attempt": "1",
				"PostHog-Request-Id": crypto.randomUUID(),
				"PostHog-Request-Timestamp": new Date(clock.at).toISOString(),
			},
		});
		expect((await call(v1)).status).toBe(200);
		expect(sink.events).toHaveLength(2);
		expect(sink.events[1]?.distinct_id).toBe(sink.events[0]?.distinct_id);
	});
});

describe("cookieless /flags", () => {
	it("evaluates a visitor under the id ingest stores for them that day", async () => {
		const probe = edge();
		await probe.call(capture([pageEvent(probe.clock.at)]));
		const storedId = probe.sink.events[0]?.distinct_id as string;
		expect(storedId).toMatch(/^cookieless_/);

		// The same project, its flag on for that id alone.
		const { call } = { call: edgeOf(probe.project, [onlyFor(1, "returning", storedId)]) };
		expect(await enabled(await call(flags()), "returning")).toBe(true);
		// Never told the id it was evaluated with.
		expect(await (await call(flags())).text()).not.toContain(storedId);
		// Someone else, from another address: another id.
		expect(
			await enabled(await call(flags({}, { "cf-connecting-ip": "198.51.100.7" })), "returning"),
		).toBe(false);
	});

	it("follows a visitor's identify in stateful mode, as their next anonymous event does", async () => {
		const probe = edge();
		const at = probe.clock.at;
		await probe.call(
			capture([
				pageEvent(at),
				{
					event: "$identify",
					uuid: crypto.randomUUID(),
					timestamp: new Date(at).toISOString(),
					properties: {
						distinct_id: "ada@example.com",
						$anon_distinct_id: SENTINEL,
						$cookieless_mode: true,
						$host: "www.shop.example",
						$raw_user_agent: UA,
					},
				},
				pageEvent(at + 1_000),
			]),
		);
		const [, , afterLogout] = probe.sink.events;
		const call = edgeOf(probe.project, [onlyFor(2, "after", afterLogout?.distinct_id as string)]);
		expect(await enabled(await call(flags()), "after")).toBe(true);
	});

	it("buckets cookieless visitors who differ in address or user agent independently", async () => {
		const { call } = edge({ flags: [half(3, "half")] });
		const answers = new Set<boolean | undefined>();
		for (let i = 0; i < 24; i++) {
			answers.add(
				await enabled(await call(flags({}, { "cf-connecting-ip": `198.51.100.${i + 1}` })), "half"),
			);
		}
		expect(answers).toEqual(new Set([true, false]));
		const browsers = new Set<boolean | undefined>();
		for (let i = 0; i < 24; i++) {
			browsers.add(
				// A device's model, which the hash keeps; a version would be taken out.
				await enabled(await call(flags({}, { "user-agent": `${UA} Model-${i}` })), "half"),
			);
		}
		expect(browsers).toEqual(new Set([true, false]));
	});

	it("evaluates the sentinel itself with mode 0, as PostHog does: one bucket for all", async () => {
		const { call } = edge({ mode: 0, flags: [onlyFor(4, "sentinel", SENTINEL), half(5, "half")] });
		expect(await enabled(await call(flags()), "sentinel")).toBe(true);
		const answers = new Set<boolean | undefined>();
		for (let i = 0; i < 12; i++) {
			answers.add(
				await enabled(await call(flags({}, { "cf-connecting-ip": `198.51.100.${i + 1}` })), "half"),
			);
		}
		expect(answers.size).toBe(1);
	});

	it("never takes the sentinel as `$anon_distinct_id` for a hash key: a visitor keeps their own bucket", async () => {
		// PostHog's test_cookieless_sentinel_anon_distinct_id_does_not_share_a_variant.
		const { call } = edge({ flags: [half(6, "half")] });
		for (const id of ["visitor-a", "visitor-b", "visitor-c", "visitor-d", "visitor-e"]) {
			const own = await enabled(await call(flags({ distinct_id: id })), "half");
			const withSentinel = await enabled(
				await call(flags({ distinct_id: id, $anon_distinct_id: SENTINEL })),
				"half",
			);
			expect(withSentinel).toBe(own);
		}
	});

	it("refuses a cookieless request missing what the hash needs, as PostHog does", async () => {
		const { call } = edge({ flags: [half(7, "half")] });
		const noOrigin = await call(flags({}, { origin: null }));
		expect(noOrigin.status).toBe(400);
		expect(await noOrigin.text()).toContain("Missing required property: host");
		const old = await call(flags({ sent_at: new Date(Date.now() - 10 * DAY_MS).toISOString() }));
		expect(old.status).toBe(400);
		// A request that turns flags off is not hashed at all.
		expect((await call(flags({ disable_flags: true }, { origin: null }))).status).toBe(200);
	});
});

/** Another edge on the same project, its flags these: so a test reads what an earlier capture stored. */
/** The request as Cloudflare hands it over, its `cf` naming the visitor's network. */
const fromNetwork = (request: Request, network: { asn: number; asOrganization: string }) =>
	new Request(request, { cf: network } as RequestInit);

const PRIVATE_RELAY = { asn: 36183, asOrganization: "Akamai Technologies, Inc." };

describe("cookieless visitors whose address changes under them", () => {
	it("are one visitor through a relay's addresses, by the request's own network", async () => {
		const { call, sink, clock } = edge();
		await call(fromNetwork(capture([pageEvent(clock.at)], "172.224.226.9"), PRIVATE_RELAY));
		clock.at += 60_000;
		await call(fromNetwork(capture([pageEvent(clock.at)], "172.224.226.77"), PRIVATE_RELAY));
		const [first, moved] = sink.events;
		expect(moved?.distinct_id).toBe(first?.distinct_id);
		expect(moved?.session_id).toBe(first?.session_id);
		// The same two addresses on a home's network are neighbours.
		const home = { asn: 7922, asOrganization: "Comcast Cable Communications, LLC" };
		await call(fromNetwork(capture([pageEvent(clock.at)], "172.224.226.9"), home));
		await call(fromNetwork(capture([pageEvent(clock.at)], "172.224.226.77"), home));
		expect(sink.events[3]?.distinct_id).not.toBe(sink.events[2]?.distinct_id);
		// And with no network named.
		await call(capture([pageEvent(clock.at)], "172.224.226.9"));
		await call(capture([pageEvent(clock.at)], "172.224.226.77"));
		expect(sink.events[5]?.distinct_id).not.toBe(sink.events[4]?.distinct_id);
	});

	it("take the network the deployment is given over the request's, as a first-party proxy gives it", async () => {
		const proxied = edge({ network: PRIVATE_RELAY });
		await proxied.call(capture([pageEvent(proxied.clock.at)], "172.224.226.9"));
		await proxied.call(capture([pageEvent(proxied.clock.at)], "172.224.226.77"));
		const [first, moved] = proxied.sink.events;
		expect(moved?.distinct_id).toBe(first?.distinct_id);
		// Given none, none: the request's own `cf` is the proxy's, not the visitor's.
		const unnamed = edge({ network: null });
		const at = unnamed.clock.at;
		await unnamed.call(fromNetwork(capture([pageEvent(at)], "172.224.226.9"), PRIVATE_RELAY));
		await unnamed.call(fromNetwork(capture([pageEvent(at)], "172.224.226.77"), PRIVATE_RELAY));
		expect(unnamed.sink.events[1]?.distinct_id).not.toBe(unnamed.sink.events[0]?.distinct_id);
	});

	it("are evaluated by /flags under the id capture gave them, from another address of the block, their browser updated", async () => {
		const probe = edge();
		const first = capture([pageEvent(probe.clock.at)], "172.224.226.9");
		await probe.call(fromNetwork(first, PRIVATE_RELAY));
		const storedId = probe.sink.events[0]?.distinct_id as string;
		const call = edgeOf(probe.project, [onlyFor(9, "returning", storedId)]);
		const updated = UA.replace("Chrome/130.0", "Chrome/131.0");
		const asked = (address: string) =>
			fromNetwork(flags({}, { "cf-connecting-ip": address, "user-agent": updated }), PRIVATE_RELAY);
		expect(await enabled(await call(asked("172.224.226.200")), "returning")).toBe(true);
		expect(await enabled(await call(asked("172.224.227.9")), "returning")).toBe(false);
	});

	it("are one visitor through their device's temporary IPv6 addresses, and not the next link", async () => {
		const { call, sink, clock } = edge();
		await call(capture([pageEvent(clock.at)], "2001:db8:1234:5678:a1b2:c3d4:e5f6:789"));
		await call(capture([pageEvent(clock.at)], "2001:db8:1234:5678:1f2e:3d4c:5b6a:7988"));
		await call(capture([pageEvent(clock.at)], "2001:db8:1234:5679:a1b2:c3d4:e5f6:789"));
		const [morning, afternoon, nextDoor] = sink.events;
		expect(afternoon?.distinct_id).toBe(morning?.distinct_id);
		expect(nextDoor?.distinct_id).not.toBe(morning?.distinct_id);
	});
});

function edgeOf(project: string, flags: StoredFlag[], country = "US") {
	const port: FlagsPort = {
		definitions: async (now): Promise<Definitions> => ({
			flags,
			cohorts: [],
			tallies: [],
			tallyZone: "UTC",
			surveys: [],
			surveysOptIn: false,
			groupTypes: {},
			revision: 1,
			read_at: now,
		}),
		person: async () => null,
		timezone: "UTC",
		geoip: { $geoip_country_code: country },
	};
	return (request: Request) =>
		handleRequest(request, {
			deps: { tenants: new StaticTenantResolver(TOKEN, project) } as unknown as IngestDeps,
			flags: () => port,
			cookieless: {
				store: objectCookielessStore(env.COOKIELESS),
				mode: async () => 2,
				timezone: () => "UTC",
			},
		});
}

// ---------------------------------------------------------------------------
// A running experiment and cookieless visitors, and a visit carried over at a yes.

/** An experiment's flag: rule experiment 7, half control, half test. */
const experimentFlag = stored(8, "checkout", {
	version: 2,
	return_type: "string",
	default_value: null,
	rules: [
		{
			id: ruleId(8),
			rule_type: "experiment",
			targeting: { properties: [] },
			experiment_id: 7,
			paused: false,
			rollout_percentage: 100,
			on_rollout_miss: "return_default",
			assignment_algorithm: "sha1_60_v1",
			seed: "seed-8",
			variants: [
				{ key: "control", weight: 50, value: "standard" },
				{ key: "test", weight: 50, value: "compact" },
			],
		},
	],
});

/**
 * An edge whose experiment 7 runs, treating cookieless visitors as `mode` says; or not running.
 * Its visitors placed in `place.country`, the US unless given (`""` for nowhere), and the
 * project's strict countries `place.strict`, where set; counting before an answer as PostHog's
 * cookieless mode does, the default, unless `place.byCountry`.
 */
function experimentEdge(
	mode: "control" | "visit_days" | "visits" | "ended",
	project = `carry-${++projects}`,
	place: { country?: string; strict?: string[]; visit?: string[]; byCountry?: boolean } = {},
) {
	const port: FlagsPort = {
		definitions: async (now): Promise<Definitions> => ({
			flags: [experimentFlag],
			cohorts: [],
			tallies: [],
			tallyZone: "UTC",
			surveys: [],
			surveysOptIn: false,
			groupTypes: {},
			...(mode === "ended" ? {} : { cookielessExperiments: { "7": { mode, control: "control" } } }),
			...(place.byCountry ? { consentBeforeAnswer: "by_country" as const } : {}),
			...(place.strict ? { consentStrictCountries: place.strict } : {}),
			...(place.visit ? { consentVisitCountries: place.visit } : {}),
			revision: 1,
			read_at: now,
		}),
		person: async () => null,
		timezone: "UTC",
		// The US, where no one is asked and the hash counts, unless given; `""` for unplaced.
		geoip: place.country === "" ? {} : { $geoip_country_code: place.country ?? "US" },
	};
	return (request: Request) =>
		handleRequest(request, {
			deps: { tenants: new StaticTenantResolver(TOKEN, project) } as unknown as IngestDeps,
			flags: () => port,
			cookieless: {
				store: objectCookielessStore(env.COOKIELESS),
				mode: async () => 2,
				timezone: () => "UTC",
			},
		});
}

/** As `experimentEdge`, the project counting by country before an answer (`consent_before_answer: "by_country"`). */
const byCountryEdge = (
	mode: Parameters<typeof experimentEdge>[0],
	project?: string,
	place: Parameters<typeof experimentEdge>[2] = {},
) => experimentEdge(mode, project, { ...place, byCountry: true });

/** `/flags` v3 from a browser at `ip`: the sentinel unless the body names another id. */
function flagsV3(body: Record<string, unknown>, ip: string, headers: Record<string, string> = {}) {
	return new Request(`${ORIGIN}/flags/?v=3`, {
		method: "POST",
		body: JSON.stringify({ token: TOKEN, distinct_id: SENTINEL, timezone: "UTC", ...body }),
		headers: {
			"content-type": "application/json",
			"cf-connecting-ip": ip,
			"user-agent": UA,
			origin: SITE,
			...headers,
		},
	});
}

interface V3 {
	flags: Record<
		string,
		{ value: unknown; reason: { code: string }; metadata: { variant_key?: string } }
	>;
	cookielessCarry?: string;
	visit?: Record<string, string>;
}
const v3 = async (response: Response): Promise<V3> => {
	expect(response.status).toBe(200);
	return (await response.json()) as V3;
};
const addresses = Array.from({ length: 16 }, (_, i) => `198.51.100.${i + 20}`);

describe("cookieless visitors in a running experiment", () => {
	it("are held in its control, unsplit, where it holds them out", async () => {
		const call = experimentEdge("control");
		for (const ip of addresses) {
			const { flags: answered } = await v3(await call(flagsV3({}, ip)));
			expect(answered.checkout).toMatchObject({
				value: "standard",
				reason: { code: "cookieless_control" },
				metadata: { variant_key: "control" },
			});
		}
	});

	it("are split by their daily hash where it counts their visit days, and as anyone once it ends", async () => {
		for (const mode of ["visit_days", "ended"] as const) {
			const call = experimentEdge(mode);
			const seen = new Set<string | undefined>();
			for (const ip of addresses) {
				seen.add((await v3(await call(flagsV3({}, ip)))).flags.checkout?.metadata.variant_key);
			}
			expect(seen).toEqual(new Set(["control", "test"]));
		}
	});

	it("are held in every one's control in a country that reads the rule strictly, where the project counts by country, as the site's Worker holds their first page", async () => {
		// Germany unless the project says, and its own list where it does.
		for (const [country, strict] of [
			["DE", undefined],
			["AT", ["AT"]],
		] as const) {
			const call = byCountryEdge("visit_days", undefined, {
				country,
				...(strict ? { strict: [...strict] } : {}),
			});
			for (const ip of addresses) {
				const { flags: answered } = await v3(await call(flagsV3({}, ip)));
				expect(answered.checkout).toMatchObject({
					value: "standard",
					reason: { code: "cookieless_control" },
					metadata: { variant_key: "control" },
				});
			}
		}
		// Where no visitor is made of them before they answer, held too: counted page by page
		// (Germany where the project does not read it strictly, Belgium, unplaced), or by a count
		// cookie their request does not name.
		for (const place of [
			{ country: "DE", strict: [] },
			{ country: "BE" },
			{ country: "" },
			{ country: "GB" },
		]) {
			const call = byCountryEdge("visit_days", undefined, place);
			for (const ip of addresses) {
				const { flags: answered } = await v3(await call(flagsV3({}, ip)));
				expect(answered.checkout?.reason.code, JSON.stringify(place)).toBe("cookieless_control");
			}
		}
		// Elsewhere split: by the day's hash where no one is asked, and in France by the hash of
		// the address cut, so by the visitor's network; by the count cookie's id in the UK.
		const split = async (place: { country: string }, ask: (i: number) => Request) => {
			const call = byCountryEdge("visit_days", undefined, place);
			const seen = new Set<string | undefined>();
			for (const i of addresses.keys()) {
				seen.add((await v3(await call(ask(i)))).flags.checkout?.metadata.variant_key);
			}
			expect(seen, place.country).toEqual(new Set(["control", "test"]));
		};
		await split({ country: "US" }, (i) => flagsV3({}, addresses[i] as string));
		await split({ country: "FR" }, (i) => flagsV3({}, `198.51.${i + 1}.20`));
		await split({ country: "GB" }, (i) =>
			flagsV3({ count_id: `countcookie-${String(i).padStart(8, "0")}` }, "198.51.100.20"),
		);
		// In France the address is cut: one network is one visitor.
		const french = byCountryEdge("visit_days", undefined, { country: "FR" });
		const one = new Set<string | undefined>();
		for (const ip of addresses) {
			one.add((await v3(await french(flagsV3({}, ip)))).flags.checkout?.metadata.variant_key);
		}
		expect(one.size).toBe(1);
		// A visitor kept on their device is no cookieless one: split as anyone, there too.
		const kept = byCountryEdge("visit_days", undefined, { country: "DE" });
		const seen = new Set<string | undefined>();
		for (const [i, ip] of addresses.entries()) {
			seen.add(
				(await v3(await kept(flagsV3({ distinct_id: `kept-${i}` }, ip)))).flags.checkout?.metadata
					.variant_key,
			);
		}
		expect(seen).toEqual(new Set(["control", "test"]));
	});

	it("are evaluated as if no count id were sent outside a country that counts by the cookie, where the project counts by country", async () => {
		// The browser sends one it holds in memory before it hears how the visitor is counted.
		const ids = addresses.map((_, i) => `countcookie-${String(i).padStart(8, "0")}`);
		// Held where no visitor is made of them: strict Germany, page by page in Belgium, unplaced.
		for (const place of [{ country: "DE" }, { country: "BE" }, { country: "" }]) {
			const call = byCountryEdge("visit_days", undefined, place);
			for (const [i, id] of ids.entries()) {
				const { flags: answered } = await v3(
					await call(flagsV3({ count_id: id }, addresses[i] as string)),
				);
				expect(answered.checkout?.reason.code, JSON.stringify(place)).toBe("cookieless_control");
			}
		}
		// By the address where the hash counts them: one address is one visitor, whatever the id.
		for (const place of [{ country: "US" }, { country: "FR" }]) {
			const call = byCountryEdge("visit_days", undefined, place);
			const seen = new Set<string | undefined>();
			for (const id of ids) {
				seen.add(
					(await v3(await call(flagsV3({ count_id: id }, "198.51.100.20")))).flags.checkout
						?.metadata.variant_key,
				);
			}
			expect(seen.size, place.country).toBe(1);
		}
	});

	it("are split by their daily hash wherever they are, as PostHog's cookieless mode counts them: no country held apart, the address whole, a count id ignored", async () => {
		// The project's strict list does nothing unless it counts by country.
		for (const place of [
			{ country: "DE" },
			{ country: "AT", strict: ["AT"] },
			{ country: "BE" },
			{ country: "GB" },
			{ country: "FR" },
			{ country: "" },
			{ country: "US" },
		]) {
			const call = experimentEdge("visit_days", undefined, place);
			const seen = new Set<string | undefined>();
			for (const ip of addresses) {
				const { flags: answered } = await v3(await call(flagsV3({}, ip)));
				expect(answered.checkout?.reason.code, JSON.stringify(place)).not.toBe(
					"cookieless_control",
				);
				seen.add(answered.checkout?.metadata.variant_key);
			}
			// The addresses share a network: split all the same, since none is cut.
			expect(seen, JSON.stringify(place)).toEqual(new Set(["control", "test"]));
		}
		// One address is one visitor, whatever count id their browser holds from before.
		const british = experimentEdge("visit_days", undefined, { country: "GB" });
		const one = new Set<string | undefined>();
		for (const i of addresses.keys()) {
			one.add(
				(
					await v3(
						await british(
							flagsV3({ count_id: `countcookie-${String(i).padStart(8, "0")}` }, "198.51.100.20"),
						),
					)
				).flags.checkout?.metadata.variant_key,
			);
		}
		expect(one.size).toBe(1);
	});

	it("are told nothing of a carry: a cookieless request asking for one is answered as cookieless", async () => {
		const call = experimentEdge("visit_days");
		const answer = await v3(
			await call(flagsV3({ cookieless_carry: true }, addresses[0] as string)),
		);
		expect(answer.cookielessCarry).toBeUndefined();
	});
});

describe("cookieless visitors in an experiment that keeps visits", () => {
	it("are drawn where the project keeps visits, answered what to keep, and shown it again", async () => {
		const call = experimentEdge("visits", undefined, { country: "GB" });
		const seen = new Set<string | undefined>();
		for (const ip of addresses) {
			const drawn = await v3(await call(flagsV3({ visit: {} }, ip)));
			const shown = drawn.flags.checkout?.metadata.variant_key;
			expect(drawn.flags.checkout?.reason.code).toBe("experiment_split");
			expect(drawn.visit).toEqual({ "7": shown });
			seen.add(shown);
			// Kept: shown again, whatever the day's hash would split them to.
			const again = await v3(await call(flagsV3({ visit: drawn.visit }, ip)));
			expect(again.flags.checkout?.metadata.variant_key).toBe(shown);
			expect(again.visit).toEqual(drawn.visit);
		}
		expect(seen).toEqual(new Set(["control", "test"]));
	});

	it("are held in its control, nothing kept, elsewhere, in a strict country, and without a client that keeps one, where the project counts by country", async () => {
		for (const [place, body] of [
			[{ country: "DE" }, { visit: {} }],
			[{ country: "IT" }, { visit: { "7": "test" } }],
			[{ country: "DE", visit: ["DE"] }, { visit: {} }],
			[{}, { visit: {} }],
			[{ country: "GB" }, {}],
			[{ country: "GB", visit: [] }, { visit: {} }],
		] as const) {
			const call = byCountryEdge("visits", undefined, {
				...("country" in place ? { country: place.country } : {}),
				...("visit" in place ? { visit: [...place.visit] } : {}),
			});
			const answer = await v3(await call(flagsV3(body, addresses[0] as string)));
			expect(answer.flags.checkout).toMatchObject({
				reason: { code: "cookieless_control" },
				metadata: { variant_key: "control" },
			});
			expect(answer.visit).toBeUndefined();
		}
	});

	it("is sealed with the visit at a yes, and shown to the person after it, wherever they ask from", async () => {
		const project = `carry-visit-${++projects}`;
		const call = experimentEdge("visits", project, { country: "FR" });
		for (const [i, ip] of addresses.entries()) {
			const kept = i % 2 === 0 ? "test" : "control";
			const yes = await v3(
				await call(
					flagsV3({ distinct_id: `anon-v-${i}`, cookieless_carry: true, visit: { "7": kept } }, ip),
				),
			);
			expect(yes.flags.checkout?.metadata.variant_key).toBe(kept);
			expect(yes.visit).toBeUndefined();
			const elsewhere = experimentEdge("visits", project, { country: "US" });
			const after = await v3(
				await elsewhere(
					flagsV3({ distinct_id: `anon-v-${i}`, cookieless_carry: yes.cookielessCarry }, ip),
				),
			);
			expect(after.flags.checkout?.metadata.variant_key).toBe(kept);
		}
	});

	it("holds a visitor who said yes where no visit is kept, as `control` does", async () => {
		const call = experimentEdge("visits", undefined, { country: "ES" });
		const yes = await v3(
			await call(
				flagsV3(
					{ distinct_id: "anon-es", cookieless_carry: true, visit: { "7": "test" } },
					addresses[3] as string,
				),
			),
		);
		expect(yes.flags.checkout?.reason.code).toBe("cookieless_control");
	});
});

/** A router's flag: experiment 40, its route `brand` (ad group 111) showing `brand_hero`, 10% held out. */
const routerFlag = stored(9, "router-hero", {
	version: 2,
	return_type: "string",
	default_value: null,
	rules: [
		{
			id: ruleId(9),
			rule_type: "experiment",
			targeting: {
				properties: [
					{ type: "person", key: "$request.ad_group", operator: "exact", value: ["111"] },
				],
			},
			experiment_id: 40,
			paused: false,
			rollout_percentage: 100,
			on_rollout_miss: "return_default",
			assignment_algorithm: "sha1_60_v1",
			seed: "route-brand",
			metadata: { router: true, route: "brand" },
			holdout: { id: 4, exclusion_percentage: 10, seed: "router-holdout" },
			variants: [
				{ key: "control", weight: 0, value: "standard" },
				{ key: "brand_hero", weight: 100, value: "brand" },
			],
		},
	],
} as Config);

/** An edge whose router 40 runs, carrying its routes in links unless `mode` says otherwise. */
function routerEdge(project: string, country: string, mode: "links" | "control" = "links") {
	const port: FlagsPort = {
		definitions: async (now): Promise<Definitions> => ({
			flags: [routerFlag],
			cohorts: [],
			tallies: [],
			tallyZone: "UTC",
			surveys: [],
			surveysOptIn: false,
			groupTypes: {},
			cookielessExperiments: { "40": { mode, control: "control" } },
			revision: 1,
			read_at: now,
		}),
		person: async () => null,
		timezone: "UTC",
		geoip: country === "" ? {} : { $geoip_country_code: country },
	};
	return (request: Request) =>
		handleRequest(request, {
			deps: { tenants: new StaticTenantResolver(TOKEN, project) } as unknown as IngestDeps,
			flags: () => port,
			cookieless: {
				store: objectCookielessStore(env.COOKIELESS),
				mode: async () => 2,
				timezone: () => "UTC",
			},
		});
}

const LANDED = { url: `${SITE}/landing?plv_ag=111` };
const LATER = { url: `${SITE}/pricing` };

describe("cookieless visitors and a router carrying its routes in links", () => {
	it("are routed on landing in any country, answered what to carry, and shown it on a later page", async () => {
		for (const country of ["DE", "GB", "IT", ""]) {
			const call = routerEdge(`links-${++projects}`, country);
			const carried = new Set<string>();
			for (const ip of addresses) {
				const landed = await v3(await call(flagsV3({ links: {}, page: LANDED }, ip)));
				expect(landed.flags["router-hero"]?.reason.code).toBe("router");
				const links = (landed as V3 & { links?: Record<string, string> }).links;
				const shown = landed.flags["router-hero"]?.metadata.variant_key;
				expect(links).toEqual({ "40": shown === "control" ? "brand.~h" : "brand.brand_hero" });
				carried.add(links?.["40"] ?? "");
				// A later page names no ad: the route its links carry decides it.
				const later = await v3(await call(flagsV3({ links, page: LATER }, ip)));
				expect(later.flags["router-hero"]?.metadata.variant_key).toBe(shown);
				expect(later.flags["router-hero"]?.reason.code).toBe("router");
			}
			expect(carried.has("brand.brand_hero")).toBe(true);
		}
	});

	it("are held in its control by a client that carries none, and by a router keeping no links", async () => {
		const none = routerEdge(`links-${++projects}`, "GB");
		const held = await v3(await none(flagsV3({ page: LANDED }, addresses[0] as string)));
		expect(held.flags["router-hero"]?.reason.code).toBe("cookieless_control");
		expect((held as V3 & { links?: unknown }).links).toBeUndefined();
		const control = routerEdge(`links-${++projects}`, "GB", "control");
		const kept = await v3(
			await control(flagsV3({ links: { "40": "brand.brand_hero" }, page: LATER }, "198.51.100.9")),
		);
		expect(kept.flags["router-hero"]?.reason.code).not.toBe("router");
	});

	it("keep the carried route after a yes, sealed with the visit, wherever they ask from", async () => {
		const project = `links-carry-${++projects}`;
		const call = routerEdge(project, "DE");
		const yes = await v3(
			await call(
				flagsV3(
					{
						distinct_id: "anon-links",
						cookieless_carry: true,
						links: { "40": "brand.brand_hero" },
						page: LATER,
					},
					addresses[2] as string,
				),
			),
		);
		expect(yes.flags["router-hero"]?.metadata.variant_key).toBe("brand_hero");
		const after = await v3(
			await routerEdge(
				project,
				"US",
			)(
				flagsV3(
					{ distinct_id: "anon-links", cookieless_carry: yes.cookielessCarry, page: LATER },
					addresses[2] as string,
				),
			),
		);
		expect(after.flags["router-hero"]?.metadata.variant_key).toBe("brand_hero");
	});
});

describe("a cookieless visit carried over at a yes", () => {
	it("keeps the bucket the count cookie's id gave, where it counted the visit (by country)", async () => {
		const call = byCountryEdge("visit_days", undefined, { country: "GB" });
		for (const i of addresses.keys()) {
			const count = `countcookie-${String(i).padStart(8, "0")}`;
			const before = (await v3(await call(flagsV3({ count_id: count }, "198.51.100.20")))).flags
				.checkout?.metadata.variant_key;
			const yes = await v3(
				await call(
					flagsV3(
						{ distinct_id: `anon-gb-${i}`, cookieless_carry: true, count_id: count },
						"192.0.2.9",
					),
				),
			);
			expect(yes.flags.checkout?.metadata.variant_key).toBe(before);
			expect(yes.cookielessCarry).toMatch(/^c2\./u);
		}
	});

	it("holds a person in the control where no visitor was made of their visit, by their own id (by country)", async () => {
		const call = byCountryEdge("visit_days", undefined, { country: "BE" });
		const yes = await v3(
			await call(
				flagsV3({ distinct_id: "anon-be", cookieless_carry: true }, addresses[4] as string),
			),
		);
		expect(yes.flags.checkout?.reason.code).toBe("cookieless_control");
		expect(yes.cookielessCarry).toMatch(/^c2\./u);
		const later = await v3(
			await call(
				flagsV3({ distinct_id: "anon-be", cookieless_carry: yes.cookielessCarry }, "192.0.2.1"),
			),
		);
		expect(later.flags.checkout?.reason.code).toBe("cookieless_control");
	});

	it("keeps the bucket their daily hash gave in a country a project counting by country would hold apart", async () => {
		const call = experimentEdge("visit_days", undefined, { country: "DE" });
		const seen = new Set<string | undefined>();
		for (const [i, ip] of addresses.entries()) {
			const before = (await v3(await call(flagsV3({}, ip)))).flags.checkout?.metadata.variant_key;
			const yes = await v3(
				await call(flagsV3({ distinct_id: `anon-de-hash-${i}`, cookieless_carry: true }, ip)),
			);
			expect(yes.flags.checkout?.metadata.variant_key).toBe(before);
			expect(yes.flags.checkout?.reason.code).not.toBe("cookieless_control");
			seen.add(before);
		}
		expect(seen).toEqual(new Set(["control", "test"]));
	});

	it("keeps the visitor's bucket: the yes's request and every one after answer as the visit did", async () => {
		const call = experimentEdge("visit_days");
		for (const [i, ip] of addresses.entries()) {
			const before = (await v3(await call(flagsV3({}, ip)))).flags.checkout?.metadata.variant_key;
			const yes = await v3(
				await call(flagsV3({ distinct_id: `anon-${i}`, cookieless_carry: true }, ip)),
			);
			expect(yes.flags.checkout?.metadata.variant_key).toBe(before);
			expect(yes.cookielessCarry).toMatch(/^c2\./u);
			// Later, from another network and browser: the sealed visit, not the request, decides.
			const later = await v3(
				await call(
					flagsV3(
						{ distinct_id: `anon-${i}`, cookieless_carry: yes.cookielessCarry },
						"192.0.2.200",
						{ "user-agent": "Another/1.0" },
					),
				),
			);
			expect(later.flags.checkout?.metadata.variant_key).toBe(before);
			expect(later.cookielessCarry).toBeUndefined();
		}
	});

	it("holds the visitor in the control of an experiment holding them out when they said yes, while it runs", async () => {
		const project = `carry-held-${++projects}`;
		const running = experimentEdge("control", project);
		const yes = await v3(
			await running(
				flagsV3({ distinct_id: "anon-held", cookieless_carry: true }, addresses[1] as string),
			),
		);
		expect(yes.flags.checkout).toMatchObject({
			reason: { code: "cookieless_control" },
			value: "standard",
		});
		const after = await v3(
			await running(
				flagsV3(
					{ distinct_id: "anon-held", cookieless_carry: yes.cookielessCarry },
					addresses[1] as string,
				),
			),
		);
		expect(after.flags.checkout?.reason.code).toBe("cookieless_control");
		// Once it no longer runs, they are split by the visit's hash like anyone.
		const ended = experimentEdge("ended", project);
		const split = await v3(
			await ended(
				flagsV3(
					{ distinct_id: "anon-held", cookieless_carry: yes.cookielessCarry },
					addresses[1] as string,
				),
			),
		);
		expect(split.flags.checkout?.reason.code).toBe("experiment_split");
	});

	it("holds a visitor who said yes in a strict country in the control of every experiment running then (by country)", async () => {
		const project = `carry-strict-${++projects}`;
		const running = byCountryEdge("visit_days", project, { country: "DE" });
		for (const [i, ip] of addresses.entries()) {
			const yes = await v3(
				await running(flagsV3({ distinct_id: `anon-de-${i}`, cookieless_carry: true }, ip)),
			);
			expect(yes.flags.checkout?.reason.code).toBe("cookieless_control");
			// Carried on: held by the sealed visit, wherever they ask from next.
			const elsewhere = byCountryEdge("visit_days", project, { country: "FR" });
			const after = await v3(
				await elsewhere(
					flagsV3({ distinct_id: `anon-de-${i}`, cookieless_carry: yes.cookielessCarry }, ip),
				),
			);
			expect(after.flags.checkout?.reason.code).toBe("cookieless_control");
		}
	});

	it("is a token the client cannot read, that opens for no other project", async () => {
		const call = experimentEdge("visit_days", "carry-one");
		const yes = await v3(
			await call(
				flagsV3({ distinct_id: "anon-x", cookieless_carry: true }, addresses[2] as string),
			),
		);
		const other = experimentEdge("visit_days", "carry-two");
		const own = (await v3(await other(flagsV3({ distinct_id: "anon-x" }, addresses[2] as string))))
			.flags.checkout?.metadata.variant_key;
		const elsewhere = await v3(
			await other(
				flagsV3(
					{ distinct_id: "anon-x", cookieless_carry: yes.cookielessCarry },
					addresses[2] as string,
				),
			),
		);
		expect(elsewhere.flags.checkout?.metadata.variant_key).toBe(own);
	});

	it("carries nothing, and refuses nothing, where the hash cannot be made", async () => {
		const call = experimentEdge("visit_days");
		const own = (await v3(await call(flagsV3({ distinct_id: "anon-y" }, addresses[3] as string))))
			.flags.checkout?.metadata.variant_key;
		const noOrigin = new Request(`${ORIGIN}/flags/?v=3`, {
			method: "POST",
			body: JSON.stringify({ token: TOKEN, distinct_id: "anon-y", cookieless_carry: true }),
			headers: {
				"content-type": "application/json",
				"cf-connecting-ip": addresses[3] as string,
				"user-agent": UA,
			},
		});
		const answer = await v3(await call(noOrigin));
		expect(answer.cookielessCarry).toBeUndefined();
		expect(answer.flags.checkout?.metadata.variant_key).toBe(own);
	});
});
