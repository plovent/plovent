/**
 * Findings (API.md §5.58): a weekly digest over a site's events through the
 * API over DuckDB, its seasonal tests finding the change made and only it,
 * each topline's split summing to its change, the context it is read
 * beside, what a narrower token is not shown, mutes, "nothing notable",
 * too little history, a change explained between two windows, and the
 * Workflow's run with a stubbed model that may never write a number.
 */

import { execFileSync } from "node:child_process";
import type { ActivityEntry, FlagStore } from "@plovent/flags";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine, sessionId } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { findingsAskedFor } from "./api.ts";
import { activityContext, fill } from "./findings.ts";
import { phrased, placeholdersOf } from "./findingsprose.ts";
import { digestInstance, type FindingsSteps, runFindingsDigest } from "./findingsworkflow.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

/** Thursday 15 October: the window is 8 to 14 October, its baseline the six weeks before. */
const NOW = "2026-10-15T12:00:00Z";
const DAY = 86_400_000;

const CHANNELS = [
	{ name: "Direct", per_day: 50, every: 20, props: { $referring_domain: "$direct" } },
	{
		name: "Paid Search",
		per_day: 80,
		every: 10,
		props: { utm_source: "google", utm_medium: "cpc", $referring_domain: "www.google.com" },
	},
	{
		name: "Organic Search",
		per_day: 30,
		every: 25,
		props: { $referring_domain: "www.google.com" },
	},
];
const PAGES = ["/", "/pricing", "/blog"];
const DEVICES = ["Desktop", "Mobile"];
const COUNTRIES = ["US", "GB", "DE"];

/**
 * A site's seven weeks: the same sessions each day of a week, each channel
 * converting at its own rate, direct's traffic a little more or less a
 * week; where `broken`, paid search converting one session a day in the last week.
 */
function site(options: { broken: boolean; days?: number }): Made[] {
	const events: Made[] = [];
	let n = 0;
	const days = options.days ?? 49;
	const start = Date.parse("2026-10-15T00:00:00Z") - days * DAY;
	for (let d = 0; d < days; d++) {
		const day = new Date(start + d * DAY).toISOString().slice(0, 10);
		const window = start + d * DAY >= Date.parse("2026-10-08T00:00:00Z");
		for (const channel of CHANNELS) {
			const week = Math.floor(d / 7);
			const sessions =
				channel.name === "Direct" ? channel.per_day + ((week * 3) % 5) - 2 : channel.per_day;
			for (let i = 0; i < sessions; i++) {
				n++;
				const session = sessionId(n, day);
				const person = `p${n}`;
				const minute = String(i % 60).padStart(2, "0");
				events.push({
					person,
					event: "$pageview",
					at: `${day} 10:${minute}:00`,
					session,
					properties: {
						$pathname: PAGES[n % PAGES.length],
						$current_url: `https://shop.test${PAGES[n % PAGES.length]}`,
						$host: "shop.test",
						$device_type: DEVICES[n % DEVICES.length],
						$geoip_country_code: COUNTRIES[n % COUNTRIES.length],
						...channel.props,
					},
				});
				const every =
					options.broken && window && channel.name === "Paid Search"
						? Number.POSITIVE_INFINITY
						: channel.every;
				if (i % every === 0) {
					events.push({
						person,
						event: "purchase",
						at: `${day} 10:${minute}:30`,
						session,
						properties: { amount: 50, $pathname: "/checkout" },
					});
				}
			}
		}
	}
	return events;
}

type Issues = NonNullable<Parameters<typeof libraryProject>[1]>["issues"];

