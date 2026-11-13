/**
 * Capture's bot filter end to end (API.md §4.9): what a project's
 * `bot_filter` leaves out, marks and keeps, over both protocols, inline and
 * behind the queue; what it counts toward the project's day and audit; and
 * what the rate limits refuse, counted beside it.
 */

import type {
	BotTally,
	IngestDeps,
	PersonOutcome,
	PersonRef,
	Tenant,
	UsageRecord,
} from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import {
	type BotOptions,
	type CapturedBatch,
	handleRequest,
	type IngestLimits,
} from "../src/index.ts";

const TOKEN = "phc_bots";
const CHROME =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const GOOGLEBOT =
	"Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.7390.122 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const MALFORMED =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36";

/** A browser's headers, as Chrome sends its capture. */
const BROWSER_HEADERS = {
	"accept-language": "en-US,en;q=0.9",
	"sec-fetch-mode": "cors",
	"sec-fetch-site": "cross-site",
	"cf-connecting-ip": "203.0.113.9",
	"cf-ipcountry": "US",
};

function capture(tenant: Partial<Tenant> = {}, bots: BotOptions | null = { visitor: true }) {
	const emitted: Array<{ event: string; properties: Record<string, unknown> }> = [];
	const metered: UsageRecord[] = [];
	const taken: CapturedBatch[] = [];
	const deps: IngestDeps = {
		tenants: {
			byToken: async (token) =>
				token === TOKEN ? { project_id: "p", enabled: true, quota: null, ...tenant } : null,
		},
		people: {
			touches: 0,
			process: async (_project, distinctId, steps): Promise<PersonOutcome> => ({
				results: steps.map(() => ({
					person_id: `person_${distinctId}`,
					properties: {},
					created_at: 0,
				})),
				cached: false,
			}),
			lookup: async (): Promise<PersonRef | null> => null,
		},
		sink: {
			emit: async (events) => {
				emitted.push(
					...events.map((e) => ({
						event: e.event,
						properties: JSON.parse(e.properties) as Record<string, unknown>,
					})),
				);
				return {};
			},
		},
		meter: { record: (_project, usage) => void metered.push(usage) },
		clock: { now: () => Date.now() },
	};
	const tallies = () => metered.flatMap((usage) => (usage.bots ? [usage.bots] : []));
	const counted = () =>
		tallies()
			.flatMap((tally: BotTally) => tally.counts)
			.map((count) => `${count.verdict} ${count.reason} ${count.events}`);
	return {
		inline: { deps, ...(bots ? { bots } : {}) },
		queued: {
			deps,
			...(bots ? { bots } : {}),
			handoff: async (batch: CapturedBatch) => void taken.push(batch),
		},
		emitted,
		metered,
		taken,
		tallies,
		counted,
		names: () => emitted.map((e) => e.event),
		queuedNames: () => taken.flatMap((batch) => batch.payload.events.map((e) => e.event)),
	};
}

/** A browser library's event. */
function browserEvent(name: string, userAgent: string, properties: Record<string, unknown> = {}) {
	return {
		event: name,
		uuid: crypto.randomUUID(),
		distinct_id: `visitor-${userAgent.length}`,
		properties: { $lib: "web", $raw_user_agent: userAgent, $host: "shop.example", ...properties },
	};
}

function v0(
	events: unknown[],
	userAgent: string,
	headers: Record<string, string> = BROWSER_HEADERS,
): Request {
	return new Request("https://ingest.example.test/posthog/e/", {
		method: "POST",
		body: JSON.stringify({ api_key: TOKEN, batch: events }),
		headers: { "content-type": "application/json", "user-agent": userAgent, ...headers },
	});
}

