/**
 * Group flags (FLAGS.md §4): the contract's config, assignment by the key a
 * request names for the flag's group type, `missing_group_key`, a group's
 * properties, and the indexes group types get on first sight.
 */

import { afterEach, describe, expect, it } from "vitest";
import { checkConfig, GROUP_TYPES } from "./config.ts";
import { evaluateFlags, evaluateRules, groupOf, groupReads } from "./evaluate.ts";
import { forgetGroupTypesSent, groupTypeRegistry } from "./grouptypes.ts";
import { answerFlags, type FlagsPort, readFlagsRequest } from "./serve.ts";
import { MemoryFlagStore, type StoredFlag } from "./store.ts";
import type { Config, FlagDefinition, Predicate, Rule } from "./types.ts";

const ruleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const release = (n: number, properties: Predicate[] = []): Rule => ({
	id: ruleId(n),
	rule_type: "targeted_release",
	targeting: { properties },
	value: true,
});

const rollout = (percentage: number, properties: Predicate[] = []): Rule => ({
	id: ruleId(9),
	rule_type: "percentage_rollout",
	targeting: { properties },
	value: true,
	rollout_percentage: percentage,
	on_rollout_miss: "continue",
	assignment_algorithm: "sha1_60_v1",
	seed: "group-release",
});

const grouped = (rules: Rule[], index = 0): Config => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules,
	aggregation_group_type_index: index,
});

const plan = (value: string): Predicate => ({
	type: "group",
	key: "plan",
	operator: "exact",
	value,
	group_type_index: 0,
});

const flag = (key: string, filters: Config): FlagDefinition => ({
	id: key.length,
	key,
	active: true,
	filters,
});

const TYPES = { "0": "company", "1": "team" };

describe("a group flag, as written", () => {
	const problems = (document: unknown) =>
		checkConfig(document, { writing: true }).problems.map(({ code, attr }) => `${code} ${attr}`);

	it("takes the contract's group configs whole, person properties and all", () => {
		expect(problems(grouped([release(1, [plan("pro")]), rollout(50)]))).toEqual([]);
		expect(
			problems(
				grouped([
					release(1, [
						{ type: "person", key: "email", operator: "icontains", value: "@acme.com" },
						{ ...plan("pro"), group_type_index: null } as Predicate,
					]),
				]),
			),
		).toEqual([]);
	});

	it("names a group type by an index from 0 to 4", () => {
		expect(problems(grouped([], GROUP_TYPES))).toEqual([
			"invalid filters.aggregation_group_type_index",
		]);
		expect(problems(grouped([], -1))).toEqual(["invalid filters.aggregation_group_type_index"]);
		expect(problems({ ...grouped([]), aggregation_group_type_index: "0" })).toEqual([
			"invalid filters.aggregation_group_type_index",
		]);
	});

	it("takes group properties of any group type, in person flags too: PostHog's mixed targeting", () => {
		const team = { ...plan("pro"), group_type_index: 1 } as Predicate;
		const person: Config = { ...grouped([release(1, [team])]) };
		delete person.aggregation_group_type_index;
		expect(problems(person)).toEqual([]);
		expect(problems(grouped([release(1, [team])]))).toEqual([]);
		expect(
			problems(grouped([release(1, [{ ...plan("pro"), group_type_index: 7 } as Predicate])])),
		).toEqual(["invalid filters.rules[0].targeting.properties[0].group_type_index"]);
		expect(
			problems(
				grouped([release(1, [{ ...plan("pro"), operator: "regex", value: "(?=x)" } as Predicate])]),
			),
		).toEqual(["invalid filters.rules[0].targeting.properties[0].value"]);
	});

	it("refuses, when written, a group property naming no type in a person flag, which reads no group", () => {
		const nameless: Config = {
			...grouped([release(1, [{ ...plan("pro"), group_type_index: null } as Predicate])]),
		};
		delete nameless.aggregation_group_type_index;
		expect(problems(nameless)).toEqual([
			"invalid filters.rules[0].targeting.properties[0].group_type_index",
		]);
		// Read, it is the contract's, and evaluated as PostHog would.
		expect(checkConfig(nameless).problems).toEqual([]);
	});

	it("assigns by its group, so a rule takes no assign_by", () => {
		expect(problems(grouped([{ ...rollout(50), assign_by: "person" } as Rule]))).toEqual([
			"invalid filters.rules[0].assign_by",
		]);
	});
});

