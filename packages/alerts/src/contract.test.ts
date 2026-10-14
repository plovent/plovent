/**
 * PostHog's test of how far back a threshold check looks
 * (`products/alerts/backend/evaluation/test/test_contract.py` at `6e7cc9f`):
 * two intervals for an absolute condition, three for a relative one.
 */

import { expect, it } from "vitest";
import { lookbackIntervalsFor } from "./contract.ts";
import type { AlertConditionType } from "./types.ts";

it.each([
	["absolute_value", 2],
	["relative_increase", 3],
	["relative_decrease", 3],
] as const)("test_lookback_intervals_for %s", (type: AlertConditionType, expected) => {
	expect(lookbackIntervalsFor({ type })).toBe(expected);
});
