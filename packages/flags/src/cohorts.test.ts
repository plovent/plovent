/**
 * Cohorts for flags (FLAGS.md §5): the filters a writer takes, membership as
 * PostHog's flags service works it out
 * (`rust/feature-flags/src/cohorts/cohort_operations.rs`), and a flag's
 * cohort conditions.
 */

import { Zone } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { type CohortContext, checkCohortFilters, inCohort, MAX_COHORT_DEPTH } from "./cohorts.ts";
import { evaluateFlags, needsStoredPerson } from "./evaluate.ts";
import { answerFlags, type FlagsPort, readFlagsRequest } from "./serve.ts";
import { TALLY_PROPAGATION_MS } from "./behaviour.ts";
import { MemoryFlagStore, prepareCohort, type StoredCohort } from "./store.ts";
import type {
	CohortCondition,
	CohortDefinition,
	CohortGroup,
	Config,
	FlagDefinition,
	Rule,
} from "./types.ts";

const person = (key: string, value: unknown, fields: Partial<CohortCondition> = {}) =>
	({ type: "person", key, operator: "exact", value, ...fields }) as CohortCondition;
const member = (id: number, fields: Partial<CohortCondition> = {}) =>
	({ type: "cohort", key: "id", value: id, ...fields }) as CohortCondition;
const and = (...values: (CohortGroup | CohortCondition)[]): CohortGroup => ({
	type: "AND",
	values,
});
const or = (...values: (CohortGroup | CohortCondition)[]): CohortGroup => ({ type: "OR", values });

const dynamic = (id: number, properties: CohortGroup): CohortDefinition => ({
	id,
	name: `cohort ${id}`,
	description: "",
	is_static: false,
	filters: { properties },
	version: 1,
});
const staticCohort = (id: number): CohortDefinition => ({
	id,
	name: `list ${id}`,
	description: "",
	is_static: true,
	filters: null,
	version: 1,
});

const matching = { zone: Zone.of("UTC"), now: Date.UTC(2026, 8, 30), explicit: true };

function contextOf(
	cohorts: CohortDefinition[],
	properties: Record<string, unknown>,
	staticCohorts: number[] | null = [],
): CohortContext {
	return {
		cohorts: new Map(cohorts.map((cohort) => [cohort.id, cohort])),
		properties,
		staticCohorts: staticCohorts === null ? null : new Set(staticCohorts),
		matching,
	};
}

