/**
 * Kumo's charts as Kumo draws them. line-chart.tsx copies the look of Kumo's
 * TimeseriesChart into TanStack Charts; its colours come from Kumo, the rest is
 * copied by hand. Kumo takes ECharts as a prop, so this hands it a stand-in
 * that records everything Kumo asks ECharts to draw, and the tooltip Kumo
 * shows, in kumo-chart.snapshot.json.
 *
 * When this fails after a Kumo update, Kumo's charts changed: the difference
 * is the change. Copy it across to line-chart.tsx, then accept the new record
 * with `pnpm --filter @plovent/app test -u`.
 */

import { TimeseriesChart } from "@cloudflare/kumo/components/chart";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, test } from "vitest";

const MINUTE = 60_000;
const START = Date.UTC(2026, 9, 28, 12);
const series = (name: string, color: string, values: readonly number[]) => ({
	name,
	color,
	data: values.map((value, i): [number, number] => [START + i * MINUTE, value]),
});
const DATA = [
	series("Visitors", "#4290F0", [3, 5, 4, 8, 6]),
	series("Before", "#CBCBCB", [2, 2, 6, 4, 3]),
];

/** ECharts, as far as Kumo uses it: each option set, and the handlers it binds. */
function standIn() {
	const options: unknown[] = [];
	const themes: unknown[] = [];
	const handlers = new Map<string, (params: unknown) => void>();
	const echarts = {
		init: (_: unknown, theme?: unknown) => {
			themes.push(theme ?? null);
			return {
				setOption: (option: unknown) => options.push(option),
				on: (event: string, handler: (params: unknown) => void) => handlers.set(event, handler),
				off: () => {},
				resize: () => {},
				dispose: () => {},
				dispatchAction: () => {},
				convertFromPixel: () => null,
			};
		},
		graphic: {
			LinearGradient: class {
				linearGradient: unknown[];
				constructor(...args: unknown[]) {
					this.linearGradient = args;
				}
			},
		},
	};
	return { echarts, options, themes, handlers };
}

/** A value with its functions named, not kept: their code isn't the look. */
const plain = (value: unknown): unknown =>
	JSON.parse(JSON.stringify(value, (_, v: unknown) => (typeof v === "function" ? "ƒ" : v)));

interface Shape {
	tag: string;
	class?: string;
	/** Where Base UI places it: beside the pointer, to its right. */
	side?: string;
	align?: string;
	text?: string;
	children?: Shape[];
}

/** An element's tags, classes and text: the markup Kumo styles, without Base UI's wiring. */
function shape(element: Element): Shape {
	const children = [...element.children].map(shape);
	const className = element.getAttribute("class");
	const side = element.getAttribute("data-side");
	const align = element.getAttribute("data-align");
	return {
		tag: element.tagName.toLowerCase(),
		...(className && { class: className }),
		...(side && { side }),
		...(align && { align }),
		...(children.length ? { children } : { text: element.textContent ?? "" }),
	};
}

let root: ReturnType<typeof createRoot> | undefined;

beforeAll(() => {
	// jsdom has no ResizeObserver; Kumo's chart only listens to it.
	globalThis.ResizeObserver ??= class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
	// React's act() wants to be told it's under test.
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
	act(() => root?.unmount());
	document.body.replaceChildren();
});

/** Kumo's line chart with its fill, in one mode: what it gives ECharts, and its tooltip. */
function draw(isDarkMode: boolean) {
	const { echarts, options, themes, handlers } = standIn();
	const host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	act(() =>
		root?.render(
			<TimeseriesChart
				// The stand-in is the part of ECharts Kumo calls, not all of it.
				echarts={echarts as never}
				data={DATA}
				gradient
				isDarkMode={isDarkMode}
				tooltipTimestampFormat={(ts) => `period ${(ts - START) / MINUTE}`}
			/>,
		),
	);
	act(() => handlers.get("updateaxispointer")?.({ axesInfo: [{ value: START + 2 * MINUTE }] }));
	const tip = [...document.body.querySelectorAll("[class]")].find((element) =>
		element.getAttribute("class")?.includes("bg-kumo-base"),
	);
	return {
		theme: themes.at(-1),
		option: plain(options.at(-1)),
		tooltip: tip && shape(tip),
		bound: [...handlers.keys()],
	};
}

test("Kumo's charts look as line-chart.tsx copies them", async () => {
	const record = { light: draw(false), dark: draw(true) };
	expect(record.light.tooltip, "Kumo's tooltip didn't open").toBeDefined();
	await expect(`${JSON.stringify(record, null, "\t")}\n`).toMatchFileSnapshot(
		"./kumo-chart.snapshot.json",
	);
});