function v1(
	events: Array<{ uuid: string; event: string; properties?: Record<string, unknown> }>,
	userAgent: string,
	sdk = "plovent-browser/0.1.0",
): Request {
	return new Request("https://ingest.example.test/posthog/i/v1/analytics/events", {
		method: "POST",
		body: JSON.stringify({
			created_at: new Date().toISOString(),
			batch: events.map((e) => ({
				distinct_id: "visitor",
				timestamp: new Date().toISOString(),
				...e,
			})),
		}),
		headers: {
			authorization: `Bearer ${TOKEN}`,
			"content-type": "application/json",
			"user-agent": userAgent,
			"PostHog-Sdk-Info": sdk,
			"PostHog-Attempt": "1",
			"PostHog-Request-Id": crypto.randomUUID(),
			"PostHog-Request-Timestamp": new Date().toISOString(),
			...BROWSER_HEADERS,
		},
	});
}

describe("a project's bot filter, by default", () => {
	it("leaves out a bot that says what it is, and keeps a person, as it came", async () => {
		const c = capture();
		const response = await handleRequest(v0([browserEvent("$pageview", CHROME)], CHROME), c.inline);
		expect(response.status).toBe(200);
		await handleRequest(v0([browserEvent("$pageview", GOOGLEBOT)], GOOGLEBOT), c.inline);
		expect(c.names()).toEqual(["$pageview"]);
		expect(c.emitted[0]?.properties.$browser_type).toBeUndefined();
		expect(c.counted()).toEqual(["dropped ua_bot 1"]);
	});

	it("answers a batch left out whole as taken, its bytes counted, its events held to the quota", async () => {
		const c = capture();
		const request = v0(
			[browserEvent("$pageview", GOOGLEBOT), browserEvent("$autocapture", GOOGLEBOT)],
			GOOGLEBOT,
		);
		const bytes = (await request.clone().text()).length;
		const response = await handleRequest(request, c.inline);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "Ok" });
		expect(c.emitted).toEqual([]);
		expect(c.metered).toEqual([
			{
				events: 0,
				bytes_in: bytes,
				do_touches: 0,
				bots: {
					counts: [{ verdict: "dropped", reason: "ua_bot", events: 2 }],
					names: [{ verdict: "dropped", name: "Googlebot", reason: "ua_bot", events: 2 }],
					networks: [{ verdict: "dropped", asn: null, as_organization: null, events: 2 }],
					samples: [
						{
							at: expect.any(Number),
							verdict: "dropped",
							reasons: ["ua_bot"],
							event: "$pageview",
							lib: "web",
							user_agent: GOOGLEBOT,
							host: "shop.example",
							country: "US",
							asn: null,
							as_organization: null,
							cloudflare_score: null,
						},
					],
				},
			},
		]);
	});

	it("marks what only looks like a bot, its page view as PostHog's SDKs mark one", async () => {
		const c = capture();
		await handleRequest(
			v0(
				[browserEvent("$pageview", MALFORMED), browserEvent("$autocapture", MALFORMED)],
				MALFORMED,
			),
			c.inline,
		);
		expect(c.names()).toEqual(["$bot_pageview", "$autocapture"]);
		expect(c.emitted[0]?.properties).toMatchObject({
			$browser_type: "bot",
			$bot_reason: "ua_impossible",
		});
		expect(c.counted()).toEqual(["marked ua_impossible 2"]);
		// Marked events are stored, and counted toward the day by ingest, not here.
		expect(c.metered.find((usage) => usage.bots)?.bytes_in).toBe(0);
	});

	it("marks an exception from a certain bot rather than leave it out: error tracking sees each", async () => {
		const c = capture();
		await handleRequest(v0([browserEvent("$exception", GOOGLEBOT)], GOOGLEBOT), c.inline);
		expect(c.names()).toEqual(["$exception"]);
		expect(c.counted()).toEqual(["marked ua_bot 1"]);
	});

	it("keeps what posthog-js was told to keep, marked", async () => {
		const c = capture();
		const headless =
			"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.6099.109 Safari/537.36";
		await handleRequest(
			v0([browserEvent("$pageview", headless, { $browser_type: "bot" })], headless),
			c.inline,
		);
		expect(c.names()).toEqual(["$bot_pageview"]);
		expect(c.emitted[0]?.properties.$bot_reason).toBe("ua_automation,client_bot");
		expect(c.counted()).toEqual(["marked ua_automation 1"]);
	});

	it("only marks a server SDK's event, by the visitor's user agent it forwards", async () => {
		const c = capture();
		const server = {
			event: "$pageview",
			distinct_id: "server-visitor",
			properties: { $lib: "posthog-node", $raw_user_agent: GOOGLEBOT },
		};
		const plain = {
			event: "$pageview",
			distinct_id: "server-visitor",
			properties: { $lib: "posthog-node" },
		};
		// A server's own request: no browser headers, from a cloud.
		await handleRequest(v0([server, plain], "posthog-node/5.55.0", {}), c.inline);
		expect(c.names()).toEqual(["$bot_pageview", "$pageview"]);
		expect(c.counted()).toEqual(["marked ua_bot 1"]);
	});
});

