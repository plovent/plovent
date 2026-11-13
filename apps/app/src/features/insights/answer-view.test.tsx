/**
 * A saved funnel's answer drawn: a breakdown's values each a funnel of its
 * own under its name, as a dashboard's breakdown lays one over it; and its
 * other views said as what they are, never as a funnel no one entered.
 */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, test } from "vitest";

import type { InsightAnswered } from "../../lib/api.ts";
import { AnswerView } from "./answer-view.tsx";

let root: ReturnType<typeof createRoot> | undefined;

beforeAll(() => {
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
	act(() => root?.unmount());
	document.body.replaceChildren();
});

const META = { timezone: "UTC", source: "raw", cached: false };

function draw(results: unknown) {
	const host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	const answered = {
		question: { kind: "funnel" },
		answer: { kind: "funnel", results, meta: META },
	} as unknown as InsightAnswered;
	act(() => root?.render(<AnswerView answered={answered} compact />));
	return host;
}

const step = (n: number, label: string, persons: number, breakdown?: string[]) => ({
	step: n,
	event: label,
	label,
	persons,
	conversion_rate: 0,
	step_conversion_rate: 0,
	average_seconds: null,
	median_seconds: null,
	...(breakdown ? { breakdown } : {}),
});

test("draws a breakdown's values each as its own funnel, named, its shares of its own first step", () => {
	const host = draw({
		steps: [
			step(1, "$pageview", 600, ["Chrome"]),
			step(2, "signed_up", 60, ["Chrome"]),
			step(1, "$pageview", 400, ["Firefox"]),
			step(2, "signed_up", 20, ["Firefox"]),
		],
	});
	const lists = [...host.querySelectorAll("ol")].map((list) =>
		[...list.querySelectorAll("li")].map((row) => row.textContent),
	);
	expect(lists).toEqual([
		["1. $pageview600 · 100%", "2. signed_up60 · 10%"],
		// Of Firefox's own 400: 100% and 5%, not 66.7% and 3.3% of Chrome's 600.
		["1. $pageview400 · 100%", "2. signed_up20 · 5%"],
	]);
	expect(host.textContent).toContain("Chrome");
	expect(host.textContent).toContain("Firefox");
});

test("draws a funnel without a breakdown as the one list", () => {
	const host = draw({ steps: [step(1, "$pageview", 200), step(2, "signed_up", 50)] });
	expect(host.querySelectorAll("ol")).toHaveLength(1);
	expect(host.textContent).toContain("2. signed_up50 · 25%");
});

test("says a funnel's other views as what they are, not as a funnel no one entered", () => {
	const times = draw({
		bins: [{ seconds: 0, persons: 12 }],
		average_seconds: 40,
		median_seconds: 30,
	});
	expect(times.textContent).toContain("A funnel's time to convert isn't drawn here yet");
	expect(times.textContent).not.toContain("No one did the first step");
	act(() => root?.unmount());
	const trends = draw({
		periods: ["2026-11-01T00:00:00Z"],
		series: [{ entered: [10], converted: [4], conversion_rate: [40] }],
	});
	expect(trends.textContent).toContain("A funnel's conversion over time isn't drawn here yet");
});

test("says an empty funnel is one no one entered", () => {
	const host = draw({ steps: [step(1, "$pageview", 0), step(2, "signed_up", 0)] });
	expect(host.textContent).toContain("No one did the first step in this range.");
});