describe("a cohort's filters, as written", () => {
	const problems = (filters: unknown) =>
		checkCohortFilters(filters, true).map(({ code, attr }) => `${code} ${attr}`);

	it("takes groups of person and cohort conditions, nested", () => {
		expect(
			problems({
				properties: or(
					and(person("plan", "pro"), person("email", "@acme\\.com$", { operator: "regex" })),
					member(3, { operator: "not_in", negation: true }),
					and(),
				),
			}),
		).toEqual([]);
	});

	it("names each problem by where it is", () => {
		expect(problems(null)).toEqual(["invalid filters"]);
		expect(problems({})).toEqual(["required filters.properties"]);
		expect(problems({ properties: and(), extra: 1 })).toEqual(["unknown_field filters.extra"]);
		expect(problems({ properties: { type: "property", values: [] } })).toEqual([
			"invalid filters.properties.type",
		]);
		expect(
			problems({
				properties: and(
					{ type: "person", key: "", operator: "exact" } as CohortCondition,
					person("plan", "pro", { operator: "within" as never }),
					person("age", {}, { operator: "gt" }),
					person("since", "not a date", { operator: "is_date_after" }),
					{ ...person("plan", "pro"), label: "Plan" } as unknown as CohortCondition,
					{ ...person("plan", "pro"), negation: "yes" } as unknown as CohortCondition,
				),
			}),
		).toEqual([
			"invalid filters.properties.values[0].key",
			"invalid filters.properties.values[1].operator",
			"invalid filters.properties.values[2].value",
			"invalid filters.properties.values[3].value",
			"unknown_field filters.properties.values[4].label",
			"invalid filters.properties.values[5].negation",
		]);
		expect(
			problems({
				properties: and(
					{ type: "cohort", key: "name", value: 3 } as unknown as CohortCondition,
					member(3.5),
					member(3, { operator: "exact" as never }),
				),
			}),
		).toEqual([
			"invalid filters.properties.values[0].key",
			"invalid filters.properties.values[1].value",
			"invalid filters.properties.values[2].operator",
		]);
	});

	it("takes behavioural conditions of each of PostHog's kinds, with the fields each needs", () => {
		const behaviour = (fields: Record<string, unknown>) =>
			({
				type: "behavioral",
				key: "$pageview",
				event_type: "events",
				...fields,
			}) as CohortCondition;
		const window = { time_value: 30, time_interval: "day" };
		expect(
			problems({
				properties: or(
					behaviour({ value: "performed_event", ...window, negation: true }),
					behaviour({
						value: "performed_event",
						explicit_datetime: "-7d",
						explicit_datetime_to: "-1d",
					}),
					behaviour({ value: "performed_event_first_time", ...window }),
					behaviour({
						value: "performed_event_multiple",
						...window,
						operator: "gte",
						operator_value: 3,
					}),
					behaviour({
						value: "performed_event_sequence",
						...window,
						seq_event: "signed_up",
						seq_time_value: 2,
						seq_time_interval: "hour",
					}),
					behaviour({
						value: "performed_event_regularly",
						time_value: 1,
						time_interval: "week",
						operator: "gte",
						operator_value: 2,
						min_periods: 3,
						total_periods: 4,
					}),
					behaviour({
						value: "stopped_performing_event",
						...window,
						seq_time_value: 7,
						seq_time_interval: "day",
					}),
					behaviour({
						value: "restarted_performing_event",
						...window,
						seq_time_value: 7,
						seq_time_interval: "day",
					}),
					behaviour({
						value: "performed_event",
						...window,
						event_filters: [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }],
					}),
				),
			}),
		).toEqual([]);
	});

	it("names what a behavioural condition lacks or gets wrong", () => {
		const behaviour = (fields: Record<string, unknown>) =>
			({ type: "behavioral", key: "$pageview", ...fields }) as CohortCondition;
		expect(
			problems({
				properties: and(
					behaviour({ value: "performed_event" }),
					behaviour({ value: "performed_event", time_value: 0, time_interval: "minute" }),
					behaviour({
						value: "performed_event_multiple",
						time_value: 1,
						time_interval: "day",
						operator: "eq",
					}),
					behaviour({ value: "performed_event_sequence", time_value: 1, time_interval: "day" }),
					behaviour({
						value: "performed_event_regularly",
						time_value: 1,
						time_interval: "day",
						operator_value: 1,
						min_periods: 5,
						total_periods: 4,
					}),
					behaviour({
						value: "performed_event",
						time_value: 1,
						time_interval: "day",
						event_type: "actions",
					}),
					behaviour({ value: "did_something", time_value: 1, time_interval: "day" }),
					behaviour({
						value: "performed_event",
						time_value: 1,
						time_interval: "day",
						conditionHash: "x",
					}),
					behaviour({
						value: "performed_event_regularly",
						time_value: 1,
						time_interval: "day",
						operator_value: 1,
						min_periods: 1,
						total_periods: 2,
						event_filters: [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }],
					}),
				),
			}),
		).toEqual([
			"invalid filters.properties.values[0].time_value",
			"invalid filters.properties.values[0].time_interval",
			"invalid filters.properties.values[1].time_value",
			"invalid filters.properties.values[1].time_interval",
			"invalid filters.properties.values[2].operator_value",
			"invalid filters.properties.values[2].operator",
			"required filters.properties.values[3].seq_event",
			"invalid filters.properties.values[3].seq_time_value",
			"invalid filters.properties.values[3].seq_time_interval",
			"invalid filters.properties.values[4].min_periods",
			// An action is named by its id, as PostHog's are.
			"invalid filters.properties.values[5].key",
			"invalid filters.properties.values[6].value",
			"unknown_field filters.properties.values[7].conditionHash",
			"invalid filters.properties.values[8].event_filters",
		]);
	});

	it("refuses, only when written, a pattern RE2 cannot run", () => {
		const filters = { properties: and(person("email", "(?=x)", { operator: "regex" })) };
		expect(problems(filters)).toEqual(["invalid filters.properties.values[0].value"]);
		expect(checkCohortFilters(filters, false)).toEqual([]);
	});

	it("nests as deep as PostHog's guard, and no deeper", () => {
		const nested = (depth: number): CohortGroup =>
			depth === 1 ? and(person("plan", "pro")) : and(nested(depth - 1));
		expect(problems({ properties: nested(MAX_COHORT_DEPTH) })).toEqual([]);
		expect(problems({ properties: nested(MAX_COHORT_DEPTH + 1) })).toEqual([
			`limit_exceeded filters.properties${".values[0]".repeat(MAX_COHORT_DEPTH)}`,
		]);
	});
});