describe("a group flag's group", () => {
	it("is the key the request names for the type the index names", () => {
		const config = grouped([], 1);
		expect(groupOf(config, TYPES, { team: "t-1" })).toEqual({ type: "team", key: "t-1" });
		// A number is taken as its text, as PostHog takes it.
		expect(groupOf(config, TYPES, { team: 42 })).toEqual({ type: "team", key: "42" });
		for (const groups of [{}, { company: "acme" }, { team: "" }, { team: true }, { team: null }]) {
			expect(groupOf(config, TYPES, groups)).toBeNull();
		}
		expect(groupOf(grouped([], 2), TYPES, { team: "t-1" })).toBeNull();
		expect(groupOf({ ...config, aggregation_group_type_index: undefined }, TYPES, {})).toBeNull();
	});
});

describe("evaluating a group flag", () => {
	const evaluate = async (
		flags: FlagDefinition[],
		groups: Record<string, unknown>,
		groupProperties: Record<
			string,
			{ properties: Record<string, unknown> | null; complete: boolean }
		> = {},
		personProperties: Record<string, unknown> = {},
	) => {
		const { flags: results, errors } = await evaluateFlags(
			flags,
			{ distinctId: "ada", personProperties, complete: true, groups, groupProperties },
			{ timezone: "UTC", now: 0, explicitExactMatching: true, groupTypes: TYPES },
		);
		return { outcome: (key: string) => results.get(key)?.outcome, errors };
	};

	it("assigns the group, not the person: the rollout hashes the group's key", async () => {
		const half = grouped([rollout(50)]);
		// Whoever asks, a group's members get its answer, the one a person with its key as id would.
		const asPerson = { ...half, aggregation_group_type_index: undefined };
		for (const key of ["acme", "globex", "initech", "umbrella", "hooli", "stark"]) {
			const byGroup = (await evaluate([flag("half", half)], { company: key })).outcome("half");
			const expected = await evaluateRules(asPerson, {
				identifier: key,
				properties: {},
				complete: true,
				matching: { zone: undefined as never, now: 0, explicit: true },
			});
			expect(byGroup, key).toEqual(expected);
		}
	});

	it("gives missing_group_key, and no value, when the request names no group of its type", async () => {
		const { outcome, errors } = await evaluate(
			[
				flag("for-companies", grouped([release(1)])),
				flag("for-teams", grouped([release(1)], 1)),
				flag("for-nothing", grouped([release(1)], 3)),
				flag("after-teams", {
					version: 2,
					return_type: "boolean",
					default_value: false,
					rules: [
						release(2, [
							{ type: "flag", key: "for-teams", operator: "flag_evaluates_to", value: false },
						]),
					],
				}),
			],
			{ company: "acme" },
		);
		expect(outcome("for-companies")).toMatchObject({ reason: "targeting_match", value: true });
		expect(outcome("for-teams")).toEqual({ reason: "missing_group_key" });
		expect(outcome("for-nothing")).toEqual({ reason: "missing_group_key" });
		// Not a failure: what depends on it reads it as off.
		expect(errors).toBe(false);
		expect(outcome("after-teams")).toMatchObject({ reason: "targeting_match" });
	});

	it("reads the group's properties for group properties, and the person's for person ones", async () => {
		const flags = [
			flag("pro", grouped([release(1, [plan("pro")])])),
			flag(
				"pro-at-acme",
				grouped([
					release(1, [
						plan("pro"),
						{ type: "person", key: "email", operator: "icontains", value: "@acme" },
					]),
				]),
			),
		];
		const pro = { company: { properties: { plan: "pro" }, complete: true } };
		const { outcome } = await evaluate(flags, { company: "acme" }, pro, { email: "ada@acme.com" });
		expect(outcome("pro")).toMatchObject({ reason: "targeting_match" });
		expect(outcome("pro-at-acme")).toMatchObject({ reason: "targeting_match" });
		const free = { company: { properties: { plan: "free" }, complete: true } };
		expect((await evaluate(flags, { company: "acme" }, free)).outcome("pro")).toMatchObject({
			reason: "no_rule_match",
		});
	});

	it("reads another group type's group in a group flag, and any group's in a person flag", async () => {
		const team = (value: string, operator = "exact"): Predicate =>
			({ type: "group", key: "size", operator, value, group_type_index: 1 }) as Predicate;
		const person = (rules: Rule[]): Config => ({
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules,
		});
		const flags = [
			flag("company-with-big-team", grouped([release(1, [plan("pro"), team("big")])])),
			flag("in-a-big-team", person([release(1, [team("big")])])),
			flag("not-in-a-big-team", person([release(1, [team("big", "is_not")])])),
		];
		const both = {
			company: { properties: { plan: "pro" }, complete: true },
			team: { properties: { size: "big" }, complete: true },
		};
		const named = await evaluate(flags, { company: "acme", team: "t-1" }, both);
		expect(named.outcome("company-with-big-team")).toMatchObject({ reason: "targeting_match" });
		expect(named.outcome("in-a-big-team")).toMatchObject({ reason: "targeting_match" });
		expect(named.outcome("not-in-a-big-team")).toMatchObject({ reason: "no_rule_match" });

		// Naming no team, the person is in none: its properties are missing, as PostHog has it.
		const teamless = await evaluate(flags, { company: "acme" }, both);
		expect(teamless.outcome("company-with-big-team")).toMatchObject({ reason: "no_rule_match" });
		expect(teamless.outcome("in-a-big-team")).toMatchObject({ reason: "no_rule_match" });
		expect(teamless.outcome("not-in-a-big-team")).toMatchObject({ reason: "targeting_match" });
		expect(teamless.errors).toBe(false);
	});

	it("fails on a group type no index names yet, and reads no group for a predicate naming none", async () => {
		const unknown = flag("unknown", {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [release(1, [{ ...plan("pro"), group_type_index: 3 } as Predicate])],
		});
		const nameless = flag("nameless", {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				release(1, [{ ...plan("pro"), operator: "is_not", group_type_index: null } as Predicate]),
			],
		});
		const { outcome } = await evaluate([unknown, nameless], { company: "acme" });
		expect(outcome("unknown")).toEqual({ reason: "error", error: "missing_context" });
		expect(outcome("nameless")).toMatchObject({ reason: "targeting_match" });
	});

	it("fails on a property of the group that is not known, and matches on one known missing", async () => {
		const flags = [flag("pro", grouped([release(1, [plan("pro")])]))];
		const partial = await evaluate(
			flags,
			{ company: "acme" },
			{ company: { properties: {}, complete: false } },
		);
		expect(partial.outcome("pro")).toEqual({ reason: "error", error: "missing_context" });
		const known = await evaluate(
			flags,
			{ company: "acme" },
			{ company: { properties: {}, complete: true } },
		);
		expect(known.outcome("pro")).toMatchObject({ reason: "no_rule_match" });
		const notSent = await evaluate(flags, { company: "acme" });
		expect(notSent.outcome("pro")).toEqual({ reason: "error", error: "missing_context" });
	});

	it("reads, for each group property, its own type's group, or the flag's when it names none", () => {
		const both = flag(
			"both",
			grouped([
				release(1, [
					plan("pro"),
					{ ...plan("pro"), key: "seats", group_type_index: null } as Predicate,
				]),
				release(2, [{ ...plan("pro"), key: "size", group_type_index: 1 } as Predicate]),
			]),
		);
		expect(groupReads(both)).toEqual(
			new Map([
				[0, new Set(["plan", "seats"])],
				[1, new Set(["size"])],
			]),
		);
		expect(groupReads(flag("all", grouped([release(1)])))).toEqual(new Map());
	});
});

