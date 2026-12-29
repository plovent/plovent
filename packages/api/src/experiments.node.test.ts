/**
 * Experiments through the API (API.md §5.18): the `experiment` and
 * `experiment_exposures` questions, over events in DuckDB.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2,
 * `products/experiments/backend/hogql_queries/test/experiment_query_runner/`:
 * each test's fixture and the sums it asserts. Most of PostHog's fixtures
 * expose fewer than 50 people a variant, so their tests assert no
 * statistics: those are `@plovent/query`'s `experiment-stats.test.ts`'s.
 * CUPED's and the sequential test's expose 60, and are held here to what
 * PostHog's statistics give on their sums. Where PostHog's tests assert a
 * breakdown's structure alone, its sums are worked out here. The flag is
 * PostHog's test flag, `test-experiment`, its variants `control` and
 * `test`, and the project's test account filter PostHog's default:
 * `email` not containing `@posthog.com`.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import {
	type Made,
	type MadeGroup,
	type MadePerson,
	madeEngine,
	sessionId,
} from "@plovent/query/made";
import { personKeyFor } from "@plovent/schema";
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
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

const FLAG = "test-experiment";
const POSTHOG_TEST_ACCOUNTS = {
	test_account_filters: [
		{ key: "email", value: "@posthog.com", operator: "not_icontains", type: "person" },
	],
};

interface Asked {
	now?: string;
	setup?: (flags: MemoryFlagStore, now: number) => Promise<void>;
	persons?: MadePerson[];
	groups?: MadeGroup[];
	/** The project's test account filters: PostHog's default unless said. */
	tests?: Json[];
}

async function ask(
	events: Made[],
	question: Json,
	asked: Asked = {},
): Promise<{ status: number; body: Json }> {
	const { engine, done } = madeEngine(events, asked.groups ?? [], asked.persons ?? []);
	cleanups.push(done);
	const flags = new MemoryFlagStore();
	const now = Date.parse(asked.now ?? "2020-01-01T12:00:00Z");
	await flags.changeProjectSettings(
		asked.tests ? { test_account_filters: asked.tests } : POSTHOG_TEST_ACCOUNTS,
		now,
	);
	if (asked.setup) await asked.setup(flags, now);
	const response = await handleApi(
		new Request("https://example.com/v0/query", {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify({
				kind: "experiment",
				flag: FLAG,
				variants: ["control", "test"],
				...question,
			}),
		}),
		ENV,
		{
			tokens: new MemoryTokenStore(),
			flags,
			now: () => now,
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		},
	);
	if (!response) throw new Error("not an API path");
	return { status: response.status, body: (await response.json()) as Json };
}

interface Sums {
	key: string;
	number_of_samples: number;
	sum: number;
	sum_squares: number;
	step_counts?: number[];
	denominator_sum?: number;
	validation_failures: string[];
}

async function results(events: Made[], question: Json, asked: Asked = {}) {
	const answer = await ask(events, question, asked);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body.results as { baseline: Sums; variant_results: Array<Sums & Json> };
}

/** Control's and test's: `[sum, number_of_samples]` each, as PostHog's tests assert them. */
async function sums(events: Made[], question: Json, asked: Asked = {}) {
	const got = await results(events, question, asked);
	const test = got.variant_results.find((variant) => variant.key === "test") as Sums;
	return {
		control: [got.baseline.sum, got.baseline.number_of_samples],
		test: [test.sum, test.number_of_samples],
	};
}

/** PostHog's exposure: `$feature_flag_called` of the flag, the variant its response. */
const expo = (person: string, variant: string, at: string, more: Json = {}): Made => ({
	person,
	event: "$feature_flag_called",
	at,
	properties: {
		[`$feature/${FLAG}`]: variant,
		$feature_flag_response: variant,
		$feature_flag: FLAG,
		...more,
	},
});

/** A UUID for a fixture's person, by name: what a static cohort records. */
function idOf(name: string): string {
	let hash = 0;
	for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	const hex = hash.toString(16).padStart(8, "0");
	return `${hex}-0000-4000-8000-${hex.padStart(12, "0")}`;
}

const ev = (person: string, event: string, at: string, properties: Json = {}): Made => ({
	person,
	event,
	at,
	properties,
});

/** PostHog's `create_standard_test_events`: 10 a variant; 6 of control's buy, 8 of test's. */
function standard(): Made[] {
	const events: Made[] = [];
	for (const [variant, purchases] of [
		["control", 6],
		["test", 8],
	] as const) {
		for (let i = 0; i < 10; i++) {
			const person = `user_${variant}_${i}`;
			events.push(expo(person, variant, "2020-01-02T12:00:00Z"));
			if (i < purchases) {
				events.push(
					ev(person, "purchase", "2020-01-02T12:01:00Z", {
						[`$feature/${FLAG}`]: variant,
						amount: i < 2 ? 10 : "",
					}),
				);
			}
		}
	}
	return events;
}

const PURCHASES = { type: "mean", source: { event: "purchase" } };
const FREQUENTIST = { method: "frequentist" };
/** PostHog's `create_experiment`: from the frozen now to 14 days after. */
const TWO_WEEKS = { from: "2020-01-01T12:00:00Z", to: "2020-01-15T12:00:00Z" };

