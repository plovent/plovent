/**
 * Retention's cohorts from the first anyone is in: the weeks before capture
 * began left off, an empty week after it kept as the zero it is.
 */

import { expect, test } from "vitest";

import { type Cohort, fromFirst } from "./retention.ts";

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
