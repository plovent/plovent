/**
 * Plovent's own: an error's detail is held to PostHog's 2,000 characters
 * counted as Python counts them, in code points, so a detail of emoji is
 * neither cut in half a character nor cut short. PostHog's own case,
 * `test_status_reason_detail_for_terminal_user_error_only_keeps_truncated_hog_errors`,
 * is ported with the judge (`judge.test.ts`).
 */

import { describe, expect, it } from "vitest";
import { truncateErrorDetail } from "./errors.ts";
import { pythonLen } from "./textsampling.ts";

describe("Plovent: truncateErrorDetail", () => {
	it("keeps a detail of 2,000 code points whole, though it is 4,000 UTF-16 units", () => {
		const detail = "🙂".repeat(2000);
		expect(truncateErrorDetail(detail)).toBe(detail);
	});

	it("cuts a longer one to 1,997 code points and an ellipsis, never half a pair", () => {
		const cut = truncateErrorDetail("🙂".repeat(2001));
		expect(cut).toBe(`${"🙂".repeat(1997)}...`);
		expect(pythonLen(cut ?? "")).toBe(2000);
	});

	it("answers null for no detail", () => {
		expect(truncateErrorDetail("")).toBeNull();
		expect(truncateErrorDetail(null)).toBeNull();
	});
});
