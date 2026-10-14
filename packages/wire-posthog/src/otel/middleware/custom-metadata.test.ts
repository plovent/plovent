/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/otel/middleware/custom-metadata.test.ts.
 */

import { describe, expect, it } from "vitest";
import { promotePosthogCustomMetadata } from "./custom-metadata.ts";

describe("promotePosthogCustomMetadata", () => {
	it.each([
		["posthog_tags", "tags", ["beta", "internal"]],
		["posthog_environment", "environment", "prod"],
		["posthog_constructor", "constructor", "ctor-value"],
	])("promotes <namespace>%s to %s with the prefix stripped", (suffix, name, value) => {
		const props: Record<string, unknown> = { [`ns.${suffix}`]: value };
		promotePosthogCustomMetadata(props, "ns.");
		expect(props[name]).toEqual(value);
	});

	it.each([
		["a non-posthog key", "ns.org_id", "org_id"],
		["a reserved $-prefixed name", "ns.posthog_$ai_model", "$ai_model"],
		["the reserved distinct_id name", "ns.posthog_distinct_id", "distinct_id"],
	])("does not promote %s", (_label, key, resultName) => {
		const props: Record<string, unknown> = { [key]: "value" };
		promotePosthogCustomMetadata(props, "ns.");
		expect(props[resultName]).toBeUndefined();
	});

	it("does not overwrite an existing property", () => {
		const props: Record<string, unknown> = { tags: ["keep"], "ns.posthog_tags": ["drop"] };
		promotePosthogCustomMetadata(props, "ns.");
		expect(props.tags).toEqual(["keep"]);
	});

	it("skips __proto__ instead of polluting the prototype", () => {
		const props: Record<string, unknown> = { "ns.posthog___proto__": { polluted: true } };
		promotePosthogCustomMetadata(props, "ns.");
		expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
	});
});