describe("membership", () => {
	it("is AND or OR over the conditions, and an empty AND holds where an empty OR does not", () => {
		const cohorts = [
			dynamic(1, and(person("plan", "pro"), person("country", "NZ"))),
			dynamic(2, or(person("plan", "pro"), person("country", "NZ"))),
			dynamic(3, and()),
			dynamic(4, or()),
		];
		const at = (properties: Record<string, unknown>) => {
			const context = contextOf(cohorts, properties);
			return [1, 2, 3, 4].map((id) => inCohort(id, context));
		};
		expect(at({ plan: "pro", country: "NZ" })).toEqual([true, true, true, false]);
		expect(at({ plan: "pro", country: "AU" })).toEqual([false, true, true, false]);
		expect(at({ plan: "free" })).toEqual([false, false, true, false]);
	});

	it("counts a property missing, or a comparison that cannot be made, as no match, then negates it", () => {
		const cohorts = [
			dynamic(1, and(person("plan", "pro"))),
			dynamic(2, and(person("plan", "pro", { negation: true }))),
			dynamic(3, and(person("age", 30, { operator: "gt" }))),
			dynamic(4, and(person("age", 30, { operator: "gt", negation: true }))),
		];
		const context = contextOf(cohorts, { age: "thirty" });
		expect([1, 2, 3, 4].map((id) => inCohort(id, context))).toEqual([false, true, false, true]);
	});

	it("works out a cohort's cohorts: in, not_in, and negated", () => {
		const cohorts = [
			dynamic(1, and(person("plan", "pro"))),
			dynamic(2, and(member(1))),
			dynamic(3, and(member(1, { operator: "not_in" }))),
			dynamic(4, and(member(1, { negation: true }))),
			dynamic(5, and(member(1, { operator: "not_in", negation: true }))),
		];
		const pro = contextOf(cohorts, { plan: "pro" });
		expect([2, 3, 4, 5].map((id) => inCohort(id, pro))).toEqual([true, false, false, true]);
		const free = contextOf(cohorts, { plan: "free" });
		expect([2, 3, 4, 5].map((id) => inCohort(id, free))).toEqual([false, true, true, false]);
	});

	it("takes a static cohort's people from what the person's object holds", () => {
		const cohorts = [staticCohort(7), dynamic(8, or(member(7), person("plan", "pro")))];
		expect(inCohort(7, contextOf(cohorts, {}, [7]))).toBe(true);
		expect(inCohort(7, contextOf(cohorts, {}, [9]))).toBe(false);
		expect(inCohort(8, contextOf(cohorts, {}, [7]))).toBe(true);
		// Not known, it fails; unless a condition before it decides.
		expect(inCohort(7, contextOf(cohorts, {}, null))).toBe("unknown_membership");
		expect(inCohort(8, contextOf(cohorts, {}, null))).toBe("unknown_membership");
		const decided = [staticCohort(7), dynamic(8, or(person("plan", "pro"), member(7)))];
		expect(inCohort(8, contextOf(decided, { plan: "pro" }, null))).toBe(true);
	});

	it("fails on a cohort missing or in a cycle anywhere it needs, whichever condition comes first", () => {
		const cohorts = [
			dynamic(1, or(person("plan", "pro"), member(99))),
			dynamic(2, and(member(3))),
			dynamic(3, or(person("plan", "pro"), member(2))),
		];
		const context = contextOf(cohorts, { plan: "pro" });
		expect(inCohort(1, context)).toBe("missing");
		expect(inCohort(2, context)).toBe("cycle");
		expect(inCohort(3, context)).toBe("cycle");
		expect(inCohort(99, context)).toBe("missing");
	});

	it("works out each cohort once a request, however many ask", () => {
		const cohorts = [dynamic(1, and(person("plan", "pro"))), dynamic(2, and(member(1)))];
		const memo = new Map();
		expect(inCohort(2, contextOf(cohorts, { plan: "pro" }), memo)).toBe(true);
		expect([...memo.entries()].sort()).toEqual([
			[1, true],
			[2, true],
		]);
		// A kept answer is the answer, whatever the properties now say.
		expect(inCohort(1, contextOf(cohorts, { plan: "free" }), memo)).toBe(true);
	});
});