describe("a project's bot filter, as it says", () => {
	it("marks a certain bot too, at `mark`", async () => {
		const c = capture({ bot_filter: "mark" });
		await handleRequest(v0([browserEvent("$pageview", GOOGLEBOT)], GOOGLEBOT), c.inline);
		expect(c.names()).toEqual(["$bot_pageview"]);
		expect(c.emitted[0]?.properties).toMatchObject({ $browser_type: "bot", $bot_reason: "ua_bot" });
		expect(c.counted()).toEqual(["marked ua_bot 1"]);
	});

	it("reads nothing at `off`, nor where the deployment runs no filter", async () => {
		for (const c of [capture({ bot_filter: "off" }), capture({}, null)]) {
			await handleRequest(
				v0([browserEvent("$pageview", GOOGLEBOT), browserEvent("$pageview", MALFORMED)], GOOGLEBOT),
				c.inline,
			);
			expect(c.names()).toEqual(["$pageview", "$pageview"]);
			expect(c.metered.some((usage) => usage.bots)).toBe(false);
		}
	});

	it("reads nothing of a project over its quota, which ingest refuses whole", async () => {
		const c = capture({ quota: { events_remaining: 0, over_limit: true } });
		await handleRequest(v0([browserEvent("$pageview", GOOGLEBOT)], GOOGLEBOT), c.inline);
		expect(c.tallies()).toEqual([]);
	});
});

describe("bots behind the queue", () => {
	it("queues neither a left-out bot's events nor anything of a batch left out whole", async () => {
		const c = capture();
		await handleRequest(
			v0([browserEvent("$pageview", CHROME), browserEvent("$pageview", MALFORMED)], CHROME),
			c.queued,
		);
		// The second event's own agent is not its request's: only the event is read, and it marks.
		expect(c.queuedNames()).toEqual(["$pageview", "$bot_pageview"]);
		const response = await handleRequest(
			v0([browserEvent("$pageview", GOOGLEBOT)], GOOGLEBOT),
			c.queued,
		);
		expect(response.status).toBe(200);
		expect(c.taken).toHaveLength(1);
		expect(c.counted()).toEqual(["marked ua_impossible 1", "dropped ua_bot 1"]);
	});
});

