// A question's cohort filters, read as the query takes them: each kind of
// condition, and each behavioural kind's windows, resolved as PostHog's
// cohort query resolves them, on the question's clock.

import type { CohortDefinition } from "@plovent/flags";
import type { CohortFilter, CohortNode } from "@plovent/query";
import { UTC } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { cohortIdsIn, type Cohorts, type LoadedCohort } from "./cohorts.ts";
import { ApiError } from "./errors.ts";
import { readFilters } from "./filters.ts";
import type { Clock } from "./time.ts";

const NOW = Date.parse("2026-09-24T12:00:00Z");
const clock: Clock = { now: NOW, weekStart: "sunday", zone: UTC };
const at = (iso: string) => new Date(iso);

const dynamic = (id: number, values: unknown[]): LoadedCohort => ({
	definition: {
		id,
		name: "",
		description: "",
		is_static: false,
		filters: { properties: { type: "AND", values } },
		version: 1,
	} as CohortDefinition,
	members: null,
	tooMany: false,
});

/** The plan a question's filter on cohort 1 reads, the cohorts as given. */
function plan(values: unknown[], more: Record<number, LoadedCohort> = {}): CohortNode {
	const cohorts: Cohorts = new Map([
		[1, dynamic(1, values)],
		...Object.entries(more).map(([id, c]) => [Number(id), c] as const),
	]);
	const filter = readFilters([{ type: "cohort", key: "id", value: 1 }], "filters", clock, {
		cohorts,
	}) as CohortFilter;
	expect(filter.type).toBe("cohort");
	if (!("conditions" in filter.plan)) throw new Error("a static plan");
	return filter.plan.conditions;
}

const behaviour = (fields: Record<string, unknown>) => ({
	type: "behavioral",
	key: "purchase",
	...fields,
});

describe("behavioural windows", () => {
	it("goes back from now, to the start of that day, or from a date given", () => {
		expect(
			plan([behaviour({ value: "performed_event", time_value: 30, time_interval: "day" })]),
		).toEqual({
			all: [
				{
					behaviour: {
						kind: "performed",
						event: "purchase",
						window: { from: at("2026-08-25T00:00:00Z"), to: new Date(NOW) },
					},
					negated: false,
				},
			],
		});
		expect(
			plan([
				behaviour({
					value: "performed_event",
					explicit_datetime: "2026-09-01",
					explicit_datetime_to: "2026-09-10",
					negation: true,
				}),
			]),
		).toMatchObject({
			all: [
				{
					behaviour: {
						window: { from: at("2026-09-01T00:00:00Z"), to: at("2026-09-11T00:00:00Z") },
					},
					negated: true,
				},
			],
		});
	});

	it("counts, and takes the first time, and a sequence's time between", () => {
		expect(
			plan([
				behaviour({
					value: "performed_event_multiple",
					time_value: 1,
					time_interval: "week",
					operator: "gte",
					operator_value: 3,
					event_filters: [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }],
				}),
				behaviour({ value: "performed_event_first_time", time_value: 2, time_interval: "month" }),
				behaviour({
					value: "performed_event_sequence",
					time_value: 7,
					time_interval: "day",
					seq_event: "signup",
					seq_time_value: 2,
					seq_time_interval: "hour",
				}),
			]),
		).toEqual({
			all: [
				{
					behaviour: {
						kind: "performed",
						event: "purchase",
						window: { from: at("2026-09-17T00:00:00Z"), to: new Date(NOW) },
						count: { operator: "gte", value: 3 },
						filters: { type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
					},
					negated: false,
				},
				{
					behaviour: {
						kind: "first_time",
						event: "purchase",
						window: { from: at("2026-07-24T00:00:00Z"), to: new Date(NOW) },
					},
					negated: false,
				},
				{
					behaviour: {
						kind: "sequence",
						event: "purchase",
						next: "signup",
						window: { from: at("2026-09-17T00:00:00Z"), to: new Date(NOW) },
						within_seconds: 7200,
					},
					negated: false,
				},
			],
		});
	});

	it("takes a sequence's time between in its own interval, as PostHog's lengths have it", () => {
		const within = (seq_time_interval: string) =>
			(
				plan([
					behaviour({
						value: "performed_event_sequence",
						time_value: 7,
						time_interval: "day",
						seq_event: "signup",
						seq_time_value: 3,
						seq_time_interval,
					}),
				]) as { all: { behaviour: { within_seconds: number } }[] }
			).all[0]?.behaviour.within_seconds;
		expect(within("day")).toBe(3 * 86_400);
		expect(within("week")).toBe(3 * 604_800);
		expect(within("month")).toBe(3 * 2_592_000);
	});

	it("splits stopped and restarted at the recent end", () => {
		const window = {
			time_value: 30,
			time_interval: "day",
			seq_time_value: 7,
			seq_time_interval: "day",
		};
		expect(
			plan([
				behaviour({ value: "stopped_performing_event", ...window }),
				behaviour({ value: "restarted_performing_event", ...window }),
			]),
		).toEqual({
			all: [
				{
					behaviour: {
						kind: "stopped",
						event: "purchase",
						window: { from: at("2026-08-25T00:00:00Z"), to: new Date(NOW) },
						recent: { from: at("2026-09-17T00:00:00Z"), to: new Date(NOW) },
					},
					negated: false,
				},
				{
					behaviour: {
						kind: "restarted",
						event: "purchase",
						before: { from: at("2026-08-25T00:00:00Z"), to: at("2026-09-17T00:00:00Z") },
						recent: { from: at("2026-09-17T00:00:00Z"), to: new Date(NOW) },
					},
					negated: false,
				},
			],
		});
	});

	it("counts periods back from the start of today, as PostHog's stickiness does, years as twelve months", () => {
		const regularly = (fields: Record<string, unknown>) =>
			plan([
				behaviour({
					value: "performed_event_regularly",
					operator: "gte",
					operator_value: 2,
					min_periods: 3,
					...fields,
				}),
			]);
		expect(regularly({ time_value: 1, time_interval: "week", total_periods: 4 })).toEqual({
			all: [
				{
					behaviour: {
						kind: "regularly",
						event: "purchase",
						periods: [
							{ from: at("2026-09-17T00:00:00Z"), to: at("2026-09-24T00:00:00Z") },
							{ from: at("2026-09-10T00:00:00Z"), to: at("2026-09-17T00:00:00Z") },
							{ from: at("2026-09-03T00:00:00Z"), to: at("2026-09-10T00:00:00Z") },
							{ from: at("2026-08-27T00:00:00Z"), to: at("2026-09-03T00:00:00Z") },
						],
						count: { operator: "gte", value: 2 },
						min_periods: 3,
					},
					negated: false,
				},
			],
		});
		const yearly = regularly({ time_value: 1, time_interval: "year", total_periods: 3 });
		expect(yearly).toMatchObject({
			all: [
				{
					behaviour: {
						periods: [
							{ from: at("2025-09-24T00:00:00Z"), to: at("2026-09-24T00:00:00Z") },
							{ from: at("2024-09-24T00:00:00Z"), to: at("2025-09-24T00:00:00Z") },
							{ from: at("2023-09-24T00:00:00Z"), to: at("2024-09-24T00:00:00Z") },
						],
					},
				},
			],
		});
	});
});

