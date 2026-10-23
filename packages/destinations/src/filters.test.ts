/**
 * PostHog's filter compiler tests (`posthog/cdp/test/test_filters.py` at
 * `6e7cc9f`). Left out: data warehouse sources and internal events'
 * dotted keys, which Plovent does not serve. PostHog's messages point to its
 * settings page; Plovent's point to the project's settings.
 */

import { exec, HOG_EXTERNAL, HOGQL_BYTECODE_VERSION } from "@plovent/hog";
import { describe, expect, it } from "vitest";
import {
	type CohortDefinition,
	compileFilters,
	createFiltersBytecode,
	type FilterContext,
	RUNTIME_CONTRACT,
} from "./filters.ts";
import type { HogFunctionFilters } from "./types.ts";

const ACTION_ID = 7;

const context = (overrides: Partial<FilterContext> = {}): FilterContext => ({
	actions: new Map([
		[ACTION_ID, { steps: [{ event: "$pageview", url: "docs", url_matching: "contains" }] }],
	]),
	testAccountFilters: [
		{ key: "email", value: "@posthog.com", operator: "not_icontains", type: "person" },
	],
	...overrides,
});

const FILTERS: HogFunctionFilters = {
	events: [
		{
			id: "$pageview",
			name: "$pageview",
			type: "events",
			order: 0,
			properties: [{ key: "url", value: "docs", operator: "icontains", type: "event" }],
		},
	],
	actions: [{ id: `${ACTION_ID}`, name: "Test Action", type: "actions", order: 1 }],
	properties: [
		{ key: "email", value: "@posthog.com", operator: "icontains", type: "person" },
		{ key: "name", value: "ben", operator: "exact", type: "person" },
	],
	filter_test_accounts: true,
};

const run = (bytecode: unknown, globals: Record<string, unknown>) =>
	exec(bytecode as unknown[], { globals, external: HOG_EXTERNAL }).result;

const hogql = (key: string): HogFunctionFilters => ({ properties: [{ type: "hogql", key }] });
const compiled = (filters: HogFunctionFilters, ctx = context()) => compileFilters(filters, ctx);

