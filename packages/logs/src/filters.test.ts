/**
 * The matcher, held to PostHog's tests of its ingest worker's at
 * `019dfc5109`:
 *
 * - `nodejs/src/logs/sampling/property-filter-match.test.ts`, every case.
 * - `nodejs/src/logs/sampling/filter-group-match.test.ts`, but for its span
 *   columns (traces' rules are not built) and the cases of its Avro wire
 *   values (a record's attributes are kept as text here, what PostHog's
 *   matcher decodes them to): the severity and service read from an
 *   attribute where the column is null, an untyped filter falling back to
 *   the resource (every filter here has a type), and a quoted value that is
 *   not JSON.
 *
 * And Plovent's own: this API's shape read as PostHog's groups, the caps
 * counted on it, and a `log` filter reading its column.
 */

import { NO_SPAN_ID, NO_TRACE_ID } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import {
	asGroup,
	compileFilters,
	compileLeafRegex,
	type FilteredRecord,
	type FilterGroup,
	filterGroupDepth,
	filterGroupHasEmptyGroup,
	filterGroupHasOversizedValue,
	filterGroupNodeCount,
	filterGroupValueCount,
	type FilterLeaf,
	filtersDepth,
	type LogFilterNode,
	MAX_FILTER_DEPTH,
	matchFilterGroup,
	matchPropertyFilter,
} from "./filters.ts";

const filter = (overrides: Partial<FilterLeaf>): FilterLeaf => ({ key: "k", ...overrides });

