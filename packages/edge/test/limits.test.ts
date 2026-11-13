/**
 * Public ingest's limits (API.md §3.10), as an SDK meets them: rate limits on
 * capture, flags and replay, each counted as `limits.ts` counts it; a
 * project over its daily quota, answered as PostHog answers one; and a batch
 * of more events than a request may carry.
 */

import type { IngestDeps, PersonOutcome, PersonRef, Tenant } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import {
	addressOf,
	clientAddress,
	EVENTS_PER_UNIT,
	handleRequest,
	RATE_UNIT,
	type RateLimitBinding,
	rateLimits,
	ROW_BYTES_PER_UNIT,
	shareLimiter,
} from "../src/index.ts";

const TOKEN = "phc_limits";
const ORIGIN = "https://ingest.example.test/posthog";

/** A binding as Cloudflare's behaves within one window: each key's count against the unit. */
function binding(limit = RATE_UNIT) {
	const counts = new Map<string, number>();
	const fake: RateLimitBinding & { counts: Map<string, number> } = {
		counts,
		limit: async ({ key }) => {
			const n = (counts.get(key) ?? 0) + 1;
			counts.set(key, n);
			return { success: n <= limit };
		},
	};
	return fake;
}

const TENANT: Tenant = { project_id: "p", enabled: true, quota: null };

function deps(
	options: {
		tenant?: Partial<Tenant>;
		emitted?: string[];
		exceptions?: unknown[];
		/** Every visitor's person, as their events are stamped with them. */
		person?: Record<string, unknown>;
	} = {},
): IngestDeps {
	return {
		tenants: {
			byToken: async (token) => (token === TOKEN ? { ...TENANT, ...options.tenant } : null),
		},
		people: {
			touches: 0,
			process: async (_project, distinctId, steps): Promise<PersonOutcome> => ({
				results: steps.map(() => ({
					person_id: `person_${distinctId}`,
					properties: options.person ?? {},
					created_at: 0,
				})),
				cached: false,
			}),
			lookup: async (): Promise<PersonRef | null> => null,
		},
		sink: {
			emit: async (events) => {
				options.emitted?.push(...events.map((e) => e.event));
				return undefined;
			},
		},
		...(options.exceptions
			? {
					exceptions: {
						process: async (_project, events, context) => {
							options.exceptions?.push(context);
							return events.map(() => ({ kind: "dropped" as const }));
						},
					},
				}
			: {}),
		meter: { record: () => {} },
		clock: { now: () => Date.now() },
	};
}

const event = (n: number) => ({
	event: "e",
	uuid: crypto.randomUUID(),
	distinct_id: `visitor_${n}`,
	properties: {},
});

function capture(events: number, headers: Record<string, string> = {}): Request {
	return new Request(`${ORIGIN}/batch/`, {
		method: "POST",
		headers: { "cf-connecting-ip": "203.0.113.7", ...headers },
		body: JSON.stringify({
			api_key: TOKEN,
			batch: Array.from({ length: events }, (_, n) => event(n)),
		}),
	});
}

function v1(events: number): Request {
	return new Request(`${ORIGIN}/i/v1/analytics/events`, {
		method: "POST",
		body: JSON.stringify({
			created_at: new Date().toISOString(),
			batch: Array.from({ length: events }, (_, n) => ({
				...event(n),
				timestamp: new Date().toISOString(),
			})),
		}),
		headers: {
			authorization: `Bearer ${TOKEN}`,
			"content-type": "application/json",
			"user-agent": "t",
			"cf-connecting-ip": "203.0.113.7",
			"PostHog-Sdk-Info": "posthog-node/5.52.4",
			"PostHog-Attempt": "1",
			"PostHog-Request-Id": crypto.randomUUID(),
			"PostHog-Request-Timestamp": new Date().toISOString(),
		},
	});
}

const flags = () =>
	new Request(`${ORIGIN}/flags/?v=3`, {
		method: "POST",
		headers: { "cf-connecting-ip": "203.0.113.7", "content-type": "application/json" },
		body: JSON.stringify({ token: TOKEN, distinct_id: "visitor" }),
	});

