/**
 * What a slot variant's page is measured with, in the site's own page as a
 * browser renders it (the internal plan's B3, gates 3 and 4): its
 * layout (whether the page or the slot overflows the viewport sideways, and
 * where the slot is), its layout shifts as Core Web Vitals counts CLS, and
 * axe's accessibility violations, each the same for the control and the
 * variant so the two are compared.
 *
 * Each function here runs in the page, never in the Worker: it reads only
 * the page's globals, closes over nothing, and returns JSON text, which
 * `pageScript` wraps with its argument. A bundler that names functions
 * (esbuild's `keepNames`, which wrangler sets) writes `__name(…)` calls into
 * their bodies; the wrapper defines it, so the stringified function runs.
 *
 * What these return carries text the page wrote (element paths, axe's
 * selectors and markup): data, never instructions, and marked so where it
 * reaches an agent (`artifacts.page`).
 */

// The page's own globals, as these functions use them: declared here, in this
// module alone, since the Worker's types have no DOM and none of this runs in it.
interface PageBox {
	left: number;
	top: number;
	right: number;
	bottom: number;
	width: number;
	height: number;
}
interface PageElement {
	tagName: string;
	previousElementSibling: PageElement | null;
	parentElement: PageElement | null;
	clientWidth: number;
	clientHeight: number;
	scrollWidth: number;
	scrollHeight: number;
	getAttribute(name: string): string | null;
	querySelectorAll(selectors: string): ArrayLike<PageElement>;
	getBoundingClientRect(): PageBox;
}
declare const window: {
	innerWidth: number;
	innerHeight: number;
	scrollX: number;
	scrollY: number;
	axe?: { run: (...args: unknown[]) => Promise<unknown> };
};
declare const document: {
	documentElement: PageElement;
	body: PageElement | null;
	fonts?: { ready: Promise<unknown> };
	querySelectorAll(selectors: string): ArrayLike<PageElement>;
};
declare function getComputedStyle(element: PageElement): {
	display: string;
	visibility: string;
	overflowY: string;
};
declare const PerformanceObserver: new (callback: (list: { getEntries(): unknown[] }) => void) => {
	observe(options: { type: string; buffered: boolean }): void;
	takeRecords(): unknown[];
	disconnect(): void;
};

/** A layout shift as the page's PerformanceObserver gives it. */
export interface ShiftEntry {
	startTime: number;
	value: number;
	hadRecentInput: boolean;
}

/**
 * CLS as Core Web Vitals defines it: shifts grouped into session windows (a
 * gap of a second ends one, and none runs past five), the largest window's
 * sum; shifts right after input not counted.
 */
export function clsOf(entries: readonly ShiftEntry[]): number {
	let worst = 0;
	let sum = 0;
	let first = -Infinity;
	let last = -Infinity;
	const sorted = [...entries].sort((a, b) => a.startTime - b.startTime);
	for (const entry of sorted) {
		if (entry.hadRecentInput) continue;
		if (entry.startTime - last > 1000 || entry.startTime - first > 5000) {
			sum = 0;
			first = entry.startTime;
		}
		sum += entry.value;
		last = entry.startTime;
		if (sum > worst) worst = sum;
	}
	return Math.round(worst * 10_000) / 10_000;
}

/** How far past the viewport, or past its own box, one element of the slot reaches. */
export interface Overflowing {
	/** The element's path from the slot, by tag and position: `div:1 > h1:1`. */
	path: string;
	/** `viewport`: past the viewport's edge; `clipped`: its content wider or taller than its box. */
	kind: "viewport" | "clipped";
	/** By how many CSS pixels. */
	by: number;
}

/** What a page's layout says, at its viewport. */
export interface Layout {
	viewport: { width: number; height: number };
	/** How far the page scrolls sideways: its width past the viewport's, 0 for none. */
	page_overflow: number;
	/** Whether the slot's element (`<plovent-slot data-slot="key">`, or `[data-plovent-slot="key"]`) is on the page. */
	found: boolean;
	/**
	 * Its `data-spec`: the spec hash of the value the page shows in it, empty
	 * for the code's own props alone; null where it has none, or is not there.
	 */
	spec: string | null;
	/** The slot's box in the page, the union of its children's (a slot's wrapper is `display: contents`). */
	rect: { x: number; y: number; width: number; height: number } | null;
	/** Its elements that reach past the viewport or their own box, ten at most. */
	overflowing: Overflowing[];
}

