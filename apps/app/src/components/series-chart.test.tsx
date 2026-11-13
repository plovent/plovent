/**
 * The chart of several series draws what it is given: a line for each
 * series and a dashed one for its period before, or bars stacked by period,
 * each in its series' colour, its axis labelled by the labels given.
 */

import { createChartScene, renderChartSvg } from "@tanstack/charts";
import { expect, test } from "vitest";

import { seriesDefinition } from "./series-chart.tsx";

const LABELS = ["Mon", "Tue", "Wed", "Thu"];
const SERIES = [
	{ name: "Chrome", values: [3, 5, 4, 8], previous: [2, 2, 6, 4] },
	{ name: "Safari", values: [1, 2, 2, 3] },
];

const draw = (kind: "line" | "bar") =>
	renderChartSvg(
		createChartScene(seriesDefinition({ labels: LABELS, series: SERIES, kind, format: String }), {
			width: 600,
			height: 260,
		}),
		{ ariaLabel: "Visits by browser" },
	);

test("draws a line a series, the period before dashed in its colour", () => {
	const svg = draw("line");
	expect(svg.match(/<path[^>]*stroke="var\(--chart-1\)"/g)?.length).toBe(2);
	expect(svg).toMatch(/<path[^>]*stroke="var\(--chart-1\)"[^>]*stroke-dasharray="6 4"/);
	expect(svg.match(/<path[^>]*stroke="var\(--chart-2\)"/g)?.length).toBe(1);
	expect(svg).toContain(">Mon<");
});

test("draws bars stacked by period, each series in its colour", () => {
	const svg = draw("bar");
	expect(svg.match(/fill="var\(--chart-1\)"/g)?.length).toBe(4);
	expect(svg.match(/fill="var\(--chart-2\)"/g)?.length).toBe(4);
	expect(svg).toContain(">Mon<");
});

test("draws the period before by place from the start, though it has one period more or fewer", () => {
	const dashed = (previous: number[]) => {
		const svg = renderChartSvg(
			createChartScene(
				seriesDefinition({
					labels: LABELS,
					series: [{ name: "Chrome", values: [3, 5, 4, 8], previous }],
					kind: "line",
					format: String,
				}),
				{ width: 600, height: 260 },
			),
			{ ariaLabel: "Visits by browser" },
		);
		return /<path[^>]*stroke="var\(--chart-1\)"[^>]*stroke-dasharray="6 4"/.test(svg);
	};
	// Five weeks before against four, and three: the API's period before is as long in days,
	// not always in periods. It used to be drawn only where both had as many.
	expect(dashed([2, 2, 6, 4, 9])).toBe(true);
	expect(dashed([2, 2, 6])).toBe(true);
	expect(dashed([2, 2, 6, 4])).toBe(true);
});