describe("a cohort, written", () => {
	const stored = (cohort: CohortDefinition): StoredCohort => ({
		...cohort,
		deleted: false,
		count: cohort.is_static ? 0 : null,
		created_at: 0,
		updated_at: 0,
		created_by: "admin",
	});
	const project = [
		stored(dynamic(1, and(person("plan", "pro")))),
		stored(dynamic(2, and(member(1)))),
		stored(staticCohort(3)),
	];
	const refusal = (outcome: ReturnType<typeof prepareCohort>) =>
		"refused" in outcome && outcome.refused.status === 400
			? outcome.refused.problems.map(({ code, attr, detail }) => `${code} ${attr}: ${detail}`)
			: [];

	it("needs filters when dynamic, and takes none when static", () => {
		expect(refusal(prepareCohort({ name: "No filters" }, null, project))).toEqual([
			"required filters: A dynamic cohort needs filters: who is in it.",
		]);
		expect(
			refusal(prepareCohort({ is_static: true, filters: { properties: and() } }, null, project)),
		).toEqual(["invalid filters: A static cohort is the people added to it, and has no filters."]);
		expect(prepareCohort({ name: "List", is_static: true }, null, project)).toEqual({
			fields: { name: "List", is_static: true, filters: null },
		});
	});

	it("stays static or dynamic", () => {
		expect(
			refusal(prepareCohort({ is_static: true }, project[0] as StoredCohort, project)),
		).toEqual(["invalid is_static: Cannot be changed after the cohort is made."]);
		expect(prepareCohort({ name: "Renamed" }, project[0] as StoredCohort, project)).toEqual({
			fields: { name: "Renamed" },
		});
	});

	it("names only cohorts that are there, and never itself, however far round", () => {
		expect(
			refusal(prepareCohort({ filters: { properties: and(member(42)) } }, null, project)),
		).toEqual(["invalid filters.properties.values[0].value: There is no cohort with this id."]);
		const first = project[0] as StoredCohort;
		expect(
			refusal(prepareCohort({ filters: { properties: or(member(1)) } }, first, project)),
		).toEqual(["invalid filters.properties.values[0].value: A cohort cannot include itself."]);
		expect(
			refusal(prepareCohort({ filters: { properties: or(and(member(2))) } }, first, project)),
		).toEqual([
			"invalid filters.properties.values[0].values[0].value: Including this cohort makes a cycle back to this one.",
		]);
		expect(prepareCohort({ filters: { properties: and(member(3)) } }, first, project)).toEqual({
			fields: { filters: { properties: and(member(3)) } },
		});
	});
});