describe("filters", () => {
	it("empty filters match everything", () => {
		const bytecode = createFiltersBytecode({}, context());
		expect(bytecode).toEqual(["_H", HOGQL_BYTECODE_VERSION, 29]);
		expect(run(bytecode, {})).toBe(true);
	});

	it("all events match everything", () => {
		const bytecode = createFiltersBytecode(
			{ events: [{ id: null, name: "All events", type: "events", order: 0 }] },
			context(),
		);
		expect(bytecode).toEqual(["_H", HOGQL_BYTECODE_VERSION, 29]);
	});

	it("rejects a bare unknown column", () => {
		expect(compiled(hogql("organization = 'acme'")).bytecode_error).toContain("organization");
	});

	it("rejects SELECT", () => {
		// The parser here refuses SELECT outright; PostHog's parses it and the compiler refuses it.
		expect(compiled(hogql("(select 1)")).bytecode_error).toBeTruthy();
	});

	it("rejects a global the runtime does not have", () => {
		const response = compiled(hogql("$virt_is_bot"));
		expect(response.bytecode_error).toContain("$virt_is_bot");
		expect(response.bytecode).toBeNull();
	});

	it("carries the contract it compiled against", () => {
		expect(compiled(hogql("event = 'x'")).bytecode_contract).toBe(RUNTIME_CONTRACT);
		expect(RUNTIME_CONTRACT).toHaveLength(16);
		expect(
			compiled({ ...hogql("event = 'x'"), bytecode_contract: "older" }).bytecode_contract,
		).toBe(RUNTIME_CONTRACT);
		const broken = compiled({ ...hogql("$virt_is_bot = true"), bytecode_contract: "older" });
		expect(broken.bytecode).toBeNull();
		expect(broken).not.toHaveProperty("bytecode_contract");
	});

	it("allows a global the runtime does have", () => {
		expect(compiled(hogql("person.properties.email is not null"))).not.toHaveProperty(
			"bytecode_error",
		);
	});

	it("allows what the other consumers compile", () => {
		expect(
			compiled({
				events: [
					{
						id: "$exception",
						type: "events",
						properties: [{ key: "$exception_type", value: "TypeError", type: "event" }],
					},
				],
			}),
		).not.toHaveProperty("bytecode_error");
		expect(
			compiled({
				properties: [
					{ key: "email", value: "@example.com", operator: "icontains", type: "person" },
				],
			}),
		).not.toHaveProperty("bytecode_error");
	});

	it("rejects a global only some callers supply", () => {
		expect(compiled(hogql("has(cohort_ids, 1)")).bytecode_error).toContain("cohort_ids");
	});

	it("allows a named STL callback", () => {
		expect(compiled(hogql("arrayMap(lower, ['A'])[1] = 'a'"))).not.toHaveProperty("bytecode_error");
		expect(compiled(hogql("arrayMap(sleep, [1])[1] = 1")).bytecode_error).toContain("sleep");
		expect(
			compiled(hogql("arrayMap(sortableSemver, ['1.2.3'])[1] != []")).bytecode_error,
		).toContain("sortableSemver");
		expect(compiled(hogql("sortableSemver('1.2.3')[1] = 1"))).not.toHaveProperty("bytecode_error");
	});

	it("rejects a function the runtime does not have", () => {
		for (const key of ["max2(1, 2) > 1", "sleep(1) = 1", "event() = 'x'", "properties() = 'x'"]) {
			const response = compiled(hogql(key));
			expect(response.bytecode_error, key).toBeTruthy();
			expect(response.bytecode_error, key).toContain(key.split("(")[0]);
		}
	});

	it("rejects a call with the wrong number of arguments", () => {
		for (const [key, expected] of [
			["lower() = 'a'", "`lower` takes exactly 1 arguments, got 0"],
			["inCohort(1)", "`inCohort` takes exactly 2 arguments, got 1"],
			[
				"dateAdd(toIntervalDay(1), timestamp) > now()",
				"`dateAdd` takes exactly 3 arguments, got 2",
			],
		] as const) {
			expect(compiled(hogql(key)).bytecode_error ?? "", key).toContain(expected);
		}
	});

	it("rejects what the compiler lowers before the generic check", () => {
		for (const [key, expected] of [
			["if(true, true)", "`if` takes exactly 3 arguments, got 2"],
			["if(true, true, false, $virt_is_bot)", "`if` takes exactly 3 arguments, got 4"],
			["sql(event) = 1", "`sql` is not implemented"],
			["print(person.properties.email) = ''", "`print` is not implemented"],
			[
				"person.properties.email.startsWith('a')",
				"`person.properties.email.startsWith` is a value, not a function",
			],
			["(event)()", "`event` is a value, not a function"],
			["multiIf(true, true, false, true)", "`multiIf` takes an odd number of arguments, got 4"],
		] as const) {
			expect(compiled(hogql(key)).bytecode_error ?? "", key).toContain(expected);
		}
		expect(compiled(hogql("multiIf(true, true, false, true, false)"))).not.toHaveProperty(
			"bytecode_error",
		);
		expect(compiled(hogql("arrayMap(f -> f(1), [x -> x])[1] = 1"))).not.toHaveProperty(
			"bytecode_error",
		);
	});

	it("names the project's settings when the test-account filters cannot run", () => {
		const ctx = context({ testAccountFilters: [{ type: "hogql", key: "$virt_is_bot = false" }] });
		const result = compileFilters({ filter_test_accounts: true }, ctx);
		expect(result.bytecode).toBeNull();
		expect(result.bytecode_error).toBe(
			"Your internal/test user filters read $virt_is_bot, which real-time filters cannot read. Check the spelling, or use a field or function that real-time filters support. Update them in the project's settings.",
		);
		expect(
			compileFilters({ filter_test_accounts: true, ...hogql("$virt_traffic_type = 'y'") }, ctx)
				.bytecode_error,
		).toBe(
			"Your internal/test user filters read $virt_is_bot, which real-time filters cannot read. Check the spelling, or use a field or function that real-time filters support. This destination's own filters also read $virt_traffic_type. Update them in the project's settings.",
		);
		expect(
			compileFilters({ filter_test_accounts: true, ...hogql("$virt_is_bot = true") }, ctx)
				.bytecode_error,
		).toBe(
			"Your internal/test user filters read $virt_is_bot, which real-time filters cannot read. Check the spelling, or use a field or function that real-time filters support. This destination's own filters also read $virt_is_bot. Update them in the project's settings.",
		);
	});

	it("allows group globals and lambda parameters", () => {
		expect(
			compiled(hogql("group_0.properties.name = 'a' and $group_1 is not null")),
		).not.toHaveProperty("bytecode_error");
		expect(compiled(hogql("arrayExists(x -> x = 'a', elements_chain_texts)"))).not.toHaveProperty(
			"bytecode_error",
		);
	});

	it("compiles events", () => {
		expect(createFiltersBytecode({ events: FILTERS.events }, context())).toEqual([
			"_H",
			HOGQL_BYTECODE_VERSION,
			32,
			"$pageview",
			32,
			"event",
			1,
			1,
			11,
			32,
			"%docs%",
			32,
			"url",
			32,
			"properties",
			1,
			2,
			2,
			"toString",
			1,
			18,
			3,
			2,
		]);
	});

	it("compiles actions", () => {
		expect(createFiltersBytecode({ actions: FILTERS.actions }, context())).toEqual([
			"_H",
			HOGQL_BYTECODE_VERSION,
			32,
			"$pageview",
			32,
			"event",
			1,
			1,
			11,
			32,
			"%docs%",
			32,
			"$current_url",
			32,
			"properties",
			1,
			2,
			17,
			3,
			2,
		]);
	});

	it("compiles properties", () => {
		expect(createFiltersBytecode({ properties: FILTERS.properties }, context())).toEqual([
			"_H",
			HOGQL_BYTECODE_VERSION,
			32,
			"%@posthog.com%",
			32,
			"email",
			32,
			"properties",
			32,
			"person",
			1,
			3,
			2,
			"toString",
			1,
			18,
			32,
			"ben",
			32,
			"name",
			32,
			"properties",
			32,
			"person",
			1,
			3,
			11,
			3,
			2,
		]);
	});

	it("matches a numeric property against a multi-value exact filter", () => {
		const { bytecode } = compiled({
			properties: [
				{
					key: "$survey_response_1",
					value: ["1", "2", "3", "4", "5", "6"],
					operator: "exact",
					type: "event",
				},
			],
		});
		expect(run(bytecode, { properties: { $survey_response_1: 6 } })).toBe(true);
		expect(run(bytecode, { properties: { $survey_response_1: 7 } })).toBe(false);
	});

	it.each([
		[true, true],
		["true", true],
		[1, true],
		// PostHog's two VMs disagree here: its Python VM reads '1' as true, so `false = '1'` is
		// false, as its test asserts; its Node VM, which runs filters in production and runs them
		// here, reads only 'true' as true, so `false = '1'` holds and the event matches.
		[false, true],
		["false", false],
		[0, false],
	])("matches MCP error encodings: %s", (value, expected) => {
		const { bytecode } = compiled({
			events: [
				{
					id: "$mcp_tool_call",
					type: "events",
					properties: [
						{ key: "$mcp_is_error", value: ["true", true, 1], operator: "exact", type: "event" },
					],
				},
			],
		});
		expect(run(bytecode, { event: "$mcp_tool_call", properties: { $mcp_is_error: value } })).toBe(
			expected,
		);
	});

	it("compiles the whole", () => {
		expect(createFiltersBytecode(FILTERS, context())).toEqual([
			"_H",
			HOGQL_BYTECODE_VERSION,
			32,
			"%@posthog.com%",
			32,
			"email",
			32,
			"properties",
			32,
			"person",
			1,
			3,
			2,
			"toString",
			1,
			20,
			32,
			"%@posthog.com%",
			32,
			"email",
			32,
			"properties",
			32,
			"person",
			1,
			3,
			2,
			"toString",
			1,
			18,
			32,
			"ben",
			32,
			"name",
			32,
			"properties",
			32,
			"person",
			1,
			3,
			11,
			32,
			"$pageview",
			32,
			"event",
			1,
			1,
			11,
			32,
			"%docs%",
			32,
			"url",
			32,
			"properties",
			1,
			2,
			2,
			"toString",
			1,
			18,
			3,
			2,
			32,
			"$pageview",
			32,
			"event",
			1,
			1,
			11,
			32,
			"%docs%",
			32,
			"$current_url",
			32,
			"properties",
			1,
			2,
			17,
			3,
			2,
			4,
			2,
			3,
			4,
		]);
	});
});