describe("the rest of a cohort", () => {
	it("reads person conditions as question filters, any-of text as a group, and other cohorts nested", () => {
		const beta: LoadedCohort = {
			definition: { id: 2, name: "", description: "", is_static: true, filters: null, version: 1 },
			members: ["aaaaaaaaaaaaaaaa"],
			tooMany: false,
		};
		expect(
			plan(
				[
					{ type: "person", key: "plan", value: "pro" },
					{
						type: "person",
						key: "email",
						operator: "icontains_multi",
						value: ["@a.io", "@b.io"],
						negation: true,
					},
					{ type: "cohort", key: "id", value: 2, operator: "not_in" },
				],
				{ 2: beta },
			),
		).toEqual({
			all: [
				{
					person: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
					negated: false,
				},
				{
					person: {
						type: "person",
						key: "email",
						operator: "icontains",
						value: ["@a.io", "@b.io"],
					},
					negated: true,
				},
				{ cohort: { static: ["aaaaaaaaaaaaaaaa"] }, not_in: true, negated: false },
			],
		});
	});

	it("refuses a cohort not there, one too big to list, and a version that is none, naming the filter", () => {
		const refusal = (run: () => unknown) => {
			try {
				run();
			} catch (error) {
				if (error instanceof ApiError) return { status: error.status, ...error.body };
				throw error;
			}
			throw new Error("not refused");
		};
		expect(refusal(() => plan([{ type: "cohort", key: "id", value: 9 }]))).toMatchObject({
			status: 400,
			attr: "filters[0].value",
		});
		const huge: LoadedCohort = {
			definition: { id: 2, name: "", description: "", is_static: true, filters: null, version: 1 },
			members: null,
			tooMany: true,
		};
		expect(
			refusal(() => plan([{ type: "cohort", key: "id", value: 2 }], { 2: huge })),
		).toMatchObject({
			status: 400,
		});
		expect(
			refusal(() => plan([{ type: "person", key: "app", operator: "semver_gte", value: "1.0" }])),
		).toMatchObject({ status: 400, code: "invalid_value" });
	});

	it("finds every cohort a question names, wherever its filters stand", () => {
		expect(
			cohortIdsIn({
				kind: "funnel",
				filters: [{ type: "cohort", key: "id", value: 3 }],
				steps: [{ event: "a", filters: [{ any: [{ type: "cohort", key: "id", value: 4 }] }] }],
			}).sort(),
		).toEqual([3, 4]);
	});
});