/** Releases and issues, as error tracking keeps them: one of each in the window, one before. */
const ISSUES = {
	releases: async () => [
		{
			id: "r1",
			hash_id: "h1",
			version: "2.4.0",
			project: "test",
			metadata: { git: { commit_id: "abc123" } },
			created_at: Date.parse("2026-10-09T08:00:00Z"),
		},
		{
			id: "r0",
			hash_id: "h0",
			version: "2.3.0",
			project: "test",
			metadata: null,
			created_at: Date.parse("2026-09-01T08:00:00Z"),
		},
	],
	listIssues: async () => [
		{
			id: "i1",
			status: "active",
			severity: null,
			name: "TypeError: cart is undefined",
			description: null,
			created_at: Date.parse("2026-10-09T09:00:00Z"),
			first_seen: Date.parse("2026-10-09T09:00:00Z"),
		},
		{
			id: "i0",
			status: "active",
			severity: null,
			name: "Old",
			description: null,
			created_at: Date.parse("2026-09-02T09:00:00Z"),
			first_seen: Date.parse("2026-09-02T09:00:00Z"),
		},
	],
} as unknown as Issues;

/** The bot filter's days: a tenth of what arrived in the baseline's weeks, a quarter in the window's. */
const bots = async (range: { from?: string; to?: string }) => {
	const days: Array<{ day: string; verdict: "dropped"; reason: string; events: number }> = [];
	const taken: Array<{ day: string; events: number }> = [];
	for (
		let at = Date.parse(`${range.from}T00:00:00Z`);
		at <= Date.parse(`${range.to}T00:00:00Z`);
		at += DAY
	) {
		const day = new Date(at).toISOString().slice(0, 10);
		const window = at >= Date.parse("2026-10-08T00:00:00Z");
		days.push({ day, verdict: "dropped", reason: "user_agent", events: window ? 25 : 10 });
		// What arrived and was taken in, the dropped among it, as the bot audit counts a share.
		taken.push({ day, events: 100 });
	}
	return { bot_filter: "drop" as const, since: "2026-01-01", days, taken, samples: [] };
};

async function project(options: { broken: boolean; days?: number; flags?: MemoryFlagStore }) {
	const flags = options.flags ?? new MemoryFlagStore();
	const { engine, done } = madeEngine(site(options));
	cleanups.push(done);
	const p = libraryProject(nodeSql(), {
		at: NOW,
		engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		flags,
		issues: ISSUES,
		bots,
	});
	await flags.changeProjectSettings(
		{ test_account_filters_default_checked: false },
		Date.parse(NOW),
	);
	const set = await p.call("PATCH", "/v0/findings/settings", {
		goal: "purchase",
		revenue: { event: "purchase", property: "amount" },
	});
	expect(set.status, JSON.stringify(set.body)).toBe(200);
	return p;
}

type Finding = Json & {
	type: string;
	value: string | null;
	numbers: Json;
	decomposition: Json | null;
	next: Json;
	sentence: string;
	context_ids: string[];
};