describe("bots over Capture V1", () => {
	it("answers a left-out event ok, and a marked one ok, renamed", async () => {
		const c = capture();
		const [person, bot, marked] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
		const response = await handleRequest(
			v1(
				[
					{ uuid: person, event: "$pageview", properties: { $raw_user_agent: CHROME } },
					{ uuid: bot, event: "$pageview", properties: { $raw_user_agent: GOOGLEBOT } },
					{
						uuid: marked,
						event: "$pageview",
						properties: { $raw_user_agent: CHROME, $bot_signals: ["webdriver"] },
					},
				],
				CHROME,
			),
			c.inline,
		);
		expect(response.status).toBe(200);
		const { results } = (await response.json()) as { results: Record<string, unknown> };
		expect(results).toEqual({
			[person]: { result: "ok" },
			[bot]: { result: "ok" },
			[marked]: { result: "ok" },
		});
		expect(c.names()).toEqual(["$pageview", "$bot_pageview"]);
		expect(c.emitted[1]?.properties.$bot_reason).toBe("client_webdriver");
		expect(c.counted()).toEqual(["dropped ua_bot 1", "marked client_webdriver 1"]);
	});

	it("reads a server SDK's request as a server's", async () => {
		const c = capture();
		const uuid = crypto.randomUUID();
		await handleRequest(
			v1(
				[{ uuid, event: "$pageview", properties: {} }],
				"python-requests/2.32.3",
				"posthog-python/7.62.0",
			),
			c.inline,
		);
		expect(c.names()).toEqual(["$pageview"]);
		expect(c.tallies()).toEqual([]);
	});
});

describe("the request read for bots", () => {
	it("is not read where a proxy over the internet passed it on", async () => {
		const c = capture();
		// Its headers dropped and the proxy's network: as from a bot in a cloud, were they read.
		const forwarded = {
			"cf-connecting-ip": "198.51.100.1",
			"x-forwarded-for": "203.0.113.9, 198.51.100.1",
		};
		const request = v0([browserEvent("$pageview", CHROME)], CHROME, forwarded);
		Object.defineProperty(request, "cf", {
			value: {
				asn: 16509,
				asOrganization: "Amazon.com, Inc.",
				botManagement: { score: 1, verifiedBot: false },
			},
		});
		await handleRequest(request, c.inline);
		expect(c.names()).toEqual(["$pageview"]);
		const direct = v0([browserEvent("$pageview", CHROME)], CHROME, {
			"cf-connecting-ip": "203.0.113.9",
		});
		Object.defineProperty(direct, "cf", {
			value: {
				asn: 16509,
				asOrganization: "Amazon.com, Inc.",
				botManagement: { score: 1, verifiedBot: false },
			},
		});
		await handleRequest(direct, c.inline);
		expect(c.names()).toEqual(["$pageview", "$bot_pageview"]);
		expect(c.counted()).toEqual(["marked cloudflare_automated 1"]);
	});

	it("takes the visitor's Cloudflare verdict and network where the deployment gives them", async () => {
		const c = capture({}, { visitor: true, cloudflare: { score: 50, verifiedBot: true } });
		await handleRequest(v0([browserEvent("$pageview", CHROME)], CHROME), {
			...c.inline,
			network: { asn: 16509, asOrganization: "Amazon.com, Inc." },
		});
		expect(c.names()).toEqual([]);
		expect(c.tallies()[0]?.samples[0]).toMatchObject({
			reasons: ["cloudflare_verified_bot", "datacenter"],
			asn: 16509,
			as_organization: "Amazon.com, Inc.",
			cloudflare_score: 50,
		});
	});

	it("shows an event's name as ingest stores it, a NUL in it replaced, by either protocol", async () => {
		for (const sent of [v0, v1]) {
			const c = capture({}, { visitor: true });
			await handleRequest(sent([browserEvent("visit\0ed", GOOGLEBOT)], GOOGLEBOT), c.inline);
			expect(c.tallies()[0]?.samples[0]).toMatchObject({ event: "visit\uFFFDed" });
			// And a bot's event that is only marked is stored under the same name.
			const marking = capture({ bot_filter: "mark" }, { visitor: true });
			await handleRequest(sent([browserEvent("visit\0ed", GOOGLEBOT)], GOOGLEBOT), marking.inline);
			expect(marking.names()).toEqual(["visit\uFFFDed"]);
			expect(marking.tallies()[0]?.samples[0]).toMatchObject({ event: "visit\uFFFDed" });
		}
	});

	it("is not read of a site's own server", async () => {
		const c = capture({}, { visitor: false, cloudflare: { score: 1, verifiedBot: true } });
		await handleRequest(v0([browserEvent("$pageview", CHROME)], CHROME, {}), c.inline);
		expect(c.names()).toEqual(["$pageview"]);
		// The event's own agent still is.
		await handleRequest(v0([browserEvent("$pageview", GOOGLEBOT)], "site-worker", {}), c.inline);
		expect(c.counted()).toEqual(["dropped ua_bot 1"]);
	});
});