describe("answering for group flags", () => {
	const stored = (key: string, filters: Config): StoredFlag => ({
		...flag(key, filters),
		name: "",
		version: 1,
		deleted: false,
		evaluation_runtime: "all",
		evaluation_contexts: [],
		created_at: 0,
		updated_at: 0,
		created_by: "admin",
	});
	const flags = [
		stored("pro", grouped([release(1, [plan("pro")])])),
		stored("everyone", grouped([release(1)])),
	];
	const port = (group?: FlagsPort["group"]): FlagsPort & { reads: string[] } => {
		const reads: string[] = [];
		return {
			reads,
			definitions: async (now) => ({
				flags,
				cohorts: [],
				tallies: [],
				tallyZone: "UTC",
				surveys: [],
				surveysOptIn: false,
				groupTypes: TYPES,
				revision: 1,
				read_at: now,
			}),
			person: async () => null,
			...(group
				? {
						group: async (type: string, key: string) => {
							reads.push(`${type}:${key}`);
							return group(type, key);
						},
					}
				: {}),
			timezone: "UTC",
			geoip: {},
		};
	};
	const ask = (body: Record<string, unknown> = {}) =>
		readFlagsRequest({
			token: "phc_test",
			distinct_id: "ada",
			groups: { company: "acme" },
			...body,
		});

	it("reads the stored group once, where a flag needs it, and lets the request's properties win", async () => {
		const reading = port(async () => ({ plan: "pro", seats: 5 }));
		const answer = await answerFlags(ask(), "all", reading, 0);
		expect(answer.flags.get("pro")?.outcome.reason).toBe("targeting_match");
		expect(reading.reads).toEqual(["company:acme"]);

		const sent = port(async () => ({ plan: "pro" }));
		const overridden = await answerFlags(
			ask({ group_properties: { company: { plan: "free" } } }),
			"all",
			sent,
			0,
		);
		expect(overridden.flags.get("pro")?.outcome.reason).toBe("no_rule_match");
		expect(sent.reads).toEqual([]);
	});

	it("reads the stored group for what the request did not send, and keeps what it did", async () => {
		const both = stored(
			"pro-and-big",
			grouped([
				release(1, [
					plan("pro"),
					{ type: "group", key: "seats", operator: "gt", value: 10, group_type_index: 0 },
				]),
			]),
		);
		const reading = port(async () => ({ plan: "pro", seats: 20 }));
		const answer = await answerFlags(
			ask({ group_properties: { company: { plan: "free" } }, flag_keys: ["pro-and-big"] }),
			"all",
			{
				...reading,
				definitions: async (now) => ({
					flags: [both],
					cohorts: [],
					tallies: [],
					tallyZone: "UTC",
					surveys: [],
					surveysOptIn: false,
					groupTypes: TYPES,
					revision: 1,
					read_at: now,
				}),
			},
			0,
		);
		expect(reading.reads).toEqual(["company:acme"]);
		expect(answer.flags.get("pro-and-big")?.outcome.reason).toBe("no_rule_match");
	});

	it("gives each group the request names its key as `$group_key`, as PostHog's service does", async () => {
		expect(ask().groupProperties).toEqual({ company: { $group_key: "acme" } });
		const byKey = stored(
			"acme-only",
			grouped([
				release(1, [
					{
						type: "group",
						key: "$group_key",
						operator: "exact",
						value: "acme",
						group_type_index: 0,
					},
				]),
			]),
		);
		const answering = (reading: ReturnType<typeof port>) => ({
			...reading,
			definitions: async (now: number) => ({
				flags: [byKey],
				cohorts: [],
				tallies: [],
				tallyZone: "UTC",
				surveys: [],
				surveysOptIn: false,
				groupTypes: TYPES,
				revision: 1,
				read_at: now,
			}),
		});
		const reading = port(async () => ({ plan: "free" }));
		const answer = await answerFlags(
			ask({ flag_keys: ["acme-only"] }),
			"all",
			answering(reading),
			0,
		);
		expect(answer.flags.get("acme-only")?.outcome.reason).toBe("targeting_match");
		// The request said it: no stored group is read for it.
		expect(reading.reads).toEqual([]);
		// A `$group_key` the request sent gives way to the key its groups name.
		const sent = await answerFlags(
			ask({ flag_keys: ["acme-only"], group_properties: { company: { $group_key: "other" } } }),
			"all",
			answering(port(async () => ({}))),
			0,
		);
		expect(sent.flags.get("acme-only")?.outcome.reason).toBe("targeting_match");
		const elsewhere = await answerFlags(
			ask({ flag_keys: ["acme-only"], groups: { company: "globex" } }),
			"all",
			answering(port(async () => ({}))),
			0,
		);
		expect(elsewhere.flags.get("acme-only")?.outcome.reason).toBe("no_rule_match");
	});

	it("reads each group type's stored group once, however many flags read it", async () => {
		const team: Predicate = {
			type: "group",
			key: "size",
			operator: "exact",
			value: "big",
			group_type_index: 1,
		};
		const mixed = [
			stored("pro", grouped([release(1, [plan("pro")])])),
			stored("big-team", {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [release(1, [team])],
			}),
			stored("pro-and-big", grouped([release(1, [plan("pro"), team])])),
		];
		const reading = port(async (type) => (type === "company" ? { plan: "pro" } : { size: "big" }));
		const answer = await answerFlags(
			ask({ groups: { company: "acme", team: "t-1" } }),
			"all",
			{
				...reading,
				definitions: async (now) => ({
					flags: mixed,
					cohorts: [],
					tallies: [],
					tallyZone: "UTC",
					surveys: [],
					surveysOptIn: false,
					groupTypes: TYPES,
					revision: 1,
					read_at: now,
				}),
			},
			0,
		);
		expect([...answer.flags.values()].map((f) => f.outcome.reason)).toEqual([
			"targeting_match",
			"targeting_match",
			"targeting_match",
		]);
		expect(reading.reads.sort()).toEqual(["company:acme", "team:t-1"]);
	});

	it("knows a group never identified has no properties", async () => {
		const answer = await answerFlags(
			ask(),
			"all",
			port(async () => null),
			0,
		);
		expect(answer.flags.get("pro")?.outcome.reason).toBe("no_rule_match");
		expect(answer.flags.get("everyone")?.outcome.reason).toBe("targeting_match");
	});

	it("fails the flags that needed the group when it cannot be read, and only those", async () => {
		const answer = await answerFlags(
			ask(),
			"all",
			port(async () => {
				throw new Error("the object is away");
			}),
			0,
		);
		expect(answer.errors).toBe(true);
		expect(answer.flags.get("pro")?.outcome).toEqual({
			reason: "error",
			error: "group_unavailable",
		});
		expect(answer.flags.get("everyone")?.outcome.reason).toBe("targeting_match");
	});

	it("knows only what the request sends where groups are not kept", async () => {
		const answer = await answerFlags(ask(), "all", port(), 0);
		expect(answer.flags.get("pro")?.outcome).toEqual({ reason: "error", error: "missing_context" });
		const sent = await answerFlags(
			ask({ group_properties: { company: { plan: "pro" } } }),
			"all",
			port(),
			0,
		);
		expect(sent.flags.get("pro")?.outcome.reason).toBe("targeting_match");
	});
});

