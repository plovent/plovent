/**
 * Retention's `RetentionFilter`, asked of the API as PostHog's tests ask its
 * retention runner, event for event: `test_retention_query_runner.py`,
 * `test_retention_validation_rules.py`, and the warehouse tests whose
 * behaviour carries over to events, at `6e7cc9f`. Answers come from DuckDB.
 *
 * `dN` is PostHog's `_date(N)`: 2020-06-(10+N) at 05:00 UTC. PostHog's
 * `date_to` includes the period it falls in; a window here is half open, so
 * a `date_to` at midnight is the day itself, `2020-06-15`.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, type MadeGroup, type MadePerson, madeEngine } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const NOW = "2026-01-01T00:00:00Z";
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

interface Options {
	persons?: MadePerson[];
	groups?: MadeGroup[];
	setup?: (flags: MemoryFlagStore) => Promise<unknown>;
	zone?: string;
}

/** Asks the API, at `NOW`. */
async function ask(
	path: string,
	events: Made[],
	body: Json,
	options: Options = {},
): Promise<{ status: number; body: Json }> {
	const { engine, done } = madeEngine(events, options.groups ?? [], options.persons ?? []);
	cleanups.push(done);
	const flags = new MemoryFlagStore();
	await flags.seeGroupTypes(["organization"], Date.parse(NOW));
	await options.setup?.(flags);
	const response = await handleApi(
		new Request(`https://example.com${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ ...ENV, ...(options.zone ? { PROJECT_TIMEZONE: options.zone } : {}) },
		{
			tokens: new MemoryTokenStore(),
			flags,
			now: () => Date.parse(NOW),
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		},
	);
	if (!response) throw new Error("not an API path");
	return { status: response.status, body: (await response.json()) as Json };
}

interface Cohort {
	period: string;
	persons: number;
	retained: number[];
	values?: number[];
	breakdown?: Array<string | null> | null;
	other?: true;
}
interface Answer {
	cohorts: Cohort[];
	brackets?: Array<{ from: number; to: number }>;
}

const PV = { event: "$pageview" };
const ANY = { event: null };

async function retention(events: Made[], body: Json, options: Options = {}): Promise<Answer> {
	const answer = await ask(
		"/v0/query",
		events,
		{ kind: "retention", target: PV, returning: PV, ...body },
		options,
	);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body.results as Answer;
}

async function refused(events: Made[], body: Json, options: Options = {}): Promise<Json> {
	const answer = await ask(
		"/v0/query",
		events,
		{ kind: "retention", target: PV, returning: PV, ...body },
		options,
	);
	expect(answer.status, JSON.stringify(answer.body)).toBe(400);
	return answer.body;
}

/** PostHog's `_date(N)`: 2020-06-(10+N), at 05:00 UTC unless said. */
const d = (n: number, hour = 5, minute = 0, month = 0): string =>
	new Date(Date.UTC(2020, 5 + month, 10 + n, hour, minute)).toISOString();

/** A person's `$pageview`s, or another event's, at those times. */
const at = (person: string, times: string[], properties: Json = {}, event = "$pageview"): Made[] =>
	times.map((time) => ({ person, event, at: time, properties }));

/** Every cohort's row, its intervals padded with zeros as PostHog's are. */
const pad = (cohorts: Cohort[], width: number, take: (c: Cohort) => number[] = (c) => c.retained) =>
	cohorts.map((cohort) => {
		const row = take(cohort);
		return [...row, ...Array.from({ length: Math.max(0, width - row.length) }, () => 0)];
	});

/** Each line's rows, by its value: `other` for "other". */
const lines = (answer: Answer): Map<string, Cohort[]> => {
	const out = new Map<string, Cohort[]>();
	for (const cohort of answer.cohorts) {
		const name = cohort.other ? "other" : String(cohort.breakdown?.[0] ?? "");
		out.set(name, [...(out.get(name) ?? []), cohort]);
	}
	return out;
};

/**
 * Who an actors question lists, by name, sorted: each person of the events
 * is made, named by their key, unless the options make them.
 */
async function actors(events: Made[], question: Json, cell: Json, options: Options = {}) {
	const persons =
		options.persons ??
		[...new Set(events.map((event) => event.person))].map((key) => ({
			key,
			properties: { name: key },
		}));
	const answer = await ask(
		"/v0/query",
		events,
		{
			kind: "actors",
			question: { kind: "retention", target: PV, returning: PV, ...question },
			...cell,
		},
		{ ...options, persons },
	);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	const rows = (answer.body.results as { actors: Array<{ key?: string; properties: Json }> })
		.actors;
	return rows.map((row) => String(row.key ?? row.properties.name ?? "")).sort();
}

// ---------------------------------------------------------------------------
// §1 `cumulative`.

const ROLLING_EVENTS = [
	...at("person1", [d(0), d(3), d(4)]),
	...at("person2", [d(0), d(1)]),
	...at("person3", [d(1), d(2), d(3)]),
	...at("person4", [d(3), d(4)]),
	...at("person5", [d(4)]),
];

describe.skipIf(!hasDuckDb())("cumulative retention, as PostHog's", () => {
	it("on or after: test_rolling_retention", async () => {
		const got = await retention(ROLLING_EVENTS, {
			window: { to: d(5, 6) },
			total_intervals: 5,
			cumulative: true,
			target: ANY,
			returning: ANY,
		});
		expect(pad(got.cohorts, 5)).toEqual([
			[2, 1, 1, 0, 0],
			[1, 1, 0, 0, 0],
			[3, 2, 0, 0, 0],
			[3, 0, 0, 0, 0],
			[0, 0, 0, 0, 0],
		]);
	});

	it("a minimum first: test_rolling_retention_with_minimum_occurrences", async () => {
		const events = [
			...at("person1", [d(0), d(3), d(4), d(4), d(4)]),
			...at("person2", [d(0), d(1)]),
			...at("person3", [d(1), d(2), d(3), d(3), d(3)]),
			...at("person4", [d(3), d(4)]),
			...at("person5", [d(4)]),
		];
		const got = await retention(events, {
			window: { to: d(5, 6) },
			total_intervals: 5,
			cumulative: true,
			minimum_occurrences: 3,
			target: ANY,
			returning: ANY,
		});
		expect(pad(got.cohorts, 5)).toEqual([
			[2, 1, 1, 0, 0],
			[1, 1, 0, 0, 0],
			[3, 1, 0, 0, 0],
			[3, 0, 0, 0, 0],
			[0, 0, 0, 0, 0],
		]);
	});

	it("each person once: test_rolling_retention_doesnt_double_count_same_user", async () => {
		const got = await retention(ROLLING_EVENTS, {
			window: { to: d(5, 6) },
			total_intervals: 6,
			cumulative: true,
			target: ANY,
			returning: ANY,
		});
		expect(pad(got.cohorts, 6)).toEqual([
			[2, 2, 1, 1, 1, 0],
			[2, 1, 1, 0, 0, 0],
			[1, 1, 0, 0, 0, 0],
			[3, 2, 0, 0, 0, 0],
			[3, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
		]);
	});

	it("broken down: test_retention_cumulative_with_breakdown_event_properties", async () => {
		const got = await retention(
			[
				...at("person1", [d(0), d(1), d(3)], { browser: "Chrome" }),
				...at("person2", [d(0), d(1), d(2)], { browser: "Safari" }),
				...at("person3", [d(0), d(2)], { browser: "Firefox" }),
			],
			{
				window: { to: "2020-06-15" },
				total_intervals: 6,
				cumulative: true,
				breakdowns: [{ type: "event", property: "browser" }],
			},
		);
		const by = lines(got);
		expect([...by.keys()].sort()).toEqual(["Chrome", "Firefox", "Safari"]);
		expect(pad(by.get("Chrome") ?? [], 6)).toEqual([
			[1, 1, 1, 1, 0, 0],
			[1, 1, 1, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
		]);
		expect(pad(by.get("Safari") ?? [], 6)).toEqual([
			[1, 1, 1, 0, 0, 0],
			[1, 1, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
		]);
		expect(pad(by.get("Firefox") ?? [], 6)).toEqual([
			[1, 1, 1, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
		]);
	});

	it("over brackets: test_custom_brackets_cumulative", async () => {
		const got = await retention([...at("person1", [d(0), d(8)]), ...at("person2", [d(0), d(3)])], {
			window: { to: d(10) },
			total_intervals: 11,
			custom_brackets: [5, 5],
			cumulative: true,
		});
		expect(got.cohorts[0]?.retained).toEqual([2, 2, 1]);
	});

	it("refused with 24-hour windows: test_retention_24h_window_rejects_cumulative", async () => {
		const body = await refused([], {
			window: { from: d(0), to: d(10) },
			total_intervals: 3,
			time_window_mode: "24_hour_windows",
			cumulative: true,
		});
		expect(body.detail).toBe("Cumulative retention is not supported for 24 hour windows.");
	});
});

// ---------------------------------------------------------------------------
// §2 `minimum_occurrences`.

const BASIC = [
	...at("person1", [d(0), d(1), d(2), d(5), d(5, 9), d(6)]),
	...at("person2", [d(1), d(2), d(3), d(6)]),
];

describe.skipIf(!hasDuckDb())("a minimum of occurrences, as PostHog's", () => {
	it.each([
		[2, 3],
		[3, 2],
		[5, 1],
	])(
		"at %i, a period's events: test_recurring_retention_minimum_occurrences_thresholds",
		async (m, x) => {
			const events = [
				...["personA", "personB", "personC", "personD"].flatMap((person) =>
					at(person, [d(0)], {}, "signed_up"),
				),
				...at(
					"personA",
					Array.from({ length: 5 }, () => d(1)),
					{},
					"used_feature",
				),
				...at(
					"personB",
					Array.from({ length: 3 }, () => d(1)),
					{},
					"used_feature",
				),
				...at(
					"personC",
					Array.from({ length: 2 }, () => d(1)),
					{},
					"used_feature",
				),
				...at("personD", [d(1)], {}, "used_feature"),
			];
			const got = await retention(events, {
				window: { to: d(2, 6) },
				total_intervals: 3,
				target: { event: "signed_up" },
				returning: { event: "used_feature" },
				minimum_occurrences: m,
			});
			expect(pad(got.cohorts, 3)).toEqual([
				[4, x, 0],
				[0, 0, 0],
				[0, 0, 0],
			]);
		},
	);

	it("every event of a person: test_all_events_with_minimum_occurrences", async () => {
		const got = await retention(BASIC, {
			window: { to: d(10, 6) },
			total_intervals: 11,
			target: ANY,
			minimum_occurrences: 2,
		});
		const rows = pad(got.cohorts, 11);
		expect(rows[0]).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
		expect(rows[1]).toEqual([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
		expect(rows[2]).toEqual([2, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
		expect(rows.slice(3).map((row) => row[0])).toEqual([1, 0, 1, 2, 0, 0, 0, 0]);
		expect(rows.slice(3).every((row) => row.slice(1).every((n) => n === 0))).toBe(true);
	});

	it("with a person's filter: test_retention_with_user_properties_and_minimum_occurrences", async () => {
		const email = (person: string) => `${person}@test.com`;
		const twice = [...BASIC, ...BASIC, ...at("person1", [d(3)])].map((event) => ({
			...event,
			person_properties: { email: email(event.person) },
		}));
		const got = await retention(twice, {
			window: { to: "2020-06-16" },
			total_intervals: 7,
			minimum_occurrences: 2,
			filters: [{ type: "person", key: "email", operator: "exact", value: "person1@test.com" }],
		});
		expect(pad(got.cohorts, 7)).toEqual([
			[1, 1, 1, 0, 0, 1, 1],
			[1, 1, 0, 0, 1, 1, 0],
			[1, 0, 0, 1, 1, 0, 0],
			[1, 0, 1, 1, 0, 0, 0],
			[0, 0, 0, 0, 0, 0, 0],
			[1, 1, 0, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0, 0],
		]);
	});

	it.each([
		[
			2,
			[
				[0, 0, 0, 0, 0, 0, 0],
				[1, 1, 0, 0, 0, 0, 0],
				[1, 1, 0, 1, 0, 0, 0],
				[1, 0, 0, 0, 0, 0, 0],
			],
		],
		[
			3,
			[
				[0, 0, 0, 0, 0, 0, 0],
				[1, 0, 0, 0, 0, 0, 0],
				[1, 1, 0, 0, 0, 0, 0],
				[1, 0, 0, 0, 0, 0, 0],
			],
		],
	])(
		"the first ever's, at %i: test_retention_first_time_ever_with_minimum_occurrences",
		async (m, top) => {
			const events = [
				...at("person1", [d(1)], {}, "$user_signed_up"),
				...at("person1", [d(2), d(2, 1), d(4)]),
				...at("person2", [d(2)], {}, "$user_signed_up"),
				...at("person2", [d(3), d(3, 1), d(3, 2), d(5), d(5, 1)]),
				...at("person3", [d(3)], {}, "$user_signed_up"),
				...at("person3", [d(4)]),
			];
			const got = await retention(events, {
				window: { from: d(0), to: d(7) },
				total_intervals: 7,
				retention_type: "retention_first_ever_occurrence",
				target: { event: "$user_signed_up" },
				minimum_occurrences: m,
			});
			const rows = pad(got.cohorts, 7);
			expect(rows.slice(0, 4)).toEqual(top);
			expect(
				rows
					.slice(4)
					.flat()
					.every((n) => n === 0),
			).toBe(true);
		},
	);

	it("each value's own: test_retention_with_breakdown_event_properties_and_minimum_occurrences", async () => {
		const once = [
			...at("person1", [d(0), d(1), d(3)], { browser: "Chrome" }),
			...at("person3", [d(0), d(2)], { browser: "Chrome" }),
			...at("person2", [d(0), d(1), d(4)], { browser: "Safari" }),
			...at("person4", [d(0), d(5)], { browser: "Firefox" }),
		];
		const got = await retention(
			[
				...once,
				...once,
				...at("person1", [d(5)], { browser: "Chrome" }),
				...at("person2", [d(2)], { browser: "Safari" }),
				...at("person3", [d(3)], { browser: "Chrome" }),
				...at("person4", [d(3)], { browser: "Firefox" }),
			],
			{
				window: { to: "2020-06-15" },
				total_intervals: 6,
				minimum_occurrences: 2,
				breakdowns: [{ type: "event", property: "browser" }],
			},
		);
		const by = lines(got);
		expect([...by.keys()]).toEqual(["Chrome", "Safari", "Firefox"]);
		expect(pad(by.get("Chrome") ?? [], 6)).toEqual([
			[2, 1, 1, 1, 0, 0],
			[1, 0, 1, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
			[2, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
		]);
		expect(pad(by.get("Safari") ?? [], 6)).toEqual([
			[1, 1, 0, 0, 1, 0],
			[1, 0, 0, 1, 0, 0],
			[1, 0, 1, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
		]);
		expect(pad(by.get("Firefox") ?? [], 6)).toEqual([
			[1, 0, 0, 0, 0, 1],
			[0, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[1, 0, 1, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
		]);
	});

	it("per period within a bracket: test_custom_brackets_with_minimum_occurrences", async () => {
		const got = await retention(
			[...at("person1", [d(0), d(2), d(2), d(7)]), ...at("person2", [d(0), d(3), d(8), d(8)])],
			{
				window: { to: d(10) },
				total_intervals: 11,
				custom_brackets: [5, 5],
				minimum_occurrences: 2,
			},
		);
		expect(got.cohorts[0]?.retained).toEqual([2, 1, 1]);
	});

	it("of another event: test_retention_data_warehouse_return_event_with_minimum_occurrences, with events", async () => {
		const events = [
			...at("user-1", ["2025-01-01T09:00:00Z"], {}, "signed_up"),
			...at("user-2", ["2025-01-01T10:00:00Z"], {}, "signed_up"),
			...at("user-3", ["2025-01-02T09:00:00Z"], {}, "signed_up"),
			...at("user-4", ["2025-01-02T10:00:00Z"], {}, "signed_up"),
			...at("user-1", ["2025-01-02T09:00:00Z", "2025-01-02T15:00:00Z"], {}, "renewed"),
			...at("user-2", ["2025-01-03T12:00:00Z"], {}, "renewed"),
			...at("user-3", ["2025-01-03T08:00:00Z", "2025-01-03T20:00:00Z"], {}, "renewed"),
		];
		const got = await retention(events, {
			window: { from: "2025-01-01T00:00:00Z", to: "2025-01-05" },
			total_intervals: 4,
			minimum_occurrences: 2,
			target: { event: "signed_up" },
			returning: { event: "renewed" },
		});
		expect(pad(got.cohorts, 4)).toEqual([
			[2, 1, 0, 0],
			[2, 1, 0, 0],
			[0, 0, 0, 0],
			[0, 0, 0, 0],
			[0, 0, 0, 0],
		]);
	});
});

// ---------------------------------------------------------------------------
// §3 Breakdowns.

const BROWSERS = [
	...at("person1", [d(0), d(1), d(3)], { browser: "Chrome" }),
	...at("person3", [d(0), d(2)], { browser: "Chrome" }),
	...at("person2", [d(0), d(1), d(4)], { browser: "Safari" }),
	...at("person4", [d(0), d(5)], { browser: "Firefox" }),
];
const CHROME = [
	[2, 1, 1, 1, 0, 0],
	[1, 0, 1, 0, 0, 0],
	[1, 0, 0, 0, 0, 0],
	[1, 0, 0, 0, 0, 0],
	[0, 0, 0, 0, 0, 0],
	[0, 0, 0, 0, 0, 0],
];
const SAFARI = [
	[1, 1, 0, 0, 1, 0],
	[1, 0, 0, 1, 0, 0],
	[0, 0, 0, 0, 0, 0],
	[0, 0, 0, 0, 0, 0],
	[1, 0, 0, 0, 0, 0],
	[0, 0, 0, 0, 0, 0],
];
const FIREFOX = [
	[1, 0, 0, 0, 0, 1],
	[0, 0, 0, 0, 0, 0],
	[0, 0, 0, 0, 0, 0],
	[0, 0, 0, 0, 0, 0],
	[0, 0, 0, 0, 0, 0],
	[1, 0, 0, 0, 0, 0],
];
const SIX_DAYS = { window: { to: "2020-06-15" }, total_intervals: 6 };

describe.skipIf(!hasDuckDb())("retention broken down, as PostHog's", () => {
	it("by an event's property: test_retention_with_breakdown_event_properties", async () => {
		const got = await retention(BROWSERS, {
			...SIX_DAYS,
			breakdowns: [{ type: "event", property: "browser" }],
		});
		const by = lines(got);
		expect([...by.keys()]).toEqual(["Chrome", "Safari", "Firefox"]);
		expect(pad(by.get("Chrome") ?? [], 6)).toEqual(CHROME);
		expect(pad(by.get("Safari") ?? [], 6)).toEqual(SAFARI);
		expect(pad(by.get("Firefox") ?? [], 6)).toEqual(FIREFOX);
	});

	it("by an expression: test_retention_with_breakdown_hogql_expression", async () => {
		const got = await retention(BROWSERS, {
			...SIX_DAYS,
			breakdowns: [{ type: "sql", property: "upper(properties.browser)" }],
		});
		const by = lines(got);
		expect([...by.keys()]).toEqual(["CHROME", "SAFARI", "FIREFOX"]);
		expect(pad(by.get("CHROME") ?? [], 6)).toEqual(CHROME);
	});

	it("by an event's group key: test_retention_with_breakdown_event_metadata", async () => {
		const orgs: Record<string, string> = {
			person1: "Apple",
			person3: "Apple",
			person2: "Google",
			person4: "Stripe",
		};
		const events = BROWSERS.map((event) => ({
			...event,
			properties: {},
			groups: { organization: orgs[event.person] as string },
		}));
		const got = await retention(events, {
			...SIX_DAYS,
			breakdowns: [{ type: "event_metadata", property: "$group_0" }],
		});
		const by = lines(got);
		expect([...by.keys()].sort()).toEqual(["Apple", "Google", "Stripe"]);
		expect(pad(by.get("Apple") ?? [], 6)).toEqual(CHROME);
	});

	it("by a person's property: test_retention_with_breakdown_with_person_properties", async () => {
		const country: Record<string, string> = {
			person1: "US",
			person2: "UK",
			person3: "US",
			person4: "Germany",
		};
		const events = [
			...at("person1", [d(0), d(1), d(3)]),
			...at("person3", [d(0), d(2)]),
			...at("person2", [d(0), d(1), d(4)]),
			...at("person4", [d(0), d(5)]),
		].map((event) => ({ ...event, person_properties: { country: country[event.person] } }));
		const got = await retention(events, {
			...SIX_DAYS,
			breakdowns: [{ type: "person", property: "country" }],
		});
		const by = lines(got);
		expect([...by.keys()]).toEqual(["US", "UK", "Germany"]);
		expect(pad(by.get("US") ?? [], 6)).toEqual(CHROME);
		expect(pad(by.get("UK") ?? [], 6)).toEqual(SAFARI);
		expect(pad(by.get("Germany") ?? [], 6)).toEqual(FIREFOX);
	});

	it("by a group's property: test_retention_with_breakdown_with_group_properties", async () => {
		const groups: MadeGroup[] = [
			{
				type: "organization",
				key: "org:finance",
				properties: { industry: "finance" },
				at: "2020-01-01",
			},
			{
				type: "organization",
				key: "org:tech",
				properties: { industry: "technology" },
				at: "2020-01-01",
			},
		];
		const events = [
			...at("person1", [d(0), d(1), d(3)]).map((e) => ({
				...e,
				groups: { organization: "org:finance" },
			})),
			...at("person2", [d(0), d(1)]).map((e) => ({ ...e, groups: { organization: "org:tech" } })),
		];
		const got = await retention(
			events,
			{
				...SIX_DAYS,
				breakdowns: [{ type: "group", group_type_index: 0, property: "industry" }],
			},
			{ groups },
		);
		const by = lines(got);
		expect([...by.keys()].sort()).toEqual(["finance", "technology"]);
		expect(pad(by.get("finance") ?? [], 6)).toEqual([
			[1, 1, 0, 1, 0, 0],
			[1, 0, 1, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
		]);
	});

	it("each value's cohorts and returns its own: test_breakdown_event_property_per_value_cohort_semantics", async () => {
		const got = await retention(
			[
				...at("person1", [d(0)], { category: "clothing" }, "signup"),
				...at("person2", [d(0)], { category: "electronics" }, "signup"),
				...at("person1", [d(1)], { category: "clothing" }, "purchase"),
				...at("person1", [d(2)], { category: "electronics" }, "purchase"),
				...at("person2", [d(1)], { category: "electronics" }, "purchase"),
			],
			{
				...SIX_DAYS,
				target: { event: "signup" },
				returning: { event: "purchase" },
				breakdowns: [{ type: "event", property: "category" }],
			},
		);
		expect(lines(got).get("clothing")?.[0]?.retained.slice(0, 3)).toEqual([1, 1, 0]);
	});

	it("by the start event's value, returns without it not counted: test_retention_with_breakdown_on_start_event", async () => {
		const got = await retention(
			[
				...at("person1", [d(0)], { category: "clothing" }, "signup"),
				...at("person2", [d(0)], { category: "clothing" }, "signup"),
				...at("person3", [d(0)], { category: "electronics" }, "signup"),
				...at("person1", [d(1), d(3), d(5)], {}, "purchase"),
				...at("person2", [d(2)], {}, "purchase"),
				...at("person3", [d(1), d(4)], {}, "purchase"),
				...at("person4", [d(1), d(4)], {}, "purchase"),
			],
			{
				...SIX_DAYS,
				target: { event: "signup" },
				returning: { event: "purchase" },
				breakdowns: [{ type: "event", property: "category" }],
			},
		);
		const by = lines(got);
		expect([...by.keys()].sort()).toEqual(["clothing", "electronics"]);
		expect(pad(by.get("clothing") ?? [], 6)[0]).toEqual([2, 0, 0, 0, 0, 0]);
	});

	it("different events, a value's own: test_retention_with_breakdown_different_entities", async () => {
		const events = [
			...at("person1", [d(0)], { category: "clothing" }, "signup"),
			...at("person2", [d(0)], { category: "clothing" }, "signup"),
			...at("person3", [d(0)], { category: "electronics" }, "signup"),
			...at("person4", [d(1)], { category: "electronics" }, "signup"),
			...at("person1", [d(1)], { category: "clothing" }, "purchase"),
			...at("person1", [d(3)], {}, "purchase"),
			...at("person1", [d(5)], { category: "electronics" }, "purchase"),
			...at("person2", [d(2)], { category: "clothing" }, "purchase"),
			...at("person3", [d(1), d(4)], { category: "electronics" }, "purchase"),
			...at("person4", [d(1), d(2)], { category: "electronics" }, "purchase"),
			...at("person4", [d(3)], { category: "clothing" }, "purchase"),
		];
		const question = {
			...SIX_DAYS,
			target: { event: "signup" },
			returning: { event: "purchase" },
			breakdowns: [{ type: "event", property: "category" }],
		};
		const got = await retention(events, question);
		const by = lines(got);
		expect([...by.keys()].sort()).toEqual(["clothing", "electronics"]);
		expect(pad(by.get("clothing") ?? [], 6).slice(0, 2)).toEqual([
			[2, 1, 1, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
		]);
		expect(pad(by.get("electronics") ?? [], 6).slice(0, 3)).toEqual([
			[1, 1, 0, 0, 1, 0],
			[1, 1, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
		]);
		expect(
			await actors(events, question, {
				cohort: d(1).slice(0, 10),
				interval: 1,
				breakdown: ["electronics"],
			}),
		).toEqual(["person4"]);
		expect(
			await actors(events, question, {
				cohort: d(0).slice(0, 10),
				interval: 0,
				breakdown: ["clothing"],
			}),
		).toEqual(["person1", "person2"]);
	});

	it("keeps the commonest values, the rest summed into other: test_retention_with_breakdown_limit", async () => {
		const events = [
			...at("p_chrome_1", [d(0), d(1)], { browser: "Chrome" }),
			...at("p_chrome_2", [d(0), d(2)], { browser: "Chrome" }),
			...at("p_chrome_3", [d(0)], { browser: "Chrome" }),
			...at("p_safari_1", [d(0), d(1)], { browser: "Safari" }),
			...at("p_safari_2", [d(0)], { browser: "Safari" }),
			...at("p_firefox_1", [d(0), d(3)], { browser: "Firefox" }),
			...at("p_edge_1", [d(0), d(4)], { browser: "Edge" }),
		];
		const question = {
			...SIX_DAYS,
			breakdowns: [{ type: "event", property: "browser" }],
			breakdown_limit: 2,
		};
		const by = lines(await retention(events, question));
		expect([...by.keys()]).toEqual(["Chrome", "Safari", "other"]);
		expect(pad(by.get("Chrome") ?? [], 6).slice(0, 3)).toEqual([
			[3, 1, 1, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
		]);
		expect(pad(by.get("Safari") ?? [], 6).slice(0, 2)).toEqual([
			[2, 1, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
		]);
		expect(pad(by.get("other") ?? [], 6)).toEqual([
			[2, 0, 0, 1, 1, 0],
			[0, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0],
		]);
		const none = lines(await retention(events, { ...question, breakdown_limit: 0 }));
		expect([...none.keys()]).toEqual(["other"]);
		// Who is in "other": the values past the limit.
		expect(
			await actors(events, question, { cohort: d(0).slice(0, 10), interval: 0, other: true }),
		).toEqual(["p_edge_1", "p_firefox_1"]);
	});

	it("ranks by cohort sizes, ties by value: test_retention_breakdown_other_grouping_logic", async () => {
		const counts: Record<string, number> = { USA: 5, Canada: 3, Germany: 2, France: 1, Spain: 1 };
		const events = Object.entries(counts).flatMap(([country, n]) =>
			Array.from({ length: n }, (_, i) =>
				at(`${country}_${i}`, [d(0)]).map((e) => ({ ...e, person_properties: { country } })),
			).flat(),
		);
		const got = await retention(events, {
			window: { from: d(0), to: d(10) },
			total_intervals: 7,
			breakdowns: [{ type: "person", property: "country" }],
			breakdown_limit: 3,
		});
		const by = lines(got);
		expect([...by.keys()]).toEqual(["USA", "Canada", "Germany", "other"]);
		expect([...by.values()].map((rows) => rows[0]?.retained[0])).toEqual([5, 3, 2, 2]);
	});

	it("by a person's property now: test_retention_breakdown_person_property_is_stable, test_retention_breakdown_uses_most_recent_property_value", async () => {
		const persons: MadePerson[] = [
			{ key: "person_no_country", properties: { country: "Taiwan" } },
			{ key: "person_with_country", properties: { country: "Taiwan" } },
			...Array.from({ length: 20 }, (_, i) => ({
				key: `person_${i}`,
				properties: { country: `Country_${i}` },
			})),
		];
		const events = [
			...at("person_no_country", [d(0), d(1), d(2)]),
			...at("person_with_country", [d(0), d(1), d(2)]),
			...Array.from({ length: 20 }, (_, i) => at(`person_${i}`, [d(0), d(1)])).flat(),
		];
		const got = await retention(
			events,
			{
				window: { from: d(0), to: d(10) },
				total_intervals: 7,
				person_properties: "current",
				breakdowns: [{ type: "person", property: "country" }],
			},
			{ persons },
		);
		const by = lines(got);
		expect([...by.keys()][0]).toBe("Taiwan");
		expect(by.size).toBe(21);
		expect(pad(by.get("Taiwan") ?? [], 7).slice(0, 3)).toEqual([
			[2, 2, 2, 0, 0, 0, 0],
			[2, 2, 0, 0, 0, 0, 0],
			[2, 0, 0, 0, 0, 0, 0],
		]);
	});

	it("by cohorts, each its own and `all` everyone: test_retention_with_cohort_breakdown, test_retention_with_all_users_cohort_breakdown", async () => {
		const persons: MadePerson[] = ["person1", "person2", "person3"].map((key) => ({
			key,
			properties: { name: key },
		}));
		const named = (flags: MemoryFlagStore) =>
			flags.createCohort(
				{
					name: "first two",
					filters: {
						properties: {
							type: "OR",
							values: [
								{ type: "person", key: "name", value: "person1" },
								{ type: "person", key: "name", value: "person2" },
							],
						},
					},
				},
				"admin",
				Date.parse("2020-01-01T00:00:00Z"),
			);
		const events = [
			...at("person1", [d(0), d(1), d(2)]),
			...at("person2", [d(0), d(1)]),
			...at("person3", [d(0), d(3)]),
		];
		const got = await retention(
			events,
			{
				window: { to: "2020-06-14" },
				total_intervals: 5,
				breakdowns: [{ type: "cohort", cohorts: [1, "all"] }],
			},
			{ persons, setup: named },
		);
		const by = lines(got);
		expect(pad(by.get("1") ?? [], 5)).toEqual([
			[2, 2, 1, 0, 0],
			[2, 1, 0, 0, 0],
			[1, 0, 0, 0, 0],
			[0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0],
		]);
		expect(pad(by.get("all") ?? [], 5)).toEqual([
			[3, 2, 1, 1, 0],
			[2, 1, 0, 0, 0],
			[1, 0, 0, 0, 0],
			[1, 0, 0, 0, 0],
			[0, 0, 0, 0, 0],
		]);
	});
});

// ---------------------------------------------------------------------------
// §3 Breakdowns of the first-time types.

const FIRST_EVER = (props: (person: string) => Json = () => ({})) => [
	...at("person1", [d(1)], props("person1")),
	...at("person1", [d(2)], props("person1"), "$user_signed_up"),
	...at("person1", [d(3), d(5)], props("person1")),
	...at("person2", [d(1)], props("person2"), "$user_signed_up"),
	...at("person2", [d(2), d(4)], props("person2")),
	...at("person3", [d(2)], props("person3"), "$user_signed_up"),
	...at("person3", [d(3), d(5)], props("person3")),
	...at("person4", [d(3)], props("person4")),
	...at("person4", [d(4)], props("person4"), "$user_signed_up"),
	...at("person4", [d(5), d(6)], props("person4")),
];
const FIRST_EVER_QUESTION = {
	window: { from: d(0), to: d(7) },
	total_intervals: 7,
	retention_type: "retention_first_ever_occurrence",
	target: { event: "$user_signed_up" },
};
const ZERO7 = [0, 0, 0, 0, 0, 0, 0];

describe.skipIf(!hasDuckDb())("the first ever's retention broken down, as PostHog's", () => {
	it("by a person's property: test_retention_first_time_ever_with_person_breakdown", async () => {
		const age: Record<string, string> = {
			person1: "25",
			person2: "30",
			person3: "25",
			person4: "30",
		};
		const events = FIRST_EVER().map((e) => ({ ...e, person_properties: { age: age[e.person] } }));
		const got = await retention(events, {
			...FIRST_EVER_QUESTION,
			breakdowns: [{ type: "person", property: "age" }],
		});
		const by = lines(got);
		expect(pad(by.get("25") ?? [], 7)).toEqual([
			ZERO7,
			ZERO7,
			[2, 2, 0, 2, 0, 0, 0],
			ZERO7,
			ZERO7,
			ZERO7,
			ZERO7,
			ZERO7,
		]);
		expect(pad(by.get("30") ?? [], 7)).toEqual([
			ZERO7,
			[1, 1, 0, 1, 0, 0, 0],
			ZERO7,
			ZERO7,
			[1, 1, 1, 0, 0, 0, 0],
			ZERO7,
			ZERO7,
			ZERO7,
		]);
	});

	it("by the first event's value: test_retention_first_time_ever_with_event_breakdown", async () => {
		const source: Record<string, string> = { person1: "web", person2: "mobile", person3: "web" };
		const events = FIRST_EVER((person) =>
			source[person] ? { source: source[person] } : {},
		).filter((e) => e.person !== "person4");
		const got = await retention(events, {
			...FIRST_EVER_QUESTION,
			breakdowns: [{ type: "event", property: "source" }],
		});
		const by = lines(got);
		expect(pad(by.get("web") ?? [], 7)[2]).toEqual([2, 2, 0, 2, 0, 0, 0]);
		expect(pad(by.get("mobile") ?? [], 7)[1]).toEqual([1, 1, 0, 1, 0, 0, 0]);
	});

	it("by cohort: test_retention_first_time_ever_with_cohort_breakdown", async () => {
		const age: Record<string, string> = {
			person1: "25",
			person2: "30",
			person3: "25",
			person4: "30",
		};
		const persons = Object.entries(age).map(([key, value]) => ({
			key,
			properties: { age: value },
		}));
		const cohort = (value: string) => (flags: MemoryFlagStore) =>
			flags.createCohort(
				{
					name: `age ${value}`,
					filters: {
						properties: { type: "AND", values: [{ type: "person", key: "age", value }] },
					},
				},
				"admin",
				Date.parse("2020-01-01T00:00:00Z"),
			);
		const got = await retention(
			FIRST_EVER(),
			{ ...FIRST_EVER_QUESTION, breakdowns: [{ type: "cohort", cohorts: [1, 2] }] },
			{
				persons,
				setup: async (flags) => {
					await cohort("25")(flags);
					await cohort("30")(flags);
				},
			},
		);
		const by = lines(got);
		expect(pad(by.get("1") ?? [], 7)[2]).toEqual([2, 2, 0, 2, 0, 0, 0]);
		expect(pad(by.get("2") ?? [], 7)[1]).toEqual([1, 1, 0, 1, 0, 0, 0]);
		expect(pad(by.get("2") ?? [], 7)[4]).toEqual([1, 1, 1, 0, 0, 0, 0]);
	});

	it("buckets that add up to the whole: test_retention_first_time_ever_breakdown_does_not_inflate_buckets, test_breakdown_first_ever_buckets_by_first_event_value", async () => {
		const events = [
			...at("old_user", [d(0)], {}, "app_opened"),
			...at("old_user", [d(2)], { "$feature/new_design": "control" }, "app_opened"),
			...at("new_user", [d(2)], { "$feature/new_design": "variant_a" }, "app_opened"),
			...at("old_user", [d(3)], { "$feature/new_design": "control" }, "insight_viewed"),
			...at("new_user", [d(3)], { "$feature/new_design": "variant_a" }, "insight_viewed"),
		];
		const question = {
			window: { from: d(0), to: d(4) },
			total_intervals: 4,
			retention_type: "retention_first_ever_occurrence",
			target: { event: "app_opened" },
			returning: { event: "insight_viewed" },
		};
		const whole = await retention(events, question);
		expect(pad(whole.cohorts, 4)).toEqual([
			[1, 0, 0, 1],
			[0, 0, 0, 0],
			[1, 1, 0, 0],
			[0, 0, 0, 0],
			[0, 0, 0, 0],
		]);
		const broken = {
			...question,
			breakdowns: [{ type: "event", property: "$feature/new_design" }],
		};
		const by = lines(await retention(events, broken));
		expect([...by.keys()].sort()).toEqual(["", "variant_a"]);
		expect(pad(by.get("") ?? [], 4)[0]).toEqual([1, 0, 0, 1]);
		expect(pad(by.get("variant_a") ?? [], 4)[2]).toEqual([1, 1, 0, 0]);
		expect(
			await actors(events, broken, { cohort: d(0).slice(0, 10), interval: 0, breakdown: [null] }),
		).toEqual(["old_user"]);
		expect(
			await actors(events, broken, {
				cohort: d(2).slice(0, 10),
				interval: 0,
				breakdown: ["variant_a"],
			}),
		).toEqual(["new_user"]);
	});

	it("every return counts, whatever its value: test_retention_first_ever_single_scan_filters_by_event_name_only", async () => {
		const events = [
			...at("person1", [d(0), d(2)], { $current_url: "https://a.io/dash" }, "act_a"),
			...at("person2", [d(0)], { $current_url: "https://a.io/other" }, "act_a"),
			...at("person1", [d(0)], { plan: "pro" }, "signup"),
			...at("person2", [d(1)], { plan: "free" }, "signup"),
		];
		const got = await retention(events, {
			window: { from: d(0), to: d(4) },
			total_intervals: 5,
			retention_type: "retention_first_ever_occurrence",
			target: { event: "signup" },
			returning: { event: "act_a" },
			breakdowns: [{ type: "sql", property: "properties.plan" }],
		});
		const by = lines(got);
		expect(pad(by.get("pro") ?? [], 5)[0]).toEqual([1, 0, 1, 0, 0]);
		expect(pad(by.get("free") ?? [], 5)[1]).toEqual([1, 0, 0, 0, 0]);
	});
});

// ---------------------------------------------------------------------------
// §4 A property's sum or average.

const WEEK = { window: { from: d(0, 0), to: d(6) }, total_intervals: 7 };
const SUM = { aggregation_type: "sum", aggregation_property: "revenue" };
const AVG = { aggregation_type: "avg", aggregation_property: "revenue" };
const values = (answer: Answer) => pad(answer.cohorts, 7, (cohort) => cohort.values ?? []);

describe.skipIf(!hasDuckDb())("a property's sum or average, as PostHog's", () => {
	const REVENUE = [
		...at("user1", [d(0)], { revenue: 10 }),
		...at("user1", [d(1)], { revenue: 20 }),
		...at("user1", [d(2)], { revenue: 30 }),
		...at("user2", [d(0)], { revenue: 40 }),
		...at("user2", [d(1)], { revenue: 50 }),
		...at("user2", [d(2)], { revenue: 60 }),
	];

	it("summed: test_retention_aggregation_sum", async () => {
		expect(values(await retention(REVENUE, { ...WEEK, ...SUM })).slice(0, 4)).toEqual([
			[50, 70, 90, 0, 0, 0, 0],
			[70, 90, 0, 0, 0, 0, 0],
			[90, 0, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0, 0],
		]);
	});

	it("averaged per person: test_retention_aggregation_avg", async () => {
		expect(values(await retention(REVENUE, { ...WEEK, ...AVG })).slice(0, 3)).toEqual([
			[25, 35, 45, 0, 0, 0, 0],
			[35, 45, 0, 0, 0, 0, 0],
			[45, 0, 0, 0, 0, 0, 0],
		]);
	});

	it("of each person's sum: test_retention_aggregation_multiple_events_same_day", async () => {
		const events = [
			...at("user1", [d(0)], { revenue: 10 }),
			...at("user1", [d(1)], { revenue: 20 }),
			...at("user1", [d(1, 6)], { revenue: 30 }),
			...at("user1", [d(2)], { revenue: 40 }),
			...at("user1", [d(2, 6)], { revenue: 50 }),
			...at("user1", [d(2, 7)], { revenue: 60 }),
			...at("user2", [d(0)], { revenue: 100 }),
			...at("user2", [d(1)], { revenue: 200 }),
			...at("user2", [d(2)], { revenue: 300 }),
		];
		expect(values(await retention(events, { ...WEEK, ...SUM }))[0]).toEqual([
			110, 250, 450, 0, 0, 0, 0,
		]);
		expect(values(await retention(events, { ...WEEK, ...AVG }))[0]).toEqual([
			55, 125, 225, 0, 0, 0, 0,
		]);
	});

	it("with the people counted: test_retention_aggregation_cohort_size_sum, test_retention_aggregation_cohort_size_avg", async () => {
		const sum = await retention(
			[
				...at("user1", [d(0)], { revenue: 10 }),
				...at("user1", [d(1)], { revenue: 20 }),
				...at("user1", [d(2)], { revenue: 30 }),
				...at("user2", [d(0)], { revenue: 40 }),
				...at("user2", [d(1)], { revenue: 50 }),
				...at("user3", [d(0)], { revenue: 100 }),
			],
			{ ...WEEK, ...SUM },
		);
		expect(sum.cohorts[0]?.retained.slice(0, 3)).toEqual([3, 2, 1]);
		expect(sum.cohorts[0]?.values?.[0]).toBe(150);
		const avg = await retention(
			[
				...at("user1", [d(0)], { revenue: 10 }),
				...at("user1", [d(1)], { revenue: 20 }),
				...at("user2", [d(0)], { revenue: 40 }),
				...at("user2", [d(1)], { revenue: 50 }),
			],
			{ ...WEEK, ...AVG },
		);
		expect([
			avg.cohorts[0]?.retained[0],
			avg.cohorts[0]?.values?.[0],
			avg.cohorts[0]?.retained[1],
		]).toEqual([2, 25, 2]);
	});

	it("a minimum of occurrences ignored, as PostHog's: test_retention_aggregation_ignores_minimum_occurrences", async () => {
		const events = [
			...at("user1", [d(0)], { revenue: 10 }),
			...at("user1", [d(1)], { revenue: 20 }),
			...at("user2", [d(0)], { revenue: 40 }),
			...at("user2", [d(2, 4)], { revenue: 9 }),
			...at("user2", [d(2, 6)], { revenue: 1 }),
		];
		const plain = await retention(events, { ...WEEK, ...SUM });
		const minimum = await retention(events, { ...WEEK, ...SUM, minimum_occurrences: 3 });
		expect(minimum).toEqual(plain);
		expect(values(plain)[0]).toEqual([50, 20, 10, 0, 0, 0, 0]);
	});

	it("broken down, a value's own: test_retention_aggregation_with_event_value_breakdown, test_retention_aggregation_cohort_size_with_breakdown", async () => {
		const events = [
			...at("user1", [d(0)], { revenue: 10, $browser: "Chrome" }),
			...at("user1", [d(1)], { revenue: 20, $browser: "Firefox" }),
			...at("user1", [d(2)], { revenue: 30, $browser: "Chrome" }),
			...at("user2", [d(0)], { revenue: 40, $browser: "Firefox" }),
			...at("user2", [d(1)], { revenue: 50, $browser: "Firefox" }),
		];
		const by = lines(
			await retention(events, {
				...WEEK,
				...SUM,
				breakdowns: [{ type: "event", property: "$browser" }],
			}),
		);
		expect(values({ cohorts: by.get("Chrome") ?? [] }).slice(0, 3)).toEqual([
			[10, 0, 30, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0, 0],
			[30, 0, 0, 0, 0, 0, 0],
		]);
		expect(values({ cohorts: by.get("Firefox") ?? [] }).slice(0, 2)).toEqual([
			[40, 50, 0, 0, 0, 0, 0],
			[70, 0, 0, 0, 0, 0, 0],
		]);
	});

	it("of a person's property, once an event: test_retention_aggregation_person_property_sum, test_retention_aggregation_person_property_avg", async () => {
		const people = [
			...at("high_value", [d(0), d(1)]).map((e) => ({
				...e,
				person_properties: { account_value: 100, score: 80 },
			})),
			...at("low_value", [d(0), d(1)]).map((e) => ({
				...e,
				person_properties: { account_value: 10, score: 60 },
			})),
		];
		const sum = await retention(people, {
			...WEEK,
			aggregation_type: "sum",
			aggregation_property: "account_value",
			aggregation_property_type: "person",
		});
		expect([sum.cohorts[0]?.retained.slice(0, 2), sum.cohorts[0]?.values?.slice(0, 2)]).toEqual([
			[2, 2],
			[110, 110],
		]);
		const avg = await retention(people, {
			...WEEK,
			aggregation_type: "avg",
			aggregation_property: "score",
			aggregation_property_type: "person",
		});
		expect(avg.cohorts[0]?.values?.slice(0, 2)).toEqual([70, 70]);
	});

	describe("another returning event", () => {
		const DIFFERENT = {
			...WEEK,
			...SUM,
			target: { event: "signed_up" },
			returning: { event: "purchased" },
		};

		it("the returns after the first target event: test_retention_aggregation_different_events_interval_0_includes_return_after_start", async () => {
			const got = await retention(
				[
					...at("user1", [d(0, 10), d(1, 5)], {}, "signed_up"),
					...at("user1", [d(0, 12)], { revenue: 50 }, "purchased"),
					...at("user1", [d(1, 5)], { revenue: 100 }, "purchased"),
					...at("user2", [d(0, 9)], {}, "signed_up"),
					...at("user2", [d(0, 11)], { revenue: 30 }, "purchased"),
				],
				DIFFERENT,
			);
			expect(got.cohorts[0]?.values?.slice(0, 2)).toEqual([80, 100]);
		});

		it("never the target's own value: test_retention_aggregation_different_events_ignores_start_event_property_value", async () => {
			const got = await retention(
				[
					...at("user1", [d(0, 10)], { revenue: 999 }, "signed_up"),
					...at("user1", [d(0, 12)], { revenue: 50 }, "purchased"),
				],
				DIFFERENT,
			);
			expect([got.cohorts[0]?.retained[0], got.cohorts[0]?.values?.[0]]).toEqual([1, 50]);
		});

		it("not before it: test_retention_aggregation_different_events_interval_0_excludes_return_before_start", async () => {
			const got = await retention(
				[
					...at("user1", [d(0, 10)], {}, "signed_up"),
					...at("user1", [d(0, 8)], { revenue: 999 }, "purchased"),
					...at("user1", [d(0, 12)], { revenue: 50 }, "purchased"),
				],
				DIFFERENT,
			);
			expect(got.cohorts[0]?.values?.[0]).toBe(50);
		});

		it("averaged: test_retention_aggregation_different_events_avg_interval_0", async () => {
			const got = await retention(
				[
					...at("user1", [d(0, 10)], {}, "signed_up"),
					...at("user2", [d(0, 9)], {}, "signed_up"),
					...at("user1", [d(0, 12)], { revenue: 50 }, "purchased"),
					...at("user2", [d(0, 11)], { revenue: 30 }, "purchased"),
				],
				{ ...DIFFERENT, ...AVG },
			);
			expect(got.cohorts[0]?.values?.[0]).toBe(40);
		});

		it("of a first ever: test_retention_aggregation_first_ever_occurrence_different_events", async () => {
			const got = await retention(
				[
					...at("user1", [d(-2), d(0, 10)], {}, "signed_up"),
					...at("user1", [d(0, 12)], { revenue: 50 }, "purchased"),
					...at("user1", [d(1)], { revenue: 100 }, "purchased"),
					...at("user2", [d(1, 9)], {}, "signed_up"),
					...at("user2", [d(1, 11)], { revenue: 8 }, "purchased"),
					...at("user2", [d(4)], { revenue: 2 }, "purchased"),
				],
				{ ...DIFFERENT, retention_type: "retention_first_ever_occurrence" },
			);
			expect(values(got).slice(0, 2)).toEqual([
				[0, 0, 0, 0, 0, 0, 0],
				[8, 0, 0, 2, 0, 0, 0],
			]);
			expect(pad(got.cohorts, 7)[1]).toEqual([1, 0, 0, 1, 0, 0, 0]);
		});
	});

	it("the first time and the first ever, of the same event: test_retention_first_time_vs_first_ever_dwh_property_aggregation_same_entity, with events", async () => {
		const events = [
			...at("user-1", ["2025-01-01T09:00:00Z"], { tier: "basic", amount: 10 }, "purchase"),
			...at("user-1", ["2025-01-02T09:00:00Z"], { tier: "pro", amount: 100 }, "purchase"),
			...at("user-1", ["2025-01-03T09:00:00Z"], { tier: "pro", amount: 50 }, "purchase"),
			...at("user-2", ["2025-01-01T10:00:00Z"], { tier: "pro", amount: 30 }, "purchase"),
			...at("user-2", ["2025-01-02T10:00:00Z"], { tier: "pro", amount: 70 }, "purchase"),
		];
		const pro = {
			event: "purchase",
			filters: [{ type: "event", key: "tier", operator: "exact", value: "pro" }],
		};
		const question = {
			window: { from: "2025-01-01T00:00:00Z", to: "2025-01-05" },
			total_intervals: 4,
			target: pro,
			returning: pro,
			aggregation_type: "sum",
			aggregation_property: "amount",
		};
		const firstTime = await retention(events, {
			...question,
			retention_type: "retention_first_time",
		});
		expect(pad(firstTime.cohorts, 4).slice(0, 2)).toEqual([
			[1, 1, 0, 0],
			[1, 1, 0, 0],
		]);
		expect(pad(firstTime.cohorts, 4, (c) => c.values ?? []).slice(0, 2)).toEqual([
			[30, 70, 0, 0],
			[100, 50, 0, 0],
		]);
		const firstEver = await retention(events, {
			...question,
			retention_type: "retention_first_ever_occurrence",
		});
		expect(pad(firstEver.cohorts, 4).slice(0, 2)).toEqual([
			[1, 1, 0, 0],
			[0, 0, 0, 0],
		]);
		expect(pad(firstEver.cohorts, 4, (c) => c.values ?? [])[0]).toEqual([30, 70, 0, 0]);
	});

	it("refuses with cumulative and brackets, where PostHog's query fails or ignores them", async () => {
		expect((await refused([], { ...WEEK, ...SUM, cumulative: true })).attr).toBe("cumulative");
		expect((await refused([], { ...WEEK, ...SUM, custom_brackets: [2, 2] })).attr).toBe(
			"custom_brackets",
		);
		expect(
			(await refused([], { ...WEEK, ...SUM, time_window_mode: "24_hour_windows" })).detail,
		).toBe("Sum and average aggregation are not supported for 24 hour windows.");
	});
});

// ---------------------------------------------------------------------------
// §5 24-hour windows.

const ROLLING = {
	window: { from: d(0), to: d(10) },
	total_intervals: 3,
	time_window_mode: "24_hour_windows",
};
const at24 = (person: string, times: string[], properties: Json = {}) =>
	at(
		person,
		times.map((time) => `${time}:00Z`),
		properties,
	);

describe.skipIf(!hasDuckDb())("24-hour windows, as PostHog's", () => {
	it("a window of 24 hours from the first event: test_retention_24h_window_calculation", async () => {
		const one = at24("person1", ["2020-06-10T23:00", "2020-06-11T01:00", "2020-06-11T23:00"]);
		const calendar = await retention(one, { ...ROLLING, time_window_mode: undefined });
		expect(calendar.cohorts[0]?.retained.slice(0, 2)).toEqual([1, 1]);
		expect((await retention(one, ROLLING)).cohorts[0]?.retained.slice(0, 2)).toEqual([1, 1]);
		const two = [
			...one,
			...at24("person2", ["2020-06-11T01:00", "2020-06-11T23:00", "2020-06-12T02:00"]),
		];
		const calendar2 = await retention(two, { ...ROLLING, time_window_mode: undefined });
		expect(calendar2.cohorts[1]?.retained.slice(0, 2)).toEqual([2, 1]);
		expect((await retention(two, ROLLING)).cohorts[1]?.retained.slice(0, 2)).toEqual([1, 1]);
	});

	it("by a person's property: test_retention_24h_window_with_person_breakdown", async () => {
		const events = [
			...at24("person1", ["2020-06-10T23:00", "2020-06-11T22:00"], {}).map((e) => ({
				...e,
				person_properties: { country: "USA" },
			})),
			...at24("person2", ["2020-06-10T12:00", "2020-06-11T13:00"], {}).map((e) => ({
				...e,
				person_properties: { country: "Canada" },
			})),
		];
		const by = lines(
			await retention(events, {
				...ROLLING,
				breakdowns: [{ type: "person", property: "country" }],
			}),
		);
		expect(by.get("USA")?.[0]?.retained.slice(0, 2)).toEqual([1, 0]);
		expect(by.get("Canada")?.[0]?.retained.slice(0, 2)).toEqual([1, 1]);
	});

	it("by an event's property, in every value from the first on: test_retention_24h_window_with_event_breakdown", async () => {
		const events = [
			...at24("person1", ["2020-06-10T14:00", "2020-06-11T13:00"], { browser: "Chrome" }),
			...at24("person1", ["2020-06-11T15:00"], { browser: "Firefox" }),
		];
		const by = lines(
			await retention(events, { ...ROLLING, breakdowns: [{ type: "event", property: "browser" }] }),
		);
		expect(pad(by.get("Chrome") ?? [], 3)[0]).toEqual([1, 0, 0]);
		expect(by.get("Firefox")?.[0]?.retained.slice(0, 2)).toEqual([1, 1]);
	});

	it("of the first ever, and the first that matches: test_retention_24h_window_first_time_ever, test_retention_24h_window_first_time_matching_filters", async () => {
		const ever = await retention(
			[
				...at24("person1", ["2020-06-10T14:00", "2020-06-10T23:00"]),
				...at24("person2", ["2020-06-10T23:00", "2020-06-11T22:00"]),
			],
			{ ...ROLLING, retention_type: "retention_first_ever_occurrence" },
		);
		expect(ever.cohorts[0]?.retained.slice(0, 2)).toEqual([2, 0]);
		const chrome = [{ type: "event", key: "browser", operator: "exact", value: "Chrome" }];
		const matching = await retention(
			[
				...at24("person1", ["2020-06-10T10:00"], { browser: "Safari" }),
				...at24("person1", ["2020-06-10T14:00", "2020-06-11T13:00", "2020-06-11T15:00"], {
					browser: "Chrome",
				}),
			],
			{
				...ROLLING,
				retention_type: "retention_first_time",
				target: { event: "$pageview", filters: chrome },
			},
		);
		expect(matching.cohorts[0]?.retained.slice(0, 2)).toEqual([1, 1]);
	});

	it("an event's filters on both: test_retention_24h_window_with_properties_on_events", async () => {
		const premium = {
			event: "$pageview",
			filters: [{ type: "event", key: "premium", operator: "exact", value: "true" }],
		};
		const got = await retention(
			[
				...at24("person1", ["2020-06-10T14:00", "2020-06-11T13:00"], { premium: "true" }),
				...at24("person1", ["2020-06-11T15:00"], { premium: "false" }),
			],
			{ ...ROLLING, target: premium, returning: premium },
		);
		expect(got.cohorts[0]?.retained.slice(0, 2)).toEqual([1, 0]);
	});

	it("a minimum of occurrences, a window's own: test_retention_24h_window_with_minimum_occurrences", async () => {
		const got = await retention(
			[
				...at24("person1", ["2020-06-10T12:00"]),
				...at24("person2", ["2020-06-10T12:00", "2020-06-11T13:00"]),
				...at24("person3", ["2020-06-10T12:00", "2020-06-11T13:00", "2020-06-11T14:00"]),
			],
			{ ...ROLLING, minimum_occurrences: 2 },
		);
		// PostHog ignores the minimum here, `[3, 2, 0]`, and asserts only `>= 1`; it is kept.
		expect(pad(got.cohorts, 3)[0]).toEqual([3, 1, 0]);
	});

	it("by weeks and months, of days: test_retention_24h_window_with_week_interval, test_retention_24h_window_weekly_cohorts, test_retention_24h_window_monthly_cohorts", async () => {
		const weekly = await retention(
			at24("person1", ["2020-06-10T14:00", "2020-06-16T14:00", "2020-06-18T14:00"]),
			{ ...ROLLING, window: { from: d(0), to: d(20) }, interval: "week" },
		);
		expect(pad(weekly.cohorts, 3)).toEqual([
			[1, 1, 0],
			[0, 0, 0],
			[0, 0, 0],
			[0, 0, 0],
		]);
		const monthly = await retention(
			at24("person1", ["2020-06-10T14:00", "2020-07-09T12:00", "2020-07-15T14:00"]),
			{
				...ROLLING,
				window: { from: "2020-06-01T00:00:00Z", to: "2020-08-01" },
				interval: "month",
			},
		);
		expect(pad(monthly.cohorts, 3)).toEqual([
			[1, 1, 0],
			[0, 0, 0],
			[0, 0, 0],
		]);
	});

	it("who a window's cohort lists: test_actors_query_filters_to_selected_interval_24h_window, with events", async () => {
		const events = [
			...at("user-1", ["2025-01-01T09:00:00Z"], {}, "signed_up"),
			...at("user-2", ["2025-01-01T10:00:00Z"], {}, "signed_up"),
			...at("user-3", ["2025-01-02T09:00:00Z"], {}, "signed_up"),
			...at("user-4", ["2025-01-02T10:00:00Z"], {}, "signed_up"),
			...at("user-1", ["2025-01-02T12:00:00Z"], {}, "renewed"),
		];
		const question = {
			window: { from: "2025-01-01", to: "2025-01-05" },
			total_intervals: 4,
			time_window_mode: "24_hour_windows",
			target: { event: "signed_up" },
			returning: { event: "renewed" },
		};
		expect(await actors(events, question, { cohort: "2025-01-02", interval: 0 })).toEqual([
			"user-3",
			"user-4",
		]);
	});
});

// ---------------------------------------------------------------------------
// §6 Custom brackets.

const BRACKETED = { window: { to: d(10) }, total_intervals: 11 };

describe.skipIf(!hasDuckDb())("custom brackets, as PostHog's", () => {
	it("periods grouped, each bracket a column: test_custom_brackets_day_period", async () => {
		const got = await retention(
			[
				...at("p1", [d(0), d(1), d(5), d(16)]),
				...at("p2", [d(0), d(4), d(10)]),
				...at("p3", [d(0)]),
			],
			{ window: { to: d(20) }, total_intervals: 21, custom_brackets: [4, 10, 3] },
		);
		expect(got.brackets).toEqual([
			{ from: 1, to: 4 },
			{ from: 5, to: 14 },
			{ from: 15, to: 17 },
		]);
		expect(got.cohorts[0]?.retained).toEqual([3, 2, 2, 1]);
		// From each cohort's own period: PostHog measures from the first's, `[1, 1, 1, 1]`.
		expect(got.cohorts[1]?.retained).toEqual([1, 1, 0, 1]);
	});

	it("a bracket of one: test_custom_brackets_day_period_single_day_bracket_label", async () => {
		const got = await retention(at("a1", [d(0), d(7)]), { ...BRACKETED, custom_brackets: [7, 2] });
		expect(got.brackets).toEqual([
			{ from: 1, to: 7 },
			{ from: 8, to: 9 },
		]);
		expect(got.cohorts[0]?.retained).toEqual([1, 1, 0]);
	});

	it("broken down: test_custom_brackets_with_person_breakdown, test_custom_brackets_with_event_breakdown", async () => {
		const country = (value: string) => (e: Made) => ({
			...e,
			person_properties: { country: value },
		});
		const people = await retention(
			[
				...at("person1", [d(0), d(2), d(6)]).map(country("USA")),
				...at("person2", [d(0), d(3)]).map(country("USA")),
				...at("person3", [d(0), d(7)]).map(country("Canada")),
			],
			{
				...BRACKETED,
				custom_brackets: [4, 6],
				breakdowns: [{ type: "person", property: "country" }],
			},
		);
		expect(lines(people).get("USA")?.[0]?.retained).toEqual([2, 2, 1]);
		expect(lines(people).get("Canada")?.[0]?.retained).toEqual([1, 0, 1]);
		const browsers = await retention(
			[
				...at("person1", [d(0), d(2), d(8)], { browser: "Chrome" }),
				...at("person2", [d(0), d(3)], { browser: "Safari" }),
			],
			{
				...BRACKETED,
				custom_brackets: [5, 5],
				breakdowns: [{ type: "event", property: "browser" }],
			},
		);
		expect(lines(browsers).get("Chrome")?.[0]?.retained).toEqual([1, 1, 1]);
		expect(lines(browsers).get("Safari")?.[0]?.retained).toEqual([1, 1, 0]);
	});

	it("of the first time types, east of UTC too: test_custom_brackets_first_time_ever, test_custom_brackets_first_time_matching_filters, test_custom_brackets_first_time_east_of_utc_timezone", async () => {
		const ever = await retention(
			[
				...at("person1", [d(0)]),
				...at("person1", [d(1)], {}, "$user_signed_up"),
				...at("person1", [d(3), d(8)]),
				...at("person2", [d(2)], {}, "$user_signed_up"),
				...at("person2", [d(4), d(9)]),
			],
			{
				window: { from: d(0), to: d(10) },
				total_intervals: 11,
				retention_type: "retention_first_ever_occurrence",
				target: { event: "$user_signed_up" },
				custom_brackets: [5, 5],
			},
		);
		expect([ever.cohorts[1]?.retained, ever.cohorts[2]?.retained]).toEqual([
			[1, 1, 1],
			[1, 1, 1],
		]);
		const premium = [{ type: "event", key: "premium", operator: "exact", value: "true" }];
		const matching = await retention(
			[
				...at("person1", [d(0)]),
				...at("person1", [d(2)], { premium: "true" }),
				...at("person1", [d(4), d(9)]),
			],
			{
				...BRACKETED,
				retention_type: "retention_first_time",
				target: { event: "$pageview", filters: premium },
				custom_brackets: [4, 5],
			},
		);
		expect(matching.cohorts[2]?.retained).toEqual([1, 1, 1]);
		const kolkata = await retention(at("person1", [d(0), d(1), d(6)]), {
			...BRACKETED,
			retention_type: "retention_first_time",
			custom_brackets: [4, 5],
			timezone: "Asia/Kolkata",
		});
		expect(kolkata.cohorts[0]?.retained).toEqual([1, 1, 1]);
	});

	it("by weeks and months: test_custom_brackets_week_period, test_custom_brackets_month_period", async () => {
		const weeks = await retention(
			at("person1", ["2020-06-10T05:00:00Z", "2020-07-01T05:00:00Z", "2020-07-22T05:00:00Z"]),
			{
				window: { to: "2020-10-01T00:00:01Z" },
				interval: "week",
				total_intervals: 17,
				custom_brackets: [4, 4],
			},
		);
		expect(weeks.cohorts[0]?.retained).toEqual([1, 1, 1]);
		const months = await retention(
			at("person1", ["2020-06-10T05:00:00Z", "2020-08-10T05:00:00Z", "2020-11-10T05:00:00Z"]),
			{
				window: { to: "2021-02-10T00:00:01Z" },
				interval: "month",
				total_intervals: 9,
				custom_brackets: [3, 3],
			},
		);
		expect(months.cohorts[0]?.retained).toEqual([1, 1, 1]);
	});

	it("a returning event's filters, an empty bracket, later cohorts: test_custom_brackets_with_properties_on_events, test_custom_brackets_empty_bracket_handling, test_custom_brackets_different_start_cohorts", async () => {
		const organic = {
			event: "$pageview",
			filters: [{ type: "event", key: "source", operator: "exact", value: "organic" }],
		};
		const filtered = await retention(
			[
				...at("person1", [d(0), d(2), d(7)], { source: "organic" }),
				...at("person1", [d(8)], { source: "paid" }),
			],
			{ ...BRACKETED, custom_brackets: [4, 6], returning: organic },
		);
		expect(filtered.cohorts[0]?.retained).toEqual([1, 1, 1]);
		const empty = await retention(at("person1", [d(0), d(12)]), {
			window: { to: d(15) },
			total_intervals: 16,
			custom_brackets: [3, 5, 4],
		});
		expect(empty.cohorts[0]?.retained).toEqual([1, 0, 0, 1]);
		const later = await retention(
			[...at("person1", [d(0), d(2)]), ...at("person2", [d(3), d(5)])],
			{
				...BRACKETED,
				custom_brackets: [3, 4],
			},
		);
		expect([later.cohorts[0]?.retained, later.cohorts[3]?.retained]).toEqual([
			[1, 1, 0],
			[1, 1, 0],
		]);
		// From each cohort's own period: PostHog measures from the first's, `[1, 1, 0]`.
		expect([later.cohorts[2]?.retained, later.cohorts[5]?.retained]).toEqual([
			[1, 0, 0],
			[1, 0, 0],
		]);
	});

	it("who a bracket lists: test_custom_brackets_actors_query", async () => {
		const events = [...at("person1", [d(0), d(2), d(7)]), ...at("person2", [d(0), d(3)])];
		const question = { ...BRACKETED, custom_brackets: [4, 6] };
		expect(await actors(events, question, { cohort: d(0).slice(0, 10), interval: 0 })).toEqual([
			"person1",
			"person2",
		]);
		expect(await actors(events, question, { cohort: d(0).slice(0, 10), interval: 2 })).toEqual([
			"person1",
		]);
	});
});

// ---------------------------------------------------------------------------
// §7 PostHog's limits: `DisallowExcessiveIntervals`.

describe.skipIf(!hasDuckDb())("PostHog's limits on a retention", () => {
	it("refuses too many intervals, cohorts or cells, in PostHog's words: test_disallow_excessive_intervals, test_disallow_excessive_breakdown_matrices", async () => {
		expect((await refused([], { custom_brackets: [1, 99, 1] })).detail).toBe(
			"Retention supports up to 100 intervals. Ask for fewer intervals, or use a longer period.",
		);
		expect(
			(await refused([], { window: { from: "2000-01-01" }, interval: "hour", total_intervals: 7 }))
				.detail,
		).toBe(
			"Retention supports up to 10,000 cohorts. Shorten the date range, or use a longer period.",
		);
		expect(
			(await refused([], { window: { from: "2016-01-01" }, interval: "day", total_intervals: 100 }))
				.detail,
		).toMatch(/^Retention supports up to 100,000 cells, and this query asks for [\d,]+\./);
		expect(
			(
				await refused([], {
					window: { from: "-90d" },
					interval: "week",
					total_intervals: 100,
					breakdowns: [{ type: "event", property: "$browser" }],
					breakdown_limit: 1000,
				})
			).detail,
		).toMatch(/^Retention supports up to 1,000,000 cells across a breakdown/);
	});
});