describe("a user agent longer than a client sends one", () => {
	const LINUX =
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

	// Each repeats a name the patterns that name a system or a device start again from:
	// read whole, ingest took seconds over these, and over a megabyte more than a minute.
	it.each([
		["iPad", { $device: "iPad" }],
		["kfa)", {}],
	])(
		"is screened and ingested as a client would have sent it, in no time: %s a quarter of a million characters over",
		async (name, device) => {
			const long = `${LINUX} ${name.repeat(Math.ceil(250_000 / name.length))}`;
			const cut = `${long.slice(0, 997)}...`;
			const c = capture();
			const started = performance.now();
			const response = await handleRequest(v0([browserEvent("$pageview", long)], long), c.inline);
			expect(performance.now() - started).toBeLessThan(1_000);
			expect(response.status).toBe(200);
			await handleRequest(v0([browserEvent("$pageview", cut)], cut), c.inline);
			// A person's, both: kept as they came, named alike, each with the user agent it sent.
			expect(c.names()).toEqual(["$pageview", "$pageview"]);
			expect(c.counted()).toEqual([]);
			const [whole, short] = c.emitted.map((event) => event.properties);
			expect(whole?.$raw_user_agent).toBe(long);
			expect(short?.$raw_user_agent).toBe(cut);
			expect({ ...whole, $raw_user_agent: cut }).toEqual(short);
			// Named from its start: Chrome 141, whatever follows.
			expect(short).toMatchObject({ $browser_version: 141, ...device });
		},
	);
});

/** A capture's audit by bot, as `verdict name reason events`. */
const byName = (c: ReturnType<typeof capture>) =>
	c
		.tallies()
		.flatMap((tally) => tally.names ?? [])
		.map((count) => `${count.verdict} ${count.name} ${count.reason} ${count.events}`);

/** A capture's audit by network, as `verdict asn organisation events`. */
const byNetwork = (c: ReturnType<typeof capture>) =>
	c
		.tallies()
		.flatMap((tally) => tally.networks ?? [])
		.map((count) => `${count.verdict} ${count.asn} ${count.as_organization} ${count.events}`);

const DIGITALOCEAN = { asn: 14061, asOrganization: "DigitalOcean, LLC" };

