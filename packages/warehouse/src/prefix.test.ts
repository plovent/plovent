/**
 * PostHog's tests of a source's prefix
 * (`products/warehouse_sources/backend/tests/api/test_external_data_source.py`
 * at `6e7cc9f`): `test_source_prefix_validation`,
 * `test_prefix_external_data_source`,
 * `test_can_recreate_no_prefix_source_after_deletion`,
 * `test_create_external_data_source_rejects_invalid_prefix` and
 * `…_accepts_valid_prefix`. They go through the API with a database; here
 * the team's sources are a list and each request the check it makes.
 * `test_create_direct_postgres_rejects_the_managed_warehouse_name` is left
 * out with the reserved name.
 */

import { describe, expect, it } from "vitest";
import {
	type ExistingSource,
	PREFIX_REQUIRED,
	prefixTaken,
	sourcePrefixClash,
	validateSourcePrefix,
} from "./prefix.ts";

/** A create: the prefix's form, then its clash; a source is added when both pass. */
function create(
	sources: ExistingSource[],
	sourceType: string,
	prefix: string | null,
): string | null {
	const error = validateSourcePrefix(prefix) ?? sourcePrefixClash(sources, sourceType, prefix);
	if (error === null) sources.push({ sourceType, prefix });
	return error;
}

describe("TestExternalDataSource", () => {
	it.each([
		// (description, existing_sources, requested_prefix, expected_message)
		["empty team allows no prefix", [], "", null],
		["empty team allows any prefix", [], "foo_", null],
		[
			"only prefixed sources allow new no-prefix source",
			[
				["foo_", false],
				["bar_", false],
			],
			"",
			null,
		],
		["only prefixed sources allow new distinct prefix", [["foo_", false]], "baz_", null],
		[
			"duplicate prefix is rejected",
			[["foo_", false]],
			"foo_",
			"Another source of this type already uses the prefix 'foo_'. Choose a different prefix so this connection's tables don't clash.",
		],
		[
			"no-prefix source (null) blocks another no-prefix",
			[[null, false]],
			"",
			"You already have a source of this type. Add a table prefix so this connection's tables don't clash with your existing source.",
		],
		[
			"no-prefix source (empty string) blocks another no-prefix",
			[["", false]],
			"",
			"You already have a source of this type. Add a table prefix so this connection's tables don't clash with your existing source.",
		],
		["no-prefix source still allows a prefixed source", [[null, false]], "foo_", null],
		// Regression: GitHub issue #60559
		[
			"soft-deleted no-prefix source does not block recreation",
			[
				[null, true],
				["foo_", false],
				["bar_", false],
			],
			"",
			null,
		],
		["soft-deleted prefix does not block reuse", [["foo_", true]], "foo_", null],
	] as [string, [string | null, boolean][], string, string | null][])(
		"test_source_prefix_validation: %s",
		(_description, existing, requested, expected) => {
			const sources = existing.map(([prefix, deleted]) => ({
				sourceType: "Postgres",
				prefix,
				deleted,
			}));
			expect(sourcePrefixClash(sources, "Postgres", requested)).toBe(expected);
		},
	);

	it("test_prefix_external_data_source", () => {
		const sources: ExistingSource[] = [];
		expect(create(sources, "Stripe", null)).toBeNull();
		expect(create(sources, "Stripe", null)).toBe(PREFIX_REQUIRED);
		expect(create(sources, "Stripe", "test_")).toBeNull();
		expect(create(sources, "Stripe", "test_")).toBe(
			"Another source of this type already uses the prefix 'test_'. Choose a different prefix so this connection's tables don't clash.",
		);
		// Another type has its own namespace.
		expect(create(sources, "Postgres", null)).toBeNull();
	});

	it("test_can_recreate_no_prefix_source_after_deletion", () => {
		const sources: ExistingSource[] = [{ sourceType: "Stripe", prefix: "foo_" }];
		expect(create(sources, "Stripe", null)).toBeNull();
		const created = sources.at(-1);
		if (created) created.deleted = true;
		expect(create(sources, "Stripe", null)).toBeNull();
	});

	it.each([
		["email@domain.com", "@"],
		["test-prefix", "hyphen"],
		["123_start", "number"],
		["test prefix", "space"],
		["test.prefix", "dot"],
		["test/prefix", "slash"],
		["___", "underscores only"],
	])("test_create_external_data_source_rejects_invalid_prefix %j (%s)", (prefix) => {
		const message = (validateSourcePrefix(prefix) ?? "").toLowerCase();
		// Different invalid prefixes say different things.
		expect(message).toContain("prefix");
		expect(message.includes("letters") || message.includes("underscores")).toBe(true);
	});

	it.each(["valid_prefix", "_starts_with_underscore", "CamelCase", "with123numbers", "a", "a_b"])(
		"test_create_external_data_source_accepts_valid_prefix %j",
		(prefix) => {
			expect(validateSourcePrefix(prefix)).toBeNull();
			expect(sourcePrefixClash([], "Stripe", prefix)).toBeNull();
		},
	);

	it("compares prefixes exactly, and says which one clashed (from the code)", () => {
		const sources = [{ sourceType: "Stripe", prefix: "Prod_" }];
		expect(sourcePrefixClash(sources, "Stripe", "prod_")).toBeNull();
		expect(sourcePrefixClash(sources, "Stripe", "Prod_")).toBe(prefixTaken("Prod_"));
		expect(validateSourcePrefix("_")).toBe("Prefix cannot consist of only underscores");
		expect(validateSourcePrefix(null)).toBeNull();
	});
});