describe("group type indexes", () => {
	afterEach(() => forgetGroupTypesSent());

	it("are given in the order first seen, once each, five at most, and moving the revision only then", async () => {
		const store = new MemoryFlagStore();
		expect(await store.seeGroupTypes(["company", "team", "company"], 0)).toEqual({
			"0": "company",
			"1": "team",
		});
		const { revision } = await store.list();
		expect(await store.seeGroupTypes(["team"], 0)).toEqual({ "0": "company", "1": "team" });
		expect((await store.list()).revision).toBe(revision);
		await store.seeGroupTypes(["a", "b", "c", "d", "", "x".repeat(401)], 0);
		expect((await store.list()).groupTypes).toEqual({
			"0": "company",
			"1": "team",
			"2": "a",
			"3": "b",
			"4": "c",
		});
	});

	it("are sent to the project's object once per isolate, off the response path, and again after a failure", async () => {
		const calls: string[][] = [];
		let failing = true;
		const store = new MemoryFlagStore();
		const pending: Promise<unknown>[] = [];
		const registry = groupTypeRegistry(
			() =>
				({
					seeGroupTypes: async (names: readonly string[], now: number) => {
						calls.push([...names]);
						if (failing) throw new Error("the object is away");
						return store.seeGroupTypes(names, now);
					},
				}) as never,
			(promise) => pending.push(promise),
		);
		registry.see("p1", ["company"]);
		await Promise.all(pending);
		registry.see("p1", ["company", "team"]);
		await Promise.all(pending);
		failing = false;
		registry.see("p1", ["company", "team"]);
		registry.see("p1", ["team"]);
		await Promise.all(pending);
		expect(calls).toEqual([["company"], ["company", "team"], ["company", "team"]]);
		expect((await store.list()).groupTypes).toEqual({ "0": "company", "1": "team" });
		registry.see("p2", ["company"]);
		expect(calls).toHaveLength(4);
	});
});
