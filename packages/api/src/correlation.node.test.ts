/**
 * Funnel correlation (API.md §5.33), asked of the API as PostHog's tests ask
 * its runner, event for event and number for number: `test_funnel_correlation.py`
 * (`TestClickhouseFunnelCorrelation`, `TestFunnelCorrelationSQLInjection`),
 * `test_funnel_correlation_actors.py` and the correlation case of
 * `test_funnel_validation_rules.py`, in `products/product_analytics/backend/
 * hogql_queries/funnels/test/` at `938cae8f0d`. PostHog's rows are
 * `event` texts (`e`, `k::v`, `e::k::v`); here they are fields, read back
 * into PostHog's text to hold them to its own lists. Answers come from DuckDB.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, type MadeGroup, type MadePerson, madeEngine } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { questionScope, readQuestion } from "./question.ts";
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
let NOW = "2020-02-01T00:00:00Z";
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

interface Options {
	/** People as the persons table keeps them: every person an event names, unless given. */
	persons?: MadePerson[];
	groups?: MadeGroup[];
	/** The project's group types, by index: `organization` at 0 unless said. */
	types?: string[];
	setup?: (flags: MemoryFlagStore) => Promise<unknown>;
	/** Tables' manifests, for pricing: none unless given. */
	tableFiles?: () => Promise<unknown>;
	/** The deployment's budget a question, `QUERY_MAX_BYTES`. */
	maxBytes?: number;
}

