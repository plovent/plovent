/**
 * Retention's cohorts from the first anyone is in: the weeks before capture
 * began left off, an empty week after it kept as the zero it is.
 */

import { expect, test } from "vitest";

import { type Cohort, curveOf, fromFirst, retentionLines } from "./retention.ts";

const cohort = (period: string, persons: number): Cohort =>
	({ period, persons, retained: [persons] }) as Cohort;

test("the periods before anyone's first are left off, a later empty one kept", () => {
	const cohorts = [
		cohort("2026-10-05", 0),
		cohort("2026-10-12", 0),
		cohort("2026-10-19", 4),
		cohort("2026-10-26", 0),
		cohort("2026-11-02", 2),
	];
	expect(fromFirst(cohorts).map((one) => one.period)).toEqual([
		"2026-10-19",
		"2026-10-26",
		"2026-11-02",
	]);
});

test("no cohort with anyone in it leaves none", () => {
	expect(fromFirst([cohort("2026-10-05", 0)])).toEqual([]);
});

test("a breakdown's values are each a retention of its own, by its name", () => {
	const of = (period: string, breakdown: (string | null)[] | null, persons: number, back: number) =>
		({
			period,
			persons,
			retained: [persons, back],
			breakdown,
			...(breakdown === null ? { other: true } : {}),
		}) as Cohort;
	const lines = retentionLines([
		of("2026-10-19", ["Chrome"], 100, 50),
		of("2026-10-19", ["Firefox"], 40, 4),
		of("2026-10-19", null, 10, 0),
		of("2026-10-26", ["Chrome"], 100, 30),
		of("2026-10-26", ["Firefox"], 60, 6),
	]);
	expect(lines.map((line) => [line.label, line.cohorts.length])).toEqual([
		["Chrome", 2],
		["Firefox", 2],
		["Other", 1],
	]);
	// Each its own curve: Chrome's 40% back, Firefox's 10%, not one mean of both.
	expect(lines.map((line) => curveOf(line.cohorts)[1])).toEqual([40, 10, 0]);
	// A period's cohort is there once for each value: a row's key is both.
	const keys = lines.flatMap((line) => line.cohorts.map((one) => `${one.period}:${line.key}`));
	expect(new Set(keys).size).toBe(keys.length);
});

test("a retention without a breakdown is the one line, unnamed", () => {
	const lines = retentionLines([cohort("2026-10-19", 4), cohort("2026-10-26", 2)]);
	expect(lines).toHaveLength(1);
	expect(lines[0]?.label).toBeNull();
	expect(lines[0]?.cohorts).toHaveLength(2);
});