const snapshot = () =>
	new Request(`${ORIGIN}/s/`, {
		method: "POST",
		headers: { "cf-connecting-ip": "203.0.113.7", "content-type": "application/json" },
		body: JSON.stringify([
			{
				event: "$snapshot",
				uuid: crypto.randomUUID(),
				properties: {
					distinct_id: "visitor",
					token: TOKEN,
					$session_id: crypto.randomUUID(),
					$window_id: crypto.randomUUID(),
					$snapshot_data: [{ type: 3, data: { source: 1 }, timestamp: Date.now() }],
				},
			},
		]),
	});

describe("rateLimits", () => {
	const always = () => 0;

	it("counts a request on one of a limit's keys of a unit each, and refuses past the unit", async () => {
		const held = binding();
		const limits = rateLimits(held, { project: 200, client: false, random: always });
		const request = capture(1);
		for (let n = 0; n < RATE_UNIT; n++) expect(await limits.admit(TENANT, request, 1)).toBeNull();
		// Its key `#0` is full; the project's other, `#1`, is not counted on here.
		expect(await limits.admit(TENANT, request, 1)).toEqual({ scope: "project", retryAfter: 60 });
		expect([...held.counts.keys()]).toEqual(["p:p#0"]);
	});

	it("spreads a limit of many units over as many keys", async () => {
		const held = binding();
		let pick = 0;
		const limits = rateLimits(held, {
			project: 12_000,
			client: false,
			// Each request on the next key, as the random choice spreads them.
			random: () => (pick++ % 120) / 120,
		});
		for (let n = 0; n < 12_000; n++) {
			expect(await limits.admit(TENANT, capture(1), 1)).toBeNull();
		}
		expect(held.counts.size).toBe(120);
		expect(await limits.admit(TENANT, capture(1), 1)).not.toBeNull();
	});

	it("counts a request once for each hundred events it carries", async () => {
		const held = binding();
		const limits = rateLimits(held, { project: 100, client: false, random: always });
		expect(await limits.admit(TENANT, capture(1), 1_000)).toBeNull();
		expect(held.counts.get("p:p#0")).toBe(1_000 / EVENTS_PER_UNIT);
		// A browser's batch, a hundred at most, counts once.
		expect(await limits.admit(TENANT, capture(1), 100)).toBeNull();
		expect(held.counts.get("p:p#0")).toBe(11);
	});

	it("counts a request's own bytes against its address beside its events: once for each 250 KB, where that is more", async () => {
		expect(ROW_BYTES_PER_UNIT).toBe(250_000);
		const held = binding(10_000);
		const limits = rateLimits(held, { project: 100, client: 100, random: always });
		const address = "c:p:203.0.113.7#0";
		// A browser's batch: tens of events, tens of kilobytes. Once, as it was.
		expect(await limits.admit(TENANT, capture(1), 30, 90_000)).toBeNull();
		expect(held.counts.get(address)).toBe(1);
		// A unit exactly is one; a byte past it, two.
		await limits.admit(TENANT, capture(1), 1, ROW_BYTES_PER_UNIT);
		await limits.admit(TENANT, capture(1), 1, ROW_BYTES_PER_UNIT + 1);
		expect(held.counts.get(address)).toBe(1 + 1 + 2);
		// The largest body capture takes, 8 MiB, though it carries a few events: 34.
		await limits.admit(TENANT, capture(1), 16, 8 * 1024 * 1024);
		expect(held.counts.get(address)).toBe(4 + 34);
		// A thousand small events count by their number, as they did: 10.
		await limits.admit(TENANT, capture(1), 1_000, 35_000);
		expect(held.counts.get(address)).toBe(38 + 10);
		// The project's limit counts requests and events only, as it did.
		expect(held.counts.get("p:p#0")).toBe(1 + 1 + 1 + 1 + 10);
	});

	it("charges an address what its events carried of their persons, after the fact: the counts they add to what the request was admitted for", async () => {
		const held = binding();
		const limits = rateLimits(held, { project: 100, client: 100, random: always });
		const address = addressOf("203.0.113.7");
		const key = "c:p:203.0.113.7#0";
		// A site's batch, thirty events of a 3 KB person in a 30 KB body: its one count covers them.
		expect(await limits.charge?.(TENANT, address, 90_000, 30, 30_000)).toBe(true);
		// Up to a unit of rows between body and persons, nothing; a byte past it, one more.
		expect(await limits.charge?.(TENANT, address, ROW_BYTES_PER_UNIT - 30_000, 30, 30_000)).toBe(
			true,
		);
		expect(held.counts.size).toBe(0);
		expect(await limits.charge?.(TENANT, address, ROW_BYTES_PER_UNIT - 29_999, 30, 30_000)).toBe(
			true,
		);
		expect(held.counts.get(key)).toBe(1);
		// What one request may be stamped with, 8 MB, by a few events: 32 counts, less the one it had.
		expect(await limits.charge?.(TENANT, address, 8_000_000, 16)).toBe(true);
		expect(held.counts.get(key)).toBe(1 + 31);
		// A thousand events were admitted for ten counts: 2.5 MB of rows are theirs already.
		expect(await limits.charge?.(TENANT, address, 2_500_000, 1_000)).toBe(true);
		expect(held.counts.get(key)).toBe(32);
		expect([...held.counts.keys()]).toEqual([key]);
		// Past the address's limit, false: its next requests are refused, as any over it.
		expect(await limits.charge?.(TENANT, address, 8_000_000, 16)).toBe(true);
		expect(await limits.charge?.(TENANT, address, 8_000_000, 16)).toBe(true);
		expect(await limits.charge?.(TENANT, address, 8_000_000, 16)).toBe(false);
		expect(await limits.admit(TENANT, capture(1), 1)).toEqual({ scope: "client", retryAfter: 60 });
		// No address, a site's own server's, or no limit for clients: never counted.
		const none = binding();
		const unlimited = rateLimits(none, { client: false });
		expect(await limits.charge?.(TENANT, null, 8_000_000, 16)).toBe(true);
		expect(await unlimited.charge?.(TENANT, address, 8_000_000, 16)).toBe(true);
		expect(none.counts.size).toBe(0);
	});

	it("holds a limit under a unit by counting each request more than once", async () => {
		const held = binding();
		const limits = rateLimits(held, { project: 50, client: false, random: always });
		for (let n = 0; n < 50; n++) expect(await limits.admit(TENANT, capture(1), 1)).toBeNull();
		expect(await limits.admit(TENANT, capture(1), 1)).not.toBeNull();
	});

	it("takes a project's own limits over the deployment's, false for none", async () => {
		const held = binding();
		const limits = rateLimits(held, { project: 100, client: 100, random: always });
		const unlimited = { ...TENANT, rate_limit: false as const, client_rate_limit: false as const };
		for (let n = 0; n < 500; n++) expect(await limits.admit(unlimited, capture(1), 1)).toBeNull();
		expect(held.counts.size).toBe(0);
		const doubled = { ...TENANT, rate_limit: 200, client_rate_limit: false as const };
		const two = rateLimits(held, { project: 100, client: false, random: () => 0.9 });
		expect(await two.admit(doubled, capture(1), 1)).toBeNull();
		expect(held.counts.has("p:p#1")).toBe(true);
	});

	it("refuses a client over its own limit before counting it against the project", async () => {
		const held = binding();
		const limits = rateLimits(held, { project: 1_000, client: 100, random: always });
		for (let n = 0; n < 100; n++) expect(await limits.admit(TENANT, capture(1), 1)).toBeNull();
		expect(await limits.admit(TENANT, capture(1), 1)).toEqual({ scope: "client", retryAfter: 60 });
		expect(held.counts.get("p:p#0")).toBe(100);
		// Another address, its own count: refused by the project's key it was counted on, now full.
		const other = capture(1, { "cf-connecting-ip": "198.51.100.9" });
		expect(await limits.admit(TENANT, other, 1)).toEqual({ scope: "project", retryAfter: 60 });
		expect(held.counts.get("c:p:198.51.100.9#0")).toBe(1);
	});

	it("leaves the client's limit out where there is no address, as for a site's own Worker", async () => {
		const held = binding();
		const limits = rateLimits(held, { project: false, client: 100, random: always });
		const request = new Request(`${ORIGIN}/batch/`, { method: "POST", body: "{}" });
		for (let n = 0; n < 200; n++) expect(await limits.admit(TENANT, request, 1)).toBeNull();
		expect(held.counts.size).toBe(0);
	});
});

