/**
 * Ingestion warnings' shape and pace: a warning serialized as PostHog's
 * producer serializes one, its type's category and severity after the
 * type's own fields, so none can override them; and PostHog's limiter, one
 * token a key, one more an hour (`nodejs/src/common/utils/token-bucket.ts`
 * at 019dfc5109: `new Limiter(1, 1.0 / 3600)`).
 */

import { describe, expect, it } from "vitest";
import { IngestionWarningLimiter, ingestionWarning } from "./ingestion-warnings.ts";

describe("ingestionWarning", () => {
	it("writes the type's category, severity and step after its fields, which cannot override them", () => {
		const warning = ingestionWarning(
			"person_properties_size_violation",
			{ personId: "p", severity: "info", category: "event" },
			"person",
			"person-store",
			1_700_000_000_000,
		);
		expect(warning).toEqual({
			type: "person_properties_size_violation",
			source: "person",
			details: JSON.stringify({
				personId: "p",
				severity: "error",
				category: "size",
				pipelineStep: "person-store",
			}),
			timestamp: 1_700_000_000_000,
		});
	});
});

describe("IngestionWarningLimiter", () => {
	it("lets a key through once, then once an hour, each key on its own", () => {
		const limiter = new IngestionWarningLimiter();
		const t = 1_700_000_000_000;
		expect(limiter.admit("p:a", t)).toBe(true);
		expect(limiter.admit("p:a", t + 1)).toBe(false);
		expect(limiter.admit("p:b", t + 1)).toBe(true);
		expect(limiter.admit("p:a", t + 3_600_000 - 1)).toBe(false);
		expect(limiter.admit("p:a", t + 3_600_000)).toBe(true);
		expect(limiter.admit("p:a", t + 3_600_001)).toBe(false);
		// A token saved up is one at most: two hours idle let one through, not two.
		expect(limiter.admit("p:a", t + 3 * 3_600_000)).toBe(true);
		expect(limiter.admit("p:a", t + 3 * 3_600_000)).toBe(false);
	});
});