/** Runs in the page: its layout, and the slot's place in it. */
export function measureLayout(given: { slot: string }): string {
	const width = window.innerWidth;
	const height = window.innerHeight;
	const root = document.documentElement;
	const pageWidth = Math.max(root.scrollWidth, document.body ? document.body.scrollWidth : 0);
	// The element a slot renders in (`<plovent-slot data-slot>`, since B2), else the attribute before it.
	const found =
		Array.from(document.querySelectorAll("plovent-slot[data-slot]")).find(
			(one) => one.getAttribute("data-slot") === given.slot,
		) ??
		Array.from(document.querySelectorAll("[data-plovent-slot]")).find(
			(one) => one.getAttribute("data-plovent-slot") === given.slot,
		);
	const overflowing: { path: string; kind: "viewport" | "clipped"; by: number }[] = [];
	let rect: { x: number; y: number; width: number; height: number } | null = null;
	if (found) {
		let left = Infinity;
		let top = Infinity;
		let right = -Infinity;
		let bottom = -Infinity;
		const pathOf = (element: PageElement): string => {
			const parts: string[] = [];
			let at: PageElement | null = element;
			while (at && at !== found) {
				const tag = at.tagName.toLowerCase();
				let n = 1;
				let sibling = at.previousElementSibling;
				while (sibling) {
					if (sibling.tagName === at.tagName) n += 1;
					sibling = sibling.previousElementSibling;
				}
				parts.unshift(`${tag}:${n}`);
				at = at.parentElement;
			}
			return parts.join(" > ");
		};
		const all = Array.from(found.querySelectorAll("*")).slice(0, 2000);
		for (const element of all) {
			const style = getComputedStyle(element);
			if (style.display === "none" || style.visibility === "hidden") continue;
			const box = element.getBoundingClientRect();
			if (box.width === 0 && box.height === 0) continue;
			left = Math.min(left, box.left + window.scrollX);
			top = Math.min(top, box.top + window.scrollY);
			right = Math.max(right, box.right + window.scrollX);
			bottom = Math.max(bottom, box.bottom + window.scrollY);
			const past = Math.max(box.right - width, -box.left);
			if (past > 1) {
				overflowing.push({ path: pathOf(element), kind: "viewport", by: Math.round(past) });
				continue;
			}
			const inline = style.display === "inline" || style.display === "contents";
			if (inline || element.clientWidth === 0) continue;
			const wider = element.scrollWidth - element.clientWidth;
			const clipsY = ["hidden", "clip", "auto", "scroll"].includes(style.overflowY);
			const taller = clipsY ? element.scrollHeight - element.clientHeight : 0;
			const by = Math.max(wider, taller);
			if (by > 1) overflowing.push({ path: pathOf(element), kind: "clipped", by: Math.round(by) });
		}
		if (left !== Infinity) {
			rect = {
				x: Math.max(0, Math.floor(left)),
				y: Math.max(0, Math.floor(top)),
				width: Math.ceil(right - Math.max(0, left)),
				height: Math.ceil(bottom - Math.max(0, top)),
			};
		}
	}
	return JSON.stringify({
		viewport: { width, height },
		page_overflow: Math.max(0, pageWidth - width),
		found: found !== undefined,
		spec: found ? found.getAttribute("data-spec") : null,
		rect,
		overflowing: overflowing.sort((a, b) => b.by - a.by).slice(0, 10),
	});
}

/** Runs in the page: its layout shifts so far, buffered since it began loading, as CLS. */
export function measureShifts(): Promise<string> {
	return new Promise((resolve) => {
		const entries: ShiftEntry[] = [];
		try {
			const observer = new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) entries.push(entry as unknown as ShiftEntry);
			});
			observer.observe({ type: "layout-shift", buffered: true });
			setTimeout(() => {
				for (const entry of observer.takeRecords()) entries.push(entry as unknown as ShiftEntry);
				observer.disconnect();
				resolve(JSON.stringify({ cls: clsOf(entries), shifts: entries.length }));
			}, 100);
		} catch {
			resolve(JSON.stringify({ cls: null, shifts: 0 }));
		}
	});
}

/** One of axe's violations, as kept: its rule, how bad, and where, its markup cut short. */
export interface AxeViolation {
	id: string;
	impact: string | null;
	help: string;
	nodes: { target: string; html: string }[];
}

/** The WCAG levels axe is run at: A and AA, 2.0 to 2.2. */
export const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** Runs in the page, once axe-core is in it: its violations, twenty nodes a rule at most. */
export async function runAxe(given: { tags: string[] }): Promise<string> {
	const axe = window.axe;
	if (!axe) return JSON.stringify({ error: "axe-core is not in the page" });
	const result = (await axe.run(document, {
		resultTypes: ["violations"],
		runOnly: { type: "tag", values: given.tags },
	})) as {
		violations: {
			id: string;
			impact?: string | null;
			help: string;
			nodes: { target: unknown[]; html: string }[];
		}[];
	};
	return JSON.stringify({
		violations: result.violations.map((one) => ({
			id: one.id,
			impact: one.impact ?? null,
			help: one.help,
			nodes: one.nodes.slice(0, 20).map((node) => ({
				target: node.target.map((part) => String(part)).join(" "),
				html: node.html.slice(0, 200),
			})),
		})),
	});
}

/** Runs in the page: waits for its fonts and a quiet moment, so what is measured is what a visitor sees. */
export async function settle(given: { ms: number }): Promise<string> {
	// Fonts loaded or failed alike: either way the page is what it shows.
	if (document.fonts) await Promise.allSettled([document.fonts.ready]);
	await new Promise((resolve) => setTimeout(resolve, given.ms));
	return "settled";
}

/**
 * A function of this module as a script the page evaluates: with `__name`
 * defined for a bundler's naming, the helpers it calls, and its argument as
 * JSON.
 */
export function pageScript(
	fn: (given: never) => unknown,
	given: unknown,
	helpers: readonly ((...args: never[]) => unknown)[] = [],
): string {
	return `(() => {
var __name = (f) => f;
${helpers.map((helper) => String(helper)).join("\n")}
return (${String(fn)})(${JSON.stringify(given ?? null)});
})()`;
}

/** The scripts the gates run in a page, by what each measures. */
export const SCRIPTS = {
	layout: (slot: string) => pageScript(measureLayout, { slot }),
	shifts: () => pageScript(measureShifts, null, [clsOf]),
	axe: () => pageScript(runAxe, { tags: AXE_TAGS }),
	settle: (ms: number) => pageScript(settle, { ms }),
};