describe("matchPropertyFilter", () => {
	describe("exact / is_not / in / not_in", () => {
		it("exact matches case-insensitively", () => {
			expect(matchPropertyFilter(filter({ operator: "exact", value: "prod" }), "PROD")).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "exact", value: "prod" }), "staging")).toBe(
				false,
			);
		});
		it("is_not is the negation of exact", () => {
			expect(matchPropertyFilter(filter({ operator: "is_not", value: "prod" }), "staging")).toBe(
				true,
			);
			expect(matchPropertyFilter(filter({ operator: "is_not", value: "prod" }), "prod")).toBe(
				false,
			);
		});
		it("exact with a list matches when any value matches case-insensitively", () => {
			expect(matchPropertyFilter(filter({ operator: "exact", value: ["a", "b"] }), "A")).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "exact", value: ["a", "b"] }), "c")).toBe(
				false,
			);
		});
		it("in is an alias for exact-with-list", () => {
			expect(
				matchPropertyFilter(filter({ operator: "in", value: ["error", "fatal"] }), "error"),
			).toBe(true);
			expect(
				matchPropertyFilter(filter({ operator: "in", value: ["error", "fatal"] }), "warn"),
			).toBe(false);
		});
		it("not_in is the negation of in", () => {
			expect(
				matchPropertyFilter(filter({ operator: "not_in", value: ["error", "fatal"] }), "warn"),
			).toBe(true);
			expect(
				matchPropertyFilter(filter({ operator: "not_in", value: ["error", "fatal"] }), "error"),
			).toBe(false);
		});
		it('truthy values normalise to "true"/"false" strings', () => {
			expect(matchPropertyFilter(filter({ operator: "exact", value: true }), "true")).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "exact", value: "True" }), "true")).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "exact", value: false }), "false")).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "exact", value: true }), "false")).toBe(false);
		});
	});

	describe("icontains / not_icontains", () => {
		it("icontains is case-insensitive substring", () => {
			expect(
				matchPropertyFilter(filter({ operator: "icontains", value: "HEALTH" }), "/healthz"),
			).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "icontains", value: "foo" }), "/healthz")).toBe(
				false,
			);
		});
		it("not_icontains negates icontains", () => {
			expect(
				matchPropertyFilter(filter({ operator: "not_icontains", value: "foo" }), "/healthz"),
			).toBe(true);
			expect(
				matchPropertyFilter(filter({ operator: "not_icontains", value: "HEALTH" }), "/healthz"),
			).toBe(false);
		});
	});

	describe("starts_with / not_starts_with", () => {
		it("starts_with is a case-insensitive prefix match", () => {
			expect(
				matchPropertyFilter(filter({ operator: "starts_with", value: "HEALTH" }), "healthz/live"),
			).toBe(true);
			expect(
				matchPropertyFilter(filter({ operator: "starts_with", value: "live" }), "healthz/live"),
			).toBe(false);
		});
		it("not_starts_with negates starts_with", () => {
			expect(
				matchPropertyFilter(filter({ operator: "not_starts_with", value: "live" }), "healthz/live"),
			).toBe(true);
			expect(
				matchPropertyFilter(
					filter({ operator: "not_starts_with", value: "HEALTH" }),
					"healthz/live",
				),
			).toBe(false);
		});
	});

	describe("ends_with / not_ends_with", () => {
		it("ends_with is a case-insensitive suffix match", () => {
			expect(
				matchPropertyFilter(filter({ operator: "ends_with", value: "LIVE" }), "healthz/live"),
			).toBe(true);
			expect(
				matchPropertyFilter(filter({ operator: "ends_with", value: "health" }), "healthz/live"),
			).toBe(false);
		});
		it("not_ends_with negates ends_with", () => {
			expect(
				matchPropertyFilter(filter({ operator: "not_ends_with", value: "health" }), "healthz/live"),
			).toBe(true);
			expect(
				matchPropertyFilter(filter({ operator: "not_ends_with", value: "LIVE" }), "healthz/live"),
			).toBe(false);
		});
	});

	describe("regex / not_regex", () => {
		it("regex matches with dotall + ignorecase semantics (Python parity)", () => {
			expect(matchPropertyFilter(filter({ operator: "regex", value: "^/api/" }), "/API/v1")).toBe(
				true,
			);
			expect(matchPropertyFilter(filter({ operator: "regex", value: "^/api/" }), "/health")).toBe(
				false,
			);
			// `.` matches newline thanks to the `s` flag
			expect(
				matchPropertyFilter(filter({ operator: "regex", value: "first.second" }), "first\nsecond"),
			).toBe(true);
		});
		it("invalid regex returns false without throwing", () => {
			expect(
				matchPropertyFilter(filter({ operator: "regex", value: "[unclosed" }), "anything"),
			).toBe(false);
		});
		it("not_regex negates regex", () => {
			expect(
				matchPropertyFilter(filter({ operator: "not_regex", value: "^/api/" }), "/health"),
			).toBe(true);
			expect(
				matchPropertyFilter(filter({ operator: "not_regex", value: "^/api/" }), "/API/v1"),
			).toBe(false);
		});
	});

	describe("is_set / is_not_set", () => {
		it("is_set matches when override is a non-empty value", () => {
			expect(matchPropertyFilter(filter({ operator: "is_set" }), "anything")).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "is_set" }), "")).toBe(false);
			expect(matchPropertyFilter(filter({ operator: "is_set" }), undefined)).toBe(false);
			expect(matchPropertyFilter(filter({ operator: "is_set" }), null)).toBe(false);
		});
		it("is_not_set matches when override is undefined / null / empty", () => {
			expect(matchPropertyFilter(filter({ operator: "is_not_set" }), undefined)).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "is_not_set" }), null)).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "is_not_set" }), "")).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "is_not_set" }), "anything")).toBe(false);
		});
	});

	describe("gt / gte / lt / lte", () => {
		it("compares numerically when both sides parse as numbers", () => {
			expect(matchPropertyFilter(filter({ operator: "gt", value: "100" }), "200")).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "gt", value: "100" }), "50")).toBe(false);
			expect(matchPropertyFilter(filter({ operator: "gte", value: 100 }), 100)).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "lt", value: 100 }), 50)).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "lte", value: 100 }), 100)).toBe(true);
		});
		it("falls back to lexicographic compare when override does not parse", () => {
			expect(matchPropertyFilter(filter({ operator: "gt", value: "apple" }), "banana")).toBe(true);
			expect(matchPropertyFilter(filter({ operator: "lt", value: "banana" }), "apple")).toBe(true);
		});
	});

	describe("missing override", () => {
		it.each(["exact", "is_not", "icontains", "not_icontains", "regex", "not_regex", "gt", "in"])(
			"returns false for %s when override is undefined or null",
			(op) => {
				expect(matchPropertyFilter(filter({ operator: op, value: "x" }), undefined)).toBe(false);
				expect(matchPropertyFilter(filter({ operator: op, value: "x" }), null)).toBe(false);
			},
		);
	});

	describe("unknown / missing operator", () => {
		it("defaults to exact when operator is omitted", () => {
			expect(matchPropertyFilter(filter({ value: "prod" }), "prod")).toBe(true);
			expect(matchPropertyFilter(filter({ value: "prod" }), "staging")).toBe(false);
		});
		it("returns false for unknown operators (conservative — do not drop)", () => {
			expect(matchPropertyFilter(filter({ operator: "unsupported_op", value: "x" }), "x")).toBe(
				false,
			);
		});
	});

	describe("missing filter value", () => {
		// Without the check, `String(undefined)` is "undefined", which `icontains` finds in a body saying it.
		it.each(["exact", "is_not", "icontains", "not_icontains", "regex", "not_regex", "gt", "in"])(
			"returns false for %s when filter value is undefined",
			(op) => {
				expect(matchPropertyFilter(filter({ operator: op }), "undefined")).toBe(false);
				expect(matchPropertyFilter(filter({ operator: op }), "anything")).toBe(false);
			},
		);
		it.each(["exact", "is_not", "icontains", "not_icontains", "regex", "not_regex", "gt", "in"])(
			"returns false for %s when filter value is null",
			(op) => {
				expect(matchPropertyFilter(filter({ operator: op, value: null }), "undefined")).toBe(false);
				expect(matchPropertyFilter(filter({ operator: op, value: null }), "anything")).toBe(false);
			},
		);
	});

	describe("pre-compiled regex", () => {
		it("uses the leaf compiledRegex when present and skips ad-hoc compile", () => {
			const compiled = compileLeafRegex("precompiled");
			// `value` another pattern, so that it is plain the compiled one won.
			expect(
				matchPropertyFilter(
					{ ...filter({ operator: "regex", value: "ad-hoc" }), compiledRegex: compiled },
					"precompiled body",
				),
			).toBe(true);
		});
		it('treats compiledRegex === null as "compile failed, never match"', () => {
			expect(
				matchPropertyFilter(
					{ ...filter({ operator: "regex", value: "whatever" }), compiledRegex: null },
					"whatever",
				),
			).toBe(false);
			expect(
				matchPropertyFilter(
					{ ...filter({ operator: "not_regex", value: "whatever" }), compiledRegex: null },
					"whatever",
				),
			).toBe(false);
		});
	});
});