describe("the store", () => {
	const config = (rules: Rule[]): Config => ({
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules,
	});
	const inCohortRule = (id: number): Rule =>
		({
			rule_type: "targeted_release",
			targeting: { properties: [{ type: "cohort", key: "id", value: id }] },
			value: true,
		}) as unknown as Rule;

	it("keeps a cohort from being deleted while a flag or a cohort names it", async () => {
		const store = new MemoryFlagStore();
		const made = await store.createCohort(
			{ name: "Pro", filters: { properties: and(person("plan", "pro")) } },
			"admin",
			0,
		);
		const id = "cohort" in made ? made.cohort.id : 0;
		await store.createCohort(
			{ name: "Pro too", filters: { properties: and(member(id)) } },
			"admin",
			0,
		);
		expect(
			await store.create("pro", { filters: config([inCohortRule(id)]) }, "admin", 0),
		).toHaveProperty("flag");

		expect(await store.deleteCohort(id, 1)).toEqual({
			refused: { status: 409, detail: `flag pro, cohort 2 name cohort ${id}; change them first` },
		});
		await store.delete("pro", 1);
		await store.deleteCohort(2, 1);
		expect(await store.deleteCohort(id, 1)).toEqual({ deleted: true });
		expect(await store.deleteCohort(id, 1)).toBeNull();
	});

	it("lets a flag name a cohort that asks what the person did, and keeps its tallies", async () => {
		const store = new MemoryFlagStore();
		const did = {
			type: "behavioral",
			key: "$pageview",
			value: "performed_event",
			time_value: 7,
			time_interval: "day",
		} as CohortCondition;
		await store.createCohort({ name: "Active", filters: { properties: and(did) } }, "admin", 0);
		await store.createCohort(
			{ name: "Active too", filters: { properties: and(member(1)) } },
			"admin",
			0,
		);
		expect((await store.list()).tallies).toEqual([]);
		expect(
			await store.create("f2", { filters: config([inCohortRule(2)]) }, "admin", 1000),
		).toHaveProperty("flag");
		const { tallies } = await store.list();
		expect(tallies).toMatchObject([
			{
				spec: { kind: "trail", event: "$pageview", filters: null, first: false, days: null },
				// From when every copy of the definitions ingest reads has it.
				since: 1000 + TALLY_PROPAGATION_MS,
				ready: false,
			},
		]);
		// One no flag needs any more goes.
		expect(await store.delete("f2", 2000)).toEqual({ deleted: true });
		expect((await store.list()).tallies).toEqual([]);
	});

	it("keeps a flag from naming a cohort whose conditions tallies cannot answer, however deep", async () => {
		const store = new MemoryFlagStore();
		const sequence = {
			type: "behavioral",
			key: "$pageview",
			value: "performed_event_sequence",
			time_value: 7,
			time_interval: "day",
			seq_event: "signup",
			seq_time_value: 1,
			seq_time_interval: "day",
		} as CohortCondition;
		await store.createCohort(
			{ name: "Converted", filters: { properties: and(sequence) } },
			"admin",
			0,
		);
		await store.createCohort(
			{ name: "Converted too", filters: { properties: and(member(1)) } },
			"admin",
			0,
		);
		await store.createCohort(
			{ name: "Pro", filters: { properties: and(person("plan", "pro")) } },
			"admin",
			0,
		);
		for (const id of [1, 2]) {
			expect(
				await store.create(`f${id}`, { filters: config([inCohortRule(id)]) }, "admin", 0),
			).toEqual({
				refused: {
					status: 400,
					problems: [
						{
							code: "unsupported",
							attr: "filters.rules[0].targeting.properties[0].value",
							detail:
								"A flag cannot use this cohort: cohort 1's performed_event_sequence condition on $pageview: a sequence needs the time of every event, which is not kept for flags: questions can use it.",
						},
					],
				},
			});
		}
		expect(
			await store.create("pro", { filters: config([inCohortRule(3)]) }, "admin", 0),
		).toHaveProperty("flag");
		// Nor may a cohort a flag names come to ask it, directly or through another.
		expect(await store.updateCohort(3, { filters: { properties: and(sequence) } }, 1)).toEqual({
			refused: {
				status: 409,
				detail:
					"pro names this cohort, and a flag cannot use it so changed (cohort 3's performed_event_sequence condition on $pageview: a sequence needs the time of every event, which is not kept for flags: questions can use it); change it first",
			},
		});
		expect(
			await store.updateCohort(3, { filters: { properties: or(member(2)) } }, 1),
		).toMatchObject({
			refused: { status: 409 },
		});
		expect(await store.updateCohort(1, { name: "Converted this week" }, 1)).toHaveProperty(
			"cohort",
		);
	});

	it("refuses a flag naming a cohort that is not there", async () => {
		const store = new MemoryFlagStore();
		expect(await store.create("pro", { filters: config([inCohortRule(5)]) }, "admin", 0)).toEqual({
			refused: {
				status: 400,
				problems: [
					{
						code: "invalid",
						attr: "filters.rules[0].targeting.properties[0].value",
						detail: "There is no cohort with this id.",
					},
				],
			},
		});
	});

	it("counts and lists a static cohort's people, and only a static cohort's", async () => {
		const store = new MemoryFlagStore();
		await store.createCohort({ name: "List", is_static: true }, "admin", 0);
		await store.createCohort({ name: "Pro", filters: { properties: and() } }, "admin", 0);
		expect(await store.recordMembers(1, ["p-b", "p-a", "p-c", "p-a"], true, 5)).toEqual({
			count: 3,
		});
		expect(await store.recordMembers(1, ["p-c"], false, 6)).toEqual({ count: 2 });
		expect(await store.members(1, null, 10)).toEqual(["p-a", "p-b"]);
		expect(await store.members(1, "p-a", 10)).toEqual(["p-b"]);
		expect((await store.getCohort(1))?.count).toBe(2);
		expect(await store.recordMembers(2, ["p-a"], true, 5)).toBeNull();
		expect(await store.members(2, null, 10)).toBeNull();
		expect(await store.members(9, null, 10)).toBeNull();
	});
});