describe.skipIf(!hasDuckDb())("experiments: who was exposed, test_base.py", () => {
	it("test_query_runner_includes_date_range", async () => {
		const events = [
			...standard(),
			expo("user_early_control_1", "control", "2019-01-01T12:00:00Z"),
			ev("user_early_control_1", "purchase", "2019-01-02T12:00:00Z"),
			expo("user_early_test_1", "test", "2019-01-02T12:00:00Z"),
			expo("user_late_control_1", "control", "2021-01-01T12:00:00Z"),
			ev("user_control_1", "purchase", "2021-01-02T12:00:00Z"),
			ev("user_test_1", "purchase", "2021-01-02T12:00:00Z"),
		];
		expect(
			await sums(events, {
				window: { from: "2020-01-01T12:00:00Z", to: "2020-02-01T12:00:00Z" },
				metric: PURCHASES,
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [6, 10], test: [8, 10] });
	});

	it("test_query_runner_includes_event_property_filters", async () => {
		const events = [
			...standard(),
			expo("user_early_control_1", "control", "2020-01-04T12:00:00Z"),
			ev("user_early_control_1", "purchase", "2020-01-05T12:00:00Z", { plan: "pro" }),
			expo("user_early_test_1", "test", "2020-01-05T12:00:00Z"),
		];
		const metric = {
			type: "mean",
			source: {
				event: "purchase",
				filters: [{ key: "plan", operator: "is_not", value: "pro", type: "event" }],
			},
		};
		expect(await sums(events, { window: TWO_WEEKS, metric, stats: FREQUENTIST })).toEqual({
			control: [6, 11],
			test: [8, 11],
		});
	});

	it("test_query_runner_using_action", async () => {
		const events = [
			...standard(),
			ev("user_random_1", "$feature_flag_called", "2020-01-02T12:00:00Z"),
			ev("user_random_1", "purchase", "2020-01-02T12:01:00Z"),
			ev("user_random_2", "purchase", "2020-01-02T12:01:00Z"),
		];
		const setup = async (flags: MemoryFlagStore, now: number) => {
			await flags.createAction({ name: "purchase", steps: [{ event: "purchase" }] }, "admin", now);
		};
		const metric = { type: "mean", source: { action: 1 } };
		expect(
			await sums(events, { window: TWO_WEEKS, stats: FREQUENTIST, metric }, { setup }),
		).toEqual({ control: [6, 10], test: [8, 10] });
	});

	it("test_query_runner_standard_flow_v2_stats: an event at the exposure's instant counts", async () => {
		const events = [
			expo("user_control_1", "control", "2020-01-02T00:00:00Z"),
			ev("user_control_1", "$pageview", "2020-01-02T00:00:00Z"),
			ev("user_control_1", "$pageview", "2020-01-03T00:00:00Z"),
			expo("user_control_2", "control", "2020-01-02T00:00:00Z"),
			ev("user_control_2", "$pageview", "2020-01-02T00:00:00Z"),
			expo("user_test_1", "test", "2020-01-02T00:00:00Z"),
			ev("user_test_1", "$pageview", "2020-01-02T00:00:00Z"),
			ev("user_test_1", "$pageview", "2020-01-03T00:00:00Z"),
			ev("user_test_1", "$pageview", "2020-01-04T00:00:00Z"),
			expo("user_test_2", "test", "2020-01-02T00:00:00Z"),
			ev("user_test_2", "$pageview", "2020-01-02T00:00:00Z"),
			ev("user_test_2", "$pageview", "2020-01-03T00:00:00Z"),
		];
		expect(
			await sums(events, {
				window: TWO_WEEKS,
				metric: { type: "mean", source: { event: "$pageview" } },
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [3, 2], test: [5, 2] });
	});

	it("test_query_runner_no_exposures, and no control: every variant, with nothing", async () => {
		expect(await sums([], { window: TWO_WEEKS, metric: PURCHASES })).toEqual({
			control: [0, 0],
			test: [0, 0],
		});
		const controlOnly = Array.from({ length: 10 }, (_, i) =>
			expo(`user_control_${i}`, "control", "2020-01-02T12:00:00Z"),
		);
		expect(await sums(controlOnly, { window: TWO_WEEKS, metric: PURCHASES })).toEqual({
			control: [0, 10],
			test: [0, 0],
		});
		const testOnly = standard().filter((made) => made.person.startsWith("user_test"));
		expect(await sums(testOnly, { window: TWO_WEEKS, metric: PURCHASES })).toEqual({
			control: [0, 0],
			test: [8, 10],
		});
	});

	it("test_query_runner_with_custom_exposure: the variant read from `$feature/<flag>`", async () => {
		const events: Made[] = [];
		for (const [variant, purchases] of [
			["control", 6],
			["test", 8],
		] as const) {
			for (let i = 0; i < 10; i++) {
				const person = `user_${variant}_${i}`;
				events.push(
					ev(person, "$pageview", "2020-01-02T12:00:00Z", { [`$feature/${FLAG}`]: variant }),
				);
				if (i < purchases) {
					events.push(
						ev(person, "purchase", "2020-01-02T12:01:00Z", {
							[`$feature/${FLAG}`]: variant,
							amount: i < 2 ? 10 : "",
						}),
					);
				}
			}
		}
		const free = ev("user_extra_1", "$pageview", "2020-01-02T12:00:00Z", {
			[`$feature/${FLAG}`]: "control",
			plan: "free",
		});
		const january = { from: "2020-01-01", to: "2020-01-31T00:00:00Z" };
		const exposure = {
			event: "$pageview",
			filters: [{ key: "plan", operator: "is_not", value: "free", type: "event" }],
		};
		expect(
			await sums([...events, free], {
				window: january,
				exposure,
				metric: PURCHASES,
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [6, 10], test: [8, 10] });
		// test_query_runner_with_custom_exposure_without_properties
		const unplanned = ev("user_extra_1", "$pageview", "2020-01-02T12:00:00Z", {
			[`$feature/${FLAG}`]: "control",
		});
		expect(
			await sums([...events, unplanned], {
				window: january,
				exposure: { event: "$pageview" },
				metric: PURCHASES,
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [6, 11], test: [8, 10] });
	});

	it("test_query_runner_with_custom_exposure_on_feature_flag_called_event: still the flag's call", async () => {
		const events: Made[] = [];
		for (const [variant, purchases] of [
			["control", 6],
			["test", 8],
		] as const) {
			for (let i = 0; i < 10; i++) {
				const person = `user_${variant}_${i}`;
				events.push(
					ev(person, "$feature_flag_called", "2020-01-02T12:00:00Z", {
						$feature_flag_response: variant,
						$feature_flag: FLAG,
					}),
				);
				if (i < purchases) events.push(ev(person, "purchase", "2020-01-02T12:01:00Z"));
			}
		}
		events.push(
			ev("user_extra_1", "$feature_flag_called", "2020-01-02T12:00:00Z", {
				$feature_flag_response: "control",
				$feature_flag: FLAG,
				plan: "free",
			}),
		);
		const exposure = {
			event: "$feature_flag_called",
			filters: [{ key: "plan", operator: "is_not", value: "free", type: "event" }],
		};
		expect(
			await sums(events, {
				window: { from: "2020-01-01", to: "2020-01-31T00:00:00Z" },
				exposure,
				metric: PURCHASES,
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [6, 10], test: [8, 10] });
	});

	it("test_query_runner_with_action_as_exposure_criteria", async () => {
		const events: Made[] = [];
		for (const [variant, purchases] of [
			["control", 6],
			["test", 8],
		] as const) {
			for (let i = 0; i < 10; i++) {
				const person = `user_${variant}_${i}`;
				if (i < purchases) {
					const plan = i < Math.floor(purchases / 2) ? "premium" : "basic";
					events.push(
						ev(person, "purchase", "2020-01-02T12:00:00Z", { [`$feature/${FLAG}`]: variant, plan }),
						ev(person, "conversion", "2020-01-02T12:01:00Z", { [`$feature/${FLAG}`]: variant }),
					);
				}
			}
		}
		events.push(
			ev("user_extra_1", "purchase", "2020-01-02T12:00:00Z", {
				[`$feature/${FLAG}`]: "control",
				plan: "free",
			}),
		);
		const setup = async (flags: MemoryFlagStore, now: number) => {
			await flags.createAction(
				{
					name: "Qualified Purchase",
					steps: [
						{ event: "purchase", properties: [{ key: "plan", value: "premium", type: "event" }] },
					],
				},
				"admin",
				now,
			);
		};
		expect(
			await sums(
				events,
				{
					window: { from: "2020-01-01", to: "2020-01-31T00:00:00Z" },
					exposure: { action: 1 },
					metric: { type: "mean", source: { event: "conversion" } },
					stats: FREQUENTIST,
				},
				{ setup },
			),
		).toEqual({ control: [3, 3], test: [4, 4] });
	});

	it("test_query_runner_without_feature_flag_property: the response is the variant", async () => {
		const events = [
			...standard(),
			ev("user_invalid_id", "$feature_flag_called", "2020-01-15T12:00:00Z", {
				$feature_flag_response: "control",
				$feature_flag: FLAG,
			}),
		];
		expect(
			await sums(events, {
				window: { from: "2020-01-01T12:00:00Z", to: "2020-02-01T12:00:00Z" },
				metric: PURCHASES,
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [6, 11], test: [8, 10] });
	});

	describe("test_query_runner_with_internal_filters: the test accounts, from exposures", () => {
		const posthogEmail = (variant: string, i: number) =>
			(variant === "control" && (i === 3 || i === 6)) || (variant === "test" && i === 2);
		const events: Made[] = [];
		const persons: MadePerson[] = [];
		for (const [variant, count] of [
			["control", 14],
			["test", 16],
		] as const) {
			for (let i = 0; i < count; i++) {
				const name = `user_${variant}_${i}`;
				// A person's id as ingest makes one, and its key from it, as a static cohort names them.
				const id = idOf(name);
				const person = personKeyFor(id);
				const email = posthogEmail(variant, i) ? { email: `${name}@posthog.com` } : {};
				persons.push({ key: person, id, properties: email });
				const extra: Json = i > 5 ? { $host: "localhost" } : {};
				if (i < 2) extra.$elements = [{ tag_name: "button" }];
				const grouped = i > 5 ? { groups: { organization: "my_awesome_group" } } : {};
				for (let j = 0; j < (i % 4) + 1; j++) {
					const day = String(Math.min(i + 4 + j, 30)).padStart(2, "0");
					events.push({
						...ev(person, "$pageview", `2020-01-${day}T00:00:00Z`, {
							[`$feature/${FLAG}`]: variant,
							...extra,
						}),
						person_properties: email,
						...grouped,
					});
				}
				events.push({
					...expo(person, variant, `2020-01-${String(i + 3).padStart(2, "0")}T00:00:00Z`, extra),
					person_properties: email,
					...grouped,
				});
			}
		}
		const groups: MadeGroup[] = [
			{
				type: "organization",
				key: "my_awesome_group",
				properties: { name: "Test Group" },
				at: "2019-12-01",
			},
		];
		const question = (filter_test_accounts: boolean) => ({
			window: { from: "2020-01-01T00:00:00Z", to: "2020-01-31T00:00:00Z" },
			metric: { type: "mean", source: { event: "$pageview" } },
			stats: FREQUENTIST,
			filter_test_accounts,
		});
		const exposed = async (tests: Json[], setup?: Asked["setup"]) => {
			const asked: Asked = {
				tests,
				persons,
				groups,
				now: "2020-02-01T00:00:00Z",
				...(setup ? { setup } : {}),
			};
			const on = await sums(events, question(true), asked);
			const off = await sums(events, question(false), asked);
			return [on.control[1], on.test[1], off.control[1], off.test[1]];
		};
		const seeGroups = async (flags: MemoryFlagStore, now: number) => {
			await flags.seeGroupTypes(["organization"], now);
		};

		it.each([
			[
				"person_properties",
				{ key: "email", value: "@posthog.com", operator: "not_icontains", type: "person" },
				[12, 15],
			],
			[
				"event_properties",
				{
					key: "$host",
					value: "^(localhost|127\\.0\\.0\\.1)($|:)",
					operator: "not_regex",
					type: "event",
				},
				[6, 6],
			],
			[
				"feature_flags",
				{
					key: "$feature/flag_doesnt_exist",
					type: "event",
					value: ["test", "control"],
					operator: "exact",
				},
				[0, 0],
			],
			[
				"element: `$elements` is no elements chain",
				{ key: "tag_name", type: "element", value: ["button"], operator: "exact" },
				[0, 0],
			],
		])("%s", async (_name, filter, [control, test]) => {
			expect(await exposed([filter])).toEqual([control, test, 14, 16]);
		});

		it("group", async () => {
			const filter = {
				key: "name",
				type: "group",
				value: ["Test Group"],
				operator: "exact",
				group_type_index: 0,
			};
			expect(await exposed([filter], seeGroups)).toEqual([8, 10, 14, 16]);
		});

		it("cohort_dynamic", async () => {
			const setup = async (store: MemoryFlagStore, now: number) => {
				const made = await store.createCohort(
					{
						name: "cohort_dynamic",
						filters: {
							properties: {
								type: "AND",
								values: [
									{
										key: "email",
										operator: "not_icontains",
										value: "@posthog.com",
										type: "person",
									},
								],
							},
						},
					},
					"admin",
					now,
				);
				const cohort = (made as { cohort: { id: number } }).cohort.id;
				await store.changeProjectSettings(
					{ test_account_filters: [{ type: "cohort", key: "id", value: cohort }] },
					now,
				);
			};
			const asked: Asked = { persons, groups, now: "2020-02-01T00:00:00Z", setup, tests: [] };
			expect(await sums(events, question(true), asked)).toMatchObject({
				control: [expect.any(Number), 12],
				test: [expect.any(Number), 15],
			});
		});

		it("cohort_static", async () => {
			let cohort = 0;
			const setup = async (store: MemoryFlagStore, now: number) => {
				const made = await store.createCohort(
					{ name: "cohort_static", is_static: true },
					"admin",
					now,
				);
				cohort = (made as { cohort: { id: number } }).cohort.id;
				await store.recordMembers(
					cohort,
					["user_control_1", "user_control_2", "user_test_2"].map(idOf),
					true,
					now,
				);
				await store.changeProjectSettings(
					{ test_account_filters: [{ type: "cohort", key: "id", value: cohort }] },
					now,
				);
			};
			const answer = await ask(events, question(true), {
				persons,
				groups,
				now: "2020-02-01T00:00:00Z",
				setup,
				tests: [],
			});
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			const got = answer.body.results as { baseline: Sums; variant_results: Sums[] };
			expect([got.baseline.number_of_samples, got.variant_results[0]?.number_of_samples]).toEqual([
				2, 1,
			]);
		});
	});

	describe("test_query_runner_with_time_window: from the first exposure", () => {
		const events: Made[] = [];
		for (const [variant, purchases] of [
			["control", 6],
			["test", 8],
		] as const) {
			for (let i = 0; i < 10; i++) {
				const person = `user_${variant}_${i}`;
				const exposed = Date.parse(`2020-01-${String(i + 2).padStart(2, "0")}T11:30:00Z`);
				events.push(expo(person, variant, new Date(exposed).toISOString()));
				if (i < purchases) {
					for (let k = 0; k < (i % 3) + 1; k++) {
						const at = exposed + (15 * (i + 1) + k) * 3_600_000;
						events.push(
							ev(person, "purchase", new Date(at).toISOString(), { [`$feature/${FLAG}`]: variant }),
						);
					}
				}
			}
		}
		it.each([
			["experiment_duration", undefined, 3],
			["24_hour_window", 24, 1],
			["48_hour_window", 48, 6],
			["72_hour_window", 72, 7],
		])("%s", async (_name, hours, count) => {
			const metric = {
				type: "mean",
				source: { event: "purchase" },
				...(hours === undefined ? {} : { conversion_window: { value: hours, unit: "hour" } }),
			};
			expect(
				await sums(events, {
					window: { from: "2020-01-01T00:00:00Z", to: "2020-01-05T12:00:00Z" },
					metric,
					stats: FREQUENTIST,
				}),
			).toEqual({ control: [count, 4], test: [count, 4] });
		});
	});

	it("test_query_runner_excludes_multiple_variants", async () => {
		const events: Made[] = [];
		for (const variant of ["control", "test"]) {
			for (let i = 0; i < 3; i++) {
				const person = `user_${variant}_${i}`;
				events.push(expo(person, variant, "2020-01-02T12:00:00Z"));
				for (let j = 0; j <= i; j++) {
					events.push(
						ev(person, "$pageview", `2020-01-02T12:0${j + 1}:00Z`, {
							[`$feature/${FLAG}`]: variant,
						}),
					);
				}
			}
		}
		events.push(
			expo("user_multiple", "control", "2020-01-02T12:00:00Z"),
			expo("user_multiple", "test", "2020-01-02T12:01:00Z"),
			ev("user_multiple", "$pageview", "2020-01-02T12:02:00Z"),
			ev("user_multiple", "$pageview", "2020-01-02T12:03:00Z"),
		);
		expect(
			await sums(events, {
				window: TWO_WEEKS,
				metric: { type: "mean", source: { event: "$pageview" } },
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [6, 3], test: [6, 3] });
	});

	it.each([
		["exclude", { control: [3, 2], test: [3, 2] }],
		["first_seen", { control: [6, 3], test: [5, 3] }],
	])("test_query_runner_multiple_variant_handling_options: %s", async (handling, want) => {
		const d = (time: string) => `2020-01-02T${time}:00Z`;
		const events: Made[] = [
			expo("user_control_only_0", "control", d("12:00")),
			ev("user_control_only_0", "$pageview", d("12:01")),
			expo("user_control_only_1", "control", d("12:00")),
			ev("user_control_only_1", "$pageview", d("12:01")),
			ev("user_control_only_1", "$pageview", d("12:02")),
			expo("user_test_only_0", "test", d("12:00")),
			ev("user_test_only_0", "$pageview", d("12:01")),
			expo("user_test_only_1", "test", d("12:00")),
			ev("user_test_only_1", "$pageview", d("12:01")),
			ev("user_test_only_1", "$pageview", d("12:02")),
			expo("user_multiple_control_first", "control", d("11:00")),
			expo("user_multiple_control_first", "test", d("13:00")),
			ev("user_multiple_control_first", "$pageview", d("11:30")),
			ev("user_multiple_control_first", "$pageview", d("12:30")),
			ev("user_multiple_control_first", "$pageview", d("13:30")),
			expo("user_multiple_test_first", "test", d("10:00")),
			expo("user_multiple_test_first", "control", d("14:00")),
			ev("user_multiple_test_first", "$pageview", d("10:30")),
			ev("user_multiple_test_first", "$pageview", d("14:30")),
		];
		expect(
			await sums(events, {
				window: TWO_WEEKS,
				metric: { type: "mean", source: { event: "$pageview" } },
				multiple_variants: handling,
				stats: FREQUENTIST,
			}),
		).toEqual(want);
	});

	it("test_query_runner_with_none_event_filters_all_events", async () => {
		const events: Made[] = [];
		for (const variant of ["control", "test"]) {
			for (let i = 0; i < 5; i++)
				events.push(expo(`user_${variant}_${i}`, variant, "2020-01-02T12:00:00Z"));
		}
		for (const [name, variant, count] of [
			["purchase", "control", 3],
			["signup", "control", 2],
			["pageview", "control", 1],
			["purchase", "test", 4],
			["signup", "test", 3],
			["pageview", "test", 2],
		] as const) {
			for (let i = 0; i < count; i++) {
				events.push(
					ev(`user_${variant}_${i}`, name, "2020-01-02T12:01:00Z", {
						[`$feature/${FLAG}`]: variant,
						test_property: "test_value",
					}),
				);
			}
		}
		for (const variant of ["control", "test"]) {
			events.push(
				ev(`user_${variant}_excluded`, "purchase", "2020-01-02T12:01:00Z", {
					[`$feature/${FLAG}`]: variant,
					test_property: "different_value",
				}),
			);
		}
		const metric = {
			type: "mean",
			source: {
				event: null,
				filters: [{ key: "test_property", operator: "exact", value: "test_value", type: "event" }],
			},
		};
		expect(await sums(events, { window: TWO_WEEKS, metric, stats: FREQUENTIST })).toEqual({
			control: [6, 5],
			test: [9, 5],
		});
	});

	describe("maths in SQL: PostHog's `math_hogql`, in this API's SQL", () => {
		it("test_query_runner_with_hogql_aggregation_expressions", async () => {
			const events: Made[] = [];
			for (const variant of ["control", "test"]) {
				for (let i = 0; i < 10; i++) {
					const person = `user_${variant}_${i}`;
					events.push(expo(person, variant, "2020-01-02T12:00:00Z"));
					if (i < (variant === "control" ? 6 : 8)) {
						const [revenue, cost] =
							variant === "control" ? [100 + i * 10, 20 + i * 5] : [120 + i * 15, 30 + i * 3];
						events.push(ev(person, "purchase", "2020-01-02T12:01:00Z", { revenue, cost }));
					}
				}
			}
			const metric = {
				type: "mean",
				source: {
					event: "purchase",
					math: "sql",
					math_sql:
						"sum(try_cast(properties.revenue AS DOUBLE) - try_cast(properties.cost AS DOUBLE))",
				},
			};
			expect(await sums(events, { window: TWO_WEEKS, metric, stats: FREQUENTIST })).toEqual({
				control: [555, 10],
				test: [1056, 10],
			});
		});

		const amounts = (property: string, values: Record<string, number[]>) => {
			const events: Made[] = [];
			for (const [variant, list] of Object.entries(values)) {
				list.forEach((value, i) => {
					const person = `user_${variant}_${i}`;
					events.push(
						expo(person, variant, "2020-01-02T12:00:00Z"),
						ev(person, "purchase", "2020-01-02T12:01:00Z", { [property]: value }),
					);
				});
			}
			return events;
		};

		it("test_query_runner_with_hogql_aggregation_end_to_end: an average", async () => {
			const events = amounts("amount", { control: [10, 20, 30], test: [15, 25, 35, 45] });
			const metric = {
				type: "mean",
				source: {
					event: "purchase",
					math: "sql",
					math_sql: "avg(try_cast(properties.amount AS DOUBLE))",
				},
			};
			expect(await sums(events, { window: TWO_WEEKS, metric, stats: FREQUENTIST })).toEqual({
				control: [60, 3],
				test: [120, 4],
			});
		});

		it("test_query_runner_with_hogql_fallback_to_sum: a value is summed", async () => {
			const events = amounts("price", { control: [50, 75], test: [60, 80, 100] });
			const metric = {
				type: "mean",
				source: { event: "purchase", math: "sql", math_sql: "properties.price" },
			};
			expect(await sums(events, { window: TWO_WEEKS, metric, stats: FREQUENTIST })).toEqual({
				control: [125, 2],
				test: [240, 3],
			});
		});
	});

	it("test_query_runner_with_unique_users_metric: each person once", async () => {
		const events: Made[] = [];
		for (const [variant, users, most] of [
			["control", 3, 2],
			["test", 4, 4],
		] as const) {
			for (let i = 0; i < users; i++) {
				const person = `user_${variant}_${i}`;
				events.push(expo(person, variant, "2020-01-02T12:00:00Z"));
				for (let j = 0; j < most - i; j++) {
					events.push(
						ev(person, "purchase", `2020-01-0${2 + j}T12:01:00Z`, { price: 50 + i * 10 + j }),
					);
				}
			}
		}
		expect(
			await sums(events, {
				window: { from: "2020-01-01T00:00:00Z", to: "2020-01-10T00:00:00Z" },
				metric: { type: "mean", source: { event: "purchase", math: "dau" } },
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [2, 3], test: [4, 4] });
	});

	describe("a group experiment: create_standard_group_test_events", () => {
		const events: Made[] = [];
		const start = Date.parse("2020-01-01T12:00:00Z");
		for (const [variant, purchases] of [
			["control", 6],
			["test", 8],
		] as const) {
			for (let i = 0; i < 22; i++) {
				const person = `user_${variant}_${i}`;
				const group = `org:${variant === "test" ? 2 + (i % 3) : i % 2}`;
				events.push({
					...expo(person, variant, new Date(start + i * 3_600_000).toISOString()),
					groups: { organization: group },
				});
				if (i < purchases) {
					events.push({
						...ev(person, "purchase", new Date(start + (i + 1) * 3_600_000).toISOString(), {
							amount: i % 2 === 0 ? 10 * i : "",
						}),
						groups: { organization: group },
					});
				}
			}
		}
		const seeGroups = async (flags: MemoryFlagStore, now: number) => {
			await flags.seeGroupTypes(["organization"], now);
		};
		const grouped = { window: TWO_WEEKS, aggregation_group_type_index: 0, stats: FREQUENTIST };

		it("test_query_runner_group_aggregation_mean_metric: groups exposed, and their events", async () => {
			expect(await sums(events, { ...grouped, metric: PURCHASES }, { setup: seeGroups })).toEqual({
				control: [6, 2],
				test: [8, 3],
			});
		});

		it("test_query_runner_group_aggregation_mean_property_sum_metric", async () => {
			const metric = {
				type: "mean",
				source: { event: "purchase", math: "sum", math_property: "amount" },
			};
			expect(await sums(events, { ...grouped, metric }, { setup: seeGroups })).toEqual({
				control: [60, 2],
				test: [120, 3],
			});
		});

		it("test_query_runner_with_unique_group_metric", async () => {
			const metric = {
				type: "mean",
				source: { event: "purchase", math: "unique_group", math_group_type_index: 0 },
			};
			expect(await sums(events, { ...grouped, metric }, { setup: seeGroups })).toEqual({
				control: [2, 2],
				test: [3, 3],
			});
		});

		it("takes the flag's group type, where the flag has one", async () => {
			const setup = async (flags: MemoryFlagStore, now: number) => {
				await seeGroups(flags, now);
				await flags.create(
					FLAG,
					{
						filters: {
							version: 2,
							return_type: "string",
							default_value: null,
							aggregation_group_type_index: 0,
							rules: [
								{
									rule_type: "experiment",
									experiment_id: 1,
									paused: false,
									targeting: { properties: [] },
									rollout_percentage: 100,
									on_rollout_miss: "return_default",
									assignment_algorithm: "sha1_60_v1",
									variants: [
										{ key: "control", weight: 50, value: "control" },
										{ key: "test", weight: 50, value: "test" },
									],
								},
							],
						},
					},
					"admin",
					now,
				);
			};
			const answer = await ask(
				events,
				{ window: TWO_WEEKS, metric: PURCHASES, stats: FREQUENTIST, variants: undefined },
				{ setup },
			);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			const got = answer.body.results as { baseline: Sums; variant_results: Sums[] };
			expect([got.baseline.number_of_samples, got.variant_results[0]?.number_of_samples]).toEqual([
				2, 3,
			]);
		});
	});
});

/** PostHog's exposure and one purchase of `amount`, a user each: its outlier tests' `_create_events_for_user`. */
function bought(
	at: string,
	users: Record<string, [variant: string, amounts: Array<number | string>]>,
) {
	const events: Made[] = [];
	for (const [person, [variant, amounts]] of Object.entries(users)) {
		events.push(expo(person, variant, `${at}T12:00:00Z`));
		for (const amount of amounts) {
			events.push(
				ev(person, "purchase", `${at}T12:01:00Z`, { [`$feature/${FLAG}`]: variant, amount }),
			);
		}
	}
	return events;
}

const SUM_AMOUNT = { event: "purchase", math: "sum", math_property: "amount" };
const IN_2024 = { from: "2024-01-01T12:00:00Z", to: "2024-01-15T12:00:00Z" };

describe.skipIf(!hasDuckDb())("experiments' means: test_mean_metric.py", () => {
	it("test_property_sum_metric", async () => {
		const users: Record<string, [string, number[]]> = {};
		for (let i = 0; i < 10; i++) {
			users[`user_control_${i}`] = ["control", i < 6 ? [10] : []];
			users[`user_test_${i}`] = ["test", i < 8 ? [15] : []];
		}
		expect(
			await sums(bought("2020-01-02", users), {
				window: TWO_WEEKS,
				metric: { type: "mean", source: SUM_AMOUNT },
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [60, 10], test: [120, 10] });
	});

	it("test_conversion_window_anchored_on_first_exposure", async () => {
		const events = [
			expo("user_control_window", "control", "2020-01-02T00:00:00Z"),
			expo("user_control_window", "control", "2020-01-05T00:00:00Z"),
			ev("user_control_window", "purchase", "2020-01-02T12:00:00Z", { amount: 25 }),
			ev("user_control_window", "purchase", "2020-01-05T12:00:00Z", { amount: 100 }),
		];
		const got = await results(
			events,
			{
				window: { from: "2020-01-01T00:00:00Z", to: "2020-01-10T00:00:00Z" },
				metric: { type: "mean", source: SUM_AMOUNT, conversion_window: { value: 1, unit: "day" } },
			},
			{ now: "2020-01-10T12:00:00Z" },
		);
		expect([got.baseline.sum, got.baseline.number_of_samples]).toEqual([25, 1]);
	});

	it("test_matured_user_value_stable_across_re_exposure", async () => {
		const events = [
			expo("user_re_exposed", "control", "2020-01-02T00:00:00Z"),
			ev("user_re_exposed", "purchase", "2020-01-02T12:00:00Z", { amount: 25 }),
			expo("user_re_exposed", "control", "2020-01-05T00:00:00Z"),
			ev("user_re_exposed", "purchase", "2020-01-05T12:00:00Z", { amount: 100 }),
		];
		for (const now of ["2020-01-04T00:00:00Z", "2020-01-07T00:00:00Z"]) {
			const got = await results(
				events,
				{
					window: { from: "2020-01-01T00:00:00Z", to: "2020-01-15T00:00:00Z" },
					metric: {
						type: "mean",
						source: SUM_AMOUNT,
						conversion_window: { value: 1, unit: "day" },
					},
					only_matured: true,
				},
				{ now },
			);
			expect(got.baseline.sum, now).toBe(25);
		}
	});

	it("test_outlier_handling_for_sum_metric: clamped to the pooled 10th and 90th percentiles", async () => {
		const users: Record<string, [string, number[]]> = {};
		[1, 102, 103, 104, 105, 106, 107, 108, 109, 1110].forEach((amount, i) => {
			users[`control_${i + 1}`] = ["control", [amount]];
		});
		for (let i = 0; i < 10; i++) users[`test_${i + 1}`] = ["test", [101 + i]];
		const metric = {
			type: "mean",
			source: SUM_AMOUNT,
			lower_bound_percentile: 0.1,
			upper_bound_percentile: 0.9,
		};
		expect(
			await sums(
				bought("2024-01-02", users),
				{ window: IN_2024, metric, stats: FREQUENTIST },
				{ now: "2024-01-01T12:00:00Z" },
			),
		).toEqual({ control: [1056, 10], test: [1056, 10] });
	});

	describe("counts, clamped", () => {
		const counts: Record<string, [string, number]> = {
			control_1: ["control", 1],
			test_1: ["test", 2],
		};
		for (let i = 2; i <= 9; i++) counts[`control_${i}`] = ["control", 3];
		counts.control_10 = ["control", 100];
		for (let i = 2; i <= 10; i++) counts[`test_${i}`] = ["test", 4];
		const events: Made[] = [];
		for (const [person, [variant, n]] of Object.entries(counts)) {
			events.push(expo(person, variant, "2024-01-02T12:00:00Z"));
			for (let j = 0; j < n; j++) {
				events.push(
					ev(person, "purchase", "2024-01-02T12:01:00Z", {
						[`$feature/${FLAG}`]: variant,
						category: `c${j}`,
					}),
				);
			}
		}
		const clamp = { lower_bound_percentile: 0.1, upper_bound_percentile: 0.9 };

		it("test_outlier_handling_for_count_metric", async () => {
			expect(
				await sums(
					events,
					{
						window: IN_2024,
						metric: { type: "mean", source: { event: "purchase" }, ...clamp },
						stats: FREQUENTIST,
					},
					{ now: "2024-01-01T12:00:00Z" },
				),
			).toEqual({ control: [31, 10], test: [39, 10] });
		});

		it("test_hogql_count_metric_with_winsorization", async () => {
			const metric = {
				type: "mean",
				source: { event: "purchase", math: "sql", math_sql: "count(properties.category)" },
				...clamp,
			};
			expect(
				await sums(
					events,
					{ window: IN_2024, metric, stats: FREQUENTIST },
					{ now: "2024-01-01T12:00:00Z" },
				),
			).toEqual({ control: [31, 10], test: [39, 10] });
		});
	});

	it("test_unique_sessions_math_type: a session once, none without a page view", async () => {
		const session = (person: string, variant: string, count: number, id: string): Made[] => [
			{ ...expo(person, variant, "2024-01-02T12:00:00Z"), session: id },
			...Array.from({ length: count }, (_, i) => ({
				...ev(person, "$pageview", `2024-01-02T12:01:${String(i).padStart(2, "0")}Z`, {
					[`$feature/${FLAG}`]: variant,
				}),
				session: id,
			})),
		];
		const events = [
			...session("control_1", "control", 3, "c_1_a"),
			...session("control_1", "control", 3, "c_1_b"),
			...session("control_2", "control", 3, "c_2_a"),
			...session("control_3", "control", 0, "c_3_a"),
			...session("test_1", "test", 3, "t_1_a"),
			...session("test_1", "test", 3, "t_1_b"),
			...session("test_2", "test", 3, "t_2_a"),
			...session("test_2", "test", 3, "t_2_b"),
			...session("test_2", "test", 3, "t_2_c"),
		];
		expect(
			await sums(
				events,
				{
					window: IN_2024,
					metric: { type: "mean", source: { event: "$pageview", math: "unique_session" } },
					stats: FREQUENTIST,
				},
				{ now: "2024-01-01T12:00:00Z" },
			),
		).toEqual({ control: [3, 3], test: [5, 2] });
	});

	it.each([
		["max", [55, 160]],
		["min", [15, 90]],
		["avg", [35, 130]],
	])("test_property_aggregation_metric: %s", async (math, [control, test]) => {
		const events = bought("2024-01-02", {
			control_1: ["control", [10, 20, 30]],
			control_2: ["control", [5, 15, 25]],
			test_1: ["test", [50, 60, 70]],
			test_2: ["test", [40, 80, 90]],
		});
		expect(
			await sums(
				events,
				{
					window: IN_2024,
					metric: { type: "mean", source: { event: "purchase", math, math_property: "amount" } },
					stats: FREQUENTIST,
				},
				{ now: "2024-01-01T12:00:00Z" },
			),
		).toEqual({ control: [control, 2], test: [test, 2] });
	});

	it("test_outlier_handling_with_ignore_zeros: the upper percentile of what is not 0", async () => {
		const users: Record<string, [string, number[]]> = {};
		for (let i = 0; i < 10; i++) {
			users[`user_control_${i}`] = ["control", [i < 5 ? 0 : i < 8 ? 100 : 1000]];
			users[`user_test_${i}`] = ["test", [i < 5 ? 0 : i < 8 ? 150 : 2000]];
		}
		const metric = {
			type: "mean",
			source: SUM_AMOUNT,
			upper_bound_percentile: 0.9,
			ignore_zeros: true,
		};
		expect(
			await sums(bought("2020-01-02", users), { window: TWO_WEEKS, metric, stats: FREQUENTIST }),
		).toEqual({ control: [2300, 10], test: [4450, 10] });
	});

	it("test_count_unique_property_values_via_hogql", async () => {
		const events: Made[] = [];
		const categories: Record<string, [string, string[]]> = {
			control_1: ["control", ["electronics", "clothing", "electronics"]],
			control_2: ["control", ["food", "clothing"]],
			control_3: ["control", []],
			test_1: ["test", ["electronics", "clothing", "food", "electronics"]],
			test_2: ["test", ["food", "food", "food"]],
		};
		for (const [person, [variant, list]] of Object.entries(categories)) {
			events.push(expo(person, variant, "2024-01-02T12:00:00Z"));
			for (const category of list) {
				events.push(
					ev(person, "purchase", "2024-01-02T12:01:00Z", {
						[`$feature/${FLAG}`]: variant,
						category,
					}),
				);
			}
		}
		const metric = {
			type: "mean",
			source: { event: "purchase", math: "sql", math_sql: "count(DISTINCT properties.category)" },
		};
		expect(
			await sums(
				events,
				{ window: IN_2024, metric, stats: FREQUENTIST },
				{ now: "2024-01-01T12:00:00Z" },
			),
		).toEqual({ control: [4, 3], test: [4, 2] });
	});

	it("test_only_count_matured_users: whose 7 days have passed", async () => {
		const events = [
			expo("user_mature_control", "control", "2020-01-02T12:00:00Z"),
			ev("user_mature_control", "purchase", "2020-01-03T12:00:00Z", { amount: 50 }),
			expo("user_immature_control", "control", "2020-01-10T12:00:00Z"),
			ev("user_immature_control", "purchase", "2020-01-10T13:00:00Z", { amount: 100 }),
			expo("user_mature_test", "test", "2020-01-02T12:00:00Z"),
			ev("user_mature_test", "purchase", "2020-01-03T12:00:00Z", { amount: 75 }),
		];
		expect(
			await sums(
				events,
				{
					window: { from: "2020-01-01T00:00:00Z", to: "2020-01-15T00:00:00Z" },
					metric: {
						type: "mean",
						source: SUM_AMOUNT,
						conversion_window: { value: 7, unit: "day" },
					},
					only_matured: true,
				},
				{ now: "2020-01-15T12:00:00Z" },
			),
		).toEqual({ control: [50, 1], test: [75, 1] });
	});

	describe("thresholds: a proportion of those who reached it", () => {
		const threshold = (control: number[][], test: number[][]) => {
			const users: Record<string, [string, number[]]> = {};
			control.forEach((amounts, i) => {
				users[`user_control_${i}`] = ["control", amounts];
			});
			test.forEach((amounts, i) => {
				users[`user_test_${i}`] = ["test", amounts];
			});
			return bought("2020-01-02", users);
		};

		it("test_threshold_sum_metric_counts_users_crossing", async () => {
			const events = threshold(
				[...Array(4).fill([60, 60]), ...Array(6).fill([50])],
				[...Array(7).fill([60, 60]), ...Array(3).fill([50])],
			);
			expect(
				await sums(events, {
					window: TWO_WEEKS,
					metric: { type: "mean", source: SUM_AMOUNT, threshold: 100 },
				}),
			).toEqual({ control: [4, 10], test: [7, 10] });
		});

		it("test_threshold_is_inclusive_and_zero_for_users_without_events", async () => {
			const events = threshold([[100], []], [[99], [101]]);
			expect(
				await sums(events, {
					window: TWO_WEEKS,
					metric: { type: "mean", source: SUM_AMOUNT, threshold: 100 },
				}),
			).toEqual({ control: [1, 2], test: [1, 2] });
		});

		it("test_threshold_count_metric_counts_users_with_enough_events", async () => {
			const events = threshold(
				[
					[1, 1, 1],
					[1, 1],
				],
				[
					[1, 1, 1, 1, 1],
					[1, 1, 1, 1, 1],
				],
			);
			expect(
				await sums(events, {
					window: TWO_WEEKS,
					metric: { type: "mean", source: { event: "purchase" }, threshold: 3 },
				}),
			).toEqual({ control: [1, 2], test: [2, 2] });
		});
	});
});

/** PostHog's CUPED tests' experiment: the 10th to the 15th, frozen on the 15th at noon. */
const CUPED_WINDOW = { from: "2020-01-10T00:00:00Z", to: "2020-01-15T00:00:00Z" };
const CUPED_ASKED: Asked = { now: "2020-01-15T12:00:00Z" };
const withCuped = (lookback_days: number, method = "frequentist") => ({
	method,
	cuped: { enabled: true, lookback_days },
});
const CUPED_EXPO = "2020-01-10T12:00:00Z";

interface Covariates {
	covariate_sum?: number;
	covariate_sum_squares?: number;
	covariate_sum_product?: number;
}

/** Control's and test's sums, CUPED's among them. */
async function cupedSums(events: Made[], metric: Json, stats: Json, extra: Json = {}) {
	const got = await results(events, { window: CUPED_WINDOW, metric, stats, ...extra }, CUPED_ASKED);
	return {
		control: got.baseline as Sums & Covariates & Json,
		test: got.variant_results.find((variant) => variant.key === "test") as Sums & Covariates & Json,
	};
}

/**
 * Within 1e-12 of what PostHog's statistics give on these sums, relatively:
 * its `cuped_adjust` and its methods' `run_test`, with SciPy 1.18.1.
 */
function posthogs(got: unknown, want: number | [number, number]): void {
	const [g, w] = [[got].flat() as number[], [want].flat()];
	expect(g.length, JSON.stringify(got)).toBe(w.length);
	w.forEach((value, i) => {
		const error =
			value === 0 ? Math.abs(g[i] as number) : Math.abs((g[i] as number) - value) / Math.abs(value);
		expect(error, `${g[i]} against ${value}`).toBeLessThan(1e-12);
	});
}

/** The sum and the three covariate sums: what PostHog's CUPED tests assert. */
const covariates = (sums: Sums & Covariates) => [
	sums.sum,
	sums.covariate_sum,
	sums.covariate_sum_squares,
	sums.covariate_sum_product,
];

const purchase = (person: string, at: string, amount: number) =>
	ev(person, "purchase", at, { [`$feature/${FLAG}`]: "ignored", amount });

/** Each one's purchase before, their exposure, and their purchase after it: PostHog's CUPED fixtures. */
function beforeAndAfter(
	rows: Array<[person: string, variant: string, pre: number, post: number]>,
	preAt = "2020-01-09T12:00:00Z",
): Made[] {
	return rows.flatMap(([person, variant, pre, post]) => [
		purchase(person, preAt, pre),
		expo(person, variant, CUPED_EXPO),
		purchase(person, "2020-01-10T13:00:00Z", post),
	]);
}

/** PostHog's `_create_correlated_data`: 60 a variant, buying i + 1 before and i + 1 + the effect after. */
function correlated(pre = true): Made[] {
	const events: Made[] = [];
	for (const [variant, effect] of [
		["control", 0],
		["test", 1],
	] as const) {
		for (let i = 0; i < 60; i++) {
			const person = `${FLAG}_${variant}_${i}`;
			if (pre) events.push(purchase(person, "2020-01-09T12:00:00Z", i + 1));
			events.push(expo(person, variant, CUPED_EXPO));
			events.push(purchase(person, "2020-01-10T13:00:00Z", i + 1 + effect));
		}
	}
	return events;
}

const SUM_PURCHASES = { type: "mean", source: SUM_AMOUNT };

describe.skipIf(!hasDuckDb())("experiments' CUPED, of a mean: test_cuped_mean_metric.py", () => {
	it("test_disabled_cuped_does_not_collect_covariate_columns", async () => {
		const events = beforeAndAfter([
			["control_1", "control", 3, 10],
			["test_1", "test", 5, 20],
		]);
		const { control, test } = await cupedSums(events, SUM_PURCHASES, FREQUENTIST);
		expect([control.sum, test.sum]).toEqual([10, 20]);
		expect([control.covariate_sum, test.covariate_sum]).toEqual([undefined, undefined]);
	});

	it("test_cuped_mean_metric_collects_covariate_columns", async () => {
		const events = beforeAndAfter(
			[
				["control_1", "control", 3, 10],
				["control_2", "control", 4, 20],
				["test_1", "test", 5, 30],
				["test_2", "test", 6, 40],
			],
			"2020-01-08T12:00:00Z",
		);
		const { control, test } = await cupedSums(events, SUM_PURCHASES, withCuped(7));
		expect(covariates(control)).toEqual([30, 7, 25, 110]);
		expect(covariates(test)).toEqual([70, 11, 61, 390]);
	});

	it("test_cuped_uses_pre_exposure_window_relative_to_first_exposure", async () => {
		const events = [
			purchase("control_1", "2020-01-07T12:00:00Z", 100),
			purchase("control_1", "2020-01-09T12:00:00Z", 5),
			expo("control_1", "control", CUPED_EXPO),
			purchase("control_1", "2020-01-11T12:00:00Z", 7),
			expo("control_1", "control", "2020-01-12T12:00:00Z"),
			purchase("test_1", "2020-01-09T12:00:00Z", 6),
			expo("test_1", "test", CUPED_EXPO),
			purchase("test_1", "2020-01-11T12:00:00Z", 8),
		];
		const { control, test } = await cupedSums(events, SUM_PURCHASES, withCuped(2));
		expect(covariates(control)).toEqual([7, 5, 25, 35]);
		expect([test.sum, test.covariate_sum, test.covariate_sum_product]).toEqual([8, 6, 48]);
	});

	it("test_cuped_respects_conversion_window_for_post_values", async () => {
		const events = [
			...beforeAndAfter([
				["control_1", "control", 4, 10],
				["test_1", "test", 5, 20],
			]),
			purchase("control_1", "2020-01-12T13:00:00Z", 100),
			purchase("test_1", "2020-01-12T13:00:00Z", 100),
		];
		const metric = { ...SUM_PURCHASES, conversion_window: { value: 1, unit: "day" } };
		const { control, test } = await cupedSums(events, metric, withCuped(7));
		expect([control.sum, control.covariate_sum, control.covariate_sum_product]).toEqual([
			10, 4, 40,
		]);
		expect([test.sum, test.covariate_sum, test.covariate_sum_product]).toEqual([20, 5, 100]);
	});

	it("test_cuped_works_with_precomputed_exposures: PostHog's precomputation is its own, the direct case", async () => {
		const events = beforeAndAfter([
			["control_1", "control", 3, 10],
			["test_1", "test", 5, 20],
		]);
		const { control, test } = await cupedSums(events, SUM_PURCHASES, withCuped(7));
		expect([control.covariate_sum, test.covariate_sum]).toEqual([3, 5]);
	});

	it("test_cuped_query_uses_single_metric_events_scan", async () => {
		const events = [expo("control_1", "control", CUPED_EXPO), expo("test_1", "test", CUPED_EXPO)];
		const answer = await ask(
			events,
			{ window: CUPED_WINDOW, metric: SUM_PURCHASES, stats: withCuped(7) },
			CUPED_ASKED,
		);
		const sql = (answer.body.meta as Json).sql as string;
		expect(sql).not.toContain("pre_metric_events");
		expect(sql.split("metric_events AS (").length - 1).toBe(1);
	});

	it("test_cuped_adjusts_statistical_result: a lower p-value, a narrower interval", async () => {
		const events = correlated();
		const plain = await cupedSums(events, SUM_PURCHASES, FREQUENTIST);
		const adjusted = await cupedSums(events, SUM_PURCHASES, withCuped(7));
		// The sums PostHog's fixture makes, its covariates the purchases before.
		expect([plain.control.number_of_samples, plain.control.sum, plain.control.sum_squares]).toEqual(
			[60, 1830, 73810],
		);
		expect([plain.test.number_of_samples, plain.test.sum, plain.test.sum_squares]).toEqual([
			60, 1890, 77530,
		]);
		expect(covariates(adjusted.control)).toEqual([1830, 1830, 73810, 73810]);
		expect(covariates(adjusted.test)).toEqual([1890, 1830, 73810, 75640]);
		const width = (interval: unknown) => {
			const [low, high] = interval as [number, number];
			return high - low;
		};
		expect(adjusted.test.p_value as number).toBeLessThan(plain.test.p_value as number);
		expect(width(adjusted.test.confidence_interval)).toBeLessThan(
			width(plain.test.confidence_interval),
		);
		posthogs(plain.test.p_value, 0.7582258071287837);
		posthogs(plain.test.confidence_interval, [-0.1776552460301672, 0.2432290165219705]);
		// Each one's purchase after is theirs before, plus the effect: none of the variance is left.
		posthogs(adjusted.test.p_value, 0);
		posthogs(adjusted.test.confidence_interval, [0.03278680138052666, 0.03278696911127662]);
		expect(adjusted.test.significant).toBe(true);
	});

	it("test_cuped_adjusts_bayesian_statistical_result", async () => {
		const events = correlated();
		const plain = await cupedSums(events, SUM_PURCHASES, { method: "bayesian" });
		const adjusted = await cupedSums(events, SUM_PURCHASES, withCuped(7, "bayesian"));
		expect([adjusted.control.covariate_sum, adjusted.test.covariate_sum]).toEqual([1830, 1830]);
		const width = (interval: unknown) => {
			const [low, high] = interval as [number, number];
			return high - low;
		};
		expect(width(adjusted.test.credible_interval)).toBeLessThan(
			width(plain.test.credible_interval),
		);
		posthogs(plain.test.chance_to_win, 0.6211591029949526);
		posthogs(plain.test.credible_interval, [-0.17549710110111347, 0.24107087159291676]);
		posthogs(adjusted.test.chance_to_win, 1);
		posthogs(adjusted.test.credible_interval, [0.03278680224059034, 0.03278696825121294]);
	});

	it("test_cuped_handles_zero_pre_exposure_data", async () => {
		const { control, test } = await cupedSums(correlated(false), SUM_PURCHASES, withCuped(7));
		expect(covariates(control).slice(1)).toEqual([0, 0, 0]);
		expect(covariates(test).slice(1)).toEqual([0, 0, 0]);
		// No variance before, no adjustment: the plain test's.
		posthogs(test.p_value, 0.7582258071287837);
	});

	it("test_cuped_unique_session_metric_collects_distinct_covariates", async () => {
		const pageview = (person: string, at: string, session: string): Made => ({
			...ev(person, "$pageview", at, { [`$feature/${FLAG}`]: "ignored", $session_id: session }),
			session,
		});
		const events = [
			pageview("control_1", "2020-01-09T12:00:00Z", "c_1_pre_a"),
			pageview("control_1", "2020-01-09T12:05:00Z", "c_1_pre_b"),
			expo("control_1", "control", CUPED_EXPO),
			pageview("control_1", "2020-01-10T13:00:00Z", "c_1_post"),
			expo("control_2", "control", CUPED_EXPO),
			pageview("control_2", "2020-01-10T13:00:00Z", "c_2_post"),
			pageview("test_1", "2020-01-09T12:00:00Z", "t_1_pre"),
			expo("test_1", "test", CUPED_EXPO),
			pageview("test_1", "2020-01-10T13:00:00Z", "t_1_post_a"),
			pageview("test_1", "2020-01-10T13:05:00Z", "t_1_post_b"),
			pageview("test_2", "2020-01-09T12:00:00Z", "t_2_pre_a"),
			pageview("test_2", "2020-01-09T12:05:00Z", "t_2_pre_b"),
			expo("test_2", "test", CUPED_EXPO),
			pageview("test_2", "2020-01-10T13:00:00Z", "t_2_post"),
		];
		const metric = { type: "mean", source: { event: "$pageview", math: "unique_session" } };
		const { control, test } = await cupedSums(events, metric, withCuped(7));
		expect(covariates(control)).toEqual([2, 2, 4, 2]);
		expect(covariates(test)).toEqual([3, 3, 5, 4]);
	});

	describe("beyond PostHog's tests", () => {
		it("a sum in SQL: the same aggregate over the days before", async () => {
			const events = beforeAndAfter(
				[
					["control_1", "control", 3, 10],
					["control_2", "control", 4, 20],
					["test_1", "test", 5, 30],
					["test_2", "test", 6, 40],
				],
				"2020-01-08T12:00:00Z",
			);
			const metric = {
				type: "mean",
				source: {
					event: "purchase",
					math: "sql",
					math_sql: "sum(try_cast(properties.amount AS DOUBLE))",
				},
			};
			const { control, test } = await cupedSums(events, metric, withCuped(7));
			expect(covariates(control)).toEqual([30, 7, 25, 110]);
			expect(covariates(test)).toEqual([70, 11, 61, 390]);
		});

		it("clamped: the metric's values, not the covariate's", async () => {
			const events = beforeAndAfter(
				[
					["control_1", "control", 3, 10],
					["control_2", "control", 4, 20],
					["test_1", "test", 5, 30],
					["test_2", "test", 6, 40],
				],
				"2020-01-08T12:00:00Z",
			);
			const metric = { ...SUM_PURCHASES, upper_bound_percentile: 0.5 };
			const { control, test } = await cupedSums(events, metric, withCuped(7));
			// The pooled values 10, 20, 30, 40: the 50th percentile, `quantileExact`'s, is 30.
			expect(covariates(control)).toEqual([30, 7, 25, 3 * 10 + 4 * 20]);
			expect(covariates(test)).toEqual([60, 11, 61, 5 * 30 + 6 * 30]);
		});

		it("14 days unless said", async () => {
			const events = [
				purchase("control_1", "2019-12-28T12:00:00Z", 3),
				purchase("control_1", "2019-12-26T12:00:00Z", 100),
				expo("control_1", "control", CUPED_EXPO),
				expo("test_1", "test", CUPED_EXPO),
			];
			const { control } = await cupedSums(events, SUM_PURCHASES, {
				method: "frequentist",
				cuped: { enabled: true },
			});
			expect(control.covariate_sum).toBe(3);
		});

		it.each([
			["a threshold", { ...SUM_PURCHASES, threshold: 10 }],
			["a ratio", { type: "ratio", numerator: SUM_AMOUNT, denominator: { event: "purchase" } }],
			[
				"retention",
				{
					type: "retention",
					start: { event: "purchase" },
					completion: { event: "purchase" },
					retention_window: { start: 1, end: 7, unit: "day" },
				},
			],
		])("%s: refused, where PostHog leaves CUPED off", async (_name, metric) => {
			const refused = await ask(
				[],
				{ window: CUPED_WINDOW, metric, stats: withCuped(7) },
				CUPED_ASKED,
			);
			expect([refused.status, refused.body.attr]).toEqual([400, "stats.cuped"]);
		});

		it("a lookback of more than 30 days: refused, where PostHog takes 30", async () => {
			const refused = await ask(
				[],
				{ window: CUPED_WINDOW, metric: SUM_PURCHASES, stats: withCuped(31) },
				CUPED_ASKED,
			);
			expect(refused.status).toBe(400);
		});
	});
});

describe.skipIf(!hasDuckDb())("experiments, frequentist: test_frequentist_method.py", () => {
	it("test_frequentist_property_sum_metric: too few exposed for statistics", async () => {
		const got = await results(standard(), {
			window: TWO_WEEKS,
			metric: { type: "mean", source: SUM_AMOUNT },
			stats: FREQUENTIST,
		});
		const test = got.variant_results[0] as Sums & Json;
		expect([
			got.baseline.sum,
			got.baseline.number_of_samples,
			test.sum,
			test.number_of_samples,
		]).toEqual([20, 10, 20, 10]);
		expect(test).toMatchObject({
			method: "frequentist",
			confidence_interval: null,
			p_value: null,
			significant: null,
			validation_failures: ["not-enough-exposures"],
		});
	});

	it("test_sequential_testing_widens_ci_versus_fixed_horizon", async () => {
		const events: Made[] = [];
		for (const [variant, effect] of [
			["control", 0],
			["test", 5],
		] as const) {
			for (let i = 0; i < 60; i++) {
				const person = `user_${variant}_${i}`;
				events.push(expo(person, variant, "2020-01-02T12:00:00Z"));
				events.push(
					ev(person, "purchase", "2020-01-02T13:00:00Z", { amount: 10 + effect + (i % 3) }),
				);
			}
		}
		const ask = (stats: Json) =>
			results(
				events,
				{
					window: { from: "2020-01-01T00:00:00Z", to: "2020-01-05T00:00:00Z" },
					metric: { type: "mean", source: SUM_AMOUNT },
					stats,
				},
				{ now: "2020-01-03T12:00:00Z" },
			);
		const fixed = await ask(FREQUENTIST);
		const sequential = await ask({
			method: "frequentist",
			sequential: true,
			sequential_tuning_parameter: 5000,
		});
		// The sums PostHog's fixture makes.
		expect([
			fixed.baseline.number_of_samples,
			fixed.baseline.sum,
			fixed.baseline.sum_squares,
		]).toEqual([60, 660, 7300]);
		const [fixedTest, sequentialTest] = [fixed, sequential].map(
			(got) => got.variant_results[0] as Sums & Json,
		) as [Sums & Json, Sums & Json];
		expect([fixedTest.number_of_samples, fixedTest.sum, fixedTest.sum_squares]).toEqual([
			60, 960, 15400,
		]);
		const width = (given: unknown) => {
			const [low, high] = given as [number, number];
			return high - low;
		};
		expect(width(sequentialTest.confidence_interval)).toBeGreaterThan(
			width(fixedTest.confidence_interval),
		);
		posthogs(fixedTest.p_value, 0);
		posthogs(fixedTest.confidence_interval, [0.4207670936933631, 0.48832381539754594]);
		posthogs(sequentialTest.p_value, 2.3277598991268244e-25);
		posthogs(sequentialTest.confidence_interval, [0.3486549795554732, 0.5604359295354359]);
		expect([fixedTest.significant, sequentialTest.significant]).toEqual([true, true]);
	});
});

describe.skipIf(!hasDuckDb())("experiments' session properties: test_session_properties.py", () => {
	/** A session's page view; the exposure in a session of its own, as PostHog's tests have it. */
	const view = (person: string, variant: string, at: string, session: string): Made => ({
		...ev(person, "$pageview", at, { [`$feature/${FLAG}`]: variant, $session_id: session }),
		session,
	});
	const exposed = (person: string, variant: string, session: string): Made => ({
		...expo(person, variant, "2024-01-02T11:00:00Z", { $session_id: `${session}_exposure` }),
		session: `${session}_exposure`,
	});
	const DURATION = {
		event: "$pageview",
		math: "sum",
		math_property: "$session_duration",
		math_property_type: "session_properties",
	};
	const durations = (events: Made[], source: Json = DURATION) =>
		results(
			events,
			{ window: IN_2024, metric: { type: "mean", source }, stats: FREQUENTIST },
			IN_2024_ASKED,
		);
	const refusal = (metric: Json, stats: Json = FREQUENTIST) =>
		ask([], { window: IN_2024, metric, stats }, IN_2024_ASKED);

	it("test_session_duration_not_multiplied_across_events", async () => {
		const control = sessionId(1, "2024-01-02");
		const test = sessionId(2, "2024-01-02");
		const events = [
			exposed("control_user", "control", control),
			view("control_user", "control", "2024-01-02T12:00:00Z", control),
			view("control_user", "control", "2024-01-02T12:00:30Z", control),
			view("control_user", "control", "2024-01-02T12:01:00Z", control),
			exposed("test_user", "test", test),
			view("test_user", "test", "2024-01-02T12:00:00Z", test),
			view("test_user", "test", "2024-01-02T12:02:00Z", test),
		];
		const got = await durations(events);
		const variant = got.variant_results[0] as Sums;
		expect([got.baseline.sum, variant.sum]).toEqual([60, 120]);
		expect([got.baseline.number_of_samples, variant.number_of_samples]).toEqual([1, 1]);
	});

	it("test_multiple_sessions_per_user_sums_correctly", async () => {
		const [one, two] = [sessionId(1, "2024-01-02"), sessionId(2, "2024-01-02")];
		const events = [
			exposed("user", "test", one),
			view("user", "test", "2024-01-02T12:00:00Z", one),
			view("user", "test", "2024-01-02T12:01:00Z", one),
			view("user", "test", "2024-01-02T13:00:00Z", two),
			view("user", "test", "2024-01-02T13:02:00Z", two),
		];
		const variant = (await durations(events)).variant_results[0] as Sums;
		expect([variant.sum, variant.number_of_samples]).toEqual([180, 1]);
	});

	it("test_session_duration_backwards_compat_without_property_type", async () => {
		const session = sessionId(1, "2024-01-02");
		const events = [
			exposed("user", "test", session),
			view("user", "test", "2024-01-02T12:00:00Z", session),
			view("user", "test", "2024-01-02T12:01:00Z", session),
		];
		const { math_property_type: _, ...untyped } = DURATION;
		const variant = (await durations(events, untyped)).variant_results[0] as Sums;
		expect([variant.sum, variant.number_of_samples]).toEqual([60, 1]);
	});

	describe("beyond PostHog's tests", () => {
		it("a session from before the exposure is none; one exposed with no other session is no sample", async () => {
			const [before, after] = [sessionId(1, "2024-01-02"), sessionId(2, "2024-01-02")];
			const events = [
				view("early", "control", "2024-01-02T10:00:00Z", before),
				exposed("early", "control", before),
				view("early", "control", "2024-01-02T11:30:00Z", before),
				expo("late", "control", "2024-01-02T11:00:00Z"),
				view("late", "control", "2024-01-02T12:00:00Z", after),
				view("late", "control", "2024-01-02T12:00:40Z", after),
			];
			const got = await durations(events);
			expect([got.baseline.sum, got.baseline.number_of_samples]).toEqual([40, 1]);
		});

		it("page views, averaged over each one's sessions", async () => {
			const [one, two] = [sessionId(1, "2024-01-02"), sessionId(2, "2024-01-02")];
			const events = [
				exposed("user", "test", one),
				view("user", "test", "2024-01-02T12:00:00Z", one),
				view("user", "test", "2024-01-02T12:01:00Z", one),
				view("user", "test", "2024-01-02T12:02:00Z", one),
				view("user", "test", "2024-01-02T13:00:00Z", two),
			];
			const source = { ...DURATION, math: "avg", math_property: "$pageview_count" };
			const variant = (await durations(events, source)).variant_results[0] as Sums;
			expect([variant.sum, variant.number_of_samples]).toEqual([2, 1]);
		});

		it.each([
			[
				"a property no session has",
				{ ...DURATION, math_property: "$num_uniq_urls" },
				"metric.source.math_property",
			],
			["a count", { ...DURATION, math: "total", math_property: undefined }, "metric.source.math"],
		])("%s: refused", async (_name, source, attr) => {
			const refused = await refusal({ type: "mean", source });
			expect([refused.status, refused.body.attr]).toEqual([400, attr]);
		});

		it("CUPED: refused, where PostHog leaves it off", async () => {
			const refused = await refusal({ type: "mean", source: DURATION }, withCuped(7));
			expect([refused.status, refused.body.attr]).toEqual([400, "stats.cuped"]);
		});

		it("a ratio's side: refused", async () => {
			const refused = await refusal({
				type: "ratio",
				numerator: DURATION,
				denominator: { event: "$pageview" },
			});
			expect([refused.status, refused.body.attr]).toEqual([
				400,
				"metric.numerator.math_property_type",
			]);
		});
	});
});

describe.skipIf(!hasDuckDb())("experiments' activation: test_activation_config.py", () => {
	/** PostHog's fixture's flag exposure: its response and its flag, no `$feature/<flag>`. */
	const flagCalled = (person: string, variant: string, at: string): Made =>
		ev(person, "$feature_flag_called", at, {
			$feature_flag_response: variant,
			$feature_flag: FLAG,
		});
	const plain = (person: string, event: string, at: string) => ev(person, event, at);
	const ACTIVATED = { event: "activated" };
	const WINDOW = { from: "2020-01-01T00:00:00Z", to: "2020-01-10T00:00:00Z" };
	const ASKED: Asked = { now: "2020-01-10T12:00:00Z" };

	/** PostHog's `_seed_mean_scenario`. */
	function meanScenario(): Made[] {
		const events: Made[] = [];
		for (const [variant, extra] of [
			["control", 0],
			["test", 1],
		] as const) {
			for (let i = 0; i < 3; i++) {
				const user = `user_${variant}_${i}`;
				events.push(
					flagCalled(user, variant, "2020-01-02T12:00:00Z"),
					// Between the flag and the activation: not counted.
					plain(user, "purchase", "2020-01-02T12:10:00Z"),
					plain(user, "activated", "2020-01-02T12:30:00Z"),
					plain(user, "purchase", "2020-01-02T12:40:00Z"),
				);
				for (let j = 0; j < extra; j++)
					events.push(plain(user, "purchase", `2020-01-02T12:5${j}:00Z`));
			}
		}
		events.push(
			// The flag, never activated.
			flagCalled("user_flag_only", "control", "2020-01-02T12:00:00Z"),
			plain("user_flag_only", "purchase", "2020-01-02T12:10:00Z"),
			// Activated only before the flag.
			plain("user_pre_activation", "activated", "2020-01-02T11:00:00Z"),
			flagCalled("user_pre_activation", "control", "2020-01-02T12:00:00Z"),
			plain("user_pre_activation", "purchase", "2020-01-02T12:10:00Z"),
			// Both variants: `$multiple`.
			flagCalled("user_multi_variant", "control", "2020-01-02T12:00:00Z"),
			flagCalled("user_multi_variant", "test", "2020-01-02T12:05:00Z"),
			plain("user_multi_variant", "activated", "2020-01-02T12:30:00Z"),
			plain("user_multi_variant", "purchase", "2020-01-02T12:40:00Z"),
		);
		return events;
	}

	it("test_mean_metric_anchors_exposure_on_activation_event, and with PostHog's precomputation", async () => {
		expect(
			await sums(
				meanScenario(),
				{ window: WINDOW, activation: ACTIVATED, metric: PURCHASES, stats: FREQUENTIST },
				ASKED,
			),
		).toEqual({ control: [3, 3], test: [6, 3] });
	});

	it("test_funnel_metric_counts_conversions_after_activation_only", async () => {
		const events = ["control", "test"].flatMap((variant) => [
			flagCalled(`user_${variant}_converts`, variant, "2020-01-02T12:00:00Z"),
			plain(`user_${variant}_converts`, "activated", "2020-01-02T12:30:00Z"),
			plain(`user_${variant}_converts`, "purchase", "2020-01-02T12:40:00Z"),
			flagCalled(`user_${variant}_early`, variant, "2020-01-02T12:00:00Z"),
			plain(`user_${variant}_early`, "purchase", "2020-01-02T12:10:00Z"),
			plain(`user_${variant}_early`, "activated", "2020-01-02T12:30:00Z"),
		]);
		expect(
			await sums(
				events,
				{
					window: WINDOW,
					activation: ACTIVATED,
					metric: funnel([{ event: "purchase" }]),
					stats: FREQUENTIST,
				},
				ASKED,
			),
		).toEqual({ control: [1, 2], test: [1, 2] });
	});

	it("test_exposures_timeseries_counts_users_on_activation_day", async () => {
		const events = [
			flagCalled("user_control", "control", "2020-01-02T12:00:00Z"),
			plain("user_control", "activated", "2020-01-04T12:00:00Z"),
			flagCalled("user_control_flag_only", "control", "2020-01-02T12:00:00Z"),
			flagCalled("user_test", "test", "2020-01-02T12:00:00Z"),
			plain("user_test", "activated", "2020-01-02T13:00:00Z"),
		];
		const got = await exposures(events, { window: WINDOW, activation: ACTIVATED }, ASKED);
		expect(got.total_exposures).toEqual({ control: 1, test: 1 });
		const firstDay = (variant: string) => {
			const series = got.timeseries.find((one) => one.variant === variant);
			return series?.days[series.exposure_counts.indexOf(1)];
		};
		expect([firstDay("control"), firstDay("test")]).toEqual(["2020-01-04", "2020-01-02"]);
	});

	describe("beyond PostHog's tests", () => {
		it("an action, with its filters", async () => {
			const setup = async (flags: MemoryFlagStore, now: number) => {
				await flags.createAction(
					{
						name: "activated on pro",
						steps: [
							{
								event: "activated",
								properties: [{ key: "plan", value: "pro", operator: "exact", type: "event" }],
							},
						],
					},
					"admin",
					now,
				);
			};
			const events = [
				flagCalled("pro", "control", "2020-01-02T12:00:00Z"),
				ev("pro", "activated", "2020-01-02T12:30:00Z", { plan: "pro" }),
				plain("pro", "purchase", "2020-01-02T12:40:00Z"),
				flagCalled("free", "control", "2020-01-02T12:00:00Z"),
				ev("free", "activated", "2020-01-02T12:30:00Z", { plan: "free" }),
				plain("free", "purchase", "2020-01-02T12:40:00Z"),
			];
			const got = await results(
				events,
				{ window: WINDOW, activation: { action: 1 }, metric: PURCHASES, stats: FREQUENTIST },
				{ ...ASKED, setup },
			);
			expect([got.baseline.sum, got.baseline.number_of_samples]).toEqual([1, 1]);
		});

		it("with a custom exposure: refused, where PostHog leaves activation off", async () => {
			const refused = await ask(
				[],
				{
					window: WINDOW,
					activation: ACTIVATED,
					exposure: { event: "$pageview" },
					metric: PURCHASES,
				},
				ASKED,
			);
			expect([refused.status, refused.body.attr]).toEqual([400, "activation"]);
		});

		it("CUPED of a funnel: refused, where PostHog leaves it off", async () => {
			const refused = await ask(
				[],
				{
					window: WINDOW,
					activation: ACTIVATED,
					metric: funnel([{ event: "purchase" }]),
					stats: withCuped(7),
				},
				ASKED,
			);
			expect([refused.status, refused.body.attr]).toEqual([400, "stats.cuped"]);
		});
	});
});

interface Combination {
	breakdown_value: string[];
	baseline: Sums & Json;
	variants: Array<Sums & Json>;
}

/**
 * Each combination's `[n, sum]` for control and each other variant, by its
 * values joined with ` / `, in the answer's order; and the answer.
 */
async function combinations(events: Made[], question: Json, asked: Asked = {}) {
	const got = (await results(
		events,
		{ window: TWO_WEEKS, stats: FREQUENTIST, ...question },
		asked,
	)) as {
		baseline: Sums;
		variant_results: Array<Sums & Json>;
		breakdown_results: Combination[];
	};
	const cells = Object.fromEntries(
		got.breakdown_results.map((one) => [
			one.breakdown_value.join(" / "),
			[
				[one.baseline.number_of_samples, one.baseline.sum],
				...one.variants.map((variant) => [variant.number_of_samples, variant.sum]),
			],
		]),
	);
	return { got, cells };
}

const NULL_LABEL = "$$_posthog_breakdown_null_$$";
const BROWSER = { type: "event", property: "$browser" };
const OS = { type: "event", property: "$os" };
const COUNTRY = { type: "person", property: "country" };

/** An exposure with these properties, and these events after it, PostHog's breakdown fixtures. */
function exposedWith(
	person: string,
	variant: string,
	properties: Json,
	after: Array<[event: string, at: string, more?: Json]> = [],
	personProperties?: Json,
): Made[] {
	const withPerson = (made: Made): Made =>
		personProperties ? { ...made, person_properties: personProperties } : made;
	return [
		withPerson(expo(person, variant, "2020-01-02T12:00:00Z", properties)),
		...after.map(([event, at, more]) =>
			withPerson(ev(person, event, at, { [`$feature/${FLAG}`]: variant, ...properties, ...more })),
		),
	];
}

describe.skipIf(!hasDuckDb())("experiments' breakdowns: test_breakdown.py", () => {
	const AT = "2020-01-02T12:01:00Z";
	const SUMS = { type: "mean", source: SUM_AMOUNT };

	it("test_mean_metric_with_breakdown", async () => {
		const events = ["control", "test"].flatMap((variant) =>
			[0, 1, 2, 3].flatMap((i) => {
				const browser = i < 2 ? "Chrome" : "Safari";
				const amount = { control: [10, 20], test: [15, 25] }[variant]?.[i < 2 ? 0 : 1];
				return exposedWith(`user_${variant}_${i}`, variant, { $browser: browser }, [
					["purchase", AT, { amount }],
				]);
			}),
		);
		const { got, cells } = await combinations(events, { metric: SUMS, breakdowns: [BROWSER] });
		expect(cells).toEqual({
			Chrome: [
				[2, 20],
				[2, 30],
			],
			Safari: [
				[2, 40],
				[2, 50],
			],
		});
		// The overall results: every combination's sums.
		expect([got.baseline.sum, got.variant_results[0]?.sum]).toEqual([60, 80]);
	});

	it("test_mean_metric_breakdown_with_changing_property_values: the first exposure's", async () => {
		const events = [
			expo("user_control_changing", "control", "2020-01-02T12:00:00Z", { $browser: "Chrome" }),
			expo("user_control_changing", "control", "2020-01-02T13:00:00Z", { $browser: "Safari" }),
			ev("user_control_changing", "purchase", "2020-01-02T14:00:00Z", {
				amount: 100,
				$browser: "Safari",
			}),
			expo("user_control_consistent", "control", "2020-01-02T12:00:00Z", { $browser: "Firefox" }),
			ev("user_control_consistent", "purchase", "2020-01-02T14:00:00Z", { amount: 50 }),
		];
		const { cells } = await combinations(events, { metric: SUMS, breakdowns: [BROWSER] });
		// Test, which no one saw, is none in each.
		expect(cells).toEqual({
			Chrome: [
				[1, 100],
				[0, 0],
			],
			Firefox: [
				[1, 50],
				[0, 0],
			],
		});
	});

	it("test_funnel_metric_with_breakdown", async () => {
		const events = ["control", "test"].flatMap((variant) =>
			[0, 1, 2, 3, 4, 5].flatMap((i) => {
				const browser = i < 3 ? "Chrome" : "Safari";
				const completes = variant === "control" ? browser === "Chrome" : browser === "Safari";
				return exposedWith(
					`user_${variant}_${i}`,
					variant,
					{ $browser: browser },
					completes ? [["purchase", AT]] : [],
				);
			}),
		);
		const { got, cells } = await combinations(events, {
			metric: funnel([{ event: "purchase" }]),
			breakdowns: [BROWSER],
		});
		expect(cells).toEqual({
			Chrome: [
				[3, 3],
				[3, 0],
			],
			Safari: [
				[3, 0],
				[3, 3],
			],
		});
		expect(got.breakdown_results[0]?.baseline.step_counts).toEqual([3]);
		expect(got.baseline.step_counts).toEqual([3]);
	});

	it("test_ratio_metric_with_breakdown", async () => {
		const views = { control: [2, 5], test: [3, 4] } as const;
		const events = (["control", "test"] as const).flatMap((variant) =>
			[0, 1, 2, 3].flatMap((i) => {
				const browser = i < 2 ? "Chrome" : "Safari";
				const amount = variant === "control" ? 100 : 150;
				const count = views[variant][i < 2 ? 0 : 1];
				return exposedWith(`user_${variant}_${i}`, variant, { $browser: browser }, [
					["purchase", AT, { amount }],
					...Array.from({ length: count }, (): [string, string] => [
						"view_item",
						"2020-01-02T12:02:00Z",
					]),
				]);
			}),
		);
		const { got } = await combinations(events, {
			metric: { type: "ratio", numerator: SUM_AMOUNT, denominator: { event: "view_item" } },
			breakdowns: [BROWSER],
		});
		expect(
			got.breakdown_results.map((one) => [
				one.breakdown_value,
				[one.baseline.sum, one.baseline.denominator_sum],
				one.variants.map((variant) => [variant.sum, variant.denominator_sum]),
			]),
		).toEqual([
			[["Chrome"], [200, 4], [[300, 6]]],
			[["Safari"], [200, 10], [[300, 8]]],
		]);
	});

	it("test_mean_metric_with_null_breakdown_values: the null label, first", async () => {
		const events = [0, 1, 2, 3].flatMap((i) =>
			exposedWith(`user_control_${i}`, "control", i < 2 ? { $browser: "Chrome" } : {}, [
				["purchase", AT],
			]),
		);
		const { cells } = await combinations(events, { metric: PURCHASES, breakdowns: [BROWSER] });
		expect(cells).toEqual({
			[NULL_LABEL]: [
				[2, 2],
				[0, 0],
			],
			Chrome: [
				[2, 2],
				[0, 0],
			],
		});
	});

	it("test_mean_metric_with_winsorization_and_breakdown: each combination's own percentiles", async () => {
		const amounts = { control: [10, 20, 100, 200], test: [15, 25, 110, 210] } as const;
		const events = (["control", "test"] as const).flatMap((variant) =>
			[0, 1, 2, 3].flatMap((i) =>
				exposedWith(`user_${variant}_${i}`, variant, { $browser: i < 2 ? "Chrome" : "Safari" }, [
					["purchase", AT, { amount: amounts[variant][i] }],
				]),
			),
		);
		const metric = { ...SUMS, lower_bound_percentile: 0.05, upper_bound_percentile: 0.95 };
		const { cells } = await combinations(events, { metric, breakdowns: [BROWSER] });
		expect(cells).toEqual({
			Chrome: [
				[2, 30],
				[2, 40],
			],
			Safari: [
				[2, 300],
				[2, 320],
			],
		});
		// Beyond PostHog's test, which these bounds clamp nothing in: at the 50th, each
		// combination's own, 20 and 200, where everyone's would be 100 for both.
		const half = await combinations(events, {
			metric: { ...SUMS, upper_bound_percentile: 0.5 },
			breakdowns: [BROWSER],
		});
		expect(half.cells).toEqual({
			Chrome: [
				[2, 30],
				[2, 35],
			],
			Safari: [
				[2, 300],
				[2, 310],
			],
		});
	});

	const COMBOS = (i: number) => [i < 4 ? "Chrome" : "Safari", i % 2 === 0 ? "Windows" : "Mac"];

	it("test_mean_metric_with_two_breakdowns", async () => {
		const amount = {
			control: { "Chrome Windows": 10, "Chrome Mac": 15, "Safari Windows": 20, "Safari Mac": 25 },
			test: { "Chrome Windows": 12, "Chrome Mac": 18, "Safari Windows": 22, "Safari Mac": 28 },
		} as const;
		const events = (["control", "test"] as const).flatMap((variant) =>
			Array.from({ length: 8 }, (_, i) => {
				const [browser, os] = COMBOS(i) as [string, string];
				return exposedWith(`user_${variant}_${i}`, variant, { $browser: browser, $os: os }, [
					[
						"purchase",
						AT,
						{ amount: amount[variant][`${browser} ${os}` as keyof (typeof amount)["test"]] },
					],
				]);
			}).flat(),
		);
		const { cells } = await combinations(events, { metric: SUMS, breakdowns: [BROWSER, OS] });
		expect(cells).toEqual({
			"Chrome / Mac": [
				[2, 30],
				[2, 36],
			],
			"Chrome / Windows": [
				[2, 20],
				[2, 24],
			],
			"Safari / Mac": [
				[2, 50],
				[2, 56],
			],
			"Safari / Windows": [
				[2, 40],
				[2, 44],
			],
		});
		const limited = await combinations(events, {
			metric: SUMS,
			breakdowns: [BROWSER, OS],
			breakdown_limit: 1,
		});
		const other = "$$_posthog_breakdown_other_$$";
		expect(limited.cells).toEqual({
			"Chrome / Mac": cells["Chrome / Mac"],
			[`${other} / ${other}`]: [
				[6, 110],
				[6, 124],
			],
		});
		expect(limited.got.baseline).toMatchObject({ number_of_samples: 8, sum: 140 });
	});

	it.each(["ordered", "unordered"])(
		"%s attributes breakdowns to the counted funnel path",
		async (order) => {
			const events = [
				...exposedWith("buyer", "control", { $browser: "exposure" }, [
					["signup", AT, { $browser: "signup" }],
					["signup", "2020-01-02T12:02:00Z", { $browser: "repeat" }],
					["purchase", "2020-01-02T12:03:00Z", { $browser: "purchase" }],
					["purchase", "2020-01-02T12:04:00Z", { $browser: "later" }],
				]),
				...exposedWith("partial", "test", { $browser: "exposure" }, [
					["signup", AT, { $browser: "signup" }],
				]),
			];
			const read = async (mode: string, step?: number) =>
				(
					await combinations(events, {
						metric: funnel([{ event: "signup" }, { event: "purchase" }], { order }),
						breakdowns: [BROWSER],
						breakdown_attribution: mode,
						breakdown_attribution_step: step,
					})
				).cells;
			const all = [
				[1, 1],
				[1, 0],
			];
			expect(await read("step", 0)).toEqual({ exposure: all });
			expect(await read("first_touch")).toEqual({ exposure: all });
			expect(await read("step", 1)).toEqual({ signup: all });
			expect(await read("step", 2)).toEqual({
				purchase: [
					[1, 1],
					[0, 0],
				],
				[NULL_LABEL]: [
					[0, 0],
					[1, 0],
				],
			});
			expect(await read("last_touch")).toEqual({
				purchase: [
					[1, 1],
					[0, 0],
				],
				signup: [
					[0, 0],
					[1, 0],
				],
			});
		},
	);
	it("test_funnel_metric_with_two_breakdowns", async () => {
		const completes = (variant: string, browser: string, os: string, i: number) =>
			variant === "control"
				? (browser === "Chrome" && os === "Windows" && i % 3 < 2) ||
					(browser === "Chrome" && os === "Mac" && i % 3 === 0) ||
					(browser === "Safari" && os === "Windows")
				: (browser === "Chrome" && os === "Windows" && i % 3 === 0) ||
					(browser === "Chrome" && os === "Mac" && i % 3 < 2) ||
					(browser === "Safari" && os === "Mac");
		const events = ["control", "test"].flatMap((variant) =>
			Array.from({ length: 12 }, (_, i) => {
				const [browser, os] = [i < 6 ? "Chrome" : "Safari", i % 6 < 3 ? "Windows" : "Mac"];
				const person = `user_${variant}_${i}`;
				return [
					expo(person, variant, "2020-01-02T12:00:00Z", { $browser: browser, $os: os }),
					...(completes(variant, browser, os, i) ? [ev(person, "purchase", AT)] : []),
				];
			}).flat(),
		);
		const { cells } = await combinations(events, {
			metric: funnel([{ event: "purchase" }]),
			breakdowns: [BROWSER, OS],
		});
		expect(cells).toEqual({
			"Chrome / Mac": [
				[3, 1],
				[3, 2],
			],
			"Chrome / Windows": [
				[3, 2],
				[3, 1],
			],
			"Safari / Mac": [
				[3, 0],
				[3, 3],
			],
			"Safari / Windows": [
				[3, 3],
				[3, 0],
			],
		});
	});

	it("test_funnel_metric_breakdown_query_builds_without_ambiguity_error: an unordered funnel's", async () => {
		const answer = await ask([], {
			window: TWO_WEEKS,
			metric: funnel([{ event: "purchase" }], { order: "unordered" }),
			breakdowns: [BROWSER],
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	});

	it("test_ratio_metric_with_two_breakdowns", async () => {
		const views = {
			control: { "Chrome Windows": 2, "Chrome Mac": 3, "Safari Windows": 4, "Safari Mac": 5 },
			test: { "Chrome Windows": 3, "Chrome Mac": 2, "Safari Windows": 5, "Safari Mac": 4 },
		} as const;
		const events = (["control", "test"] as const).flatMap((variant) =>
			Array.from({ length: 8 }, (_, i) => {
				const [browser, os] = COMBOS(i) as [string, string];
				const count = views[variant][`${browser} ${os}` as keyof (typeof views)["test"]];
				return exposedWith(`user_${variant}_${i}`, variant, { $browser: browser, $os: os }, [
					["purchase", AT, { amount: variant === "control" ? 100 : 150 }],
					...Array.from({ length: count }, (): [string, string] => [
						"view_item",
						"2020-01-02T12:02:00Z",
					]),
				]);
			}).flat(),
		);
		const { got } = await combinations(events, {
			metric: { type: "ratio", numerator: SUM_AMOUNT, denominator: { event: "view_item" } },
			breakdowns: [BROWSER, OS],
		});
		expect(
			got.breakdown_results.map((one) => [
				one.breakdown_value.join(" / "),
				one.baseline.denominator_sum,
				one.variants[0]?.denominator_sum,
			]),
		).toEqual([
			["Chrome / Mac", 6, 4],
			["Chrome / Windows", 4, 6],
			["Safari / Mac", 10, 8],
			["Safari / Windows", 8, 10],
		]);
		expect(got.breakdown_results.map((one) => [one.baseline.sum, one.variants[0]?.sum])).toEqual(
			Array(4).fill([200, 300]),
		);
	});

	it("test_breakdown_validation_raises_error_for_more_than_three", async () => {
		const refused = await ask([], {
			window: TWO_WEEKS,
			metric: PURCHASES,
			breakdowns: [BROWSER, OS, { property: "$device_type" }, { property: "$country" }],
		});
		expect([refused.status, refused.body.attr]).toEqual([400, "breakdowns"]);
	});

	it("test_missing_variants_across_breakdown_combinations: none in the combinations test lacks", async () => {
		const events = [
			...Array.from({ length: 8 }, (_, i) => {
				const [browser, os] = COMBOS(i) as [string, string];
				return exposedWith(`user_control_${i}`, "control", { $browser: browser, $os: os }, [
					["purchase", AT, { amount: 10 }],
				]);
			}).flat(),
			...[0, 1, 2, 3].flatMap((i) =>
				exposedWith(
					`user_test_${i}`,
					"test",
					i < 2 ? { $browser: "Chrome", $os: "Windows" } : { $browser: "Safari", $os: "Mac" },
					[["purchase", AT, { amount: 15 }]],
				),
			),
		];
		const { cells } = await combinations(events, { metric: SUMS, breakdowns: [BROWSER, OS] });
		expect(cells).toEqual({
			"Chrome / Mac": [
				[2, 20],
				[0, 0],
			],
			"Chrome / Windows": [
				[2, 20],
				[2, 30],
			],
			"Safari / Mac": [
				[2, 20],
				[2, 30],
			],
			"Safari / Windows": [
				[2, 20],
				[0, 0],
			],
		});
	});

	const RETAINED = {
		type: "retention",
		start: { event: "signup" },
		completion: { event: "login" },
		retention_window: { start: 1, end: 7, unit: "day" },
		start_handling: "first_seen",
	};
	const signedUp = (returns: boolean, on = "2020-01-05T12:00:00Z"): Array<[string, string]> => [
		["signup", AT],
		...(returns ? [["login", on] as [string, string]] : []),
	];

	it("test_retention_metric_with_breakdown", async () => {
		const events = ["control", "test"].flatMap((variant) =>
			[0, 1, 2, 3].flatMap((i) =>
				exposedWith(
					`user_${variant}_${i}`,
					variant,
					{ $browser: i < 2 ? "Chrome" : "Safari" },
					signedUp(variant === "control" ? i <= 2 : i >= 2 || i === 0),
				),
			),
		);
		const { cells } = await combinations(events, { metric: RETAINED, breakdowns: [BROWSER] });
		expect(cells).toEqual({
			Chrome: [
				[2, 2],
				[2, 1],
			],
			Safari: [
				[2, 1],
				[2, 2],
			],
		});
	});

	it("test_retention_metric_with_two_breakdowns", async () => {
		const events = ["control", "test"].flatMap((variant) =>
			Array.from({ length: 8 }, (_, i) =>
				exposedWith(
					`user_${variant}_${i}`,
					variant,
					{ $browser: i < 4 ? "Chrome" : "Safari", $os: i % 2 === 0 ? "Mac" : "Windows" },
					signedUp(variant === "test" || i % 2 === 0),
				),
			).flat(),
		);
		const { cells } = await combinations(events, { metric: RETAINED, breakdowns: [BROWSER, OS] });
		expect(cells).toEqual({
			"Chrome / Mac": [
				[2, 2],
				[2, 2],
			],
			"Chrome / Windows": [
				[2, 0],
				[2, 2],
			],
			"Safari / Mac": [
				[2, 2],
				[2, 2],
			],
			"Safari / Windows": [
				[2, 0],
				[2, 2],
			],
		});
	});

	it("test_retention_metric_breakdown_with_missing_control_variant: none for control", async () => {
		const events = [
			...[0, 1].flatMap((i) =>
				exposedWith(`user_control_${i}`, "control", { $browser: "Chrome" }, signedUp(true)),
			),
			...["Chrome", "Safari"].flatMap((browser) =>
				[0, 1].flatMap((i) =>
					exposedWith(`user_test_${browser}_${i}`, "test", { $browser: browser }, signedUp(true)),
				),
			),
		];
		const { cells } = await combinations(events, { metric: RETAINED, breakdowns: [BROWSER] });
		expect(cells).toEqual({
			Chrome: [
				[2, 2],
				[2, 2],
			],
			Safari: [
				[0, 0],
				[2, 2],
			],
		});
	});

	/** A person's events, with their country as the events had it: PostHog's persons on events. */
	const fromCountry = (country: string | null) => (country === null ? {} : { country });

	it("test_mean_metric_with_person_property_breakdown", async () => {
		const events = ["control", "test"].flatMap((variant) =>
			[0, 1, 2, 3].flatMap((i) => {
				const country = i < 2 ? "US" : "UK";
				const amount = { control: [10, 20], test: [15, 25] }[variant]?.[i < 2 ? 0 : 1];
				return exposedWith(`user_${variant}_${i}`, variant, {}, [["purchase", AT, { amount }]], {
					country,
				});
			}),
		);
		const { cells } = await combinations(events, { metric: SUMS, breakdowns: [COUNTRY] });
		expect(cells).toEqual({
			UK: [
				[2, 40],
				[2, 50],
			],
			US: [
				[2, 20],
				[2, 30],
			],
		});
	});

	it("test_mean_metric_with_null_person_property_breakdown", async () => {
		const events = [
			...exposedWith(
				"user_control_with_country",
				"control",
				{},
				[["purchase", AT, { amount: 10 }]],
				fromCountry("US"),
			),
			...exposedWith(
				"user_control_no_country",
				"control",
				{},
				[["purchase", AT, { amount: 20 }]],
				fromCountry(null),
			),
		];
		const { cells } = await combinations(events, { metric: SUMS, breakdowns: [COUNTRY] });
		expect(Object.keys(cells)).toEqual([NULL_LABEL, "US"]);
		expect([cells[NULL_LABEL]?.[0], cells.US?.[0]]).toEqual([
			[1, 20],
			[1, 10],
		]);
	});

	it("test_funnel_metric_with_person_property_breakdown", async () => {
		const events = [0, 1, 2, 3].flatMap((i) =>
			exposedWith(
				`user_control_${i}`,
				"control",
				{},
				[
					["$pageview", AT],
					...(i % 2 === 0 ? [["purchase", "2020-01-02T12:02:00Z"] as [string, string]] : []),
				],
				{ country: i < 2 ? "US" : "UK" },
			),
		);
		const metric = funnel([{ event: "$pageview" }, { event: "purchase" }], {
			conversion_window: { value: 14, unit: "day" },
		});
		const { cells } = await combinations(events, { metric, breakdowns: [COUNTRY] });
		expect([cells.UK?.[0], cells.US?.[0]]).toEqual([
			[2, 1],
			[2, 1],
		]);
	});

	it("test_mean_metric_with_null_type_defaults_to_event_breakdown", async () => {
		const properties = { $browser: "Chrome", $current_url: "https://example.com" };
		const events = exposedWith("user_1", "control", properties, [["purchase", AT, { amount: 10 }]]);
		const { cells } = await combinations(events, {
			metric: SUMS,
			breakdowns: [{ type: "event", property: "$browser" }, { property: "$current_url" }],
		});
		expect(cells).toEqual({
			"Chrome / https://example.com": [
				[1, 10],
				[0, 0],
			],
		});
	});

	it("test_ratio_metric_with_person_property_breakdown", async () => {
		const events = ["control", "test"].flatMap((variant) =>
			[0, 1, 2, 3].flatMap((i) =>
				exposedWith(
					`user_${variant}_${i}`,
					variant,
					{},
					[
						["$pageview", AT],
						...(variant === "test" || i % 2 === 0
							? [["purchase", "2020-01-02T12:02:00Z"] as [string, string]]
							: []),
					],
					{ country: i < 2 ? "US" : "UK" },
				),
			),
		);
		const { got } = await combinations(events, {
			metric: {
				type: "ratio",
				numerator: { event: "purchase" },
				denominator: { event: "$pageview" },
			},
			breakdowns: [COUNTRY],
		});
		expect(
			got.breakdown_results.map((one) => [
				one.breakdown_value,
				[one.baseline.sum, one.baseline.denominator_sum],
				[one.variants[0]?.sum, one.variants[0]?.denominator_sum],
			]),
		).toEqual([
			[["UK"], [1, 2], [2, 2]],
			[["US"], [1, 2], [2, 2]],
		]);
	});

	it("test_retention_metric_with_person_property_breakdown", async () => {
		const events = ["control", "test"].flatMap((variant) =>
			[0, 1, 2, 3].flatMap((i) =>
				exposedWith(
					`user_${variant}_${i}`,
					variant,
					{},
					signedUp(variant === "test" || i % 2 === 0, "2020-01-03T12:01:00Z"),
					{ country: i < 2 ? "US" : "UK" },
				),
			),
		);
		const { cells } = await combinations(events, { metric: RETAINED, breakdowns: [COUNTRY] });
		expect(cells).toEqual({
			UK: [
				[2, 1],
				[2, 2],
			],
			US: [
				[2, 1],
				[2, 2],
			],
		});
	});

	it("beyond PostHog's tests: by a group's property, as the group is now", async () => {
		const setup = async (flags: MemoryFlagStore, now: number) => {
			await flags.seeGroupTypes(["organization"], now);
		};
		const inOrg = (made: Made, org: string): Made => ({ ...made, groups: { organization: org } });
		const events = [
			inOrg(expo("user_control_0", "control", "2020-01-02T12:00:00Z"), "acme"),
			inOrg(ev("user_control_0", "purchase", AT, { amount: 10 }), "acme"),
			inOrg(expo("user_control_1", "control", "2020-01-02T12:00:00Z"), "beta"),
			inOrg(ev("user_control_1", "purchase", AT, { amount: 20 }), "beta"),
			inOrg(expo("user_test_0", "test", "2020-01-02T12:00:00Z"), "acme"),
			inOrg(ev("user_test_0", "purchase", AT, { amount: 30 }), "acme"),
			expo("user_test_1", "test", "2020-01-02T12:00:00Z"),
		];
		const groups = [
			{ type: "organization", key: "acme", properties: { plan: "pro" }, at: "2020-01-01" },
			{ type: "organization", key: "beta", properties: { plan: "free" }, at: "2020-01-01" },
		];
		const { cells } = await combinations(
			events,
			{ metric: SUMS, breakdowns: [{ type: "group", property: "plan", group_type_index: 0 }] },
			{ setup, groups },
		);
		expect(cells).toEqual({
			[NULL_LABEL]: [
				[0, 0],
				[1, 0],
			],
			free: [
				[1, 20],
				[0, 0],
			],
			pro: [
				[1, 10],
				[1, 30],
			],
		});
	});

	it("test_person_property_breakdown_attribution_at_exposure", async () => {
		const events = [
			...exposedWith(
				"user_control",
				"control",
				{},
				[["purchase", "2020-01-02T12:02:00Z", { amount: 100 }]],
				{
					country: "US",
				},
			),
			...exposedWith(
				"user_test",
				"test",
				{},
				[["purchase", "2020-01-02T12:02:00Z", { amount: 150 }]],
				{
					country: "UK",
				},
			),
		];
		const { cells } = await combinations(events, { metric: SUMS, breakdowns: [COUNTRY] });
		expect(cells).toEqual({
			UK: [
				[0, 0],
				[1, 150],
			],
			US: [
				[1, 100],
				[0, 0],
			],
		});
	});
});

describe.skipIf(!hasDuckDb())("experiments' excluded variants: test_excluded_variants.py", () => {
	/** PostHog's test flag with a third variant: control, test and test-2, a third each. */
	const threeWays = async (flags: MemoryFlagStore, now: number) => {
		await flags.create(
			FLAG,
			{
				filters: experimentFlag([
					["control", 34],
					["test", 33],
					["test-2", 33],
				]),
			},
			"admin",
			now,
		);
	};
	const events = [
		...bought("2020-01-02", {
			user_control: ["control", [10]],
			user_test: ["test", [20]],
			user_test_2: ["test-2", [30]],
		}),
		// Exposed to test, then to the excluded test-2: test's alone, not `$multiple`.
		expo("user_both", "test", "2020-01-02T12:00:00Z"),
		expo("user_both", "test-2", "2020-01-02T13:00:00Z"),
	];
	const question = {
		window: TWO_WEEKS,
		variants: undefined,
		metric: { type: "mean", source: SUM_AMOUNT },
		stats: FREQUENTIST,
	};

	it.each([
		[
			"excluded_variant_dropped",
			["test-2"],
			[
				["control", 1, 10],
				["test", 2, 20],
			],
		],
		[
			"empty_exclusions: none, as unset",
			[],
			[
				["control", 1, 10],
				["test", 1, 20],
				["test-2", 1, 30],
			],
		],
	])("test_runner_variant_filtering, %s", async (_name, excluded, want) => {
		const got = await results(
			events,
			{ ...question, excluded_variants: excluded },
			{ setup: threeWays },
		);
		expect(
			[got.baseline, ...got.variant_results].map((variant) => [
				variant.key,
				variant.number_of_samples,
				variant.sum,
			]),
		).toEqual(want);
	});

	it("the split's check is of the rest", async () => {
		const many = [
			...Array.from({ length: 60 }, (_, i) =>
				expo(`user_c_${i}`, "control", "2024-01-02T00:00:00Z"),
			),
			...Array.from({ length: 40 }, (_, i) => expo(`user_t_${i}`, "test", "2024-01-02T00:00:00Z")),
		];
		const got = await exposures(
			many,
			{ window: WEEK, variants: undefined, excluded_variants: ["test-2"] },
			{ ...WEEK_ASKED, setup: threeWays },
		);
		expect(got.total_exposures).toEqual({ control: 60, test: 40 });
		const expected = got.sample_ratio_mismatch?.expected ?? {};
		expect(Object.keys(expected)).toEqual(["control", "test"]);
		expect((expected.control as number) + (expected.test as number)).toBeCloseTo(100, 10);
	});

	it.each([
		["a variant the flag has not", ["test-3"]],
		["every variant", ["control", "test", "test-2"]],
	])("%s: refused", async (_name, excluded) => {
		const refused = await ask(
			[],
			{ ...question, excluded_variants: excluded },
			{ setup: threeWays },
		);
		expect([refused.status, refused.body.attr]).toEqual([400, "excluded_variants"]);
	});

	it("control excluded: the baseline the first of the rest, as PostHog's", async () => {
		const got = await results(
			events,
			{ ...question, excluded_variants: ["control"] },
			{ setup: threeWays },
		);
		expect([got.baseline.key, got.variant_results.map((variant) => variant.key)]).toEqual([
			"test",
			["test-2"],
		]);
	});

	it("the baseline asked, excluded: refused", async () => {
		const refused = await ask(
			[],
			{ ...question, baseline: "control", excluded_variants: ["control"] },
			{ setup: threeWays },
		);
		expect([refused.status, refused.body.attr]).toEqual([400, "baseline"]);
	});
});

/** Each variant's users, 13 unless said, and what each did: PostHog's funnel tests' loops. */
function users(
	plan: Partial<Record<string, number>>,
	each: (person: string, variant: string, i: number) => Made[],
): Made[] {
	const events: Made[] = [];
	for (const [variant, count] of Object.entries(plan)) {
		for (let i = 0; i < (count ?? 13); i++)
			events.push(...each(`user_${variant}_${i}`, variant, i));
	}
	return events;
}

/** Successes and failures: what PostHog's funnel tests assert. */
async function converted(events: Made[], question: Json, asked: Asked = {}) {
	const got = await results(events, question, asked);
	const test = got.variant_results.find((variant) => variant.key === "test") as Sums;
	return {
		control: [got.baseline.sum, got.baseline.number_of_samples - got.baseline.sum],
		test: [test.sum, test.number_of_samples - test.sum],
	};
}

const funnel = (steps: Json[], more: Json = {}) => ({ type: "funnel", steps, ...more });
const at2024 = (time: string) => `2024-01-02T${time}:00Z`;
const IN_2024_ASKED: Asked = { now: "2024-01-01T12:00:00Z" };
/** Control's 8 of 13, test's 6 of 13: most of PostHog's funnel tests. */
const DEFAULT = { control: [8, 5], test: [6, 7] };
const succeeds = (variant: string, i: number) => i < (variant === "control" ? 8 : 6);

describe.skipIf(!hasDuckDb())("experiments' funnels: test_funnel_metric.py", () => {
	it("test_query_runner_funnel_metric: the exposure is the first step", async () => {
		const events = users({ control: 15, test: 15 }, (person, variant, i) => [
			expo(person, variant, "2020-01-02T12:00:00Z"),
			...(i < (variant === "control" ? 8 : 10)
				? [ev(person, "purchase", "2020-01-02T12:01:00Z", { [`$feature/${FLAG}`]: variant })]
				: []),
		]);
		events.push(
			ev("user_control_1", "purchase", "2020-01-03T12:01:00Z"),
			ev("user_test_1", "purchase", "2020-01-03T12:01:00Z"),
		);
		const got = await results(events, {
			window: TWO_WEEKS,
			metric: funnel([{ event: "purchase" }]),
			stats: FREQUENTIST,
		});
		expect(got.baseline).toMatchObject({ sum: 8, number_of_samples: 15, step_counts: [8] });
		expect(got.variant_results[0]).toMatchObject({
			sum: 10,
			number_of_samples: 15,
			step_counts: [10],
		});
	});

	it("test_query_runner_group_aggregation_funnel_metric: groups, and not the exposures without one", async () => {
		const events: Made[] = [];
		let group = 0;
		for (const [variant, plan] of [
			["control", [...Array(10).fill(true), ...Array(8).fill(false)]],
			["test", [...Array(12).fill(true), ...Array(6).fill(false)]],
		] as const) {
			for (const purchase of plan) {
				for (let u = 0; u < 5; u++) {
					const person = `user_${variant}_${group}_${u}`;
					const groups = { organization: `org:${group}` };
					events.push({ ...expo(person, variant, "2020-01-02T12:00:00Z"), groups });
					if (purchase) events.push({ ...ev(person, "purchase", "2020-01-02T12:01:00Z"), groups });
				}
				group++;
			}
		}
		for (let u = 0; u < 3; u++) {
			events.push(
				expo(`user_keyless_${u}`, "control", "2020-01-02T12:00:00Z"),
				ev(`user_keyless_${u}`, "purchase", "2020-01-02T12:01:00Z"),
			);
		}
		expect(
			await converted(
				events,
				{
					window: TWO_WEEKS,
					metric: funnel([{ event: "purchase" }]),
					aggregation_group_type_index: 0,
					stats: FREQUENTIST,
				},
				{
					setup: async (flags, now) => {
						await flags.seeGroupTypes(["organization"], now);
					},
				},
			),
		).toEqual({ control: [10, 8], test: [12, 6] });
	});

	it("test_funnel_metric_with_conversion_window: three years without one", async () => {
		const events = users({ control: 13, test: 13 }, (person, variant, i) => [
			expo(person, variant, at2024("12:00")),
			ev(person, "$pageview", at2024("13:00")),
			...(succeeds(variant, i)
				? [
						ev(
							person,
							"purchase",
							variant === "control" ? "2024-01-08T11:00:00Z" : "2024-01-08T12:30:00Z",
						),
					]
				: []),
		]);
		expect(
			await converted(
				events,
				{
					window: IN_2024,
					metric: funnel([{ event: "$pageview" }, { event: "purchase" }]),
					stats: FREQUENTIST,
				},
				IN_2024_ASKED,
			),
		).toEqual(DEFAULT);
	});

	it("test_funnel_metric_with_custom_conversion_window: 24 hours", async () => {
		const events = users({ control: 13, test: 13 }, (person, variant, i) => [
			expo(person, variant, at2024("12:00")),
			ev(person, "$pageview", at2024("13:00")),
			ev(
				person,
				"purchase",
				variant === "control"
					? i < 8
						? "2024-01-03T10:00:00Z"
						: "2024-01-03T14:00:00Z"
					: i < 6
						? "2024-01-03T10:30:00Z"
						: "2024-01-03T15:00:00Z",
			),
		]);
		const metric = funnel([{ event: "$pageview" }, { event: "purchase" }], {
			conversion_window: { value: 24, unit: "hour" },
		});
		expect(
			await converted(events, { window: IN_2024, metric, stats: FREQUENTIST }, IN_2024_ASKED),
		).toEqual(DEFAULT);
	});

	it("test_funnel_metric_with_action", async () => {
		const events = users({ control: 13, test: 13 }, (person, variant, i) => [
			expo(person, variant, at2024("12:00")),
			ev(person, "$pageview", at2024("12:01")),
			...(succeeds(variant, i) ? [ev(person, "purchase", at2024("12:02"))] : []),
		]);
		const setup = async (flags: MemoryFlagStore, now: number) => {
			await flags.createAction({ name: "purchase", steps: [{ event: "purchase" }] }, "admin", now);
		};
		expect(
			await converted(
				events,
				{
					window: IN_2024,
					metric: funnel([{ event: "$pageview" }, { action: 1 }]),
					stats: FREQUENTIST,
				},
				{ ...IN_2024_ASKED, setup },
			),
		).toEqual(DEFAULT);
	});

	it("test_funnel_metric_with_many_steps", async () => {
		const names = [
			"$pageview",
			"add to cart",
			"checkout started",
			"checkout completed",
			"survey submitted",
			"referral",
		];
		const events = users({ control: 13, test: 13 }, (person, variant, i) => {
			const done = succeeds(variant, i) ? 6 : variant === "control" ? 3 : 2;
			return [
				expo(person, variant, at2024("12:00")),
				...names.slice(0, done).map((name, k) => ev(person, name, at2024(`12:0${k + 1}`))),
			];
		});
		const metric = funnel(names.map((event) => ({ event })));
		expect(
			await converted(events, { window: IN_2024, metric, stats: FREQUENTIST }, IN_2024_ASKED),
		).toEqual(DEFAULT);
	});

	it("test_funnel_metric_with_step_property_filter", async () => {
		const events = users({ control: 13, test: 13 }, (person, variant, i) => [
			expo(person, variant, at2024("12:00")),
			ev(person, "$pageview", at2024("12:01"), { wizard_step: "step_1" }),
			...(succeeds(variant, i)
				? [ev(person, "$pageview", at2024("12:02"), { wizard_step: "step_2" })]
				: []),
		]);
		const step = (value: string) => ({
			event: "$pageview",
			filters: [{ key: "wizard_step", operator: "exact", value, type: "event" }],
		});
		expect(
			await converted(
				events,
				{ window: IN_2024, metric: funnel([step("step_1"), step("step_2")]), stats: FREQUENTIST },
				IN_2024_ASKED,
			),
		).toEqual(DEFAULT);
	});

	it("test_funnel_metric_with_multiple_similar_steps: one event is one step", async () => {
		const events = users({ control: 13, test: 13 }, (person, variant, i) => [
			expo(person, variant, at2024("12:00")),
			ev(person, "$pageview", at2024("12:01")),
			ev(person, "purchase", at2024("12:02")),
			...(succeeds(variant, i) ? [ev(person, "purchase", at2024("12:03"))] : []),
		]);
		const metric = funnel([{ event: "$pageview" }, { event: "purchase" }, { event: "purchase" }]);
		expect(
			await converted(events, { window: IN_2024, metric, stats: FREQUENTIST }, IN_2024_ASKED),
		).toEqual(DEFAULT);
	});

	it("test_funnel_metric_with_unordered_steps", async () => {
		const events = users({ control: 13, test: 13 }, (person, variant, i) => [
			expo(person, variant, at2024("12:00")),
			ev(person, "$pageview", at2024("12:01")),
			...(succeeds(variant, i) ? [ev(person, "purchase", at2024("12:02"))] : []),
		]);
		const metric = funnel([{ event: "$pageview" }, { event: "purchase" }], { order: "unordered" });
		expect(
			await converted(events, { window: IN_2024, metric, stats: FREQUENTIST }, IN_2024_ASKED),
		).toEqual(DEFAULT);
	});

	it("test_funnel_metric_ordered_vs_unordered_comparison", async () => {
		const events = users({ control: 13, test: 13 }, (person, variant, i) => {
			const [ordered, reversed] = variant === "control" ? [6, 11] : [5, 9];
			const steps =
				i < ordered
					? [ev(person, "$pageview", at2024("12:01")), ev(person, "purchase", at2024("12:02"))]
					: i < reversed
						? [ev(person, "purchase", at2024("12:01")), ev(person, "$pageview", at2024("12:02"))]
						: [ev(person, "$pageview", at2024("12:01"))];
			return [expo(person, variant, at2024("12:00")), ...steps];
		});
		const steps = [{ event: "$pageview" }, { event: "purchase" }];
		expect(
			await converted(
				events,
				{ window: IN_2024, metric: funnel(steps), stats: FREQUENTIST },
				IN_2024_ASKED,
			),
		).toEqual({ control: [6, 7], test: [5, 8] });
		expect(
			await converted(
				events,
				{ window: IN_2024, metric: funnel(steps, { order: "unordered" }), stats: FREQUENTIST },
				IN_2024_ASKED,
			),
		).toEqual({ control: [11, 2], test: [9, 4] });
	});

	it("test_funnel_metric_excludes_different_feature_flags", async () => {
		const flagged = (person: string, flag: string, variant: string, time: string): Made =>
			ev(person, "$feature_flag_called", at2024(time), {
				[`$feature/${flag}`]: variant,
				$feature_flag_response: variant,
				$feature_flag: flag,
			});
		const events = users({ control: 13, test: 13 }, (person, variant, i) => [
			flagged(person, "experiment-flag", variant, "12:00"),
			ev(person, "$pageview", at2024("12:01")),
			...(succeeds(variant, i) ? [ev(person, "purchase", at2024("12:02"))] : []),
		]);
		for (let i = 0; i < 10; i++) {
			events.push(
				flagged(`user_other_${i}`, "other-flag", i % 2 ? "test" : "control", "12:00"),
				ev(`user_other_${i}`, "$pageview", at2024("12:01")),
				ev(`user_other_${i}`, "purchase", at2024("12:02")),
			);
		}
		for (let i = 0; i < 5; i++) {
			events.push(
				flagged(`user_both_${i}`, "other-flag", "test", "11:59"),
				flagged(`user_both_${i}`, "experiment-flag", "control", "12:00"),
				ev(`user_both_${i}`, "$pageview", at2024("12:01")),
				...(i < 3 ? [ev(`user_both_${i}`, "purchase", at2024("12:02"))] : []),
			);
		}
		expect(
			await converted(
				events,
				{
					flag: "experiment-flag",
					window: IN_2024,
					metric: funnel([{ event: "$pageview" }, { event: "purchase" }]),
					stats: FREQUENTIST,
				},
				IN_2024_ASKED,
			),
		).toEqual({ control: [11, 7], test: [6, 7] });
	});

	it("test_funnel_metric_excludes_events_after_experiment_end_date", async () => {
		const events = users({ control: 13, test: 13 }, (person, variant, i) => [
			expo(person, variant, "2024-01-03T12:00:00Z"),
			ev(
				person,
				"purchase",
				succeeds(variant, i) ? "2024-01-05T12:00:00Z" : "2024-01-15T12:00:00Z",
			),
		]);
		expect(
			await converted(
				events,
				{
					window: { from: "2024-01-02T00:00:00Z", to: "2024-01-10T00:00:00Z" },
					metric: funnel([{ event: "purchase" }]),
					stats: FREQUENTIST,
				},
				IN_2024_ASKED,
			),
		).toEqual(DEFAULT);
	});

	it.each(["ordered", "unordered"])(
		"test_funnel_metric_events_after_exposure: %s",
		async (order) => {
			const events = users({ control: 13, test: 13 }, (person, variant, i) => {
				const [after, before] = variant === "control" ? [8, 11] : [6, 10];
				if (i < after) {
					return [
						expo(person, variant, at2024("12:00")),
						ev(person, "$pageview", at2024("12:01")),
						ev(person, "purchase", at2024("12:02")),
					];
				}
				if (i < before) {
					return [
						ev(person, "$pageview", at2024("11:58")),
						ev(person, "purchase", at2024("11:59")),
						expo(person, variant, at2024("12:00")),
					];
				}
				return [expo(person, variant, at2024("12:00")), ev(person, "$pageview", at2024("12:01"))];
			});
			const metric = funnel([{ event: "$pageview" }, { event: "purchase" }], { order });
			expect(
				await converted(events, { window: IN_2024, metric, stats: FREQUENTIST }, IN_2024_ASKED),
			).toEqual(DEFAULT);
		},
	);

	describe("only those whose conversion window has passed", () => {
		const asked: Asked = { now: "2020-01-15T12:00:00Z" };
		const question = {
			window: { from: "2020-01-01T00:00:00Z", to: "2020-01-15T00:00:00Z" },
			metric: funnel([{ event: "$pageview" }, { event: "purchase" }], {
				conversion_window: { value: 7, unit: "day" },
			}),
			only_matured: true,
		};
		const through = (person: string, variant: string, day: string, next: string): Made[] => [
			expo(person, variant, `${day}T12:00:00Z`),
			ev(person, "$pageview", `${next}T12:00:00Z`),
			ev(person, "purchase", `${next}T13:00:00Z`),
		];

		it("test_only_count_matured_users", async () => {
			const events = [
				...through("user_mature_control", "control", "2020-01-02", "2020-01-03"),
				expo("user_immature_control", "control", "2020-01-10T12:00:00Z"),
				ev("user_immature_control", "$pageview", "2020-01-10T13:00:00Z"),
				ev("user_immature_control", "purchase", "2020-01-10T14:00:00Z"),
				...through("user_mature_test", "test", "2020-01-02", "2020-01-03"),
			];
			expect(await sums(events, question, asked)).toEqual({ control: [1, 1], test: [1, 1] });
		});

		it("test_maturity_anchored_on_first_exposure", async () => {
			const events = [
				...through("user_reexposed_control", "control", "2020-01-02", "2020-01-03"),
				expo("user_reexposed_control", "control", "2020-01-12T12:00:00Z"),
				...through("user_reexposed_test", "test", "2020-01-02", "2020-01-03"),
				expo("user_reexposed_test", "test", "2020-01-12T12:00:00Z"),
			];
			expect(await sums(events, question, asked)).toEqual({ control: [1, 1], test: [1, 1] });
		});
	});
});

/** A ratio's `[sum, number_of_samples, denominator_sum]`, control's and test's. */
const checkout = (person: string, at: string) =>
	ev(person, "checkout completed", at, { [`$feature/${FLAG}`]: "ignored" });
const signup = (person: string, at: string) =>
	ev(person, "signup", at, { [`$feature/${FLAG}`]: "ignored" });
const CHECKOUTS = funnel([{ event: "checkout completed" }]);

/**
 * PostHog's `_create_correlated_funnel_data`: 60 a variant, the even ones
 * checking out before; after, by `(i × 7) % 100` against 90 or 30, and 5
 * more for test.
 */
function correlatedCheckouts(pre = true): Made[] {
	const events: Made[] = [];
	for (const [variant, bump] of [
		["control", 0],
		["test", 1],
	] as const) {
		for (let i = 0; i < 60; i++) {
			const person = `${FLAG}_${variant}_${i}`;
			const convertedBefore = i % 2 === 0;
			if (pre && convertedBefore) events.push(checkout(person, "2020-01-09T12:00:00Z"));
			events.push(expo(person, variant, CUPED_EXPO));
			const threshold = Math.trunc(((convertedBefore ? 0.9 : 0.3) + bump * 0.05) * 100);
			if ((i * 7) % 100 < threshold) events.push(checkout(person, "2020-01-10T13:00:00Z"));
		}
	}
	return events;
}

describe.skipIf(!hasDuckDb())(
	"experiments' CUPED, of a funnel: test_cuped_funnel_metric.py",
	() => {
		it("test_disabled_cuped_does_not_collect_covariate_columns", async () => {
			const events = ["control_1", "test_1"].flatMap((person) => [
				checkout(person, "2020-01-09T12:00:00Z"),
				expo(person, person.split("_")[0] as string, CUPED_EXPO),
				checkout(person, "2020-01-10T13:00:00Z"),
			]);
			const { control, test } = await cupedSums(events, CHECKOUTS, FREQUENTIST);
			expect([control.sum, test.sum]).toEqual([1, 1]);
			expect([control.covariate_sum, test.covariate_sum]).toEqual([undefined, undefined]);
		});

		it("test_cuped_funnel_metric_collects_covariate_columns", async () => {
			const events = [
				checkout("control_1", "2020-01-08T12:00:00Z"),
				expo("control_1", "control", CUPED_EXPO),
				checkout("control_1", "2020-01-10T13:00:00Z"),
				expo("control_2", "control", CUPED_EXPO),
				checkout("control_2", "2020-01-10T13:00:00Z"),
				checkout("test_1", "2020-01-08T12:00:00Z"),
				expo("test_1", "test", CUPED_EXPO),
				checkout("test_2", "2020-01-08T12:00:00Z"),
				expo("test_2", "test", CUPED_EXPO),
				checkout("test_2", "2020-01-10T13:00:00Z"),
			];
			const { control, test } = await cupedSums(events, CHECKOUTS, withCuped(7));
			expect(covariates(control)).toEqual([2, 1, 1, 1]);
			expect(covariates(test)).toEqual([1, 2, 2, 1]);
		});

		it("test_cuped_uses_pre_exposure_window_relative_to_first_exposure", async () => {
			const events = [
				checkout("control_1", "2020-01-07T12:00:00Z"),
				checkout("control_1", "2020-01-09T12:00:00Z"),
				expo("control_1", "control", CUPED_EXPO),
				checkout("control_1", "2020-01-11T12:00:00Z"),
				expo("control_1", "control", "2020-01-12T12:00:00Z"),
				checkout("test_1", "2020-01-09T12:00:00Z"),
				expo("test_1", "test", CUPED_EXPO),
				checkout("test_1", "2020-01-11T12:00:00Z"),
			];
			const { control, test } = await cupedSums(events, CHECKOUTS, withCuped(2));
			expect([control.sum, control.covariate_sum, control.covariate_sum_product]).toEqual([
				1, 1, 1,
			]);
			expect([test.sum, test.covariate_sum, test.covariate_sum_product]).toEqual([1, 1, 1]);
		});

		it("test_cuped_multi_step_funnel_uses_last_step_for_covariate", async () => {
			const events = [
				signup("control_1", "2020-01-08T12:00:00Z"),
				expo("control_1", "control", CUPED_EXPO),
				signup("control_1", "2020-01-10T13:00:00Z"),
				checkout("control_1", "2020-01-10T13:30:00Z"),
				checkout("control_2", "2020-01-08T12:00:00Z"),
				expo("control_2", "control", CUPED_EXPO),
				signup("control_2", "2020-01-10T13:00:00Z"),
				checkout("control_2", "2020-01-10T13:30:00Z"),
				expo("test_1", "test", CUPED_EXPO),
				signup("test_1", "2020-01-10T13:00:00Z"),
			];
			const metric = funnel([{ event: "signup" }, { event: "checkout completed" }]);
			const { control, test } = await cupedSums(events, metric, withCuped(7));
			expect([control.sum, control.covariate_sum, control.covariate_sum_product]).toEqual([
				2, 1, 1,
			]);
			expect([test.sum, test.covariate_sum, test.covariate_sum_product]).toEqual([0, 0, 0]);
		});

		it("test_cuped_query_uses_single_metric_events_scan", async () => {
			const events = [expo("control_1", "control", CUPED_EXPO), expo("test_1", "test", CUPED_EXPO)];
			const answer = await ask(
				events,
				{ window: CUPED_WINDOW, metric: CHECKOUTS, stats: withCuped(7) },
				CUPED_ASKED,
			);
			const sql = (answer.body.meta as Json).sql as string;
			expect(sql).not.toContain("pre_metric_events");
			expect(sql).not.toContain("pre_base_events");
			expect(sql.split(" AS (").filter((part) => part.endsWith("fev")).length).toBe(1);
		});

		it("test_cuped_unordered_funnel_disables_cuped: refused, where PostHog leaves it off", async () => {
			const refused = await ask(
				[],
				{
					window: CUPED_WINDOW,
					metric: funnel([{ event: "checkout completed" }], { order: "unordered" }),
					stats: withCuped(7),
				},
				CUPED_ASKED,
			);
			expect([refused.status, refused.body.attr]).toEqual([400, "stats.cuped"]);
		});

		it("test_cuped_handles_zero_pre_exposure_data", async () => {
			const { control, test } = await cupedSums(
				correlatedCheckouts(false),
				CHECKOUTS,
				withCuped(7),
			);
			expect(covariates(control).slice(1)).toEqual([0, 0, 0]);
			expect([test.covariate_sum, test.covariate_sum_product]).toEqual([0, 0]);
			posthogs(test.p_value, 0.4747087169373536);
		});

		it.each([
			[
				"frequentist",
				"confidence_interval",
				["p_value", 0.4747087169373536, 0.27792383679193833],
				[-0.19571111528681528, 0.4179333375090375],
				[-0.09075081196252023, 0.3129730341847424],
			],
			[
				"bayesian",
				"credible_interval",
				["chance_to_win", 0.7633552673099551, 0.8621520433090881],
				[-0.19255991098353964, 0.41478213320576185],
				[-0.08867417428445869, 0.3108963965066809],
			],
		] as const)(
			"test_cuped_adjusts_statistical_result: %s, a narrower interval",
			async (method, interval, [field, before, after], plainInterval, cupedInterval) => {
				const events = correlatedCheckouts();
				const plain = await cupedSums(events, CHECKOUTS, { method });
				const adjusted = await cupedSums(events, CHECKOUTS, withCuped(7, method));
				// The sums PostHog's fixture makes.
				expect([plain.control.number_of_samples, plain.control.sum]).toEqual([60, 36]);
				expect([plain.test.number_of_samples, plain.test.sum]).toEqual([60, 40]);
				expect(covariates(adjusted.control)).toEqual([36, 30, 30, 26]);
				expect(covariates(adjusted.test)).toEqual([40, 30, 30, 28]);
				const width = (given: unknown) => {
					const [low, high] = given as [number, number];
					return high - low;
				};
				expect(width(adjusted.test[interval])).toBeLessThan(width(plain.test[interval]));
				posthogs(plain.test[field], before);
				posthogs(adjusted.test[field], after);
				posthogs(plain.test[interval], [...plainInterval]);
				posthogs(adjusted.test[interval], [...cupedInterval]);
			},
		);
	},
);

async function ratios(events: Made[], question: Json, asked: Asked = IN_2024_ASKED) {
	const got = await results(events, question, asked);
	const test = got.variant_results.find((variant) => variant.key === "test") as Sums;
	const of = (sums: Sums) => [sums.sum, sums.number_of_samples, sums.denominator_sum];
	return { control: of(got.baseline), test: of(test) };
}

/** A user's exposure on 2024-01-02 and their events, each `[event, time, properties]`. */
function journey(
	person: string,
	variant: string,
	steps: Array<[string, string, Json?]>,
	exposed = "12:00",
): Made[] {
	return [
		expo(person, variant, at2024(exposed)),
		...steps.map(([event, time, properties]) =>
			ev(person, event, at2024(time), { [`$feature/${FLAG}`]: variant, ...properties }),
		),
	];
}

const ratio = (numerator: Json, denominator: Json, more: Json = {}) => ({
	type: "ratio",
	numerator,
	denominator,
	...more,
});
const PAGEVIEWS = { event: "pageview" };

describe.skipIf(!hasDuckDb())("experiments' ratios: test_ratio_metric.py", () => {
	it("test_basic_ratio_metric: revenue per purchase", async () => {
		const events = users({ control: 10, test: 10 }, (person, variant, i) => {
			const one = variant === "control" ? 3 : 4;
			const two = variant === "control" ? 6 : 8;
			const [amount1, amount2] = variant === "control" ? [10, 15] : [20, 10];
			const purchases =
				i < one
					? [ev(person, "purchase", "2020-01-02T12:01:00Z", { amount: amount1 })]
					: i < two
						? [1, 2].map((j) =>
								ev(person, "purchase", `2020-01-02T12:0${j}:00Z`, { amount: amount2 }),
							)
						: [];
			return [expo(person, variant, "2020-01-02T12:00:00Z"), ...purchases];
		});
		expect(
			await ratios(
				events,
				{
					window: TWO_WEEKS,
					metric: ratio(SUM_AMOUNT, { event: "purchase", math: "total" }),
					stats: FREQUENTIST,
				},
				{},
			),
		).toEqual({ control: [120, 10, 9], test: [160, 10, 12] });
	});

	it("test_ratio_metric_different_math_types: an average per session", async () => {
		const shopper = (
			person: string,
			variant: string,
			session: string,
			amounts: number[],
		): Made[] => [
			{ ...expo(person, variant, at2024("12:00")), session },
			{ ...ev(person, "pageview", at2024("12:01")), session },
			...amounts.map((amount, i) => ({
				...ev(person, "purchase", at2024(`12:0${2 + i}`), { amount }),
				session,
			})),
		];
		const events = [
			...shopper("control_1", "control", "session_c1", [20, 30]),
			...shopper("control_2", "control", "session_c2", [40]),
			...shopper("test_1", "test", "session_t1", [50, 60]),
			...shopper("test_2", "test", "session_t2", [80]),
		];
		expect(
			await ratios(events, {
				window: IN_2024,
				metric: ratio(
					{ event: "purchase", math: "avg", math_property: "amount" },
					{ event: "pageview", math: "unique_session" },
				),
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [65, 2, 2], test: [135, 2, 2] });
	});

	it("test_ratio_metric_with_conversion_window: an hour", async () => {
		const within = (person: string, variant: string, inside: boolean) =>
			journey(person, variant, [
				["pageview", inside ? "12:15" : "13:30"],
				["purchase", inside ? "12:30" : "14:00", { amount: 100 }],
			]);
		const events = [
			...within("control_1", "control", true),
			...within("control_2", "control", true),
			...within("control_3", "control", false),
			...within("test_1", "test", true),
			...within("test_2", "test", true),
			...within("test_3", "test", true),
		];
		expect(
			await ratios(events, {
				window: IN_2024,
				metric: ratio(SUM_AMOUNT, PAGEVIEWS, { conversion_window: { value: 1, unit: "hour" } }),
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [200, 3, 2], test: [300, 3, 3] });
	});

	it("test_matured_user_value_stable_across_re_exposure", async () => {
		const events = [
			expo("user_re_exposed", "control", "2020-01-02T00:00:00Z"),
			ev("user_re_exposed", "purchase", "2020-01-02T12:00:00Z", { amount: 25 }),
			ev("user_re_exposed", "pageview", "2020-01-02T12:00:00Z"),
			expo("user_re_exposed", "control", "2020-01-05T00:00:00Z"),
			ev("user_re_exposed", "purchase", "2020-01-05T12:00:00Z", { amount: 100 }),
			ev("user_re_exposed", "pageview", "2020-01-05T12:00:00Z"),
		];
		for (const now of ["2020-01-04T00:00:00Z", "2020-01-07T00:00:00Z"]) {
			const got = await results(
				events,
				{
					window: { from: "2020-01-01T00:00:00Z", to: "2020-01-15T00:00:00Z" },
					metric: ratio(SUM_AMOUNT, PAGEVIEWS, { conversion_window: { value: 1, unit: "day" } }),
					only_matured: true,
				},
				{ now },
			);
			expect([got.baseline.sum, got.baseline.denominator_sum], now).toEqual([25, 1]);
		}
	});

	it("test_ratio_metric_zero_denominator: no denominator, no statistics", async () => {
		const events = [
			...journey("control_1", "control", [["purchase", "12:01", { amount: 50 }]]),
			...journey("control_2", "control", [["purchase", "12:01", { amount: 50 }]]),
			...journey("test_1", "test", [
				["purchase", "12:01", { amount: 50 }],
				["special_event", "12:02"],
			]),
			...journey("test_2", "test", [
				["purchase", "12:01", { amount: 50 }],
				["special_event", "12:02"],
			]),
		];
		const question = {
			window: IN_2024,
			metric: ratio(SUM_AMOUNT, { event: "special_event" }),
			stats: FREQUENTIST,
		};
		expect(await ratios(events, question)).toEqual({ control: [100, 2, 0], test: [100, 2, 2] });
		const got = await results(events, question, IN_2024_ASKED);
		expect(got.baseline.validation_failures).toEqual(
			expect.arrayContaining(["not-enough-exposures", "not-enough-metric-data"]),
		);
	});

	it("test_ratio_metric_same_event_different_properties", async () => {
		const order = (person: string, variant: string, orders: Array<[number, number]>) =>
			journey(
				person,
				variant,
				orders.map(([revenue, quantity], i) => ["purchase", `12:0${i + 1}`, { revenue, quantity }]),
			);
		const events = [
			...order("control_1", "control", [
				[10, 5],
				[20, 8],
			]),
			...order("control_2", "control", [[30, 10]]),
			...order("test_1", "test", [
				[50, 5],
				[60, 6],
			]),
			...order("test_2", "test", [[80, 8]]),
		];
		expect(
			await ratios(events, {
				window: IN_2024,
				metric: ratio(
					{ event: "purchase", math: "sum", math_property: "revenue" },
					{ event: "purchase", math: "sum", math_property: "quantity" },
				),
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [60, 2, 23], test: [190, 2, 19] });
	});

	it("test_ratio_metric_action_and_event_sources", async () => {
		const visit = (person: string, variant: string, amount: number, pageviews: number) =>
			journey(person, variant, [
				...(amount > 0 ? [["purchase", "12:01", { amount }] as [string, string, Json]] : []),
				...Array.from({ length: pageviews }, () => ["pageview", "12:02"] as [string, string]),
			]);
		const events = [
			...visit("control_1", "control", 50, 2),
			...visit("control_2", "control", 0, 3),
			...visit("control_3", "control", 75, 1),
			...visit("test_1", "test", 100, 4),
			...visit("test_2", "test", 150, 2),
			...visit("test_3", "test", 0, 5),
		];
		const setup = async (flags: MemoryFlagStore, now: number) => {
			await flags.createAction({ name: "purchase", steps: [{ event: "purchase" }] }, "admin", now);
		};
		expect(
			await ratios(
				events,
				{
					window: IN_2024,
					metric: ratio({ action: 1, math: "sum", math_property: "amount" }, PAGEVIEWS),
					stats: FREQUENTIST,
				},
				{ ...IN_2024_ASKED, setup },
			),
		).toEqual({ control: [125, 3, 6], test: [250, 3, 11] });
	});

	it("test_only_count_matured_users", async () => {
		const events = [
			expo("user_mature_control", "control", "2020-01-02T12:00:00Z"),
			ev("user_mature_control", "purchase", "2020-01-03T12:00:00Z", { amount: 50 }),
			ev("user_mature_control", "purchase", "2020-01-04T12:00:00Z", { amount: 30 }),
			expo("user_immature_control", "control", "2020-01-10T12:00:00Z"),
			ev("user_immature_control", "purchase", "2020-01-10T13:00:00Z", { amount: 100 }),
			expo("user_mature_test", "test", "2020-01-02T12:00:00Z"),
			ev("user_mature_test", "purchase", "2020-01-03T12:00:00Z", { amount: 75 }),
		];
		const got = await results(
			events,
			{
				window: { from: "2020-01-01T00:00:00Z", to: "2020-01-15T00:00:00Z" },
				metric: ratio(
					SUM_AMOUNT,
					{ event: "purchase" },
					{ conversion_window: { value: 7, unit: "day" } },
				),
				only_matured: true,
			},
			{ now: "2020-01-15T12:00:00Z" },
		);
		expect([got.baseline.number_of_samples, got.variant_results[0]?.number_of_samples]).toEqual([
			1, 1,
		]);
	});

	describe("each side clamped on its own", () => {
		const seeds: Array<[string, string, number, number]> = [
			["control_1", "control", 100, 50],
			...Array.from({ length: 8 }, (_, i): [string, string, number, number] => [
				`control_${i + 2}`,
				"control",
				100,
				2,
			]),
			["control_10", "control", 200, 5],
			...Array.from({ length: 9 }, (_, i): [string, string, number, number] => [
				`test_${i + 1}`,
				"test",
				100,
				2,
			]),
			["test_10", "test", 5000, 2],
		];
		const events = seeds.flatMap(([person, variant, amount, pageviews]) =>
			journey(person, variant, [
				["purchase", "12:01", { amount }],
				...Array.from({ length: pageviews }, () => ["pageview", "12:02"] as [string, string]),
			]),
		);
		const capped = { upper_bound_percentile: 0.9 };

		it("test_outlier_handling_numerator_only", async () => {
			expect(
				await ratios(events, {
					window: IN_2024,
					metric: ratio(SUM_AMOUNT, PAGEVIEWS, { numerator_outlier_handling: capped }),
					stats: FREQUENTIST,
				}),
			).toEqual({ control: [1100, 10, 71], test: [1100, 10, 20] });
		});

		it("test_outlier_handling_numerator_and_denominator_independent", async () => {
			expect(
				await ratios(events, {
					window: IN_2024,
					metric: ratio(SUM_AMOUNT, PAGEVIEWS, {
						numerator_outlier_handling: capped,
						denominator_outlier_handling: capped,
					}),
					stats: FREQUENTIST,
				}),
			).toEqual({ control: [1100, 10, 26], test: [1100, 10, 20] });
		});
	});
});

/** A retention's `[number_of_samples, sum]`, each variant's, by key. */
async function retained(events: Made[], question: Json, asked: Asked = IN_2024_ASKED) {
	const got = await results(events, question, asked);
	const row = (sums: Sums) => [sums.number_of_samples, sums.sum];
	const out: Record<string, number[]> = { [got.baseline.key]: row(got.baseline) };
	for (const variant of got.variant_results) out[variant.key] = row(variant);
	for (const variant of [got.baseline, ...got.variant_results]) {
		// Retention is a ratio of those who started: a denominator of 1 each.
		expect(variant.denominator_sum).toBe(variant.number_of_samples);
	}
	return out;
}

const retention = (start: Json | "exposure", completion: Json, window: Json, more: Json = {}) => ({
	type: "retention",
	start,
	completion,
	retention_window: window,
	...more,
});
const days = (start: number, end: number) => ({ start, end, unit: "day" });

describe.skipIf(!hasDuckDb())("experiments' retention: test_retention_metric.py", () => {
	it("test_basic_retention_calculation", async () => {
		const events = users({ control: 10, test: 10 }, (person, variant, i) => {
			const [signups, logins] = variant === "control" ? [6, 4] : [8, 6];
			return [
				expo(person, variant, "2020-01-02T12:00:00Z"),
				...(i < signups ? [ev(person, "signup", "2020-01-02T12:01:00Z")] : []),
				...(i < logins ? [ev(person, "login", "2020-01-05T12:00:00Z")] : []),
			];
		});
		expect(
			await retained(
				events,
				{
					window: TWO_WEEKS,
					metric: retention({ event: "signup" }, { event: "login" }, days(1, 7)),
					stats: FREQUENTIST,
				},
				{},
			),
		).toEqual({ control: [6, 4], test: [8, 6] });
	});

	it("test_retention_window_boundaries: both ends included", async () => {
		const returning = (person: string, variant: string, offset: number | null): Made[] => [
			...journey(person, variant, [["signup", "12:01"]]),
			...(offset === null
				? []
				: [ev(person, "return_visit", `2024-01-${String(2 + offset).padStart(2, "0")}T12:01:00Z`)]),
		];
		const events = [
			...[5, 7, 10, 13, 14, 20, null].flatMap((offset, i) =>
				returning(`control_${i + 1}`, "control", offset),
			),
			...[6, 7, 9, 12, 13, 14, null].flatMap((offset, i) =>
				returning(`test_${i + 1}`, "test", offset),
			),
		];
		expect(
			await retained(events, {
				window: IN_2024,
				metric: retention({ event: "signup" }, { event: "return_visit" }, days(7, 14)),
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [7, 4], test: [7, 5] });
	});

	it.each(["first_seen", "last_seen"])(
		"test_retention_first_seen_vs_last_seen: %s",
		async (handling) => {
			const twice = (person: string, variant: string) => [
				expo(person, variant, at2024("12:00")),
				ev(person, "signup", at2024("12:01")),
				ev(person, "signup", "2024-01-05T12:01:00Z"),
				ev(person, "purchase", "2024-01-08T12:01:00Z"),
			];
			const events = [
				...twice("control_1", "control"),
				...twice("control_2", "control"),
				...twice("test_1", "test"),
				...twice("test_2", "test"),
			];
			expect(
				await retained(events, {
					window: IN_2024,
					metric: retention({ event: "signup" }, { event: "purchase" }, days(1, 7), {
						start_handling: handling,
					}),
					stats: FREQUENTIST,
				}),
			).toEqual({ control: [2, 2], test: [2, 2] });
		},
	);

	it("test_retention_with_conversion_window: the start within two hours of exposure", async () => {
		const user = (person: string, variant: string, hours: number, returns: boolean): Made[] => {
			const signup = Date.parse(at2024("12:00")) + hours * 3_600_000;
			return [
				expo(person, variant, at2024("12:00")),
				ev(person, "signup", new Date(signup).toISOString()),
				...(returns ? [ev(person, "return_visit", "2024-01-04T14:00:00Z")] : []),
			];
		};
		const events = [
			...user("control_1", "control", 1, true),
			...user("control_2", "control", 1.5, true),
			...user("control_3", "control", 3, true),
			...user("control_4", "control", 0.5, false),
			...user("test_1", "test", 1, true),
			...user("test_2", "test", 2, true),
			...user("test_3", "test", 2.5, true),
		];
		expect(
			await retained(events, {
				window: IN_2024,
				metric: retention({ event: "signup" }, { event: "return_visit" }, days(1, 3), {
					conversion_window: { value: 2, unit: "hour" },
				}),
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [3, 2], test: [2, 2] });
	});

	it("test_retention_no_completion_events", async () => {
		const events = [
			...[1, 2, 3].flatMap((i) => journey(`control_${i}`, "control", [["signup", "12:01"]])),
			...[1, 2, 3, 4].flatMap((i) => journey(`test_${i}`, "test", [["signup", "12:01"]])),
		];
		expect(
			await retained(events, {
				window: IN_2024,
				metric: retention({ event: "signup" }, { event: "purchase" }, days(1, 7)),
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [3, 0], test: [4, 0] });
	});

	it("test_retention_multiple_variants", async () => {
		const opened = (person: string, variant: string, completes: boolean): Made[] => [
			...journey(person, variant, [["app_open", "12:01"]]),
			...(completes ? [ev(person, "feature_used", "2024-01-05T12:00:00Z")] : []),
		];
		const plan: Array<[string, boolean[]]> = [
			["control", [true, true, true, false, false]],
			["test_a", [true, true, true, false]],
			["test_b", [true, true, true, true, true, false]],
		];
		const events = plan.flatMap(([variant, list]) =>
			list.map((completes, i) => opened(`${variant}_${i + 1}`, variant, completes)).flat(),
		);
		expect(
			await retained(events, {
				variants: ["control", "test_a", "test_b"],
				window: IN_2024,
				metric: retention({ event: "app_open" }, { event: "feature_used" }, days(1, 7)),
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [5, 3], test_a: [4, 3], test_b: [6, 5] });
	});

	it("test_retention_day_zero_same_day_as_start", async () => {
		const user = (person: string, variant: string, hours: number | null): Made[] => [
			expo(person, variant, at2024("10:00")),
			ev(person, "signup", at2024("10:00")),
			...(hours === null
				? []
				: [
						ev(
							person,
							"first_action",
							new Date(Date.parse(at2024("10:00")) + hours * 3_600_000).toISOString(),
						),
					]),
		];
		const events = [
			...[2, 8, 13, 24, null].flatMap((hours, i) => user(`control_${i + 1}`, "control", hours)),
			...[1, 5, 24, 48].flatMap((hours, i) => user(`test_${i + 1}`, "test", hours)),
		];
		expect(
			await retained(events, {
				window: IN_2024,
				metric: retention({ event: "signup" }, { event: "first_action" }, days(0, 0)),
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [5, 3], test: [4, 2] });
	});

	it.each([
		["first_seen", 0, 0, 1, 1],
		["last_seen", 0, 0, 0, 0],
		["first_seen", 1, 1, 1, 0],
	])(
		"test_retention_same_start_and_completion_event_excludes_self: %s [%i, %i]",
		async (handling, start, end, control, test) => {
			const viewed = (person: string, variant: string, times: string[]): Made[] => [
				expo(person, variant, at2024("09:00")),
				...times.map((time) => ev(person, "page_view", time.includes("T") ? time : at2024(time))),
			];
			const events = [
				...viewed("control_repeat_same_day", "control", ["10:00", "14:00"]),
				...viewed("control_single", "control", ["10:00"]),
				...viewed("control_repeat_next_day", "control", ["10:00", "2024-01-03T10:00:00Z"]),
				...viewed("test_repeat_same_day", "test", ["10:00", "11:00"]),
				...viewed("test_single", "test", ["10:00"]),
			];
			expect(
				await retained(events, {
					window: IN_2024,
					metric: retention({ event: "page_view" }, { event: "page_view" }, days(start, end), {
						start_handling: handling,
					}),
					stats: FREQUENTIST,
				}),
			).toEqual({ control: [3, control], test: [2, test] });
		},
	);

	it("test_retention_hour_based_same_hour", async () => {
		const user = (
			person: string,
			variant: string,
			minute: number,
			after: number | null,
		): Made[] => {
			const start = Date.parse(at2024("10:00")) + minute * 60_000;
			return [
				expo(person, variant, new Date(start).toISOString()),
				ev(person, "session_start", new Date(start).toISOString()),
				...(after === null
					? []
					: [ev(person, "key_action", new Date(start + after * 60_000).toISOString())]),
			];
		};
		const events = [
			...user("control_1", "control", 10, 5),
			...user("control_2", "control", 15, 30),
			...user("control_3", "control", 55, 4),
			...user("control_4", "control", 59, 2),
			...user("control_5", "control", 30, null),
			...user("test_1", "test", 0, 0),
			...user("test_2", "test", 20, 39),
			...user("test_3", "test", 45, 60),
		];
		expect(
			await retained(events, {
				window: IN_2024,
				metric: retention(
					{ event: "session_start" },
					{ event: "key_action" },
					{ start: 0, end: 0, unit: "hour" },
				),
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [5, 3], test: [3, 2] });
	});

	it("test_retention_multiple_completions_in_window: retained once", async () => {
		const bought = (person: string, variant: string, offsets: number[]): Made[] => [
			...journey(person, variant, [["signup", "12:01"]]),
			...offsets.map((offset) =>
				ev(person, "purchase", `2024-01-${String(2 + offset).padStart(2, "0")}T14:00:00Z`),
			),
		];
		const events = [
			...[[3, 5, 7], [2, 4, 6], [1, 1, 1], [4], [], [10, 12]].flatMap((offsets, i) =>
				bought(`control_${i + 1}`, "control", offsets),
			),
			...[[1, 3, 5, 7], [2], []].flatMap((offsets, i) => bought(`test_${i + 1}`, "test", offsets)),
		];
		expect(
			await retained(events, {
				window: IN_2024,
				metric: retention({ event: "signup" }, { event: "purchase" }, days(1, 7)),
				stats: FREQUENTIST,
			}),
		).toEqual({ control: [6, 4], test: [3, 2] });
	});

	it("test_retention_start_event_before_exposure_not_excluded", async () => {
		const events = users({ control: 3, test: 3 }, (person, variant, i) => [
			ev(person, "action_performed", "2020-01-01T10:00:00Z"),
			expo(person, variant, "2020-01-02T12:00:00Z"),
			ev(person, "action_performed", "2020-01-02T12:01:00Z"),
			...(variant === "test" || i < 2
				? [ev(person, "action_performed", "2020-01-05T12:00:00Z")]
				: []),
		]);
		expect(
			await retained(
				events,
				{
					window: TWO_WEEKS,
					metric: retention(
						{ event: "action_performed" },
						{ event: "action_performed" },
						days(1, 7),
					),
					stats: FREQUENTIST,
				},
				{},
			),
		).toEqual({ control: [3, 2], test: [3, 3] });
	});

	describe("only those whose retention window has passed", () => {
		const window = { from: "2020-01-01T00:00:00Z", to: "2020-01-25T00:00:00Z" };
		const asked: Asked = { now: "2020-01-25T12:00:00Z" };

		it("test_only_count_matured_users", async () => {
			const events = [
				expo("user_mature_control", "control", "2020-01-02T12:00:00Z"),
				ev("user_mature_control", "signup", "2020-01-03T12:00:00Z"),
				ev("user_mature_control", "login", "2020-01-06T12:00:00Z"),
				expo("user_immature_control", "control", "2020-01-20T12:00:00Z"),
				ev("user_immature_control", "signup", "2020-01-20T13:00:00Z"),
				ev("user_immature_control", "login", "2020-01-22T12:00:00Z"),
				expo("user_mature_test", "test", "2020-01-02T12:00:00Z"),
				ev("user_mature_test", "signup", "2020-01-03T12:00:00Z"),
				ev("user_mature_test", "login", "2020-01-06T12:00:00Z"),
			];
			const metric = retention({ event: "signup" }, { event: "login" }, days(1, 7), {
				conversion_window: { value: 3, unit: "day" },
			});
			expect(await retained(events, { window, metric, only_matured: true }, asked)).toEqual({
				control: [1, 1],
				test: [1, 1],
			});
		});

		it("test_only_count_matured_users_without_conversion_window", async () => {
			const events = [
				expo("user_mature_control", "control", "2020-01-02T12:00:00Z"),
				ev("user_mature_control", "signup", "2020-01-02T12:01:00Z"),
				ev("user_mature_control", "login", "2020-01-09T12:01:00Z"),
				expo("user_immature_control", "control", "2020-01-22T12:00:00Z"),
				ev("user_immature_control", "signup", "2020-01-22T12:01:00Z"),
				expo("user_mature_test", "test", "2020-01-02T12:00:00Z"),
				ev("user_mature_test", "signup", "2020-01-02T12:01:00Z"),
				ev("user_mature_test", "login", "2020-01-09T12:01:00Z"),
			];
			const metric = retention({ event: "signup" }, { event: "login" }, days(7, 7));
			expect(await retained(events, { window, metric, only_matured: true }, asked)).toEqual({
				control: [1, 1],
				test: [1, 1],
			});
		});

		it("test_only_count_matured_users_anchors_on_start_event", async () => {
			const events = [
				expo("user_early_starter_control", "control", "2020-01-02T12:00:00Z"),
				ev("user_early_starter_control", "signup", "2020-01-02T12:01:00Z"),
				expo("user_late_starter_control", "control", "2020-01-02T12:00:00Z"),
				ev("user_late_starter_control", "signup", "2020-01-22T12:00:00Z"),
				expo("user_early_starter_test", "test", "2020-01-02T12:00:00Z"),
				ev("user_early_starter_test", "signup", "2020-01-02T12:01:00Z"),
			];
			const metric = retention({ event: "signup" }, { event: "login" }, days(7, 7));
			const got = await retained(events, { window, metric, only_matured: true }, asked);
			expect([got.control?.[0], got.test?.[0]]).toEqual([1, 1]);
		});

		it("test_only_count_matured_users_with_exposure_start", async () => {
			const entered = (person: string, variant: string, at: string, returns?: string): Made[] => [
				ev(person, "entered_experiment", at, { [`$feature/${FLAG}`]: variant }),
				...(returns ? [ev(person, "return_visit", returns)] : []),
			];
			const events = [
				...entered(
					"user_control_matured",
					"control",
					"2020-01-02T12:00:00Z",
					"2020-01-09T12:00:00Z",
				),
				...entered("user_control_recent", "control", "2020-01-23T12:00:00Z"),
				...entered("user_test_matured", "test", "2020-01-02T12:00:00Z"),
			];
			const metric = retention("exposure", { event: "return_visit" }, days(7, 7));
			expect(
				await retained(
					events,
					{ window, metric, exposure: { event: "entered_experiment" }, only_matured: true },
					asked,
				),
			).toEqual({ control: [1, 1], test: [1, 0] });
		});
	});

	describe("started by the exposure itself", () => {
		const entered = (person: string, variant: string, times: string[]): Made[] =>
			times.map((time) =>
				ev(person, "entered_experiment", time, { [`$feature/${FLAG}`]: variant }),
			);

		it("test_retention_anchored_on_exposure_event", async () => {
			const user = (person: string, variant: string, offset: number | null): Made[] => [
				...entered(person, variant, ["2020-01-02T12:00:00Z"]),
				...(offset === null
					? []
					: [
							ev(
								person,
								"return_visit",
								`2020-01-${String(2 + offset).padStart(2, "0")}T13:00:00Z`,
							),
						]),
			];
			const events = [
				...[3, 3, 3, 3, 0, null].flatMap((offset, i) =>
					user(`user_control_${i}`, "control", offset),
				),
				...[2, 2, 2, 2, 2, null, null, null].flatMap((offset, i) =>
					user(`user_test_${i}`, "test", offset),
				),
			];
			expect(
				await retained(
					events,
					{
						window: TWO_WEEKS,
						exposure: { event: "entered_experiment" },
						metric: retention("exposure", { event: "return_visit" }, days(1, 7)),
						stats: FREQUENTIST,
					},
					{},
				),
			).toEqual({ control: [6, 4], test: [8, 5] });
		});

		it("test_retention_exposure_start_excludes_exposure_as_its_own_completion", async () => {
			const events = [
				...entered("user_control_repeat", "control", [
					"2020-01-02T12:00:00Z",
					"2020-01-02T13:00:00Z",
				]),
				...entered("user_control_once", "control", ["2020-01-02T12:00:00Z"]),
				...entered("user_test_once", "test", ["2020-01-02T12:00:00Z"]),
			];
			expect(
				await retained(
					events,
					{
						window: TWO_WEEKS,
						exposure: { event: "entered_experiment" },
						metric: retention("exposure", { event: "entered_experiment" }, days(0, 7)),
						stats: FREQUENTIST,
					},
					{},
				),
			).toEqual({ control: [2, 1], test: [1, 0] });
		});
	});
});

interface Exposures {
	timeseries: Array<{ variant: string; days: string[]; exposure_counts: number[] }>;
	total_exposures: Record<string, number>;
	sample_ratio_mismatch: { expected: Record<string, number>; p_value: number } | null;
	bias_risk: { multiple_variant_percentage: number } | null;
	bots: {
		excluded: Record<string, number>;
		sample_ratio_mismatch_with_bots: { expected: Record<string, number>; p_value: number } | null;
	};
}

async function exposures(events: Made[], question: Json, asked: Asked = {}): Promise<Exposures> {
	const answer = await ask(events, { kind: "experiment_exposures", ...question }, asked);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body.results as Exposures;
}

/** PostHog's exposures tests' experiment: 2024-01-01 to 2024-01-07, now the 7th at noon. */
const WEEK = { from: "2024-01-01T00:00:00Z", to: "2024-01-07T00:00:00Z" };
const WEEK_ASKED: Asked = { now: "2024-01-07T12:00:00Z" };
const day = (n: number) => `2024-01-${String(n).padStart(2, "0")}T00:00:00Z`;

/** PostHog's F9: control_1, 2 and test_1 to 3 on the 2nd; control_3, 4 and test_4, 5 on the 3rd. */
const F9 = (
	make: (person: string, variant: string, at: string) => Made = (person, variant, at) =>
		expo(person, variant, at),
) => [
	make("user_control_1", "control", day(2)),
	make("user_control_2", "control", day(2)),
	make("user_control_3", "control", day(3)),
	make("user_control_4", "control", day(3)),
	make("user_test_1", "test", day(2)),
	make("user_test_2", "test", day(2)),
	make("user_test_3", "test", day(2)),
	make("user_test_4", "test", day(3)),
	make("user_test_5", "test", day(3)),
];

describe.skipIf(!hasDuckDb())(
	"experiments' exposures: test_experiment_exposures_query_runner.py",
	() => {
		it("test_exposure_query_returns_correct_timeseries: each day's, cumulative", async () => {
			const got = await exposures(F9(), { window: WEEK }, WEEK_ASKED);
			const days = ["01", "02", "03", "04", "05", "06", "07"].map((d) => `2024-01-${d}`);
			expect(got.timeseries).toEqual([
				{ variant: "control", days, exposure_counts: [0, 2, 4, 4, 4, 4, 4] },
				{ variant: "test", days, exposure_counts: [0, 3, 5, 5, 5, 5, 5] },
			]);
			expect(got.total_exposures).toEqual({ control: 4, test: 5 });
			expect(got.sample_ratio_mismatch).toBeNull();
		});

		it("each one on their first exposure's day in the project's zone: PostHog's", async () => {
			const events = [
				expo("user_control_1", "control", "2024-01-01T23:30:00Z"),
				expo("user_test_1", "test", "2024-01-02T22:59:00Z"),
				expo("user_test_2", "test", "2024-01-02T23:00:00Z"),
			];
			const got = await exposures(
				events,
				{ window: { from: "2024-01-01", to: "2024-01-04" }, timezone: "Europe/Paris" },
				WEEK_ASKED,
			);
			const days = ["2024-01-01", "2024-01-02", "2024-01-03", "2024-01-04"];
			expect(got.timeseries).toEqual([
				{ variant: "control", days, exposure_counts: [0, 1, 1, 1] },
				{ variant: "test", days, exposure_counts: [0, 1, 2, 2] },
			]);
		});

		it("test_exposure_query_counts_users_only_on_first_exposure", async () => {
			const events = [
				expo("user_control_1", "control", day(2)),
				expo("user_control_1", "control", day(3)),
				expo("user_test_1", "test", day(2)),
				expo("user_test_1", "test", day(3)),
				expo("user_test_1", "test", day(4)),
				expo("user_test_2", "test", day(3)),
			];
			const got = await exposures(events, { window: WEEK }, WEEK_ASKED);
			expect(got.timeseries.map((series) => series.exposure_counts)).toEqual([
				[0, 1, 1, 1, 1, 1, 1],
				[0, 1, 2, 2, 2, 2, 2],
			]);
		});

		it("test_exposure_query_filters_test_accounts", async () => {
			const events = [
				...F9(),
				{
					...expo("user_internal_1", "test", day(5)),
					person_properties: { email: "test@posthog.com" },
				},
			];
			expect((await exposures(events, { window: WEEK }, WEEK_ASKED)).total_exposures).toEqual({
				control: 4,
				test: 5,
			});
			expect(
				(await exposures(events, { window: WEEK, filter_test_accounts: false }, WEEK_ASKED))
					.total_exposures,
			).toEqual({ control: 4, test: 6 });
		});

		it.each([
			["a page view, the variant its `$feature/<flag>`", "$pageview"],
			["`$feature_flag_called`, the variant its response", "$feature_flag_called"],
		])("test_exposure_query_with_custom_exposure: %s", async (_name, event) => {
			const make = (person: string, variant: string, at: string): Made =>
				event === "$pageview"
					? ev(person, "$pageview", at, { [`$feature/${FLAG}`]: variant })
					: ev(person, "$feature_flag_called", at, {
							$feature_flag_response: variant,
							$feature_flag: FLAG,
						});
			const exposure = {
				event,
				filters: [{ key: "plan", operator: "is_not", value: "free", type: "event" }],
			};
			expect(
				(await exposures(F9(make), { window: WEEK, exposure }, WEEK_ASKED)).total_exposures,
			).toEqual({
				control: 4,
				test: 5,
			});
		});

		it("test_exposure_query_without_feature_flag_property: the response is the variant", async () => {
			const events = F9((person, variant, at) =>
				expo(person, variant, at, person === "user_control_3" ? { [`$feature/${FLAG}`]: "" } : {}),
			);
			expect((await exposures(events, { window: WEEK }, WEEK_ASKED)).total_exposures).toEqual({
				control: 4,
				test: 5,
			});
		});

		it("test_exposure_query_with_multiple_variant_exposures: `$multiple`, last", async () => {
			const events = [
				expo("user_control_1", "control", day(2)),
				expo("user_control_2", "control", day(2)),
				expo("user_test_1", "test", day(2)),
				expo("user_test_2", "test", day(2)),
				expo("user_test_2", "control", day(2)),
			];
			const got = await exposures(events, { window: WEEK }, WEEK_ASKED);
			expect(got.timeseries.map((series) => series.variant)).toEqual([
				"control",
				"test",
				"$multiple",
			]);
			expect(got.total_exposures).toEqual({ control: 2, test: 1, $multiple: 1 });
		});

		it("test_exposure_query_multiple_variant_handling_first_seen", async () => {
			const events = [
				expo("user_control_only", "control", day(2)),
				expo("user_test_only", "test", day(2)),
				expo("user_multiple_control_first", "control", day(2)),
				expo("user_multiple_control_first", "test", day(3)),
				expo("user_multiple_test_first", "test", day(2)),
				expo("user_multiple_test_first", "control", day(4)),
			];
			const got = await exposures(
				events,
				{ window: WEEK, multiple_variants: "first_seen" },
				WEEK_ASKED,
			);
			expect(got.total_exposures).toEqual({ control: 2, test: 2 });
		});

		it("test_exposure_query_with_action_as_exposure_criteria", async () => {
			const purchase = (person: string, variant: string, at: string, plan: string) =>
				ev(person, "purchase", at, { [`$feature/${FLAG}`]: variant, plan });
			const events = [
				purchase("user_control_1", "control", day(2), "premium"),
				purchase("user_control_2", "control", day(2), "premium"),
				purchase("user_control_3", "control", day(3), "basic"),
				purchase("user_test_1", "test", day(2), "premium"),
				purchase("user_test_2", "test", day(2), "premium"),
				purchase("user_test_3", "test", day(2), "premium"),
				purchase("user_test_4", "test", day(3), "basic"),
			];
			const setup = async (flags: MemoryFlagStore, now: number) => {
				await flags.createAction(
					{
						name: "Premium purchase",
						steps: [
							{ event: "purchase", properties: [{ key: "plan", value: "premium", type: "event" }] },
						],
					},
					"admin",
					now,
				);
			};
			const got = await exposures(
				events,
				{ window: WEEK, exposure: { action: 1 } },
				{ ...WEEK_ASKED, setup },
			);
			expect(got.total_exposures).toEqual({ control: 2, test: 3 });
		});

		it("test_exposure_query_using_group_aggregation", async () => {
			const events: Made[] = [];
			const start = Date.parse("2024-01-07T12:00:00Z") - 21 * 3_600_000;
			for (const [variant] of [
				["control", 6],
				["test", 8],
			] as const) {
				for (let i = 0; i < 22; i++) {
					const group = `org:${variant === "test" ? 2 + (i % 3) : i % 2}`;
					events.push({
						...expo(`user_${variant}_${i}`, variant, new Date(start + i * 3_600_000).toISOString()),
						groups: { organization: group },
					});
				}
			}
			const got = await exposures(
				events,
				{
					window: { from: "2024-01-01T00:00:00Z", to: "2024-01-28T00:00:00Z" },
					aggregation_group_type_index: 0,
				},
				{
					...WEEK_ASKED,
					setup: async (flags, now) => {
						await flags.seeGroupTypes(["organization"], now);
					},
				},
			);
			expect(got.total_exposures).toEqual({ control: 2, test: 3 });
		});

		describe("the sample ratio mismatch", () => {
			const split = (control: number, test: number) => [
				...Array.from({ length: control }, (_, i) => expo(`user_control_${i}`, "control", day(2))),
				...Array.from({ length: test }, (_, i) => expo(`user_test_${i}`, "test", day(2))),
			];

			it("test_srm_calculation_with_balanced_distribution", async () => {
				const got = await exposures(split(50, 50), { window: WEEK }, WEEK_ASKED);
				expect(got.sample_ratio_mismatch).toEqual({
					expected: { control: 50, test: 50 },
					p_value: 1,
				});
			});

			it("test_srm_calculation_detects_significant_mismatch", async () => {
				const got = await exposures(split(90, 10), { window: WEEK }, WEEK_ASKED);
				expect(got.sample_ratio_mismatch?.expected).toEqual({ control: 50, test: 50 });
				expect(got.sample_ratio_mismatch?.p_value).toBeLessThan(0.001);
			});

			it("leaves out those first exposed bot-marked, by variant, and checks the split with them and without", async () => {
				// 50 people a side; 40 bots, capture-marked, all in the test.
				const bot = { $browser_type: "bot", $bot_reason: "ua_crawler" };
				const events = [
					...split(50, 50),
					...Array.from({ length: 40 }, (_, i) => expo(`bot_${i}`, "test", day(2), bot)),
					// A person bot-marked after their first exposure is still one.
					expo("user_control_0", "control", day(3), bot),
				];
				const got = await exposures(events, { window: WEEK }, WEEK_ASKED);
				expect(got.total_exposures).toEqual({ control: 50, test: 50 });
				expect(got.timeseries.map((series) => series.exposure_counts.at(-1))).toEqual([50, 50]);
				expect(got.sample_ratio_mismatch).toEqual({
					expected: { control: 50, test: 50 },
					p_value: 1,
				});
				expect(got.bots.excluded).toEqual({ control: 0, test: 40 });
				// Before they were left out, 50 against 90: the check that tells the exclusion was uneven.
				expect(got.bots.sample_ratio_mismatch_with_bots?.expected).toEqual({
					control: 70,
					test: 70,
				});
				expect(got.bots.sample_ratio_mismatch_with_bots?.p_value).toBeLessThan(0.001);
			});

			it("checks the split with the bots of an arm whose every exposure was a bot's", async () => {
				// 120 people in the control; the test exposed 60 bots and no one else.
				const bot = { $browser_type: "bot", $bot_reason: "ua_crawler" };
				const events = [
					...split(120, 0),
					...Array.from({ length: 60 }, (_, i) => expo(`bot_${i}`, "test", day(2), bot)),
				];
				const got = await exposures(events, { window: WEEK }, WEEK_ASKED);
				expect(got.total_exposures).toEqual({ control: 120, test: 0 });
				expect(got.bots.excluded).toEqual({ control: 0, test: 60 });
				expect(got.bots.sample_ratio_mismatch_with_bots?.expected).toEqual({
					control: 90,
					test: 90,
				});
			});

			it("says no bot was left out where none was", async () => {
				const got = await exposures(split(50, 50), { window: WEEK }, WEEK_ASKED);
				expect(got.bots).toEqual({
					excluded: { control: 0, test: 0 },
					sample_ratio_mismatch_with_bots: got.sample_ratio_mismatch,
				});
			});

			it("test_srm_returns_none_when_insufficient_samples", async () => {
				const got = await exposures(split(40, 40), { window: WEEK }, WEEK_ASKED);
				expect(got.total_exposures).toEqual({ control: 40, test: 40 });
				expect(got.sample_ratio_mismatch).toBeNull();
			});

			it("against the flag's own split", async () => {
				const setup = async (flags: MemoryFlagStore, now: number) => {
					await flags.create(
						FLAG,
						{
							filters: experimentFlag([
								["control", 90],
								["test", 10],
							]),
						},
						"admin",
						now,
					);
				};
				const got = await exposures(
					split(90, 10),
					{ window: WEEK, variants: undefined },
					{ ...WEEK_ASKED, setup },
				);
				expect(got.sample_ratio_mismatch).toEqual({
					expected: { control: 90, test: 10 },
					p_value: 1,
				});
			});
		});

		describe("the bias risk: test_bias_risk_skipped_when_experiment_has_ended", () => {
			const events = [
				...Array.from({ length: 80 }, (_, i) => expo(`user_control_${i}`, "control", day(2))),
				...Array.from({ length: 20 }, (_, i) => expo(`user_test_${i}`, "test", day(2))),
				expo("user_both", "control", day(2)),
				expo("user_both", "test", day(3)),
			];
			const setup = async (flags: MemoryFlagStore, now: number) => {
				await flags.create(
					FLAG,
					{
						filters: experimentFlag([
							["control", 80],
							["test", 20],
						]),
					},
					"admin",
					now,
				);
			};

			it("while it runs, on an uneven split", async () => {
				const got = await exposures(
					events,
					{ window: { from: WEEK.from }, variants: undefined },
					{ ...WEEK_ASKED, setup },
				);
				expect(got.bias_risk?.multiple_variant_percentage).toBeCloseTo((1 / 101) * 100, 10);
			});

			it("not once it has ended", async () => {
				const got = await exposures(
					events,
					{ window: WEEK, variants: undefined },
					{ ...WEEK_ASKED, setup },
				);
				expect(got.bias_risk).toBeNull();
			});
		});

		it("test_null_multivariate_raises_for_running_experiment: a flag with no variants", async () => {
			const setup = async (flags: MemoryFlagStore, now: number) => {
				await flags.create(
					FLAG,
					{
						filters: {
							version: 2,
							return_type: "boolean",
							default_value: false,
							rules: [
								{ rule_type: "targeted_release", targeting: { properties: [] }, value: true },
							],
						},
					},
					"admin",
					now,
				);
			};
			const refused = await ask(
				F9(),
				{ kind: "experiment_exposures", window: WEEK, variants: undefined },
				{ ...WEEK_ASKED, setup },
			);
			expect([refused.status, refused.body.attr]).toEqual([400, "variants"]);
		});
	},
);

describe.skipIf(!hasDuckDb())(
	"experiments' questions refused, where PostHog falls back or fails later",
	() => {
		const SUMS = { type: "mean", source: SUM_AMOUNT };
		const base = { window: TWO_WEEKS, metric: SUMS };
		it.each([
			["the Bayesian method's alpha", { stats: { alpha: 0.1 } }, "stats.alpha"],
			[
				"the Bayesian method's sequential test",
				{ stats: { sequential: true } },
				"stats.sequential",
			],
			[
				"the Bayesian method's tuning",
				{ stats: { sequential_tuning_parameter: 100 } },
				"stats.sequential_tuning_parameter",
			],
			[
				"the frequentist method's ci_level",
				{ stats: { method: "frequentist", ci_level: 0.9 } },
				"stats.ci_level",
			],
			[
				"a level out of range, PostHog's 0.95 instead",
				{ stats: { ci_level: 1.5 } },
				"stats.ci_level",
			],
			["an alpha out of range", { stats: { method: "frequentist", alpha: 0 } }, "stats.alpha"],
			[
				"a lookback of no days",
				{ stats: { cuped: { enabled: true, lookback_days: 0 } } },
				"stats.cuped.lookback_days",
			],
			[
				"a strict funnel, which PostHog's schema warns of",
				{ metric: funnel([{ event: "a" }], { order: "strict" }) },
				"metric.order",
			],
			[
				"a threshold of an average",
				{ metric: { type: "mean", source: { ...SUM_AMOUNT, math: "avg" }, threshold: 5 } },
				"metric.threshold",
			],
			[
				"a threshold, clamped",
				{ metric: { ...SUMS, threshold: 5, upper_bound_percentile: 0.9 } },
				"metric.threshold",
			],
			[
				"ignore_zeros without an upper percentile",
				{ metric: { ...SUMS, ignore_zeros: true } },
				"metric.ignore_zeros",
			],
			[
				"an average of no property",
				{ metric: { type: "mean", source: { event: "purchase", math: "avg" } } },
				"metric.source.math_property",
			],
			[
				"a property a count reads not",
				{ metric: { type: "mean", source: { event: "purchase", math_property: "amount" } } },
				"metric.source.math_property",
			],
			[
				"unique_group without its type",
				{ metric: { type: "mean", source: { event: "purchase", math: "unique_group" } } },
				"metric.source.math_group_type_index",
			],
			[
				"sql without its aggregate",
				{ metric: { type: "mean", source: { event: "purchase", math: "sql" } } },
				"metric.source.math_sql",
			],
			[
				"a retention window ending before it starts",
				{
					metric: {
						type: "retention",
						start: { event: "a" },
						completion: { event: "b" },
						retention_window: { start: 3, end: 1, unit: "day" },
					},
				},
				"metric.retention_window",
			],
			[
				"a retention from the exposure, in a conversion window",
				{
					metric: {
						type: "retention",
						start: "exposure",
						completion: { event: "b" },
						retention_window: { start: 0, end: 1, unit: "day" },
						conversion_window: { value: 1, unit: "day" },
					},
				},
				"metric.start",
			],
			["a baseline no variant is", { baseline: "nope" }, "baseline"],
			["no start", { window: { to: TWO_WEEKS.to } }, "window.from"],
			["a variant twice", { variants: ["control", "control"] }, "variants"],
		])("%s", async (_name, more, attr) => {
			const refused = await ask([], { ...base, ...more });
			expect([refused.status, refused.body.attr], JSON.stringify(refused.body)).toEqual([
				400,
				attr,
			]);
		});
	},
);

/** A flag of Plovent's with one experiment rule: these variants, each its weight. */
function experimentFlag(variants: Array<[string, number]>, more: Json = {}): Json {
	return {
		version: 2,
		return_type: "string",
		default_value: null,
		rules: [
			{
				rule_type: "experiment",
				experiment_id: 1,
				paused: false,
				targeting: { properties: [] },
				rollout_percentage: 100,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				variants: variants.map(([key, weight]) => ({ key, weight, value: key })),
			},
		],
		...more,
	};
}

/**
 * A flag another service keeps, such as Cloudflare Flagship's: its exposures
 * as `@plovent/openfeature`'s hook sends them, its split named in the question.
 */
describe.skipIf(!hasDuckDb())("experiments on another service's flag", () => {
	/** An exposure as the hook sends one: a split, by its code, and the variant. */
	const hooked = (person: string, variant: string, at: string, more: Json = {}): Made =>
		expo(person, variant, at, {
			$feature_flag_reason: "experiment_split",
			$feature_flag_reason_code: "experiment_split",
			$feature_flag_variant: variant,
			$feature_flag_provider: "Flagship Server Provider",
			...more,
		});
	const split = (control: number, test: number) => [
		...Array.from({ length: control }, (_, i) => hooked(`user_control_${i}`, "control", day(2))),
		...Array.from({ length: test }, (_, i) => hooked(`user_test_${i}`, "test", day(2))),
	];

	it("checks the split against the weights asked", async () => {
		const got = await exposures(
			split(80, 20),
			{ window: WEEK, external: true, weights: [80, 20] },
			WEEK_ASKED,
		);
		expect(got.sample_ratio_mismatch).toEqual({
			expected: { control: 80, test: 20 },
			p_value: 1,
		});
	});

	it("reads no flag of this deployment's of the same key", async () => {
		// Two experiment rules, which a question of this deployment's flag must choose between.
		const setup = async (flags: MemoryFlagStore, now: number) => {
			const filters = experimentFlag([
				["control", 50],
				["test", 50],
			]);
			const [rule] = filters.rules as Json[];
			await flags.create(
				FLAG,
				{ filters: { ...filters, rules: [rule, { ...rule, experiment_id: 2 }] } },
				"admin",
				now,
			);
		};
		const own = await ask(
			split(50, 50),
			{ kind: "experiment_exposures", window: WEEK },
			{ ...WEEK_ASKED, setup },
		);
		expect(own.status).toBe(400);
		const got = await exposures(
			split(50, 50),
			{ window: WEEK, external: true },
			{ ...WEEK_ASKED, setup },
		);
		expect(got.total_exposures).toEqual({ control: 50, test: 50 });
	});

	it("counts no answer that served no split", async () => {
		const events = [
			hooked("user_1", "control", day(2)),
			hooked("user_2", "test", day(2)),
			// OpenFeature's reasons for a default, a disabled flag and an error.
			hooked("user_3", "control", day(2), { $feature_flag_reason: "DEFAULT" }),
			hooked("user_4", "test", day(2), { $feature_flag_reason: "DISABLED" }),
			hooked("user_5", "control", day(2), { $feature_flag_reason: "ERROR" }),
			// `/flags` v3's descriptions, as `@posthog/core` sends them.
			hooked("user_6", "test", day(2), { $feature_flag_reason: "Held out by rule 1" }),
			hooked("user_7", "control", day(2), { $feature_flag_reason: "Rule 2 rollout miss" }),
			// The contract's code beside a description it does not know.
			hooked("user_8", "test", day(2), {
				$feature_flag_reason: "Left out",
				$feature_flag_reason_code: "rollout_miss",
			}),
			// A bot shown the control, unmarked where the project's bot filter is off: v3, v2, the code.
			hooked("user_9", "control", day(2), {
				$feature_flag_reason: "Rule 1 shows bots its control",
			}),
			hooked("user_10", "control", day(2), { $feature_flag_reason: "Bots shown the control" }),
			hooked("user_11", "control", day(2), { $feature_flag_reason_code: "bot_control" }),
		];
		const got = await exposures(events, { window: WEEK, external: true }, WEEK_ASKED);
		expect(got.total_exposures).toEqual({ control: 1, test: 1 });
	});

	it("refuses weights that are not the variants' split", async () => {
		for (const question of [
			{ weights: [100] },
			{ weights: [60, 30] },
			{ variants: undefined, weights: [50, 50] },
			{ external: true, variants: undefined },
		]) {
			const answer = await ask(
				split(1, 1),
				{ kind: "experiment_exposures", window: WEEK, external: true, ...question },
				WEEK_ASKED,
			);
			expect(answer.status, JSON.stringify(question)).toBe(400);
		}
	});
});

describe.skipIf(!hasDuckDb())("experiments and cookieless visitors (§5.46)", () => {
	/** The standard events, and cookieless visitors: 4 held in the control, 3 split into test. */
	function withCookieless(): Made[] {
		const events = standard();
		for (let i = 0; i < 4; i++) {
			const person = `held_${i}`;
			events.push(
				expo(person, "control", "2020-01-02T12:00:00Z", {
					$cookieless_mode: true,
					$feature_flag_reason_code: "cookieless_control",
					$feature_flag_reason: "Rule 1 holds cookieless visitors in its control",
				}),
			);
		}
		for (let i = 0; i < 3; i++) {
			const person = `visit_${i}`;
			events.push(
				expo(person, "test", "2020-01-02T12:00:00Z", {
					$cookieless_mode: true,
					$feature_flag_reason_code: "experiment_split",
				}),
				ev(person, "purchase", "2020-01-02T12:01:00Z", { $cookieless_mode: true }),
			);
		}
		return events;
	}
	const window = { window: TWO_WEEKS };

	it("holds them out: the verdict the stable visitors', and how many visit days were held", async () => {
		const got = (await results(withCookieless(), {
			...window,
			metric: PURCHASES,
			cookieless: "control",
		})) as unknown as { baseline: Sums; variant_results: Sums[]; cookieless: Json };
		expect([got.baseline.sum, got.baseline.number_of_samples]).toEqual([6, 10]);
		expect([got.variant_results[0]?.sum, got.variant_results[0]?.number_of_samples]).toEqual([
			8, 10,
		]);
		expect(got.cookieless).toEqual({ mode: "control", units: "stable", held_out: 7 });
	});

	it("counts visit days for a metric reached within a day, and leaves them out of one that is not", async () => {
		const within = (await results(withCookieless(), {
			...window,
			metric: { ...PURCHASES, conversion_window: { value: 1, unit: "day" } },
			cookieless: "visit_days",
		})) as unknown as { variant_results: Sums[]; cookieless: Json };
		expect(within.variant_results[0]?.number_of_samples).toBe(13);
		expect(within.cookieless).toMatchObject({
			mode: "visit_days",
			units: "stable_and_visit_days",
			exposed: { stable: 20, cookieless: 3 },
		});
		const spanning = (await results(withCookieless(), {
			...window,
			metric: PURCHASES,
			cookieless: "visit_days",
		})) as unknown as { variant_results: Sums[]; cookieless: Json };
		expect(spanning.variant_results[0]?.number_of_samples).toBe(10);
		expect(spanning.cookieless).toEqual({
			mode: "visit_days",
			units: "stable",
			exposed: { stable: 20, cookieless: 3 },
			left_out: 3,
		});
	});

	it("leaves held visit days out of the exposures and the split's check", async () => {
		const answer = await ask(withCookieless(), {
			kind: "experiment_exposures",
			...window,
			cookieless: "control",
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const got = answer.body.results as Json;
		expect(got.total_exposures).toEqual({ control: 10, test: 10 });
		expect(got.cookieless).toEqual({
			mode: "control",
			units: "stable",
			held_out: 7,
			exposed: { stable: 20, cookieless: 7 },
			segments: { stable: { control: 10, test: 10 }, cookieless: { control: 4, test: 3 } },
		});
	});

	it("takes a saved experiment's own treatment where the question names none, as its results do", async () => {
		const setup = async (flags: MemoryFlagStore, now: number) => {
			const made = await flags.experiments({
				op: "create",
				fields: { name: "Held", feature_flag_key: FLAG, cookieless: "control" },
				by: "admin",
				now,
			});
			if ("refused" in made) throw new Error(JSON.stringify(made.refused));
		};
		const answer = await ask(
			withCookieless(),
			{ kind: "experiment_exposures", ...window },
			{ setup },
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const got = answer.body.results as Json;
		// Its own `cookieless`, here `control`: held out, and said so, as `saved_experiment_results` says it.
		expect(got.total_exposures).toEqual({ control: 10, test: 10 });
		expect(got.cookieless).toMatchObject({ mode: "control", units: "stable", held_out: 7 });
		// Without a saved experiment, flag calls are counted as they come, and nothing is said of them.
		const plain = await ask(withCookieless(), { kind: "experiment_exposures", ...window });
		expect((plain.body.results as Json).cookieless).toBeUndefined();
	});

	it("is not asked of a group experiment", async () => {
		const answer = await ask(withCookieless(), {
			...window,
			metric: PURCHASES,
			cookieless: "control",
			aggregation_group_type_index: 0,
		});
		expect(answer.status).toBe(400);
		expect(JSON.stringify(answer.body)).toContain("cookieless");
	});
});