describe("the audit by bot and network", () => {
	it("counts each event by the bot its user agent names, else its reason, and its network", async () => {
		const c = capture();
		await handleRequest(
			v0(
				[browserEvent("$pageview", GOOGLEBOT), browserEvent("$autocapture", GOOGLEBOT)],
				GOOGLEBOT,
			),
			{ ...c.inline, network: { asn: 15169, asOrganization: "Google LLC" } },
		);
		const python = "python-requests/2.32.3";
		await handleRequest(v0([browserEvent("$pageview", python)], python, {}), {
			...c.inline,
			network: DIGITALOCEAN,
		});
		await handleRequest(v0([browserEvent("$pageview", MALFORMED)], MALFORMED), c.inline);
		expect(byName(c)).toEqual([
			"dropped Googlebot ua_bot 2",
			"dropped python-requests ua_http_client 1",
			"marked ua_impossible ua_impossible 1",
		]);
		expect(byNetwork(c)).toEqual([
			"dropped 15169 Google LLC 2",
			"dropped 14061 DigitalOcean, LLC 1",
			"marked null null 1",
		]);
	});

	it("names a headless browser by its Client Hints, and a verified bot by Cloudflare's category", async () => {
		const hinted = capture();
		await handleRequest(
			v0([browserEvent("$pageview", CHROME)], CHROME, {
				...BROWSER_HEADERS,
				"sec-ch-ua": '"HeadlessChrome";v="143", "Chromium";v="143"',
			}),
			hinted.inline,
		);
		expect(byName(hinted)).toEqual(["dropped HeadlessChrome client_hints_headless 1"]);
		const verified = capture(
			{},
			{
				visitor: true,
				cloudflare: { score: 50, verifiedBot: true, category: "Search Engine Crawler" },
			},
		);
		await handleRequest(v0([browserEvent("$pageview", CHROME)], CHROME), verified.inline);
		expect(byName(verified)).toEqual([
			"dropped Cloudflare verified: Search Engine Crawler cloudflare_verified_bot 1",
		]);
		// Its user agent's name, where it gives one, over the category.
		await handleRequest(v0([browserEvent("$pageview", GOOGLEBOT)], GOOGLEBOT), verified.inline);
		expect(byName(verified)[1]).toBe("dropped Googlebot cloudflare_verified_bot 1");
	});

	it("counts a server SDK's event by the user agent it forwards, its network unknown", async () => {
		const c = capture();
		const server = {
			event: "$pageview",
			distinct_id: "server-visitor",
			properties: { $lib: "posthog-node", $raw_user_agent: GOOGLEBOT },
		};
		await handleRequest(v0([server], "posthog-node/5.55.0", {}), {
			...c.inline,
			network: { asn: 16509, asOrganization: "Amazon.com, Inc." },
		});
		expect(byName(c)).toEqual(["marked Googlebot ua_bot 1"]);
		// The server's network, not its visitor's.
		expect(byNetwork(c)).toEqual(["marked null null 1"]);
	});
});

describe("what the rate limits refuse", () => {
	const limits = (scope: "client" | "project"): IngestLimits => ({
		admit: async () => ({ scope, retryAfter: 60 }),
	});

	it("is counted by its request's bot, else its reason, and its request's network", async () => {
		const c = capture();
		const curl = "curl/8.4.0";
		await handleRequest(v0([browserEvent("$pageview", curl)], curl, {}), {
			...c.inline,
			limits: limits("client"),
			network: DIGITALOCEAN,
		});
		await handleRequest(v0([browserEvent("$pageview", CHROME)], CHROME), {
			...c.inline,
			limits: limits("project"),
		});
		expect(byName(c)).toEqual([
			"refused curl rate_client 1",
			"refused rate_project rate_project 1",
		]);
		expect(byNetwork(c)).toEqual(["refused 14061 DigitalOcean, LLC 1", "refused null null 1"]);
	});

	it("is counted in the audit, never toward the day: it was not taken", async () => {
		const c = capture();
		const response = await handleRequest(
			v0([browserEvent("$pageview", CHROME), browserEvent("$autocapture", CHROME)], CHROME),
			{ ...c.inline, limits: limits("client") },
		);
		expect(response.status).toBe(429);
		expect(c.counted()).toEqual(["refused rate_client 2"]);
		expect(c.tallies()[0]?.samples[0]).toMatchObject({
			verdict: "refused",
			reasons: ["rate_client"],
			event: "$pageview",
			user_agent: CHROME,
		});
		const v1Refused = await handleRequest(
			v1([{ uuid: crypto.randomUUID(), event: "$pageview" }], CHROME),
			{ ...c.inline, limits: limits("project") },
		);
		expect(v1Refused.status).toBe(429);
		expect(c.counted()).toEqual(["refused rate_client 2", "refused rate_project 1"]);
	});

	it("is not counted where the deployment runs no filter", async () => {
		const c = capture({}, null);
		await handleRequest(v0([browserEvent("$pageview", CHROME)], CHROME), {
			...c.inline,
			limits: limits("client"),
		});
		expect(c.metered).toEqual([]);
	});
});