describe.skipIf(!hasDuckDb())("a findings digest, through the API", () => {
	it("finds paid search's conversion falling, its toplines with it, and nothing that did not move", async () => {
		const p = await project({ broken: true });
		// A flag changed in the window: context.
		p.travel("2026-10-10T12:00:00Z");
		const flag = await p.call("POST", "/v0/flags", {
			key: "new-checkout",
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						rule_type: "percentage_rollout",
						targeting: { properties: [] },
						rollout_percentage: 50,
						on_rollout_miss: "continue",
						value: true,
					},
				],
			},
		});
		expect(flag.status, JSON.stringify(flag.body)).toBe(201);
		p.travel(NOW);
		const asked = await p.call("POST", "/v0/findings", {});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		const digest = asked.body;
		expect(digest.id).toBe("dg_20261015_asked");
		expect(digest.status).toBe("notable");
		expect(digest.window).toEqual({
			from: "2026-10-08T00:00:00.000Z",
			to: "2026-10-15T00:00:00.000Z",
		});
		expect(digest.baseline).toMatchObject({
			weeks: 6,
			from: "2026-08-27T00:00:00.000Z",
			to: "2026-10-08T00:00:00.000Z",
		});
		expect(digest.goal).toEqual({ event: "purchase", source: "settings" });
		const findings = digest.findings as Finding[];
		const types = findings.map((one) => `${one.type}${one.value === null ? "" : `:${one.value}`}`);
		expect(types).toContain("channel_conversion_rate:Paid Search");
		expect(types).toContain("conversion_rate");
		// Sessions never moved: no traffic finding, and no other segment.
		expect(types.some((one) => /sessions|visitors|share/.test(one))).toBe(false);
		expect(types.some((one) => /:(Direct|Organic Search)$/.test(one))).toBe(false);
		expect(findings.length).toBeLessThanOrEqual(5);
		// Toplines first.
		expect(findings[0]?.value).toBeNull();
		const paid = findings.find((one) => one.value === "Paid Search") as Finding;
		// Its first session a day alone converted: one in 80.
		expect(paid.numbers.current).toBeCloseTo(1 / 80, 6);
		expect(paid.numbers.baseline).toBeCloseTo(0.1, 4);
		expect(paid.numbers.q as number).toBeLessThan(0.1);
		expect(paid.direction).toBe("down");
		expect(paid.next).toEqual({ tool: "web_stats", args: { breakdown: "initial_channel_type" } });
		expect(paid.id).toMatch(/^fd:channel_conversion_rate:[0-9a-f]{16}$/);
		expect(paid.sentence).toContain('"Paid Search"');
		// The conversion rate's split sums, every dimension; by channel it is the rate within paid search.
		const rate = findings.find((one) => one.type === "conversion_rate") as Finding;
		const by = (
			rate.decomposition as { by: Record<string, { total: number; mix: number; rate: number }> }
		).by;
		for (const dimension of ["channel", "page", "device", "country"]) {
			const split = by[dimension] as { total: number; mix: number; rate: number };
			expect(split.mix + split.rate, dimension).toBeCloseTo(split.total, 5);
			expect(split.total).toBeCloseTo(rate.numbers.change as number, 5);
		}
		// By channel it is paid search's own rate: the mix barely moved.
		expect(Math.abs((by.channel as { mix: number }).mix)).toBeLessThan(
			Math.abs((by.channel as { rate: number }).rate) / 100,
		);
		expect(rate.decomposition).toMatchObject({ sums: "mix + rate" });
		// An amount's split: volume, mix and rate sum to its change.
		for (const amount of findings.filter(
			(one) => one.type === "conversions" || one.type === "revenue",
		)) {
			const split = (amount.decomposition as { by: Record<string, Json> }).by.channel as Record<
				string,
				number
			>;
			expect((split.volume ?? 0) + (split.mix ?? 0) + (split.rate ?? 0)).toBeCloseTo(
				split.total ?? NaN,
				5,
			);
			expect(split.total).toBeCloseTo(amount.numbers.change as number, 5);
			expect(amount.next).toMatchObject({
				tool: "findings",
				args: { view: "explain", metric: amount.type },
			});
		}
		// What happened in the window, the release and issue before it left out.
		const context = digest.context as Array<Json & { kind: string; needs: string }>;
		expect(context.map((one) => one.kind).sort()).toEqual([
			"bot_share",
			"flag_change",
			"new_issue",
			"release",
		]);
		expect(context.find((one) => one.kind === "release")?.data).toEqual({
			version: "2.4.0",
			commit: "abc123",
		});
		expect(context.find((one) => one.kind === "bot_share")?.numbers).toMatchObject({
			share: 0.25,
			baseline_share: 0.1,
			change: 0.15,
		});
		// The bot share is read beside traffic alone; the rest beside every finding.
		expect(paid.context_ids.some((id) => id.startsWith("ctx:bot_share"))).toBe(false);
		expect(paid.context_ids.some((id) => id.startsWith("ctx:flag_change"))).toBe(true);
		expect((digest.tests as Json).tested as number).toBeGreaterThan(10);
		expect((digest.prose as Json).by).toBe("template");
		expect((digest.prose as Json).text).toContain(paid.sentence);

		// Kept: read again, the same; its ids the same when computed again.
		const listed = await p.call("GET", "/v0/findings");
		expect((listed.body.digests as Json[])[0]).toEqual(digest);
		const one = await p.call("GET", `/v0/findings/digests/${digest.id}`);
		expect(one.body).toEqual(digest);
		const again = await p.call("POST", "/v0/findings", {});
		expect((again.body.findings as Finding[]).map((f) => f.id)).toEqual(findings.map((f) => f.id));
		expect((await p.call("GET", "/v0/findings/digests/dg_nope")).status).toBe(404);

		// A narrower token: the findings, not the context it may not read, and told so.
		const narrow = await p.issue(["query:read"]);
		const read = await p.call("GET", "/v0/findings", undefined, narrow);
		const seen = (read.body.digests as Json[])[0] as Json;
		expect(seen.context).toEqual([]);
		expect((seen.findings as Finding[]).every((f) => f.context_ids.length === 0)).toBe(true);
		expect((seen.omitted as Json[]).map((o) => o.reason).join(" ")).toContain("activity_log:read");
	});

	it("mutes a type for an agent, and leaves turning the weekly digest off to full access", async () => {
		const p = await project({ broken: true });
		await p.call("POST", "/v0/findings", {});
		const agent = await p.issue(["query:read", "alert:write"]);
		const refused = await p.call("PATCH", "/v0/findings/settings", { prose: "template" }, agent);
		expect(refused.status).toBe(403);
		expect(refused.body.code).toBe("agent_no_limits");
		const muted = await p.call(
			"PATCH",
			"/v0/findings/settings",
			{ mute: ["channel_conversion_rate"] },
			agent,
		);
		expect(muted.status).toBe(200);
		expect(muted.body.muted).toEqual(["channel_conversion_rate"]);
		const read = await p.call("GET", "/v0/findings");
		const digest = (read.body.digests as Json[])[0] as Json;
		expect((digest.findings as Finding[]).some((f) => f.type === "channel_conversion_rate")).toBe(
			false,
		);
		expect(digest.muted).toBe(1);
		// The prose was written of what is no longer shown: the templates of what is.
		expect((digest.prose as Json).text).not.toContain("Paid Search");
		expect((await p.call("PATCH", "/v0/findings/settings", { mute: ["nope"] })).status).toBe(400);
		const both = await p.call("PATCH", "/v0/findings/settings", {
			mute: ["revenue"],
			unmute: ["revenue"],
		});
		expect(both.status).toBe(400);
		const unmuted = await p.call("PATCH", "/v0/findings/settings", {
			unmute: ["channel_conversion_rate"],
		});
		expect(unmuted.body.muted).toEqual([]);
	});

	it("says nothing notable where nothing changed", async () => {
		const p = await project({ broken: false });
		const digest = (await p.call("POST", "/v0/findings", {})).body;
		expect(digest.status).toBe("nothing_notable");
		expect(digest.findings).toEqual([]);
		expect((digest.prose as Json).text).toMatch(/^Nothing notable this week/);
	});

	it("tests nothing without four weeks before this one", async () => {
		const p = await project({ broken: true, days: 21 });
		const digest = (await p.call("POST", "/v0/findings", {})).body;
		expect(digest.status).toBe("not_enough_history");
		expect(digest.findings).toEqual([]);
		expect((digest.tests as Json).tested).toBe(0);
	});

	it("explains a change between two windows: each dimension's mix and rate sum to it", async () => {
		const p = await project({ broken: true });
		const explained = await p.call("POST", "/v0/findings/explain", {
			metric: "conversion_rate",
			before: { from: "2026-09-24T00:00:00Z", to: "2026-10-08T00:00:00Z" },
			after: { from: "2026-10-08T00:00:00Z", to: "2026-10-15T00:00:00Z" },
		});
		expect(explained.status, JSON.stringify(explained.body)).toBe(200);
		const body = explained.body;
		expect(body.goal).toBe("purchase");
		expect((body.before as Json).scaled_to_after).toBe(0.5);
		const figures = body.figures as Record<string, number>;
		for (const dimension of ["channel", "page", "device", "country"]) {
			const split = (body.by as Record<string, Record<string, number>>)[dimension] as Record<
				string,
				number
			>;
			expect((split.mix ?? 0) + (split.rate ?? 0), dimension).toBeCloseTo(split.change ?? NaN, 5);
			expect(split.change).toBeCloseTo(figures.change ?? NaN, 5);
		}
		const sessions = await p.call("POST", "/v0/findings/explain", {
			metric: "revenue",
			before: { from: "2026-09-24T00:00:00Z", to: "2026-10-08T00:00:00Z" },
			after: { from: "2026-10-08T00:00:00Z", to: "2026-10-15T00:00:00Z" },
		});
		const channel = (sessions.body.by as Record<string, Record<string, number>>).channel as Record<
			string,
			number
		>;
		expect((channel.volume ?? 0) + (channel.mix ?? 0) + (channel.rate ?? 0)).toBeCloseTo(
			channel.total ?? NaN,
			3,
		);
		expect(
			(
				await p.call("POST", "/v0/findings/explain", {
					metric: "sessions",
					before: { from: "2026-10-01T00:00:00Z", to: "2026-10-09T00:00:00Z" },
					after: { from: "2026-10-08T00:00:00Z", to: "2026-10-15T00:00:00Z" },
				})
			).status,
		).toBe(400);
	});

	it("runs as the Workflow: a model rephrases, never writing a number, and the digest is told", async () => {
		const p = await project({ broken: true });
		const names: string[] = [];
		const steps: FindingsSteps = {
			do: async (name, _config, run) => {
				names.push(name);
				return structuredClone(await run());
			},
		};
		const told: Json[] = [];
		const asked: string[] = [];
		const reply = { text: "", shape: "" };
		const kit = {
			asked: findingsAskedFor(p.env, p.options, p.now),
			complete: async (request: {
				messages: Array<{ content: string }>;
				responseFormat?: { parse(v: unknown): unknown };
			}) => {
				const content = request.messages[0]?.content ?? "";
				asked.push(content);
				const lines = content.split("\n").length;
				reply.text = Array.from({ length: lines }, (_, i) =>
					reply.shape.replaceAll("{N", `{f${i + 1}`),
				).join(" ");
				return {
					content: JSON.stringify(reply),
					model: "@cf/zai-org/glm-4.7-flash",
					usage: { input_tokens: 600, output_tokens: 120, total_tokens: 720 },
					parsed: request.responseFormat?.parse(reply) ?? null,
				};
			},
			emit: async (event: Json) => {
				told.push(event);
			},
		};
		// The model sees placeholders, never what the site sent.
		reply.shape = "{N.subject} {N.direction} sharply, {N.relative}.";
		const doc = (await runFindingsDigest(steps, kit as never, {
			project: "test",
			at: Date.parse(NOW),
			by: "weekly",
		})) as Json;
		expect(names).toEqual(["settings", "read", "phrase", "keep", "notify"]);
		expect(asked[0]).not.toContain("Paid Search");
		expect(asked[0]).toContain("{f1.subject}");
		const prose = doc.prose as Json;
		expect(prose.by).toBe("model");
		expect(prose.neurons as number).toBeGreaterThan(0);
		expect(String(prose.text)).not.toContain("{f");
		expect(told[0]?.event).toBe("$findings_digest");
		expect((told[0] as Json).properties as Json).toMatchObject({ prose: prose.text });
		expect(((told[0] as Json).properties as Json).prose).toBe(prose.text);
		expect(((told[0] as Json).properties as Json).digest_id).toBe("dg_20261015_weekly");
		// A model that writes a number of its own: the templates stand, and say why.
		reply.shape = "{N.subject} {N.direction} by 40%, {N.relative}.";
		const second = (await runFindingsDigest(steps, kit as never, {
			project: "test",
			at: Date.parse(NOW),
			by: "weekly",
		})) as Json;
		expect((second.prose as Json).by).toBe("template");
		expect((second.prose as Json).rejected).toBe("wrote a digit of its own");
		// Turned off: a weekly run reads nothing.
		await p.call("PATCH", "/v0/findings/settings", { weekly: false });
		names.length = 0;
		expect(
			await runFindingsDigest(steps, kit as never, {
				project: "test",
				at: Date.parse(NOW),
				by: "weekly",
			}),
		).toBeNull();
		expect(names).toEqual(["settings"]);
		expect(digestInstance("test", Date.parse(NOW), "weekly")).toBe(
			"findings-weekly-test-2026-10-15",
		);
	});
});