/** A record as intake makes one, its fields as a test says. */
const baseRecord = (overrides: Partial<FilteredRecord> = {}): FilteredRecord => ({
	trace_id: NO_TRACE_ID,
	span_id: NO_SPAN_ID,
	body: "",
	severity_text: "",
	service_name: "",
	resource_attributes: {},
	instrumentation_scope: "",
	event_name: "",
	attributes: {},
	...overrides,
});

const group = (overrides: Partial<FilterGroup>): FilterGroup => ({
	type: "AND",
	values: [],
	...overrides,
});

describe("matchFilterGroup", () => {
	describe("empty groups", () => {
		it("AND with no values returns false (conservative — do not drop)", () => {
			expect(matchFilterGroup(group({ type: "AND", values: [] }), baseRecord())).toBe(false);
		});
		it("OR with no values returns false", () => {
			expect(matchFilterGroup(group({ type: "OR", values: [] }), baseRecord())).toBe(false);
		});
	});

	describe("AND / OR semantics", () => {
		it("AND requires every leaf to match", () => {
			const g = group({
				type: "AND",
				values: [
					{ key: "service.name", operator: "exact", value: "api" },
					{ key: "severity_text", operator: "exact", value: "error" },
				],
			});
			expect(matchFilterGroup(g, baseRecord({ service_name: "api", severity_text: "error" }))).toBe(
				true,
			);
			expect(matchFilterGroup(g, baseRecord({ service_name: "api", severity_text: "warn" }))).toBe(
				false,
			);
		});
		it("OR matches when any leaf matches", () => {
			const g = group({
				type: "OR",
				values: [
					{ key: "severity_text", operator: "exact", value: "error" },
					{ key: "severity_text", operator: "exact", value: "fatal" },
				],
			});
			expect(matchFilterGroup(g, baseRecord({ severity_text: "error" }))).toBe(true);
			expect(matchFilterGroup(g, baseRecord({ severity_text: "fatal" }))).toBe(true);
			expect(matchFilterGroup(g, baseRecord({ severity_text: "warn" }))).toBe(false);
		});
	});

	describe("nested groups", () => {
		it("AND-of-ORs evaluates correctly", () => {
			const g: FilterGroup = {
				type: "AND",
				values: [
					{ key: "service.name", operator: "exact", value: "api" },
					{
						type: "OR",
						values: [
							{ key: "severity_text", operator: "exact", value: "error" },
							{ key: "severity_text", operator: "exact", value: "fatal" },
						],
					},
				],
			};
			expect(matchFilterGroup(g, baseRecord({ service_name: "api", severity_text: "error" }))).toBe(
				true,
			);
			expect(matchFilterGroup(g, baseRecord({ service_name: "api", severity_text: "warn" }))).toBe(
				false,
			);
			expect(
				matchFilterGroup(g, baseRecord({ service_name: "other", severity_text: "error" })),
			).toBe(false);
		});
	});

	describe("record value lookup", () => {
		it("service.name resolves to LogRecord.service_name (first-class column)", () => {
			const g = group({ values: [{ key: "service.name", operator: "exact", value: "api" }] });
			expect(matchFilterGroup(g, baseRecord({ service_name: "api" }))).toBe(true);
			// Intake names a record's service from its resource's `service.name`.
			expect(
				matchFilterGroup(
					g,
					baseRecord({ service_name: "api", resource_attributes: { "service.name": "api" } }),
				),
			).toBe(true);
		});
		it("service_name (underscore) key still resolves via the OTel-canonical service.name attribute", () => {
			// A resource never has `service_name`: the key reads the service, which intake took from `service.name`.
			const g = group({ values: [{ key: "service_name", operator: "exact", value: "api" }] });
			expect(matchFilterGroup(g, baseRecord({ service_name: "api" }))).toBe(true);
			expect(
				matchFilterGroup(
					g,
					baseRecord({ service_name: "api", resource_attributes: { "service.name": "api" } }),
				),
			).toBe(true);
			expect(
				matchFilterGroup(g, baseRecord({ resource_attributes: { service_name: "api" } })),
			).toBe(false);
		});
		it("severity_text resolves to LogRecord.severity_text (first-class column)", () => {
			const g = group({
				values: [{ key: "severity_text", operator: "in", value: ["error", "fatal"] }],
			});
			expect(matchFilterGroup(g, baseRecord({ severity_text: "error" }))).toBe(true);
			expect(matchFilterGroup(g, baseRecord({ severity_text: "info" }))).toBe(false);
		});
		it("severity_level is an alias for severity_text (the key the drop-rule UI writes)", () => {
			const g = group({
				values: [{ key: "severity_level", type: "log", operator: "exact", value: ["info"] }],
			});
			expect(matchFilterGroup(g, baseRecord({ severity_text: "info" }))).toBe(true);
			expect(matchFilterGroup(g, baseRecord({ severity_text: "error" }))).toBe(false);
			// Not by the body.
			expect(matchFilterGroup(g, baseRecord({ severity_text: "error", body: "info" }))).toBe(false);
		});
		it("level is an alias for severity_text (UI surfaces it this way)", () => {
			const g = group({
				values: [
					{ key: "level", type: "log_attribute", operator: "exact", value: ["info", "INFO"] },
				],
			});
			expect(matchFilterGroup(g, baseRecord({ severity_text: "info" }))).toBe(true);
			expect(matchFilterGroup(g, baseRecord({ severity_text: "error" }))).toBe(false);
		});
		it("message resolves to LogRecord.body", () => {
			const g = group({
				values: [{ key: "message", type: "log", operator: "icontains", value: "health" }],
			});
			expect(matchFilterGroup(g, baseRecord({ body: "GET /healthz" }))).toBe(true);
			expect(matchFilterGroup(g, baseRecord({ body: "GET /api/v1" }))).toBe(false);
		});
		it("log_resource_attribute reads from record.resource_attributes", () => {
			const g = group({
				values: [
					{
						key: "deployment.environment",
						type: "log_resource_attribute",
						operator: "exact",
						value: "staging",
					},
				],
			});
			expect(
				matchFilterGroup(
					g,
					baseRecord({ resource_attributes: { "deployment.environment": "staging" } }),
				),
			).toBe(true);
			expect(
				matchFilterGroup(g, baseRecord({ attributes: { "deployment.environment": "staging" } })),
			).toBe(false);
		});
		it("log_attribute reads from record.attributes", () => {
			const g = group({
				values: [
					{ key: "http.route", type: "log_attribute", operator: "exact", value: "/healthz" },
				],
			});
			expect(matchFilterGroup(g, baseRecord({ attributes: { "http.route": "/healthz" } }))).toBe(
				true,
			);
			expect(
				matchFilterGroup(g, baseRecord({ resource_attributes: { "http.route": "/healthz" } })),
			).toBe(false);
		});
		it("missing attribute does not match comparison operators", () => {
			const g = group({
				values: [
					{ key: "http.route", type: "log_attribute", operator: "exact", value: "/healthz" },
				],
			});
			expect(matchFilterGroup(g, baseRecord())).toBe(false);
		});
		it("log_attribute status_code reads the attribute map, not the absent span column", () => {
			const g = group({
				values: [{ key: "status_code", type: "log_attribute", operator: "exact", value: "500" }],
			});
			expect(matchFilterGroup(g, baseRecord({ attributes: { status_code: "500" } }))).toBe(true);
			expect(matchFilterGroup(g, baseRecord({ attributes: { status_code: "200" } }))).toBe(false);
		});
		it("log_attribute name reads the attribute map, not the absent span column", () => {
			const g = group({
				values: [{ key: "name", type: "log_attribute", operator: "exact", value: "api" }],
			});
			expect(matchFilterGroup(g, baseRecord({ attributes: { name: "api" } }))).toBe(true);
			expect(matchFilterGroup(g, baseRecord({ attributes: { name: "other" } }))).toBe(false);
		});
	});

	describe("attribute values", () => {
		// PostHog's wire sends `"production"`, quotes and all, and its matcher decodes it: kept as text here.
		const wireRecord = () =>
			baseRecord({
				resource_attributes: { "deployment.environment": "production" },
				attributes: { "http.status_code": "500", ratio: "12.5" },
			});

		it.each<[string, string | string[], boolean]>([
			["exact", ["production"], true],
			["in", ["staging", "production"], true],
			// A negation must not hold of the value it names: that drops what the rule keeps.
			["is_not", ["production"], false],
			["starts_with", "prod", true],
			["ends_with", "tion", true],
			["regex", "^production$", true],
			["icontains", "production", true],
		])("%s %j sees the decoded resource attribute → %s", (operator, value, expected) => {
			const g = group({
				values: [
					{ key: "deployment.environment", type: "log_resource_attribute", operator, value },
				],
			});
			expect(matchFilterGroup(g, wireRecord())).toBe(expected);
		});

		it("numeric comparison parses a JSON-encoded numeric string", () => {
			const g = group({
				values: [{ key: "ratio", type: "log_attribute", operator: "gt", value: 10 }],
			});
			expect(matchFilterGroup(g, wireRecord())).toBe(true);
		});
		it("unquoted JSON numbers pass through unchanged", () => {
			const g = group({
				values: [
					{ key: "http.status_code", type: "log_attribute", operator: "exact", value: "500" },
				],
			});
			expect(matchFilterGroup(g, wireRecord())).toBe(true);
		});
	});

	describe("recursion depth cap", () => {
		// A chain of ANDs this many levels deep, around one leaf that holds.
		function deepGroup(depth: number, leaf: FilterLeaf): FilterGroup {
			let node: FilterGroup = { type: "AND", values: [leaf] };
			for (let i = 0; i < depth; i++) node = { type: "AND", values: [node] };
			return node;
		}

		it("matches at exactly the depth cap boundary", () => {
			const g = deepGroup(MAX_FILTER_DEPTH - 2, {
				key: "service.name",
				value: "api",
				operator: "exact",
			});
			expect(matchFilterGroup(g, baseRecord({ service_name: "api" }))).toBe(true);
		});

		it("returns false past the depth cap without throwing", () => {
			const g = deepGroup(MAX_FILTER_DEPTH + 5, {
				key: "service.name",
				value: "api",
				operator: "exact",
			});
			expect(matchFilterGroup(g, baseRecord({ service_name: "api" }))).toBe(false);
		});
	});
});

