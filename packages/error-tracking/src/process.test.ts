/**
 * An exception event processed whole, held to PostHog's
 * `rust/cymbal/tests/event.rs` and its rule tests (`suppression_rules.rs`,
 * `rules/suppression.rs`, `severity_rules.rs`) at `6e7cc9f`, against the
 * issue store in memory. PostHog's rules are HogVM bytecode; here a rule is
 * its filters, so `return true` is no filters and `properties.test_value =
 * 'test_value'` is that filter.
 */

import type { FilterNode } from "@plovent/query";
import { describe, expect, it } from "vitest";
import type { Exception } from "./exceptions.ts";
import { automaticFingerprint } from "./fingerprint.ts";
import { type Frame, NO_SOURCE_MAPS } from "./frames.ts";
import { type ExceptionInput, type Processed, processExceptions } from "./process.ts";
import { sampledOut, type StoredRule, suppressingRule } from "./rules.ts";
import { memoryIssueStore } from "./store.ts";

const NOW = Date.parse("2024-01-01T00:00:00Z");

function project(rules: StoredRule[] = []) {
	const store = memoryIssueStore();
	const run = async (inputs: ExceptionInput[]) =>
		processExceptions(inputs, {
			rules,
			resolver: NO_SOURCE_MAPS,
			link: (items) => store.link(items, NOW),
			now: NOW,
		});
	const one = async (properties: Record<string, unknown>, timestamp = NOW) =>
		(await run([{ uuid: crypto.randomUUID(), timestamp, properties }]))[0] as Processed;
	return { store, run, one };
}

const processed = (outcome: Processed) => {
	if (outcome.kind !== "processed")
		throw new Error(`expected processed, got ${JSON.stringify(outcome)}`);
	return outcome.properties;
};

const resolvedFrame = (name: string, source?: string, line?: number, column?: number): Frame => ({
	raw_id: `${crypto.randomUUID()}/0`,
	mangled_name: name,
	...(line === undefined ? {} : { line }),
	...(column === undefined ? {} : { column }),
	...(source === undefined ? {} : { source }),
	in_app: true,
	resolved_name: name,
	lang: "javascript",
	resolved: true,
	synthetic: false,
	suspicious: false,
});

const exception = (type: string, value: string, frames?: Frame[]) => ({
	type,
	value,
	...(frames ? { stacktrace: { type: "resolved", frames } } : {}),
});

const event = (exceptions: unknown[], extra: Record<string, unknown> = {}) => ({
	$exception_list: exceptions,
	$exception_handled: false,
	...extra,
});

let ruleSeq = 0;
function rule(
	kind: StoredRule["kind"],
	tree: FilterNode[],
	extra: Partial<StoredRule> = {},
): StoredRule {
	ruleSeq++;
	return {
		id: `0190${String(ruleSeq).padStart(4, "0")}-0000-7000-8000-000000000000`,
		kind,
		filters: tree,
		tree,
		order_key: 0,
		created_at: NOW + ruleSeq,
		updated_at: NOW + ruleSeq,
		...(kind === "suppression" ? { sampling_rate: 1 } : {}),
		...extra,
	};
}

const TEST_VALUE: FilterNode[] = [
	{ type: "event", key: "test_value", operator: "exact", value: ["test_value"] } as FilterNode,
];
const NEVER: FilterNode[] = [
	{ type: "event", key: "never_set_anywhere", operator: "is_set" } as FilterNode,
];