describe("a model's prose", () => {
	const findings = [
		{
			shape: "{subject} {direction} {relative}: {current}.",
			parts: {
				subject: 'Conversion rate of channel "Paid Search"',
				direction: "fell",
				relative: "78.6%",
				current: "2.14%",
			},
		},
	];

	it("is given shapes, every number and name a placeholder", () => {
		const { shapes, values } = placeholdersOf(findings);
		expect(shapes).toEqual(["{f1.subject} {f1.direction} {f1.relative}: {f1.current}."]);
		expect(values.get("f1.relative")).toBe("78.6%");
		expect(fill(findings[0]?.shape ?? "", findings[0]?.parts ?? {})).toBe(
			'Conversion rate of channel "Paid Search" fell 78.6%: 2.14%.',
		);
	});

	it("is kept only with no number of its own, every placeholder given, each finding's subject and change there", () => {
		const { values } = placeholdersOf(findings);
		expect(phrased("{f1.subject} {f1.direction} sharply, {f1.relative}.", values, 1)).toEqual({
			text: 'Conversion rate of channel "Paid Search" fell sharply, 78.6%.',
		});
		expect(phrased("{f1.subject} fell {f1.relative} in 7 days", values, 1)).toEqual({
			rejected: "wrote a digit of its own",
		});
		expect(phrased("{f1.subject} fell by half, {f1.relative}", values, 1)).toEqual({
			rejected: 'wrote a number of its own ("half")',
		} as never);
		expect(phrased("{f1.subject} fell {f1.relative} to {f1.baseline}", values, 1)).toEqual({
			rejected: "wrote a placeholder it was not given: f1.baseline",
		});
		expect(phrased("{f1.subject} fell", values, 1)).toEqual({ rejected: "dropped {f1.relative}" });
		expect(phrased("{f1.subject} fell {f1.relative} {oops}", values, 1)).toEqual({
			rejected: "wrote a brace that is no placeholder",
		});
		expect(phrased("{f1.subject} fell twice {f1.relative}", values, 1)).toEqual({
			rejected: 'wrote a number of its own ("twice")',
		});
	});
});