describe("shareLimiter", () => {
	it("counts a share link's view once on its own key, a limit under a unit more than once", async () => {
		const fake = binding();
		const limiter = shareLimiter(fake, () => 0);
		for (let i = 0; i < 10; i++) expect(await limiter.take("share-wrong:t", 10)).toBe(true);
		expect(await limiter.take("share-wrong:t", 10)).toBe(false);
		// Ten a minute is each counted ten times against the unit, on a key of its own.
		expect([...fake.counts.keys()]).toEqual(["share-wrong:t#0"]);
		expect(await limiter.take("share-link:t", 1_200)).toBe(true);
		expect(fake.counts.get("share-link:t#0")).toBe(1);
		expect(
			limiter.address(
				new Request("https://x.test/", { headers: { "cf-connecting-ip": "2001:db8::1" } }),
			),
		).toBe("2001:db8:0:0::/64");
	});
});

describe("clientAddress", () => {
	const of = (ip: string) =>
		clientAddress(new Request(ORIGIN, { headers: { "cf-connecting-ip": ip } }));

	it("keys an IPv4 address as itself", () => {
		expect(of("203.0.113.7")).toBe("203.0.113.7");
	});

	it("keys an IPv6 address by its /64, which one machine is given whole", () => {
		expect(of("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
		expect(of("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
		expect(of("2001:DB8:1:2:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
		expect(of("2001:db8::1")).toBe("2001:db8:0:0::/64");
	});

	it("keys an IPv4 address carried in IPv6 as the IPv4 address", () => {
		expect(of("::ffff:203.0.113.7")).toBe("203.0.113.7");
	});

	it("says none where the header does not", () => {
		expect(clientAddress(new Request(ORIGIN))).toBeNull();
	});
});

describe("a request over its rate limit", () => {
	const full = () => {
		const held = binding(0);
		return rateLimits(held, { project: 100, client: 100, random: () => 0 });
	};

	it("is answered 429 on capture, with when to try again, and nothing stored", async () => {
		const emitted: string[] = [];
		const response = await handleRequest(capture(2), {
			deps: deps({ emitted }),
			limits: full(),
		});
		expect(response.status).toBe(429);
		expect(response.headers.get("retry-after")).toBe("60");
		expect(response.headers.get("access-control-expose-headers")).toContain("Retry-After");
		expect(await response.text()).toBe("rate limited");
		expect(emitted).toEqual([]);
	});

	it("is answered 429 over Capture V1, in its error's shape", async () => {
		const response = await handleRequest(v1(2), { deps: deps(), limits: full() });
		expect(response.status).toBe(429);
		expect(response.headers.get("retry-after")).toBe("60");
		expect(await response.json()).toMatchObject({ error: "rate_limited" });
	});

	it("is answered on /flags as PostHog's flags service answers its own limit", async () => {
		const response = await handleRequest(flags(), { deps: deps(), limits: full() });
		expect(response.status).toBe(429);
		expect(response.headers.get("retry-after")).toBe("60");
		expect(await response.json()).toEqual({
			type: "validation_error",
			code: "rate_limit_exceeded",
			detail: "Rate limit exceeded",
			attr: null,
		});
	});

	it("is answered 429 on /s/, before anything of the recording is read", async () => {
		const response = await handleRequest(snapshot(), {
			deps: deps({ tenant: { session_recording: { retention: "30d", console_logs: true } } }),
			limits: full(),
		});
		expect(response.status).toBe(429);
	});

	it("is what an address comes to whose few events carry megabytes of their persons: charged once stamped, refused the next time", async () => {
		// A megabyte of a person: a request's eight events carry 8 MB of them, what one may.
		const person = { blob: "x".repeat(1_000_000 - 11) };
		const held = binding();
		const options = () => ({
			deps: deps({ person }),
			limits: rateLimits(held, { project: false, client: 100, random: () => 0 }),
		});
		const limits = options();
		// Each: one count as it is admitted, 32 more once its rows are known. Three are 99 of the 100.
		for (let n = 0; n < 3; n++) {
			expect((await handleRequest(capture(8), limits)).status).toBe(200);
		}
		expect(held.counts.get("c:p:203.0.113.7#0")).toBe(3 * 33);
		// The fourth is admitted on the last unit, stored, and takes the address past its limit.
		expect((await handleRequest(capture(8), limits)).status).toBe(200);
		const refused = await handleRequest(capture(1), limits);
		expect(refused.status).toBe(429);
		// Over Capture V1 the same charge.
		const v1Held = binding();
		const over = {
			deps: deps({ person }),
			limits: rateLimits(v1Held, { project: false, client: 100, random: () => 0 }),
		};
		expect((await handleRequest(v1(8), over)).status).toBe(200);
		expect(v1Held.counts.get("c:p:203.0.113.7#0")).toBe(33);
	});

	it("charges a site's batch nothing more than it did: thirty events of a visitor of 3 KB are a request, once", async () => {
		const held = binding();
		const limits = {
			deps: deps({ person: { plan: "pro", notes: "x".repeat(3_000) } }),
			limits: rateLimits(held, { project: false, client: 100, random: () => 0 }),
		};
		// Two requests of thirty events: 90 KB of their person each, within the count each was admitted for.
		expect((await handleRequest(capture(30), limits)).status).toBe(200);
		expect((await handleRequest(capture(30), limits)).status).toBe(200);
		expect(held.counts.get("c:p:203.0.113.7#0")).toBe(2);
	});

	it("charges an address the rows its heatmap points make, as it does its events' persons", async () => {
		const held = binding();
		const rows: unknown[] = [];
		const options = {
			deps: {
				...deps({ tenant: { heatmaps_opt_in: true } }),
				heatmaps: { emit: async (given: unknown[]) => void rows.push(...given) },
			},
			limits: rateLimits(held, { project: false, client: 100, random: () => 0 }),
		};
		const points = (url: string, count: number) =>
			new Request(`${ORIGIN}/batch/`, {
				method: "POST",
				headers: { "cf-connecting-ip": "203.0.113.7" },
				body: JSON.stringify({
					api_key: TOKEN,
					batch: [
						{
							event: "$$heatmap",
							distinct_id: "visitor",
							properties: {
								$session_id: "session",
								$viewport_width: 1280,
								$viewport_height: 720,
								$heatmap_data: {
									[url]: Array.from({ length: count }, (_, i) => ({
										x: i,
										y: i,
										target_fixed: false,
										type: "click",
									})),
								},
							},
						},
					],
				}),
			});
		// A page's own: thirty points under its URL, some 9 KB of rows. The request's one count.
		expect((await handleRequest(points("https://shop.example/pricing", 30), options)).status).toBe(
			200,
		);
		expect(rows).toHaveLength(30);
		expect(held.counts.get("c:p:203.0.113.7#0")).toBe(1);
		// Five hundred points under 4 KB of a URL: 2 MB of rows from 25 KB of request. Nine counts, less its one.
		const long = `https://shop.example/${"p".repeat(4_000 - 21)}`;
		expect((await handleRequest(points(long, 500), options)).status).toBe(200);
		expect(rows).toHaveLength(530);
		const each = 4_000 + "visitor".length + "session".length + "click".length + 250;
		expect(Math.ceil((500 * each) / ROW_BYTES_PER_UNIT)).toBe(9);
		expect(held.counts.get("c:p:203.0.113.7#0")).toBe(1 + 1 + 8);
	});

	it("is not counted where the token names no project, which is refused as before", async () => {
		const held = binding(0);
		const limits = rateLimits(held, { project: 100, client: 100 });
		const request = new Request(`${ORIGIN}/batch/`, {
			method: "POST",
			body: JSON.stringify({ api_key: "phc_nobody", batch: [event(1)] }),
		});
		const response = await handleRequest(request, { deps: deps(), limits });
		expect(response.status).toBe(401);
		expect(held.counts.size).toBe(0);
	});

	it("goes on where no limits are bound", async () => {
		const emitted: string[] = [];
		const response = await handleRequest(capture(2), { deps: deps({ emitted }) });
		expect(response.status).toBe(200);
		expect(emitted).toEqual(["e", "e"]);
	});
});

describe("a project over its daily quota", () => {
	const over = { quota: { events_remaining: 0, over_limit: true } };

	it("has its events taken and dropped, as PostHog's capture answers a billing limit", async () => {
		const emitted: string[] = [];
		const response = await handleRequest(capture(2), { deps: deps({ tenant: over, emitted }) });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "Ok" });
		expect(emitted).toEqual([]);
		// Even a beacon is answered so, as PostHog's is.
		const beacon = await handleRequest(new Request(`${ORIGIN}/e/?beacon=1`, capture(1)), {
			deps: deps({ tenant: over }),
		});
		expect(beacon.status).toBe(200);
	});

	it("is told in remote config that recordings are quota limited, and records nothing", async () => {
		const response = await handleRequest(new Request(`${ORIGIN}/array/${TOKEN}/config`), {
			deps: deps({
				tenant: { ...over, session_recording: { retention: "30d", console_logs: true } },
			}),
			recordings: {} as never,
		});
		const config = (await response.json()) as Record<string, unknown>;
		expect(config.quotaLimited).toEqual(["recordings"]);
		expect(config.sessionRecording).toBe(false);
	});

	it("is told so in /flags' config too, and its flags are still evaluated", async () => {
		const response = await handleRequest(
			new Request(`${ORIGIN}/flags/?v=3&config=true`, {
				method: "POST",
				body: JSON.stringify({ token: TOKEN, distinct_id: "visitor" }),
			}),
			{ deps: deps({ tenant: over }) },
		);
		const body = (await response.json()) as Record<string, unknown>;
		expect(response.status).toBe(200);
		expect(body.quotaLimited).toEqual(["recordings"]);
		expect(body.flags).toEqual({});
		expect(body.errorsWhileComputingFlags).toBe(false);
	});

	it("is not told anything while it is under its quota", async () => {
		const response = await handleRequest(new Request(`${ORIGIN}/array/${TOKEN}/config`), {
			deps: deps({ tenant: { quota: { events_remaining: 5, over_limit: false } } }),
		});
		expect(await response.json()).not.toHaveProperty("quotaLimited");
	});
});

describe("a batch of more events than one request may carry", () => {
	it("is refused 413, which posthog-node answers by halving it", async () => {
		const response = await handleRequest(capture(1_001), { deps: deps() });
		expect(response.status).toBe(413);
		expect(await response.text()).toContain("1001 events");
		expect((await handleRequest(capture(1_000), { deps: deps() })).status).toBe(200);
	});

	it("is refused 413 over Capture V1, payload_too_large", async () => {
		const response = await handleRequest(v1(1_001), { deps: deps() });
		expect(response.status).toBe(413);
		expect(await response.json()).toMatchObject({ error: "payload_too_large" });
	});

	it("is refused 413 on /s/", async () => {
		const many = Array.from({ length: 1_001 }, () => ({
			event: "$snapshot",
			properties: { distinct_id: "v", token: TOKEN, $session_id: "s", $window_id: "w" },
		}));
		const response = await handleRequest(
			new Request(`${ORIGIN}/s/`, { method: "POST", body: JSON.stringify(many) }),
			{ deps: deps() },
		);
		expect(response.status).toBe(413);
	});
});

describe("an exception's request", () => {
	it("tells error tracking the page it came from, whose site's maps may be fetched", async () => {
		const exceptions: unknown[] = [];
		await handleRequest(
			new Request(`${ORIGIN}/batch/`, {
				method: "POST",
				headers: { origin: "https://www.example.com" },
				body: JSON.stringify({
					api_key: TOKEN,
					batch: [{ ...event(1), event: "$exception", properties: { $exception_list: [] } }],
				}),
			}),
			{ deps: deps({ exceptions }) },
		);
		expect(exceptions).toEqual([{ origin: "https://www.example.com" }]);
		const fromServer: unknown[] = [];
		await handleRequest(
			new Request(`${ORIGIN}/batch/`, {
				method: "POST",
				body: JSON.stringify({
					api_key: TOKEN,
					batch: [{ ...event(1), event: "$exception", properties: { $exception_list: [] } }],
				}),
			}),
			{ deps: deps({ exceptions: fromServer }) },
		);
		expect(fromServer).toEqual([{ origin: null }]);
	});
});