describe("cohorts in the test-account filters", () => {
	let nextId = 1;
	const cohorts = new Map<number, CohortDefinition>();
	const cohort = (name: string, properties: unknown, isStatic = false) => {
		const made = { id: nextId++, name, is_static: isStatic, filters: { properties } };
		cohorts.set(made.id, made);
		return made;
	};
	const withAccounts = (testAccountFilters: unknown[]) =>
		compileFilters(
			{ filter_test_accounts: true },
			context({ testAccountFilters, cohort: (id) => cohorts.get(id) ?? null }),
		);
	const ERROR_TAIL =
		"Either switch to a cohort that only uses person properties, or replace the cohort with inline person property filters. Update them in the project's settings.";

	it("inlines a person-property cohort", () => {
		const made = cohort("Person property cohort", {
			type: "AND",
			values: [
				{ type: "person", key: "email", operator: "not_icontains", value: "@test.com" },
				{ type: "person", key: "is_internal", operator: "is_not", value: "true" },
			],
		});
		const result = withAccounts([{ type: "cohort", key: "id", value: made.id }]);
		expect(result.bytecode).not.toBeNull();
		expect(result).not.toHaveProperty("bytecode_error");
	});

	it("negates a cohort the filters exclude", () => {
		const made = cohort("Person property cohort", {
			type: "AND",
			values: [{ type: "person", key: "email", operator: "icontains", value: "@posthog.com" }],
		});
		const { bytecode } = withAccounts([
			{ type: "cohort", key: "id", value: made.id, operator: "not_in" },
		]);
		expect(run(bytecode, { person: { properties: { email: "test@other.com" } } })).toBe(true);
		expect(run(bytecode, { person: { properties: { email: "ben@posthog.com" } } })).toBe(false);
	});

	it("mixes a cohort with plain filters", () => {
		const made = cohort("Person property cohort", {
			type: "AND",
			values: [{ type: "person", key: "plan", operator: "exact", value: "enterprise" }],
		});
		const { bytecode } = withAccounts([
			{ type: "cohort", key: "id", value: made.id },
			{ type: "person", key: "email", operator: "not_icontains", value: "@test.com" },
		]);
		expect(
			run(bytecode, { person: { properties: { plan: "enterprise", email: "user@real.com" } } }),
		).toBe(true);
		expect(
			run(bytecode, { person: { properties: { plan: "free", email: "user@real.com" } } }),
		).toBe(false);
	});

	it("refuses a behavioral cohort", () => {
		const made = cohort("Behavioral cohort", {
			type: "AND",
			values: [
				{ type: "behavioral", key: "$pageview", value: "performed_event", event_type: "events" },
			],
		});
		const result = withAccounts([{ type: "cohort", key: "id", value: made.id }]);
		expect(result.bytecode).toBeNull();
		expect(result.bytecode_error).toBe(
			`Your internal/test user filters include cohorts that can't be used in real-time filters: cohort 'Behavioral cohort' (id=${made.id}) contains behavioral filters — only cohorts with exclusively person property filters can be used in real-time filters. ${ERROR_TAIL}`,
		);
	});

	it("refuses a cohort naming a cohort", () => {
		const inner = cohort("Inner cohort", {
			type: "AND",
			values: [{ type: "person", key: "email", operator: "exact", value: "x@y.com" }],
		});
		const outer = cohort("Outer cohort with nested ref", {
			type: "AND",
			values: [{ type: "cohort", key: "id", value: inner.id }],
		});
		expect(withAccounts([{ type: "cohort", key: "id", value: outer.id }]).bytecode_error).toBe(
			`Your internal/test user filters include cohorts that can't be used in real-time filters: cohort 'Outer cohort with nested ref' (id=${outer.id}) contains cohort filters — only cohorts with exclusively person property filters can be used in real-time filters. ${ERROR_TAIL}`,
		);
	});

	it("refuses a cohort that does not exist", () => {
		expect(withAccounts([{ type: "cohort", key: "id", value: 999999 }]).bytecode_error).toBe(
			`Your internal/test user filters include cohorts that can't be used in real-time filters: cohort id=999999 not found. ${ERROR_TAIL}`,
		);
	});

	it("inlines several cohorts", () => {
		const first = cohort("a", {
			type: "AND",
			values: [{ type: "person", key: "role", operator: "exact", value: "admin" }],
		});
		const second = cohort("b", {
			type: "AND",
			values: [{ type: "person", key: "org", operator: "exact", value: "internal" }],
		});
		const { bytecode } = withAccounts([
			{ type: "cohort", key: "id", value: first.id },
			{ type: "cohort", key: "id", value: second.id },
		]);
		expect(run(bytecode, { person: { properties: { role: "admin", org: "internal" } } })).toBe(
			true,
		);
		expect(run(bytecode, { person: { properties: { role: "user", org: "internal" } } })).toBe(
			false,
		);
	});

	it("excludes test and internal users", () => {
		const testUsers = cohort("Test users", {
			type: "AND",
			values: [{ type: "person", key: "$test_user", operator: "exact", value: "true" }],
		});
		const internal = cohort("Internal users", {
			type: "AND",
			values: [{ type: "person", key: "email", operator: "icontains", value: "@example.com" }],
		});
		const result = withAccounts([
			{ type: "cohort", key: "id", value: testUsers.id, operator: "not_in" },
			{ type: "cohort", key: "id", value: internal.id, operator: "not_in" },
		]);
		expect(result).not.toHaveProperty("bytecode_error");
		const person = (properties: Record<string, unknown>) =>
			run(result.bytecode, { person: { properties } });
		expect(person({ $test_user: "false", email: "customer@gmail.com" })).toBe(true);
		expect(person({ $test_user: "true", email: "customer@gmail.com" })).toBe(false);
		expect(person({ $test_user: "false", email: "alice@example.com" })).toBe(false);
		expect(person({ $test_user: "true", email: "dev@example.com" })).toBe(false);
	});

	it("keeps a cohort's OR", () => {
		const made = cohort("Internal domains", {
			type: "OR",
			values: [
				{ type: "person", key: "email", operator: "icontains", value: "@example.com" },
				{ type: "person", key: "email", operator: "icontains", value: "@test.io" },
			],
		});
		const { bytecode } = withAccounts([
			{ type: "cohort", key: "id", value: made.id, operator: "not_in" },
		]);
		const email = (address: string) =>
			run(bytecode, { person: { properties: { email: address } } });
		expect(email("customer@gmail.com")).toBe(true);
		expect(email("alice@example.com")).toBe(false);
		expect(email("bot@test.io")).toBe(false);
	});

	it("keeps a cohort's nested AND and OR", () => {
		const made = cohort("Complex filter cohort", {
			type: "AND",
			values: [
				{
					type: "OR",
					values: [
						{ type: "person", key: "email", operator: "icontains", value: "@example.com" },
						{ type: "person", key: "email", operator: "icontains", value: "@test.io" },
					],
				},
				{ type: "person", key: "role", operator: "exact", value: "engineer" },
			],
		});
		const { bytecode } = withAccounts([{ type: "cohort", key: "id", value: made.id }]);
		const person = (email: string, role: string) =>
			run(bytecode, { person: { properties: { email, role } } });
		expect(person("alice@example.com", "engineer")).toBe(true);
		expect(person("alice@example.com", "designer")).toBe(false);
		expect(person("alice@gmail.com", "engineer")).toBe(false);
		expect(person("bot@test.io", "engineer")).toBe(true);
	});

	it("refuses a cohort with no properties", () => {
		const made = cohort("Empty cohort", {});
		expect(withAccounts([{ type: "cohort", key: "id", value: made.id }]).bytecode_error).toBe(
			`Your internal/test user filters include cohorts that can't be used in real-time filters: cohort 'Empty cohort' (id=${made.id}) has no properties defined. ${ERROR_TAIL}`,
		);
	});
});