describe("a digest's context", () => {
	const entry = (id: number, more: Partial<ActivityEntry>): ActivityEntry =>
		({
			id,
			at: Date.parse("2026-10-10T00:00:00Z"),
			scope: "FeatureFlag",
			item_id: "7",
			item_key: "checkout",
			activity: "updated",
			principal: { id: "t1", label: "agent" },
			template: "agent",
			limited: true,
			via: "mcp",
			tool: null,
			client: null,
			reason: null,
			links: {},
			experiment_id: null,
			request: null,
			exposure: "none",
			before_version: null,
			after_version: null,
			reverts: null,
			reverted_by: null,
			reversible: true,
			irreversible: null,
			...more,
		}) as ActivityEntry;

	it("tells guardrail actions from flag and experiment changes, and leaves the rest out", async () => {
		const entries = [
			entry(1, {}),
			entry(2, { scope: "Experiment", item_id: "12", activity: "launched" }),
			entry(3, {
				activity: "paused",
				principal: { id: "system", label: "Plovent guardrails" },
				reason: "guardrail: purchases fell",
				experiment_id: 12,
			}),
			// The survey schedule writes as `system` too: not a guardrail.
			entry(4, {
				activity: "updated",
				principal: { id: "system", label: "Plovent survey schedule" },
			}),
			entry(5, { scope: "Insight", activity: "updated" }),
			entry(6, { activity: "previewed" }),
		];
		const store = { activity: async () => ({ entries, next: null }) } as unknown as FlagStore;
		const items = await activityContext(store, {
			from: new Date("2026-10-08T00:00:00Z"),
			to: new Date("2026-10-15T00:00:00Z"),
		});
		expect(items.map((one) => [one.kind, one.numbers.change])).toEqual([
			["guardrail_action", 3],
			["experiment_change", 2],
			["flag_change", 1],
			["flag_change", 4],
		]);
		expect(items[0]?.data.reason).toBe("guardrail: purchases fell");
		expect(items[0]?.next).toEqual({ tool: "saved_experiment_results", args: { id: 12 } });
		expect(items.every((one) => one.needs === "activity_log:read")).toBe(true);
	});
});