describe("this API's filters, as PostHog's groups", () => {
	const holds = (filters: LogFilterNode[], record: FilteredRecord) => {
		const compiled = compileFilters(filters);
		return compiled !== null && matchFilterGroup(compiled, record);
	};

	it("read a list as every one, `any` as one of them, and `all` as every one", () => {
		const filters: LogFilterNode[] = [
			{ type: "log", key: "service_name", operator: "exact", value: "api" },
			{
				any: [
					{ type: "log", key: "severity_level", value: "error" },
					{
						all: [{ type: "log_attribute", key: "http.status_code", operator: "gte", value: 500 }],
					},
				],
			},
		];
		expect(holds(filters, baseRecord({ service_name: "api", severity_text: "error" }))).toBe(true);
		expect(
			holds(
				filters,
				baseRecord({ service_name: "api", attributes: { "http.status_code": "503" } }),
			),
		).toBe(true);
		expect(holds(filters, baseRecord({ service_name: "api", severity_text: "info" }))).toBe(false);
		expect(holds(filters, baseRecord({ service_name: "web", severity_text: "error" }))).toBe(false);
	});

	it("read a `log` filter's column, where PostHog's reads the body for any key but the service and severity", () => {
		const record = baseRecord({
			body: "trace a1b2",
			trace_id: "A1B2C3D4E5F60718293A4B5C6D7E8F90",
			event_name: "checkout",
			instrumentation_scope: "app@1.0",
		});
		const one = (key: string, value: string) => [{ type: "log" as const, key, value }];
		expect(holds(one("trace_id", "a1b2c3d4e5f60718293a4b5c6d7e8f90"), record)).toBe(true);
		// Base64, as PostHog's records keep an id, read as its bytes.
		expect(holds(one("trace_id", "obLD1OX2BxgpOktcbX6PkA=="), record)).toBe(true);
		expect(holds(one("event_name", "checkout"), record)).toBe(true);
		expect(holds(one("instrumentation_scope", "app@1.0"), record)).toBe(true);
		expect(holds(one("message", "trace a1b2"), record)).toBe(true);
		expect(holds(one("event_name", "trace a1b2"), record)).toBe(false);
	});

	it("hold of nothing for a shape that is not this API's", () => {
		expect(asGroup({ type: "AND", values: [] })).toBeNull();
		expect(asGroup("not a group")).toBeNull();
		expect(asGroup([{ value: "no key" }])).toBeNull();
		expect(compileFilters(undefined)).toBeNull();
	});

	it("count PostHog's caps on this shape: a list is a group, and an `any` within it another", () => {
		const leaf = { type: "log_attribute" as const, key: "k", value: ["a", "b", "c"] };
		const filters: LogFilterNode[] = [leaf, { any: [leaf, { all: [leaf] }] }];
		const g = asGroup(filters) as FilterGroup;
		expect(filterGroupDepth(g)).toBe(3);
		expect(filtersDepth(filters)).toBe(3);
		expect(filterGroupNodeCount(g)).toBe(6);
		expect(filterGroupValueCount(g)).toBe(9);
		expect(filterGroupHasEmptyGroup(g)).toBe(false);
		expect(filterGroupHasEmptyGroup(asGroup([leaf, { any: [] }]) as FilterGroup)).toBe(true);
		expect(filterGroupHasEmptyGroup(asGroup([]) as FilterGroup)).toBe(true);
		expect(filterGroupHasOversizedValue(g)).toBe(false);
		expect(
			filterGroupHasOversizedValue(asGroup([{ ...leaf, value: "x".repeat(1025) }]) as FilterGroup),
		).toBe(true);
	});

	it("hold of nothing past a cap, so a rule never applies for it", () => {
		let deep: LogFilterNode = { type: "log", key: "service_name", value: "api" };
		for (let i = 0; i < MAX_FILTER_DEPTH; i++) deep = { all: [deep] };
		expect(filtersDepth([deep])).toBe(MAX_FILTER_DEPTH + 1);
		expect(compileFilters([deep])).toBeNull();
		const wide = Array.from({ length: 300 }, (_, i) => ({
			type: "log" as const,
			key: "service_name",
			value: `svc-${i}`,
		}));
		expect(compileFilters(wide)).toBeNull();
		expect(
			compileFilters([{ type: "log", key: "service_name", value: wide.map((w) => w.value) }]),
		).toBeNull();
	});
});