describe("event.rs", () => {
	it("empty_exception_list_returns_event_with_error", async () => {
		const { one } = project();
		const outcome = await one(event([]));
		expect(outcome.kind).toBe("failed");
		if (outcome.kind !== "failed") return;
		expect(outcome.properties.$cymbal_errors).toEqual([
			expect.stringContaining("Empty exception list"),
		]);
		// The event is kept as it came, its error with it.
		expect(outcome.properties.$exception_list).toEqual([]);
	});

	it("new_issue_only_infers_confident_severity_without_overwriting_existing_severity", async () => {
		const { one, store } = project();
		const input = event([
			exception("Error", "test error message", [
				resolvedFrame("handleClick", "src/app.js", 42, 10),
			]),
		]);
		const first = processed(await one(input));
		expect(first.$exception_fingerprint).toMatch(/^[0-9a-f]{128}$/);
		expect([first.$exception_types, first.$exception_values]).toEqual([
			["Error"],
			["test error message"],
		]);
		const issueId = first.$exception_issue_id as string;
		expect((await store.listIssues()).map((issue) => issue.id)).toEqual([issueId]);
		expect((await store.getIssue(issueId))?.severity).toBeNull();
		await store.updateIssue(issueId, { severity: "low" });
		await one({ ...input, $exception_level: "fatal" });
		expect((await store.getIssue(issueId))?.severity).toBe("low");
	});

	it("severity_rule_overrides_inference_only_for_new_issue", async () => {
		const { one, store } = project([rule("severity", [], { severity: "critical" })]);
		const input = event([exception("TypeError", "cannot read property")], {
			$exception_fingerprint: "severity-rule",
			$exception_level: "error",
		});
		const issueId = processed(await one(input)).$exception_issue_id as string;
		expect((await store.getIssue(issueId))?.severity).toBe("critical");
		await store.updateIssue(issueId, { severity: "low" });
		await one(input);
		expect((await store.getIssue(issueId))?.severity).toBe("low");
	});

	it("issue_severity_property_controls_only_new_issues_and_falls_back_when_invalid", async () => {
		const { one, store } = project([rule("severity", [], { severity: "critical" })]);
		const input = event([exception("TypeError", "cannot read property")], {
			$exception_fingerprint: "issue-severity-property",
			$exception_level: "fatal",
			$issue_severity: "HIGH",
		});
		const first = processed(await one(input));
		expect(first.$issue_severity).toBe("high");
		const issueId = first.$exception_issue_id as string;
		expect((await store.getIssue(issueId))?.severity).toBe("high");
		await store.updateIssue(issueId, { severity: "low" });
		await one(input);
		expect((await store.getIssue(issueId))?.severity).toBe("low");

		const invalid = processed(
			await one({
				...input,
				$exception_fingerprint: "invalid-issue-severity",
				$issue_severity: "urgent",
			}),
		);
		expect(invalid.$issue_severity).toBe("urgent");
		expect((await store.getIssue(invalid.$exception_issue_id as string))?.severity).toBe(
			"critical",
		);
	});

	it("unmatched_severity_rule_preserves_inference", async () => {
		const { one, store } = project([rule("severity", NEVER, { severity: "low" })]);
		const issueId = processed(
			await one(
				event([exception("TypeError", "cannot read property")], { $exception_level: "fatal" }),
			),
		).$exception_issue_id as string;
		expect((await store.getIssue(issueId))?.severity).toBe("critical");
	});

	it("processed_properties_wire_shape_is_stable", async () => {
		const { one } = project();
		const properties = processed(
			await one(
				event([exception("TypeError", "cannot read property")], {
					$exception_fingerprint: "wire-contract",
					$issue_name: "Custom issue name",
					$issue_description: "Custom issue description",
					$debug_images: [
						{
							debug_id: "67e9247c-814e-392b-a027-dbde6748fcbf",
							image_addr: "0x100000000",
							image_vmaddr: "0x0",
							image_size: 4096,
							code_file: "ExampleApp",
							type: "macho",
							arch: "arm64",
						},
					],
					custom_property: { nested: true },
				}),
			),
		);
		expect(properties).toEqual({
			$debug_images: [
				{
					arch: "arm64",
					code_file: "ExampleApp",
					debug_id: "67e9247c-814e-392b-a027-dbde6748fcbf",
					image_addr: "0x100000000",
					image_size: 4096,
					image_vmaddr: "0x0",
					type: "macho",
				},
			],
			$exception_fingerprint: "wire-contract",
			$exception_fingerprint_record: [{ type: "manual" }],
			$exception_functions: [],
			$exception_handled: false,
			$exception_issue_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
			$exception_list: [
				{
					id: expect.stringMatching(/^[0-9a-f-]{36}$/),
					type: "TypeError",
					value: "cannot read property",
				},
			],
			$exception_sources: [],
			$exception_types: ["TypeError"],
			$exception_values: ["cannot read property"],
			$issue_description: "Custom issue description",
			$issue_name: "Custom issue name",
			custom_property: { nested: true },
		});
	});

	it("uses_client_fingerprint_override", async () => {
		const { one } = project();
		const properties = processed(
			await one(
				event([exception("TypeError", "cannot read property")], {
					$exception_fingerprint: "custom-fingerprint",
				}),
			),
		);
		expect(properties.$exception_fingerprint).toBe("custom-fingerprint");
	});

	it("same_fingerprint_returns_same_issue", async () => {
		const { one } = project();
		const input = event([
			exception("Error", "test error", [resolvedFrame("foo", "src/test.js", 10, 5)]),
		]);
		const a = processed(await one(input));
		const b = processed(await one(input));
		expect([a.$exception_fingerprint, a.$exception_issue_id]).toEqual([
			b.$exception_fingerprint,
			b.$exception_issue_id,
		]);
	});

	it("suppressed_issue_returns_suppressed_response", async () => {
		const { one, store } = project();
		const input = event([exception("SuppressedError", "will suppress")]);
		const issueId = processed(await one(input)).$exception_issue_id as string;
		await store.updateIssue(issueId, { status: "suppressed" });
		expect(await one(input)).toEqual({ kind: "dropped", reason: "suppressed" });
	});

	it("a resolved issue is reopened by a new occurrence", async () => {
		const { one, store } = project();
		const input = event([exception("ReopenedError", "again")]);
		const issueId = processed(await one(input)).$exception_issue_id as string;
		await store.updateIssue(issueId, { status: "resolved" });
		processed(await one(input));
		expect((await store.getIssue(issueId))?.status).toBe("active");
	});

	it("extracts_metadata_from_exceptions", async () => {
		const { one } = project();
		const properties = processed(
			await one(
				event(
					[
						{
							...exception("TypeError", "Cannot read property 'foo' of undefined", [
								{
									...resolvedFrame("handleClick", "src/components/Button.tsx", 42, 10),
									lang: "typescript",
								},
								{ ...resolvedFrame("onClick", "src/App.tsx", 100, 5), lang: "typescript" },
							]),
							mechanism: { handled: true },
						},
					],
					{ $exception_handled: true },
				),
			),
		);
		expect(properties.$exception_types).toEqual(["TypeError"]);
		expect(properties.$exception_values).toEqual(["Cannot read property 'foo' of undefined"]);
		expect(properties.$exception_handled).toBe(true);
		expect(properties.$exception_sources).toEqual(["src/components/Button.tsx", "src/App.tsx"]);
		expect(properties.$exception_functions).toEqual(["handleClick", "onClick"]);
	});

	it("new_issue_uses_newest_fingerprint_version", async () => {
		const { one } = project();
		const properties = processed(
			await one(
				event([exception("Error", "boom", [resolvedFrame("handleClick", "src/app.js", 42, 10)])]),
			),
		);
		const v2 = await automaticFingerprint(properties.$exception_list as Exception[]);
		expect(properties.$exception_fingerprint_version).toBe("v2");
		expect(properties.$exception_fingerprint).toBe(v2.value);
		expect(properties.$exception_fingerprint_record).toEqual(v2.record);
		expect(properties).not.toHaveProperty("$exception_proposed_fingerprint");
		expect(properties).not.toHaveProperty("$exception_fingerprints");
	});

	it("new_issue_stores_event_timestamp_as_fingerprint_first_seen", async () => {
		const { one, store } = project();
		const at = Date.parse("2020-02-03T04:05:06.789Z");
		const properties = processed(
			await one(
				event([exception("Error", "boom", [resolvedFrame("handleClick", "src/app.js", 42, 10)])]),
				at,
			),
		);
		const [row] = await store.fingerprints(properties.$exception_issue_id as string);
		expect([row?.fingerprint, row?.first_seen]).toEqual([properties.$exception_fingerprint, at]);
	});

	it("newer_version_merges_events_the_old_algorithm_splits: cache-busted sources", async () => {
		const { one } = project();
		const a = processed(
			await one(
				event([
					exception("Error", "boom", [resolvedFrame("handleClick", "src/app.js?v=abc123", 42, 10)]),
				]),
			),
		);
		const b = processed(
			await one(
				event([
					exception("Error", "boom", [resolvedFrame("handleClick", "src/app.js?v=def456", 42, 10)]),
				]),
			),
		);
		expect([a.$exception_fingerprint_version, b.$exception_fingerprint_version]).toEqual([
			"v2",
			"v2",
		]);
		expect(a.$exception_issue_id).toBe(b.$exception_issue_id);
		expect(a.$exception_fingerprint).toBe(b.$exception_fingerprint);
	});

	it("manual_fingerprint_keeps_custom_value: derived properties sent are replaced", async () => {
		const { one } = project();
		const properties = processed(
			await one(
				event([exception("TypeError", "cannot read property")], {
					$exception_fingerprint: "custom-fingerprint",
					$exception_fingerprint_version: "v1",
					$exception_proposed_fingerprint: "sent",
					$exception_types: ["Sent"],
				}),
			),
		);
		expect(properties.$exception_fingerprint).toBe("custom-fingerprint");
		expect(properties.$exception_fingerprint_record).toEqual([{ type: "manual" }]);
		expect(properties).not.toHaveProperty("$exception_fingerprint_version");
		expect(properties).not.toHaveProperty("$exception_proposed_fingerprint");
		expect(properties.$exception_types).toEqual(["TypeError"]);
	});

	it("grouping_rule_sets_custom_fingerprint_without_proposed_fingerprint", async () => {
		const grouping = rule("grouping", TEST_VALUE);
		const { one } = project([grouping]);
		const properties = processed(
			await one(
				event([exception("TypeError", "cannot read property")], {
					test_value: "test_value",
					$exception_fingerprint_version: "v1",
				}),
			),
		);
		expect(properties.$exception_fingerprint).toBe(`custom-rule:${grouping.id}`);
		expect(properties).not.toHaveProperty("$exception_fingerprint_version");
		expect(properties.$exception_fingerprint_record).toEqual([
			{ type: "custom", rule_id: grouping.id },
		]);
	});

	it("events of one batch with one new fingerprint make one issue", async () => {
		const { run, store } = project();
		const input = event([exception("BatchError", "twice")]);
		const outcomes = await run([
			{ uuid: crypto.randomUUID(), timestamp: NOW, properties: input },
			{ uuid: crypto.randomUUID(), timestamp: NOW + 1, properties: input },
		]);
		expect(new Set(outcomes.map((one) => processed(one).$exception_issue_id)).size).toBe(1);
		expect((await store.listIssues()).length).toBe(1);
		expect((await store.listIssues())[0]).toMatchObject({
			name: "BatchError",
			description: "twice",
		});
	});

	it("a property of the wrong type fails the whole event, as serde does", async () => {
		const { one } = project();
		const outcome = await one(event([exception("E", "v")], { $exception_fingerprint: 5 }));
		expect(outcome.kind).toBe("failed");
		if (outcome.kind !== "failed") return;
		expect(outcome.error).toContain("invalid type: integer `5`, expected a string");
		const platform = await one(
			event([
				{
					type: "E",
					value: "v",
					stacktrace: { type: "raw", frames: [{ platform: "cobol", function: "x" }] },
				},
			]),
		);
		expect(platform.kind === "failed" && platform.error).toContain("unknown variant `cobol`");
	});
});