describe("a flag's cohort conditions", () => {
	const flag = (key: string, id: number, fields: Record<string, unknown> = {}): FlagDefinition => ({
		id: key.length,
		key,
		active: true,
		filters: {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				{
					id: "00000000-0000-4000-8000-000000000001",
					rule_type: "targeted_release",
					targeting: { properties: [{ type: "cohort", key: "id", value: id, ...fields }] },
					value: true,
				} as Rule,
			],
		},
	});
	const cohorts = [dynamic(1, and(person("plan", "pro"))), staticCohort(2)];
	const evaluate = async (
		flags: FlagDefinition[],
		subject: { properties?: Record<string, unknown>; complete?: boolean; static?: number[] | null },
	) => {
		const { flags: results } = await evaluateFlags(
			flags,
			{
				distinctId: "ada",
				personProperties: subject.properties ?? {},
				complete: subject.complete ?? true,
				staticCohorts: subject.static === undefined ? [] : subject.static,
			},
			{ timezone: "UTC", now: 0, explicitExactMatching: true, cohorts },
		);
		return (key: string) => results.get(key)?.outcome;
	};

	it("targets the people in a cohort, or not in it, and negates as any condition does", async () => {
		const flags = [
			flag("in-pro", 1),
			flag("not-in-pro", 1, { operator: "not_in" }),
			flag("in-pro-negated", 1, { negation: true }),
			flag("in-list", 2, { operator: "in" }),
		];
		const pro = await evaluate(flags, { properties: { plan: "pro" }, static: [2] });
		expect(
			["in-pro", "not-in-pro", "in-pro-negated", "in-list"].map((k) => pro(k)?.reason),
		).toEqual(["targeting_match", "no_rule_match", "no_rule_match", "targeting_match"]);
		const free = await evaluate(flags, { properties: { plan: "free" } });
		expect(
			["in-pro", "not-in-pro", "in-pro-negated", "in-list"].map((k) => free(k)?.reason),
		).toEqual(["no_rule_match", "targeting_match", "targeting_match", "no_rule_match"]);
	});

	it("fails without all the person's properties, or who is in a static cohort", async () => {
		const flags = [flag("in-pro", 1), flag("in-list", 2)];
		const partial = await evaluate(flags, { properties: { plan: "pro" }, complete: false });
		expect(partial("in-pro")).toEqual({ reason: "error", error: "missing_context" });
		const unknown = await evaluate(flags, { properties: { plan: "pro" }, static: null });
		expect(unknown("in-pro")).toMatchObject({ reason: "targeting_match" });
		expect(unknown("in-list")).toEqual({ reason: "error", error: "missing_context" });
	});

	it("fails on a behavioural condition, which a flag cannot see, should one be reached", async () => {
		const active = dynamic(
			5,
			and({
				type: "behavioral",
				key: "$pageview",
				value: "performed_event",
				time_value: 1,
				time_interval: "day",
			} as CohortCondition),
		);
		const { flags: results } = await evaluateFlags(
			[flag("active", 5)],
			{ distinctId: "ada", personProperties: {}, complete: true, staticCohorts: [] },
			{ timezone: "UTC", now: 0, explicitExactMatching: true, cohorts: [active] },
		);
		expect(results.get("active")?.outcome).toEqual({ reason: "error", error: "missing_context" });
	});

	it("fails on a cohort that is not there", async () => {
		const outcome = await evaluate([flag("orphan", 9)], {});
		expect(outcome("orphan")).toEqual({ reason: "dependency_error", dependency: "cohort:9" });
	});

	it("reads the stored person, whatever the request sent", () => {
		expect(needsStoredPerson(flag("in-pro", 1), { plan: "pro" })).toBe(true);
	});

	it("gets a person's static cohorts from the same read as their properties", async () => {
		const flags = [flag("in-pro", 1), flag("in-list", 2)] as FlagDefinition[];
		const reads: string[] = [];
		const port = (
			found: { properties: Record<string, unknown>; static_cohorts?: number[] } | null,
		) =>
			({
				definitions: async (now) => ({
					flags: flags as never,
					cohorts: cohorts as never,
					tallies: [],
					tallyZone: "UTC",
					surveys: [],
					surveysOptIn: false,
					groupTypes: {},
					revision: 1,
					read_at: now,
				}),
				person: async (distinctId) => {
					reads.push(distinctId);
					return found;
				},
				timezone: "UTC",
				geoip: {},
			}) satisfies FlagsPort;
		const ask = readFlagsRequest({ token: "phc_test", distinct_id: "ada" });
		const known = await answerFlags(
			ask,
			"all",
			port({ properties: { plan: "pro" }, static_cohorts: [2] }),
			0,
		);
		expect(known.flags.get("in-pro")?.outcome.reason).toBe("targeting_match");
		expect(known.flags.get("in-list")?.outcome.reason).toBe("targeting_match");
		expect(reads).toEqual(["ada"]);
		// Nobody stored is in no static cohort, and matches on what the request sent.
		const nobody = await answerFlags(ask, "all", port(null), 0);
		expect(nobody.flags.get("in-list")?.outcome.reason).toBe("no_rule_match");
	});
});