/** Asks the API at `NOW`. */
async function ask(events: Made[], body: Json, options: Options = {}) {
	const persons =
		options.persons ?? [...new Set(events.map((event) => event.person))].map((key) => ({ key }));
	const { engine, done } = madeEngine(events, options.groups ?? [], persons);
	cleanups.push(done);
	const flags = new MemoryFlagStore();
	await flags.seeGroupTypes(options.types ?? ["organization"], Date.parse(NOW));
	await options.setup?.(flags);
	const response = await handleApi(
		new Request("https://example.com/v0/query", {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		options.maxBytes === undefined ? ENV : { ...ENV, QUERY_MAX_BYTES: String(options.maxBytes) },
		{
			tokens: new MemoryTokenStore(),
			flags,
			now: () => Date.parse(NOW),
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			...(options.tableFiles
				? { tableFiles: options.tableFiles as NonNullable<ApiOptions["tableFiles"]> }
				: {}),
		},
	);
	if (!response) throw new Error("not an API path");
	return { status: response.status, body: (await response.json()) as Json };
}

interface Row {
	type: "success" | "failure";
	event?: string;
	property?: string;
	value?: string | null;
	event_type?: string | null;
	elements_chain?: string | null;
	converted: number;
	dropped: number;
	odds_ratio: number;
}

interface Results {
	converted: number;
	dropped: number;
	skewed: boolean;
	correlations: Row[];
}

/** A correlation's answer. */
async function correlation(events: Made[], body: Json, options: Options = {}): Promise<Results> {
	const answer = await ask(events, { kind: "funnel_correlation", ...body }, options);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body.results as Results;
}

async function refused(events: Made[], body: Json, options: Options = {}): Promise<Json> {
	const answer = await ask(events, { kind: "funnel_correlation", ...body }, options);
	expect(answer.status, JSON.stringify(answer.body)).toBe(400);
	return answer.body;
}

/** A row as PostHog's runner gives it: its `event` text, counts and type, the ratio apart. */
function posthog(row: Row) {
	const event =
		row.event === "$autocapture" && "elements_chain" in row
			? `$autocapture::elements_chain::${row.event_type ?? ""}__~~__${row.elements_chain ?? ""}`
			: row.event === undefined
				? `${row.property}::${row.value ?? ""}`
				: row.property === undefined
					? row.event
					: `${row.event}::${row.property}::${row.value ?? ""}`;
	return {
		event,
		success_count: row.converted,
		failure_count: row.dropped,
		correlation_type: row.type,
	};
}

/** PostHog's rows, and their ratios to its seven places. */
function expectRows(got: Row[], rows: Array<ReturnType<typeof posthog>>, ratios: number[]) {
	expect(got.map(posthog)).toEqual(rows);
	expect(got).toHaveLength(ratios.length);
	got.forEach((row, i) => expect(row.odds_ratio).toBeCloseTo(ratios[i] as number, 7));
}

const ok = (
	event: string,
	success_count: number,
	failure_count: number,
	correlation_type: "success" | "failure",
) => ({ event, success_count, failure_count, correlation_type });

/** Who a number lists, by id (a person's, a group's key), sorted. */
async function actors(
	events: Made[],
	question: Json,
	selector: Json,
	options: Options = {},
): Promise<string[]> {
	const answer = await ask(
		events,
		{ kind: "actors", question: { kind: "funnel_correlation", ...question }, ...selector },
		options,
	);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	const rows = (answer.body.results as { actors: Json[] }).actors;
	return rows.map((row) => String(row.type === "person" ? row.id : row.key)).sort();
}

const did = (person: string, event: string, at: string, more: Partial<Made> = {}): Made => ({
	person,
	event,
	at,
	...more,
});

const FUNNEL = {
	kind: "funnel",
	window: { from: "2020-01-01", to: "2020-01-14" },
	steps: [{ event: "user signed up" }, { event: "paid" }],
};

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

// ---------------------------------------------------------------------------
// test_funnel_correlation.py: TestClickhouseFunnelCorrelation.

describe.skipIf(!hasDuckDb())("funnel correlation, as PostHog's tests have it", () => {
	/** test_basic_funnel_correlation_with_events' people. */
	const BASIC: Made[] = [
		...range(0, 10).flatMap((i) => [
			did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"),
			...(i % 2 === 0 ? [did(`user_${i}`, "positively_related", "2020-01-03T14:00:00Z")] : []),
			did(`user_${i}`, "paid", "2020-01-04T14:00:00Z"),
		]),
		...range(10, 20).flatMap((i) => [
			did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"),
			...(i % 2 === 0 ? [did(`user_${i}`, "negatively_related", "2020-01-03T14:00:00Z")] : []),
		]),
	];

	it("test_basic_funnel_correlation_with_events", async () => {
		const got = await correlation(BASIC, { funnel: FUNNEL, correlate: "events" });
		expectRows(
			got.correlations,
			[ok("positively_related", 5, 0, "success"), ok("negatively_related", 0, 5, "failure")],
			[11, 1 / 11],
		);
		const listed = async (event: string, converted: boolean) =>
			(await actors(BASIC, { funnel: FUNNEL }, { correlation: { event }, converted })).length;
		expect(await listed("positively_related", true)).toBe(5);
		expect(await listed("positively_related", false)).toBe(0);
		expect(await listed("negatively_related", false)).toBe(5);
		expect(await listed("negatively_related", true)).toBe(0);

		// Now exclude positively_related.
		const excluded = await correlation(BASIC, {
			funnel: FUNNEL,
			correlate: "events",
			exclude: ["positively_related"],
		});
		expectRows(excluded.correlations, [ok("negatively_related", 0, 5, "failure")], [1 / 11]);
		// Getting specific people isn't affected by exclude_events.
		const without = { funnel: FUNNEL, exclude: ["positively_related"] };
		const listedWithout = async (event: string, converted: boolean) =>
			(await actors(BASIC, without, { correlation: { event }, converted })).length;
		expect(await listedWithout("positively_related", true)).toBe(5);
		expect(await listedWithout("positively_related", false)).toBe(0);
		expect(await listedWithout("negatively_related", false)).toBe(5);
		expect(await listedWithout("negatively_related", true)).toBe(0);
	});

	it("test_action_events_are_excluded_from_correlations", async () => {
		const events: Made[] = [];
		for (const i of range(0, 3)) {
			const person = `user_${i}`;
			events.push(
				did(person, "user signed up", "2020-01-02T14:00:00Z", { properties: { key: "val" } }),
				// Same event, but missing property, so not part of the action.
				did(person, "user signed up", "2020-01-02T14:10:00Z"),
			);
			if (i % 2 === 0) events.push(did(person, "positively_related", "2020-01-03T14:00:00Z"));
			events.push(did(person, "paid", "2020-01-04T14:00:00Z", { properties: { key: "val" } }));
		}
		// One failure needed.
		events.push(
			did("failure", "user signed up", "2020-01-02T14:00:00Z", { properties: { key: "val" } }),
		);
		const valued = [{ type: "event", key: "key", operator: "exact", value: ["val"] }];
		const setup = async (flags: MemoryFlagStore) => {
			await flags.createAction(
				{ name: "user signed up", steps: [{ event: "user signed up", properties: valued }] },
				"admin",
				Date.parse(NOW),
			);
			await flags.createAction(
				{ name: "paid", steps: [{ event: "paid", properties: valued }] },
				"admin",
				Date.parse(NOW),
			);
		};
		const got = await correlation(
			events,
			{ funnel: { ...FUNNEL, steps: [{ action: 1 }, { action: 2 }] }, correlate: "events" },
			{ setup },
		);
		// Missing user signed up and paid from the result set, as expected.
		expectRows(got.correlations, [ok("positively_related", 2, 0, "success")], [3]);
	});

	describe("test_funnel_correlation_with_events_and_groups", () => {
		const events: Made[] = [];
		for (const i of range(10, 20)) {
			const org = { organization: `org:${i}` };
			events.push(did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z", { groups: org }));
			if (i % 2 === 0) {
				events.push(
					did(`user_${i}`, "positively_related", "2020-01-03T14:00:00Z", { groups: org }),
					// This event shouldn't show up when dealing with groups.
					did(`user_${i}`, "positively_related_without_group", "2020-01-03T14:00:00Z"),
				);
			}
			events.push(did(`user_${i}`, "paid", "2020-01-04T14:00:00Z", { groups: org }));
		}
		// One fail group, and one success group with the same filter property; their
		// negatively_related events are user_19's, as PostHog's loop leaves `i`.
		const five = { organization: "org:5" };
		const seven = { organization: "org:7" };
		events.push(
			did("user_fail", "user signed up", "2020-01-02T14:00:00Z", { groups: five }),
			did("user_19", "negatively_related", "2020-01-03T14:00:00Z", { groups: five }),
			did("user_succ", "user signed up", "2020-01-02T14:00:00Z", { groups: seven }),
			did("user_19", "negatively_related", "2020-01-03T14:00:00Z", { groups: seven }),
			did("user_succ", "paid", "2020-01-04T14:00:00Z", { groups: seven }),
		);
		const groups: MadeGroup[] = [
			{ type: "organization", key: "org:5", properties: { industry: "finance" }, at: "2020-01-01" },
			{ type: "organization", key: "org:7", properties: { industry: "finance" }, at: "2020-01-01" },
			...range(10, 20).map((i) => ({ type: "organization", key: `org:${i}`, at: "2020-01-01" })),
		];
		const funnel = { ...FUNNEL, aggregation_group_type_index: 0 };

		it("of the groups, and their actors", async () => {
			const got = await correlation(events, { funnel, correlate: "events" }, { groups });
			expectRows(
				got.correlations,
				[ok("positively_related", 5, 0, "success"), ok("negatively_related", 1, 1, "failure")],
				[12 / 7, 1 / 11],
			);
			const listed = async (event: string, converted: boolean) =>
				(await actors(events, { funnel }, { correlation: { event }, converted }, { groups }))
					.length;
			expect(await listed("positively_related", true)).toBe(5);
			expect(await listed("positively_related", false)).toBe(0);
			expect(await listed("negatively_related", true)).toBe(1);
			expect(await listed("negatively_related", false)).toBe(1);
		});

		it("with every group in positive excluded by a filter: success and failure totals remove them too", async () => {
			const filtered = {
				...funnel,
				filters: [
					{
						type: "group",
						group_type_index: 0,
						key: "industry",
						operator: "exact",
						value: "finance",
					},
				],
			};
			const got = await correlation(events, { funnel: filtered, correlate: "events" }, { groups });
			expectRows(got.correlations, [ok("negatively_related", 1, 1, "failure")], [1]);
			const listed = async (converted: boolean) =>
				(
					await actors(
						events,
						{ funnel },
						{ correlation: { event: "negatively_related" }, converted },
						{ groups },
					)
				).length;
			expect(await listed(true)).toBe(1);
			expect(await listed(false)).toBe(1);
		});
	});

	/** test_basic_funnel_correlation_with_properties' people and events. */
	const BROWSERS = {
		persons: [
			...range(0, 10).map((i) => ({ key: `user_${i}`, properties: { $browser: "Positive" } })),
			...range(10, 20).map((i) => ({ key: `user_${i}`, properties: { $browser: "Negative" } })),
			// One Positive with failure, one Negative with success.
			{ key: "user_fail", properties: { $browser: "Positive" } },
			{ key: "user_succ", properties: { $browser: "Negative" } },
		],
		events: [
			...range(0, 10).flatMap((i) => [
				did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"),
				did(`user_${i}`, "paid", "2020-01-04T14:00:00Z"),
			]),
			...range(10, 20).flatMap((i) => [
				did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"),
				...(i % 2 === 0 ? [did(`user_${i}`, "negatively_related", "2020-01-03T14:00:00Z")] : []),
			]),
			did("user_fail", "user signed up", "2020-01-02T14:00:00Z"),
			did("user_succ", "user signed up", "2020-01-02T14:00:00Z"),
			did("user_succ", "paid", "2020-01-04T14:00:00Z"),
		],
	};
	// Success Total = 11, Failure Total = 11; the value's 10 and 1, the other's 1 and 10.
	const PRIOR = 1;
	const RATIOS = [
		((10 + PRIOR) / (1 + PRIOR)) * ((11 - 1 + PRIOR) / (11 - 10 + PRIOR)),
		((1 + PRIOR) / (10 + PRIOR)) * ((11 - 10 + PRIOR) / (11 - 1 + PRIOR)),
	];

	it("test_basic_funnel_correlation_with_properties", async () => {
		const { persons, events } = BROWSERS;
		const got = await correlation(
			events,
			{ funnel: FUNNEL, correlate: "properties", properties: ["$browser"] },
			{ persons },
		);
		expectRows(
			got.correlations,
			[ok("$browser::Positive", 10, 1, "success"), ok("$browser::Negative", 1, 10, "failure")],
			RATIOS,
		);
		const listed = async (value: string, converted: boolean) =>
			(
				await actors(
					events,
					{ funnel: FUNNEL, correlate: "properties", properties: ["$browser"] },
					{ correlation: { property: "$browser", value }, converted },
					{ persons },
				)
			).length;
		expect(await listed("Positive", true)).toBe(10);
		expect(await listed("Positive", false)).toBe(1);
		expect(await listed("Negative", true)).toBe(1);
		expect(await listed("Negative", false)).toBe(10);
	});

	/** test_funnel_correlation_with_properties_and_groups' groups and events. */
	function industries() {
		const events: Made[] = [];
		const groups: MadeGroup[] = [];
		const persons: MadePerson[] = [];
		const org = (key: string, industry: string) =>
			groups.push({ type: "organization", key, properties: { industry }, at: "2020-01-01" });
		for (const i of range(0, 10)) {
			org(`org:${i}`, "positive");
			persons.push({ key: `user_${i}`, properties: { $browser: "Positive" } });
			const groupsOf = { groups: { organization: `org:${i}` } };
			events.push(
				did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z", groupsOf),
				did(`user_${i}`, "paid", "2020-01-04T14:00:00Z", groupsOf),
			);
		}
		for (const i of range(10, 20)) {
			org(`org:${i}`, "negative");
			persons.push({ key: `user_${i}`, properties: { $browser: "Negative" } });
			const groupsOf = { groups: { organization: `org:${i}` } };
			events.push(did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z", groupsOf));
			if (i % 2 === 0)
				events.push(did(`user_${i}`, "negatively_related", "2020-01-03T14:00:00Z", groupsOf));
		}
		// One Positive with failure, one Negative with success.
		org("org:fail", "positive");
		persons.push({ key: "user_fail", properties: { $browser: "Positive" } });
		events.push(
			did("user_fail", "user signed up", "2020-01-02T14:00:00Z", {
				groups: { organization: "org:fail" },
			}),
		);
		org("org:succ", "negative");
		persons.push({ key: "user_succ", properties: { $browser: "Negative" } });
		const succ = { groups: { organization: "org:succ" } };
		events.push(
			did("user_succ", "user signed up", "2020-01-02T14:00:00Z", succ),
			did("user_succ", "paid", "2020-01-04T14:00:00Z", succ),
		);
		return { events, groups, persons };
	}

	/** The group case, and with `$all`, under the funnel's own reading of person properties. */
	async function groupProperties(personProperties?: "at_event" | "current") {
		const { events, groups, persons } = industries();
		const funnel = {
			...FUNNEL,
			aggregation_group_type_index: 0,
			...(personProperties ? { person_properties: personProperties } : {}),
		};
		const options = { groups, persons };
		const got = await correlation(
			events,
			{ funnel, correlate: "properties", properties: ["industry"] },
			options,
		);
		const rows = [
			ok("industry::positive", 10, 1, "success"),
			ok("industry::negative", 1, 10, "failure"),
		];
		expectRows(got.correlations, rows, RATIOS);
		const listed = async (value: string, converted: boolean) =>
			(
				await actors(
					events,
					{ funnel, correlate: "properties", properties: ["industry"] },
					{ correlation: { property: "industry", value }, converted },
					options,
				)
			).length;
		expect(await listed("positive", true)).toBe(10);
		expect(await listed("positive", false)).toBe(1);
		expect(await listed("negative", true)).toBe(1);
		expect(await listed("negative", false)).toBe(10);
		// With `$all`: the same.
		const all = await correlation(
			events,
			{ funnel, correlate: "properties", properties: "all" },
			options,
		);
		expectRows(all.correlations, rows, RATIOS);
	}

	it("test_funnel_correlation_with_properties_and_groups", async () => {
		await groupProperties();
	});

	it("test_funnel_correlation_with_properties_and_groups_person_on_events: either reading of people", async () => {
		await groupProperties("at_event");
		await groupProperties("current");
	});

	it("test_no_divide_by_zero_errors", async () => {
		const persons: MadePerson[] = [];
		const events: Made[] = [];
		for (const i of range(0, 2)) {
			persons.push({ key: `user_${i}`, properties: { $browser: "Positive" } });
			events.push(
				did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"),
				// Failure count for this event is 0.
				did(`user_${i}`, "positive", "2020-01-03T14:00:00Z"),
				did(`user_${i}`, "paid", "2020-01-04T14:00:00Z"),
			);
		}
		for (const i of range(2, 4)) {
			persons.push({ key: `user_${i}`, properties: { $browser: "Negative" } });
			events.push(did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"));
			// Success count for this event is 0.
			if (i % 2 === 0) events.push(did(`user_${i}`, "negatively_related", "2020-01-03T14:00:00Z"));
		}
		const got = await correlation(events, { funnel: FUNNEL }, { persons });
		expect(got.skewed).toBe(false);
		expectRows(
			got.correlations,
			[ok("positive", 2, 0, "success"), ok("negatively_related", 0, 1, "failure")],
			[9, 1 / 3],
		);
	});

	it("test_correlation_with_properties_raises_validation_error", async () => {
		const events = [
			did("user_1", "user signed up", "2020-01-02T14:00:00Z"),
			did("user_1", "rick", "2020-01-03T14:00:00Z"),
			did("user_1", "paid", "2020-01-04T14:00:00Z"),
		];
		const persons = [{ key: "user_1", properties: { $browser: "Positive" } }];
		// funnelCorrelationNames=["$browser"] -- missing.
		expect(
			await refused(events, { funnel: FUNNEL, correlate: "properties" }, { persons }),
		).toMatchObject({
			code: "missing_field",
			attr: "properties",
		});
		// funnelCorrelationEventNames=["rick"] -- missing.
		expect(
			await refused(events, { funnel: FUNNEL, correlate: "event_properties" }, { persons }),
		).toMatchObject({ code: "missing_field", attr: "events" });
	});

	it("test_correlation_with_multiple_properties, skipped there as flaky in CI: `$nice::` a null value here", async () => {
		const persons: MadePerson[] = [
			// 5 successful people with both properties.
			...range(0, 5).map((i) => ({
				key: `user_${i}`,
				properties: { $browser: "Positive", $nice: "very" },
			})),
			// 10 successful people with some different properties.
			...range(5, 15).map((i) => ({
				key: `user_${i}`,
				properties: { $browser: "Positive", $nice: "not" },
			})),
			// 5 unsuccessful people with some common properties.
			...range(15, 20).map((i) => ({
				key: `user_${i}`,
				properties: { $browser: "Negative", $nice: "smh" },
			})),
			// One Positive with failure, one Negative with success, no $nice property.
			{ key: "user_fail", properties: { $browser: "Positive" } },
			{ key: "user_succ", properties: { $browser: "Negative" } },
		];
		const events: Made[] = [
			...range(0, 15).flatMap((i) => [
				did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"),
				did(`user_${i}`, "paid", "2020-01-04T14:00:00Z"),
			]),
			...range(15, 20).map((i) => did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z")),
			did("user_fail", "user signed up", "2020-01-02T14:00:00Z"),
			did("user_succ", "user signed up", "2020-01-02T14:00:00Z"),
			did("user_succ", "paid", "2020-01-04T14:00:00Z"),
		];
		const options = { persons };
		const got = await correlation(
			events,
			{ funnel: FUNNEL, correlate: "properties", properties: ["$browser", "$nice"] },
			options,
		);
		// Success Total = 5 + 10 + 1 = 16, Failure Total = 5 + 1 = 6; add 1 for priors.
		const ratios = [
			(16 / 2) * ((7 - 1) / (17 - 15)),
			(11 / 1) * ((7 - 0) / (17 - 10)),
			(6 / 1) * ((7 - 0) / (17 - 5)),
			(1 / 6) * ((7 - 5) / (17 - 0)),
			(2 / 6) * ((7 - 5) / (17 - 1)),
			(2 / 2) * ((7 - 1) / (17 - 1)),
		];
		const rows = [
			ok("$browser::Positive", 15, 1, "success"),
			ok("$nice::not", 10, 0, "success"),
			ok("$nice::very", 5, 0, "success"),
			ok("$nice::smh", 0, 5, "failure"),
			ok("$browser::Negative", 1, 5, "failure"),
			ok("$nice::", 1, 1, "failure"),
		];
		expectRows(got.correlations, rows, ratios);
		// PostHog's empty text is a null value here.
		expect(got.correlations[5]).toMatchObject({ property: "$nice", value: null });

		// With `$all`, a property a profile does not have is not one of its values.
		const all = await correlation(
			events,
			{ funnel: FUNNEL, correlate: "properties", properties: "all" },
			options,
		);
		expectRows(all.correlations, rows.slice(0, -1), ratios.slice(0, -1));
		// `$all`, but without `$browser`.
		const nice = await correlation(
			events,
			{ funnel: FUNNEL, correlate: "properties", properties: "all", exclude: ["$browser"] },
			options,
		);
		expectRows(nice.correlations, rows.slice(1, 4), ratios.slice(1, 4));

		const named = { funnel: FUNNEL, correlate: "properties", properties: ["$browser", "$nice"] };
		const listed = async (value: string | null, converted: boolean) =>
			(
				await actors(
					events,
					named,
					{ correlation: { property: "$nice", value }, converted },
					options,
				)
			).length;
		expect(await listed("not", true)).toBe(10);
		expect(await listed("very", true)).toBe(5);
		// PostHog's own, commented out: those without it, here by its null value.
		expect(await listed(null, false)).toBe(1);
	});

	it("test_discarding_insignificant_events, at PostHog's thresholds: all four are significant", async () => {
		const events: Made[] = [];
		for (const i of range(0, 10)) {
			events.push(did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"));
			if (i % 2 === 0) events.push(did(`user_${i}`, "positively_related", "2020-01-03T14:00:00Z"));
			if (i % 10 === 0)
				events.push(did(`user_${i}`, "low_sig_positively_related", "2020-01-03T14:20:00Z"));
			events.push(did(`user_${i}`, "paid", "2020-01-04T14:00:00Z"));
		}
		for (const i of range(10, 20)) {
			events.push(did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"));
			if (i % 2 === 0) events.push(did(`user_${i}`, "negatively_related", "2020-01-03T14:00:00Z"));
			if (i % 5 === 0)
				events.push(did(`user_${i}`, "low_sig_negatively_related", "2020-01-03T14:00:00Z"));
		}
		// PostHog moves its thresholds to 0.11 and 25 and finds two: the query's
		// own unit case (`correlation.test.ts`). At 25 and 0.02 of 20, all four.
		const got = await correlation(events, { funnel: FUNNEL });
		expect(got.correlations).toHaveLength(4);
	});

	it("test_events_within_conversion_window_for_correlation", async () => {
		const events = [
			did("user_successful", "user signed up", "2020-01-02T14:00:00Z"),
			did("user_successful", "positively_related", "2020-01-02T14:02:00Z"),
			did("user_successful", "paid", "2020-01-02T14:06:00Z"),
			did("user_dropoff", "user signed up", "2020-01-02T14:00:00Z"),
			// Outside the conversion window.
			did("user_dropoff", "NOT_negatively_related", "2020-01-02T14:15:00Z"),
		];
		const got = await correlation(events, {
			funnel: { ...FUNNEL, conversion_window: { value: 10, unit: "minute" } },
		});
		expectRows(got.correlations, [ok("positively_related", 1, 0, "success")], [4]);
	});

	/** test_funnel_correlation_with_event_properties' events, of groups where `organization`. */
	function sources(organization?: string): Made[] {
		const events: Made[] = [];
		const of = (i: number) => (organization ? { [organization]: `org:${i}` } : undefined);
		const at = (i: number, event: string, time: string, properties?: Json) => {
			const groups = of(i);
			return did(`user_${i}`, event, time, {
				...(properties ? { properties } : {}),
				...(groups ? { groups } : {}),
			});
		};
		for (const i of range(0, 10)) {
			events.push(at(i, "user signed up", "2020-01-02T14:00:00Z"));
			if (i % 2 === 0) {
				// Source: email occurs only twice, so would be discarded from the result set.
				events.push(
					at(i, "positively_related", "2020-01-03T14:00:00Z", {
						signup_source: i % 4 === 0 ? "facebook" : "email",
						blah: "value_bleh",
					}),
				);
			}
			events.push(at(i, "paid", "2020-01-04T14:00:00Z"));
		}
		for (const i of range(10, 20)) {
			events.push(at(i, "user signed up", "2020-01-02T14:00:00Z"));
			if (i % 2 === 0) {
				// Source: shazam occurs only twice, so would be discarded from the result set.
				events.push(
					at(i, "negatively_related", "2020-01-03T14:00:00Z", {
						signup_source: i % 6 === 0 ? "shazam" : "email",
					}),
				);
			}
		}
		return events;
	}
	const EVENT_PROPERTY_ROWS = [
		ok("positively_related::blah::value_bleh", 5, 0, "success"),
		ok("positively_related::signup_source::facebook", 3, 0, "success"),
		ok("negatively_related::signup_source::email", 0, 3, "failure"),
	];
	const BOTH = ["positively_related", "negatively_related"];

	it("test_funnel_correlation_with_event_properties", async () => {
		const events = sources();
		const got = await correlation(events, {
			funnel: FUNNEL,
			correlate: "event_properties",
			events: BOTH,
		});
		expectRows(got.correlations, EVENT_PROPERTY_ROWS, [11, 5.5, 2 / 11]);
		const listed = async (event: string, property: string, value: string, converted = true) =>
			(
				await actors(
					events,
					{ funnel: FUNNEL, correlate: "event_properties", events: [event] },
					{ correlation: { event, property, value }, converted },
				)
			).length;
		expect(await listed("positively_related", "blah", "value_bleh")).toBe(5);
		expect(await listed("positively_related", "signup_source", "facebook")).toBe(3);
		expect(await listed("positively_related", "signup_source", "facebook", false)).toBe(0);
		expect(await listed("negatively_related", "signup_source", "email", false)).toBe(3);
	});

	it("test_funnel_correlation_with_event_properties_and_groups", async () => {
		// The same, with the events attached to groups of the type at index 1.
		const events = sources("organization");
		const groups = range(0, 20).map((i) => ({
			type: "organization",
			key: `org:${i}`,
			properties: { industry: "positive" },
			at: "2020-01-01",
		}));
		const got = await correlation(
			events,
			{
				funnel: { ...FUNNEL, aggregation_group_type_index: 1 },
				correlate: "event_properties",
				events: BOTH,
			},
			{ groups, types: ["company", "organization"] },
		);
		expectRows(got.correlations, EVENT_PROPERTY_ROWS, [11, 5.5, 2 / 11]);
	});

	it("test_funnel_correlation_with_event_properties_exclusions", async () => {
		// Need more than 2 events to get a correlation.
		const events: Made[] = [
			...range(0, 3).flatMap((i) => [
				did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"),
				did(`user_${i}`, "positively_related", "2020-01-03T14:00:00Z", {
					properties: { signup_source: "facebook", blah: "value_bleh" },
				}),
				did(`user_${i}`, "paid", "2020-01-04T14:00:00Z"),
			]),
			// At least one person that fails, to ensure we get results.
			did("user_fail", "user signed up", "2020-01-02T14:00:00Z"),
		];
		const question = {
			funnel: FUNNEL,
			correlate: "event_properties",
			events: ["positively_related"],
			exclude: ["signup_source"],
		};
		const got = await correlation(events, question);
		// Missing signup_source, as expected.
		expect(got.correlations).toEqual([
			{
				type: "success",
				event: "positively_related",
				property: "blah",
				value: "value_bleh",
				converted: 3,
				dropped: 0,
				odds_ratio: 8,
			},
		]);
		const listed = async (property: string, value: string) =>
			(
				await actors(events, question, {
					correlation: { event: "positively_related", property, value },
					converted: true,
				})
			).length;
		expect(await listed("blah", "value_bleh")).toBe(3);
		// If you search for persons with a specific property, even if excluded earlier, you should get them.
		expect(await listed("signup_source", "facebook")).toBe(3);
	});

	const MOVIE = 'a:href="/movie"nth-child="0"nth-of-type="1"';
	const PAY = 'button:nth-child="0"nth-of-type="1"text="Pay $10"';

	it("test_funnel_correlation_with_event_properties_autocapture: $autocapture results only return elements chain", async () => {
		const events: Made[] = [];
		for (const i of range(0, 6)) {
			events.push(
				did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"),
				did(`user_${i}`, "$autocapture", "2020-01-03T14:00:00Z", {
					elements_chain: MOVIE,
					properties: { signup_source: "email", $event_type: "click" },
				}),
			);
			// Two different types of autocapture elements, with different counts.
			if (i % 2 === 0) {
				events.push(
					did(`user_${i}`, "$autocapture", "2020-01-03T14:00:00Z", {
						elements_chain: PAY,
						properties: { signup_source: "facebook", $event_type: "submit" },
					}),
				);
			}
			events.push(did(`user_${i}`, "paid", "2020-01-04T14:00:00Z"));
		}
		// At least one person that fails, to ensure we get results.
		events.push(did("user_fail", "user signed up", "2020-01-02T14:00:00Z"));
		const got = await correlation(events, {
			funnel: FUNNEL,
			correlate: "event_properties",
			events: ["$autocapture"],
		});
		expectRows(
			got.correlations,
			[
				ok(`$autocapture::elements_chain::click__~~__${MOVIE}`, 6, 0, "success"),
				ok(`$autocapture::elements_chain::submit__~~__${PAY}`, 3, 0, "success"),
			],
			[14, 2],
		);
		expect(got.correlations[0]).toEqual({
			type: "success",
			event: "$autocapture",
			event_type: "click",
			elements_chain: MOVIE,
			converted: 6,
			dropped: 0,
			odds_ratio: 14,
		});
		// Its people, by the row: PostHog's own are commented out.
		const listed = await actors(
			events,
			{ funnel: FUNNEL, correlate: "event_properties", events: ["$autocapture"] },
			{ correlation: { event: "$autocapture", event_type: "submit", elements_chain: PAY } },
		);
		expect(listed).toEqual(["user_0", "user_2", "user_4"]);
	});

	it("test_funnel_correlation_with_event_properties_autocapture_no_rows_for_actors_without_events", async () => {
		const events: Made[] = [
			...range(0, 6).flatMap((i) => [
				did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"),
				did(`user_${i}`, "$autocapture", "2020-01-03T14:00:00Z", {
					elements_chain: MOVIE,
					properties: { $event_type: "click" },
				}),
				did(`user_${i}`, "paid", "2020-01-04T14:00:00Z"),
			]),
			// Enough non-converting users without any $autocapture events to pass the significance filters.
			...range(0, 3).map((i) => did(`user_fail_${i}`, "user signed up", "2020-01-02T14:00:00Z")),
		];
		const got = await correlation(events, {
			funnel: FUNNEL,
			correlate: "event_properties",
			events: ["$autocapture"],
		});
		expectRows(
			got.correlations,
			[ok(`$autocapture::elements_chain::click__~~__${MOVIE}`, 6, 0, "success")],
			[28],
		);
	});

	it("test_days_of_week_does_not_filter_correlation_events", async () => {
		// 2020-01-10 is a Friday, 2020-01-11 a Saturday, 2020-01-13 a Monday.
		const events: Made[] = [
			...range(0, 5).flatMap((i) => [
				did(`converter_${i}`, "user signed up", "2020-01-10T14:00:00Z"),
				did(`converter_${i}`, "weekend_thing", "2020-01-11T14:00:00Z"),
				did(`converter_${i}`, "paid", "2020-01-13T14:00:00Z"),
			]),
			...range(0, 5).map((i) => did(`dropper_${i}`, "user signed up", "2020-01-10T14:00:00Z")),
		];
		const got = await correlation(events, {
			funnel: {
				...FUNNEL,
				window: { from: "2020-01-06", to: "2020-01-20" },
				days_of_week: [1, 2, 3, 4, 5],
			},
		});
		const weekend = got.correlations.find((row) => row.event === "weekend_thing");
		expect(weekend?.converted).toBe(5);
	});

	/** test_funnel_correlation_with_events_and_hogql_aggregation's sessions. */
	const SESSIONS: Made[] = [
		...range(0, 5).flatMap((i) => {
			const properties = { session_id: `session_${i}` };
			return [
				did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z", { properties }),
				did(`user_${i}`, "positively_related", "2020-01-03T14:00:00Z", { properties }),
				did(`user_${i}`, "paid", "2020-01-04T14:00:00Z", { properties }),
			];
		}),
		// Non-converting sessions, so the totals are not all converted.
		...range(5, 10).map((i) =>
			did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z", {
				properties: { session_id: `session_${i}` },
			}),
		),
	];

	it("test_funnel_correlation_with_events_and_hogql_aggregation", async () => {
		const funnel = { ...FUNNEL, aggregation_sql: "properties.session_id" };
		const got = await correlation(SESSIONS, { funnel });
		const row = got.correlations.find((one) => one.event === "positively_related");
		expect(row).toMatchObject({ converted: 5, type: "success" });
		// The sessions behind it, each with its person.
		const answer = await ask(SESSIONS, {
			kind: "actors",
			question: { kind: "funnel_correlation", funnel },
			correlation: { event: "positively_related" },
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const listed = (answer.body.results as { actors: Json[] }).actors;
		expect(listed.map((one) => one.session_id).sort()).toEqual(
			range(0, 5).map((i) => `session_${i}`),
		);
	});

	it("test_funnel_correlation_hogql_aggregation_rejects_injection: a single bounded expression, or the parser refuses", async () => {
		const body = await refused(SESSIONS, {
			funnel: { ...FUNNEL, aggregation_sql: "properties.session_id JOIN persons ON 1=1" },
		});
		expect(body.attr).toBe("funnel.aggregation_sql");
	});

	it("test_funnel_correlation_with_properties_and_hogql_aggregation: refused here, as an expression's values have no profile", async () => {
		const body = await refused(SESSIONS, {
			funnel: { ...FUNNEL, aggregation_sql: "properties.session_id" },
			correlate: "properties",
			properties: ["$browser"],
		});
		expect(body.attr).toBe("correlate");
	});

	it.each([
		["properties", { correlate: "properties", properties: ["$browser"] }],
		["event_with_properties", { correlate: "event_properties", events: ["rick"] }],
	] as const)("test_correlation_on_empty_funnel_returns_empty: %s", async (_name, asked) => {
		const got = await correlation([], { funnel: FUNNEL, ...asked });
		expect(got).toEqual({ converted: 0, dropped: 0, skewed: true, correlations: [] });
	});

	it("refuses what is not a correlation's, naming the field", async () => {
		const events = BASIC;
		expect(
			await refused(events, { funnel: FUNNEL, correlate: "events", properties: ["a"] }),
		).toMatchObject({ attr: "properties" });
		expect(
			await refused(events, {
				funnel: FUNNEL,
				correlate: "properties",
				events: ["a"],
				properties: "all",
			}),
		).toMatchObject({ attr: "events" });
		expect(await refused(events, { funnel: { ...FUNNEL, dry_run: true } })).toMatchObject({
			attr: "funnel.dry_run",
		});
		expect(await refused(events, { funnel: { ...FUNNEL, max_bytes: 10 } })).toMatchObject({
			attr: "funnel.max_bytes",
		});
		// The funnel's own errors, under `funnel`.
		expect(
			await refused(events, {
				funnel: { ...FUNNEL, steps: [{ event: "a", optional: true }, { event: "b" }] },
			}),
		).toMatchObject({ attr: "funnel.steps[0].optional" });
	});

	it("sets aside the funnel's view, breakdowns and comparison: everyone who entered, once", async () => {
		const plain = await correlation(BASIC, { funnel: FUNNEL });
		const aside = await correlation(BASIC, {
			funnel: {
				...FUNNEL,
				view: "trends",
				from_step: 1,
				to_step: 2,
				interval: "week",
				breakdowns: [{ type: "event", property: "$browser" }],
				breakdown_attribution: "step",
				breakdown_attribution_step: 2,
				compare: true,
			},
		});
		expect(aside).toEqual(plain);
		expect(plain).toMatchObject({ converted: 10, dropped: 10, skewed: false });
	});

	it("prices a dry run from the manifests, the funnel's read and its own, and refuses one over its budget", async () => {
		// Every table one file, as API.md §3.9's tests have it.
		const files = {
			snapshot_id: "1",
			files: [
				{
					content: 0,
					file_size: 50_000_000 + 47 * 6 * 50,
					record_count: 1_000_000,
					ingest: {
						min: Date.parse("2019-12-01T00:00:00Z"),
						max: Date.parse("2020-02-01T00:00:00Z"),
					},
					columns: {
						event: 1_000_000,
						timestamp: 2_000_000,
						__ingest_ts: 1_000_000,
						person_key: 8_000_000,
						properties: 30_000_000,
						event_id: 4_000_000,
					},
				},
			],
		};
		const tableFiles = async () => files;
		const dry = await ask(
			BASIC,
			{ kind: "funnel_correlation", funnel: FUNNEL, dry_run: true },
			{ tableFiles },
		);
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		expect(dry.body.results).toBeNull();
		const meta = dry.body.meta as { estimate: { bytes: number }; sql: string };
		const funnel = await ask(BASIC, { ...FUNNEL, dry_run: true }, { tableFiles });
		const alone = (funnel.body.meta as { estimate: { bytes: number } }).estimate.bytes;
		// The funnel's events and overrides, then the window's events and the overrides again.
		expect(meta.estimate.bytes).toBeGreaterThan(alone);
		expect(meta.sql).toContain("actors AS (");
		const over = await ask(
			BASIC,
			{ kind: "funnel_correlation", funnel: FUNNEL, max_bytes: 1000 },
			{ tableFiles },
		);
		expect(over.status).toBe(422);
		expect(over.body).toMatchObject({ code: "over_budget", attr: "max_bytes" });
		const raised = await ask(
			BASIC,
			{ kind: "funnel_correlation", funnel: FUNNEL, max_bytes: 6000 },
			{ tableFiles, maxBytes: 5000 },
		);
		expect(raised.body).toMatchObject({ code: "invalid_value", attr: "max_bytes" });
	});
});

// ---------------------------------------------------------------------------
// test_funnel_correlation.py: TestFunnelCorrelationSQLInjection, and names as given.

describe.skipIf(!hasDuckDb())(
	"funnel correlation's names, as PostHog's injection tests send them",
	() => {
		const PAGES = {
			kind: "funnel",
			window: { from: "2020-01-01", to: "2020-01-14" },
			steps: [{ event: "$pageview" }, { event: "$pageleave" }],
		};
		const EVENTS = [
			did("person1", "$pageview", "2020-01-02T10:00:00Z"),
			did("person1", "$pageleave", "2020-01-02T10:05:00Z"),
		];
		const PERSONS = [{ key: "person1", properties: { email: "test@example.com" } }];

		it.each([
			"x') as a, version() as b --",
			"'; DROP TABLE events; --",
			"x\\' OR 1=1 --",
			'x" OR 1=1 --',
			"x' || (SELECT 1) || '",
		])("test_sql_injection_quote_breakout_in_correlation_names: %s", async (payload) => {
			await correlation(
				EVENTS,
				{ funnel: PAGES, correlate: "properties", properties: [payload] },
				{ persons: PERSONS },
			);
		});

		it.each(["'; DROP TABLE events; --", "x' OR '1'='1"])(
			"test_sql_injection_in_exclude_event_names: %s",
			async (payload) => {
				await correlation(EVENTS, { funnel: PAGES, exclude: [payload] }, { persons: PERSONS });
			},
		);

		const SPECIAL = [
			"property with spaces",
			"property'with'quotes",
			'property"with"doublequotes',
			"property\\with\\backslashes",
			"property\nwith\nnewlines",
			"property\twith\ttabs",
			"$special$chars$",
			"unicode_émoji_🎉",
		];

		it.each(SPECIAL)("test_special_characters_in_property_names_are_handled: %j", async (name) => {
			await correlation(
				EVENTS,
				{ funnel: PAGES, correlate: "properties", properties: [name] },
				{ persons: PERSONS },
			);
		});

		it("answers each name as it was given: events, their properties, and people's", async () => {
			// Three converting and three not, each name held by all of one side:
			// more than two, as PostHog keeps an event property's.
			const people = ["a", "b", "c", "d", "e", "f"];
			const named = (i: number) => SPECIAL[i % SPECIAL.length] as string;
			const persons = people.map((key, i) => ({
				key,
				properties: Object.fromEntries(SPECIAL.map((name) => [name, i < 3 ? `${name} yes` : "no"])),
			}));
			const events = people.flatMap((person, i) => [
				did(person, "$pageview", "2020-01-02T10:00:00Z"),
				...SPECIAL.map((name, j) =>
					did(person, name, `2020-01-02T10:0${1 + (j % 3)}:00Z`, {
						properties: { [named(j + 1)]: i < 3 ? 'it\'s "so"' : "\\no\\" },
					}),
				),
				...(i < 3 ? [did(person, "$pageleave", "2020-01-02T10:05:00Z")] : []),
			]);
			const names = (rows: Row[], field: "event" | "property") =>
				[...new Set(rows.map((row) => row[field]))].sort();
			const byEvent = await correlation(events, { funnel: PAGES }, { persons });
			expect(names(byEvent.correlations, "event")).toEqual([...SPECIAL].sort());
			const byProfile = await correlation(
				events,
				{ funnel: PAGES, correlate: "properties", properties: SPECIAL },
				{ persons },
			);
			expect(names(byProfile.correlations, "property")).toEqual([...SPECIAL].sort());
			expect(byProfile.correlations.map((row) => row.value)).toEqual(
				expect.arrayContaining([`${SPECIAL[2]} yes`, "no"]),
			);
			const byValue = await correlation(
				events,
				{
					funnel: PAGES,
					correlate: "event_properties",
					events: SPECIAL,
					exclude: [SPECIAL[1] as string],
				},
				{ persons },
			);
			expect(byValue.correlations.some((row) => row.property === SPECIAL[1])).toBe(false);
			expect(byValue.correlations.map((row) => row.value)).toEqual(
				expect.arrayContaining(['it\'s "so"', "\\no\\"]),
			);
			// And who a row lists, by its names.
			const row = byValue.correlations[0] as Row;
			const listed = await actors(
				events,
				{ funnel: PAGES, correlate: "event_properties", events: [row.event as string] },
				{ correlation: { event: row.event, property: row.property, value: row.value } },
				{ persons },
			);
			expect(listed).toHaveLength(row.converted + row.dropped);
		});
	},
);

// ---------------------------------------------------------------------------
// test_funnel_correlation_actors.py: TestFunnelCorrelationActors.

describe.skipIf(!hasDuckDb())(
	"who a correlation's numbers count, as PostHog's actors tests have it",
	() => {
		it("test_basic_funnel_correlation_with_events", async () => {
			const events: Made[] = [];
			const success: string[] = [];
			const failure: string[] = [];
			for (const i of range(0, 10)) {
				events.push(did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"));
				if (i % 2 === 0) {
					events.push(did(`user_${i}`, "positively_related", "2020-01-03T14:00:00Z"));
					success.push(`user_${i}`);
				}
				events.push(did(`user_${i}`, "paid", "2020-01-04T14:00:00Z"));
			}
			for (const i of range(10, 20)) {
				events.push(did(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"));
				if (i % 2 === 0) {
					events.push(did(`user_${i}`, "negatively_related", "2020-01-03T14:00:00Z"));
					failure.push(`user_${i}`);
				}
			}
			// One positively_related as failure, one negatively_related as success.
			events.push(
				did("user_fail", "user signed up", "2020-01-02T14:00:00Z"),
				did("user_fail", "positively_related", "2020-01-03T14:00:00Z"),
				did("user_succ", "user signed up", "2020-01-02T14:00:00Z"),
				did("user_succ", "negatively_related", "2020-01-03T14:00:00Z"),
				did("user_succ", "paid", "2020-01-04T14:00:00Z"),
			);
			const listed = (event: string, converted?: boolean) =>
				actors(
					events,
					{ funnel: FUNNEL },
					{ correlation: { event }, ...(converted === undefined ? {} : { converted }) },
				);
			expect(await listed("positively_related", true)).toEqual([...success].sort());
			expect(await listed("negatively_related", false)).toEqual([...failure].sort());
			expect(await listed("positively_related", false)).toEqual(["user_fail"]);
			expect(await listed("negatively_related", true)).toEqual(["user_succ"]);
			expect(await listed("positively_related")).toEqual([...success, "user_fail"].sort());
			expect(await listed("negatively_related")).toEqual([...failure, "user_succ"].sort());
		});

		it("test_people_arent_returned_multiple_times", async () => {
			const events = [
				did("user_1", "user signed up", "2020-01-02T14:00:00Z"),
				did("user_1", "positively_related", "2020-01-03T14:00:00Z"),
				// A duplicate event.
				did("user_1", "positively_related", "2020-01-03T14:00:00Z"),
				did("user_1", "paid", "2020-01-04T14:00:00Z"),
			];
			expect(
				await actors(
					events,
					{ funnel: FUNNEL },
					{ correlation: { event: "positively_related" }, converted: true },
				),
			).toEqual(["user_1"]);
		});

		describe("the recordings' cases, their actors: API.md §5.15 lists no recordings", () => {
			const at = (minutes: number) =>
				new Date(Date.parse("2021-01-02T00:00:00Z") + minutes * 60_000).toISOString();
			const WEEK = { from: "2021-01-01", to: "2021-01-08" };
			const p1 = { key: "user_1", properties: { foo: "bar" } };

			it("test_funnel_correlation_on_event_with_recordings", async () => {
				NOW = "2021-01-02T00:00:00Z";
				const events = [
					did("user_1", "$pageview", at(0)),
					did("user_1", "insight loaded", at(2)),
					did("user_1", "insight analyzed", at(3)),
				];
				// Success filter.
				const success = {
					kind: "funnel",
					window: WEEK,
					steps: [{ event: "$pageview" }, { event: "insight analyzed" }],
				};
				expect(
					await actors(
						events,
						{ funnel: success },
						{ correlation: { event: "insight loaded" }, converted: true },
						{ persons: [p1] },
					),
				).toEqual(["user_1"]);
				// Drop off filter.
				const dropped = {
					...success,
					steps: [
						{ event: "$pageview" },
						{ event: "insight analyzed" },
						{ event: "insight updated" },
					],
				};
				expect(
					await actors(
						events,
						{ funnel: dropped },
						{ correlation: { event: "insight loaded" }, converted: false },
						{ persons: [p1] },
					),
				).toEqual(["user_1"]);
				NOW = "2020-02-01T00:00:00Z";
			});

			it("test_funnel_correlation_on_properties_with_recordings", async () => {
				NOW = "2021-01-02T00:00:00Z";
				const events = [
					did("user_1", "$pageview", at(0)),
					did("user_1", "insight analyzed", at(3)),
				];
				const funnel = {
					kind: "funnel",
					window: WEEK,
					steps: [{ event: "$pageview" }, { event: "insight analyzed" }],
				};
				expect(
					await actors(
						events,
						{ funnel, correlate: "properties", properties: ["foo"] },
						{ correlation: { property: "foo", value: "bar" }, converted: true },
						{ persons: [p1] },
					),
				).toEqual(["user_1"]);
				NOW = "2020-02-01T00:00:00Z";
			});

			it("test_strict_funnel_correlation_with_recordings, skipped there as flaky in CI", async () => {
				NOW = "2021-01-02T00:00:00Z";
				const events = [
					// The first completes the strict funnel; its second analyzed comes after.
					did("user_1", "$pageview", at(0)),
					did("user_1", "insight analyzed", at(3)),
					did("user_1", "insight analyzed", at(4)),
					// The second drops off a strict funnel, though it did the steps of an ordered one.
					did("user_2", "$pageview", at(0)),
					did("user_2", "insight loaded", at(3)),
					did("user_2", "insight analyzed", at(4)),
				];
				const persons = [p1, { key: "user_2", properties: { foo: "bar" } }];
				const funnel = {
					kind: "funnel",
					window: WEEK,
					steps: [{ event: "$pageview" }, { event: "insight analyzed" }],
					order: "strict",
				};
				const listed = (converted: boolean) =>
					actors(
						events,
						{ funnel, correlate: "properties", properties: ["foo"] },
						{ correlation: { property: "foo", value: "bar" }, converted },
						{ persons },
					);
				expect(await listed(true)).toEqual(["user_1"]);
				expect(await listed(false)).toEqual(["user_2"]);
				NOW = "2020-02-01T00:00:00Z";
			});
		});

		it("needs `group:read` for groups, and takes only a correlation's selectors", async () => {
			const scope = (body: Json) => questionScope(readQuestion(body));
			const of = (funnel: Json) => ({ kind: "funnel_correlation", funnel });
			expect(scope(of(FUNNEL))).toBe("query:read");
			expect(scope({ kind: "actors", question: of(FUNNEL) })).toBe("person:read");
			expect(
				scope({ kind: "actors", question: of({ ...FUNNEL, aggregation_group_type_index: 0 }) }),
			).toBe("group:read");
			const events = [did("user_1", "user signed up", "2020-01-02T14:00:00Z")];
			const asked = await ask(events, {
				kind: "actors",
				question: { kind: "funnel_correlation", funnel: FUNNEL },
				step: 1,
			});
			expect(asked.status).toBe(400);
			expect(asked.body).toMatchObject({ attr: "step" });
			const wrong = await ask(events, {
				kind: "actors",
				question: { kind: "funnel_correlation", funnel: FUNNEL, correlate: "events" },
				correlation: { event: "a", property: "b" },
			});
			expect(wrong.status).toBe(400);
			expect(wrong.body).toMatchObject({ attr: "correlation.property" });
			const missing = await ask(events, {
				kind: "actors",
				question: {
					kind: "funnel_correlation",
					funnel: FUNNEL,
					correlate: "properties",
					properties: "all",
				},
				correlation: { property: "b" },
			});
			expect(missing.status).toBe(400);
			expect(missing.body).toMatchObject({ attr: "correlation.value" });
		});
	},
);

// ---------------------------------------------------------------------------
// test_funnel_validation_rules.py: test_rejects_correlation_on_funnels_beyond_max_steps.

describe.skipIf(!hasDuckDb())("a correlation's funnel, held to a funnel's limits", () => {
	it("refuses more steps than a funnel takes: 20 here, where PostHog's are 32", async () => {
		const body = await refused([], {
			funnel: { ...FUNNEL, steps: range(0, 21).map((i) => ({ event: `step ${i}` })) },
		});
		expect(body).toMatchObject({ attr: "funnel.steps" });
	});
});