describe("suppression rules", () => {
	it("test_suppression_rule_load_and_match: matching, not matching, missing", () => {
		const suppression = rule("suppression", TEST_VALUE);
		const id = crypto.randomUUID();
		expect(suppressingRule([suppression], { test_value: "test_value" }, id)?.id).toBe(
			suppression.id,
		);
		expect(suppressingRule([suppression], { test_value: "other_value" }, id)).toBeUndefined();
		expect(suppressingRule([suppression], { other_key: "test_value" }, id)).toBeUndefined();
	});

	it("a matching event is dropped before any issue is made", async () => {
		const { one, store } = project([rule("suppression", TEST_VALUE)]);
		expect(await one(event([exception("E", "v")], { test_value: "test_value" }))).toMatchObject({
			kind: "dropped",
			reason: "suppressed_by_rule",
		});
		expect(await store.listIssues()).toEqual([]);
	});

	it("rules/suppression.rs: sampling", () => {
		const uuidOf = (n: number) => {
			const hex = n.toString(16).padStart(32, "0");
			return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
		};
		const id = crypto.randomUUID();
		expect(sampledOut(1, id)).toBe(true);
		expect(sampledOut(0, id)).toBe(false);
		expect(sampledOut(0.5, id)).toBe(sampledOut(0.5, id));
		let suppressed = 0;
		for (let i = 0; i < 10_000; i++) if (sampledOut(0.5, uuidOf(i))) suppressed++;
		expect(suppressed).toBe(5000);
	});

	it("the exception lists: an element matches, a negative operator none does", () => {
		const types = (operator: string, value: string[]) =>
			rule("suppression", [
				{ type: "event", key: "$exception_types", operator, value } as FilterNode,
			]);
		const props = { $exception_types: ["ChunkLoadError", "TypeError"] };
		const id = crypto.randomUUID();
		expect(suppressingRule([types("exact", ["TypeError"])], props, id)).toBeDefined();
		expect(suppressingRule([types("is_not", ["TypeError"])], props, id)).toBeUndefined();
		expect(suppressingRule([types("is_not", ["Other"])], props, id)).toBeDefined();
		expect(suppressingRule([types("icontains", ["chunkload"])], props, id)).toBeDefined();
		expect(suppressingRule([types("not_icontains", ["chunkload"])], props, id)).toBeUndefined();
		expect(
			suppressingRule([types("is_not", ["TypeError"])], { $exception_types: [] }, id),
		).toBeDefined();
		const set = rule("suppression", [
			{ type: "event", key: "$exception_types", operator: "is_set" } as FilterNode,
		]);
		expect(suppressingRule([set], { $exception_types: [] }, id)).toBeUndefined();
		expect(suppressingRule([set], props, id)).toBeDefined();
	});
});

describe("severity_rules.rs", () => {
	it("first_matching_rule_wins_and_no_match_preserves_fallback; ties by when made", async () => {
		const later = rule("severity", [], { severity: "low", order_key: 1 });
		const first = rule("severity", [], { severity: "high", order_key: 0 });
		const { one, store } = project([later, first]);
		const issueId = processed(await one(event([exception("E", "first wins")])))
			.$exception_issue_id as string;
		expect((await store.getIssue(issueId))?.severity).toBe("high");
	});
});
