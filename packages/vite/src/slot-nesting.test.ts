/**
 * A slot within another on a prerendered page (API.md §5.52), from React's prerender
 * through the build's fragments and the Worker's choice of swaps to the
 * browser's hydration: where the outer slot is swapped, its fragment holds
 * the inner one as the code's own props, so the Worker swaps the inner one
 * nowhere and writes nothing of it into the head, and the page hydrates with
 * no mismatch and no exposure of the inner one; where the head named the
 * inner one's variant too, React would hydrate markup that was never sent.
 *
 * In jsdom, made the test's globals here, as `slots.test.ts` does.
 */

import { type SlotManifest, shownSlots, slotSwaps } from "@plovent/worker";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { populateGlobal } from "vitest/runtime";
import { z } from "zod";
import { defineSlot, PloventProvider } from "./react.ts";
import { takeFragments } from "./slot-fragments.ts";
import { hashOf, schemaHashOf, setPrerenderSlots } from "./slots.ts";
import { type ExposureClient, forgetExposures } from "./variants.ts";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "https://site.example/",
	pretendToBeVisual: true,
});
populateGlobal(globalThis, dom.window, { bindFunctions: true });

interface Element {
	innerHTML: string;
	append(child: Element): void;
	remove(): void;
}
const document = dom.window.document as { createElement(tag: string): Element; body: Element };
const window = globalThis as { __PLOVENT_BOOTSTRAP__?: unknown };
const { hydrateRoot } = await import("react-dom/client");

vi.mock("virtual:plovent/consent", () => ({ defineConsentElement() {} }));
vi.mock("virtual:plovent/privacy", () => ({ privacyNotice: async () => null }));
vi.mock("virtual:plovent/client", () => ({ plovent: Promise.resolve(undefined) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Inner = defineSlot({
	key: "badge",
	version: 1,
	schema: z.object({ text: z.string() }),
	Default: ({ text }: { text: string }) => createElement("em", null, text),
});
const Outer = defineSlot({
	key: "hero",
	version: 1,
	schema: z.object({ title: z.string() }),
	Default: ({ title }: { title: string }) =>
		createElement("div", null, title, createElement(Inner, { text: "own" })),
});

const OUTER = { slot: "hero", v: 1, schema: schemaHashOf(Outer.slot), props: { title: "Bold" } };
const INNER = { slot: "badge", v: 1, schema: schemaHashOf(Inner.slot), props: { text: "new" } };
const shown = (flag: string, variant: string, value: unknown) => ({ flag, variant, value });
const LIVE = {
	hero: [shown("hero-test", "control", { slot: "hero" }), shown("hero-test", "bold", OUTER)],
	badge: [shown("badge-test", "control", { slot: "badge" }), shown("badge-test", "new", INNER)],
};

/** The page's view: the visitor in both slots' variants. */
const view = {
	"badge-test": { variant: "new", value: INNER },
	"hero-test": { variant: "bold", value: OUTER },
};

const page = () =>
	createElement(PloventProvider, { bootstrap: null }, createElement(Outer, { title: "Own" }));

/** The page as the build's prerender renders it, on a server, the live variants given. */
function prerendered(): string {
	const holder = globalThis as { document?: unknown };
	const own = holder.document;
	delete holder.document;
	setPrerenderSlots(LIVE as never);
	try {
		return renderToString(page());
	} finally {
		setPrerenderSlots(undefined);
		holder.document = own;
	}
}

/** The Worker's slot data for the page, as `finishSlotFragments` writes it. */
function manifestOf(taken: ReturnType<typeof takeFragments>): SlotManifest {
	const html: string[] = [];
	const pages: Record<string, Record<string, number[]>> = {};
	for (const [slot, bySpec] of Object.entries(taken.slots)) {
		pages[slot] = {};
		for (const [spec, places] of Object.entries(bySpec)) {
			pages[slot][spec] = places.map((one) => html.push(one) - 1);
		}
	}
	return {
		format: 1,
		slots: ["hero", "badge"],
		routes: {},
		pages: { "/": pages },
		html,
		nested: { "/": taken.nested },
	};
}

/**
 * `html` with each swap's fragment in its slot's element, place by place, as
 * the Worker's `HTMLRewriter` does it: in one pass over the page as built,
 * an element within one whose content is replaced still counted at its
 * place, and what it held gone with that content.
 */
function served(html: string, swaps: Awaited<ReturnType<typeof slotSwaps>>["swaps"]): string {
	const bySlot = new Map(swaps.map((one) => [one.slot, one]));
	const seen = new Map<string, number>();
	let out = "";
	let from = 0;
	let depth = 0;
	let replacing: { depth: number; fragment: string } | undefined;
	for (const tag of html.matchAll(
		/<plovent-slot data-slot="([^"]*)" data-spec="[^"]*"([^>]*)>|<\/plovent-slot>/gu,
	)) {
		const at = tag.index ?? 0;
		if (tag[0].startsWith("</")) {
			depth--;
			if (replacing && depth === replacing.depth) {
				out += replacing.fragment;
				from = at;
				replacing = undefined;
			}
			continue;
		}
		const slot = tag[1] as string;
		const place = seen.get(slot) ?? 0;
		seen.set(slot, place + 1);
		depth++;
		if (replacing) continue;
		const swap = bySlot.get(slot);
		const fragment = swap?.fragments[place];
		if (!swap || fragment === undefined) continue;
		out += `${html.slice(from, at)}<plovent-slot data-slot="${slot}" data-spec="${swap.spec}"${tag[2]}>`;
		from = at + tag[0].length;
		replacing = { depth: depth - 1, fragment };
	}
	return out + html.slice(from);
}

/** The head the Worker writes: the visitor's flags, and the slots it swapped. */
const head = (slots: Record<string, unknown>) => ({
	distinctId: "visitor-1",
	feedVersion: "feed-1",
	response: {
		flags: Object.fromEntries(
			Object.entries(view).map(([key, { variant, value }], index) => [
				key,
				{
					key,
					value,
					reason: { code: "experiment_split", condition_index: 0 },
					metadata: {
						id: index + 1,
						version: 1,
						config_version: 2,
						variant_key: variant,
						experiment_id: 7,
					},
				},
			]),
		),
		errorsWhileComputingFlags: false,
	},
	slots,
});

function clientReporting() {
	const reported: Array<{ key: string; slot: unknown }> = [];
	const flags = {
		hasLoadedFlags: true,
		reportShown: (key: string, _record: unknown, properties: Record<string, unknown> = {}) => {
			reported.push({ key, slot: properties.$slot });
			return true;
		},
	};
	const client = {
		capture: () => {},
		getExtension: (name: string) => (name === "featureFlags" ? flags : undefined),
	} as unknown as ExposureClient;
	return { client, reported };
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
let root: ReturnType<typeof hydrateRoot> | undefined;
let container: Element;

async function hydrate(html: string, client: ExposureClient) {
	container.innerHTML = html;
	const problems: unknown[] = [];
	const errors = vi.spyOn(console, "error").mockImplementation((...args) => problems.push(args));
	await act(async () => {
		root = hydrateRoot(
			container as unknown as Parameters<typeof hydrateRoot>[0],
			createElement(
				PloventProvider,
				{ bootstrap: null, client },
				createElement(Outer, { title: "Own" }),
			),
			{ onRecoverableError: (error) => problems.push(error) },
		);
	});
	await settle();
	errors.mockRestore();
	return problems;
}

describe("a slot within another on a prerendered page", () => {
	beforeEach(() => {
		forgetExposures();
		container = document.createElement("div");
		document.body.append(container);
	});
	afterEach(async () => {
		await act(async () => root?.unmount());
		root = undefined;
		container.remove();
		delete window.__PLOVENT_BOOTSTRAP__;
	});

	it("is shown as built within the swapped one, written nowhere in the head, and hydrates with no mismatch and no exposure of its own", async () => {
		const taken = takeFragments(prerendered());
		expect(taken.nested).toEqual({ badge: ["hero"] });
		const manifest = manifestOf(taken);
		const shownHere = await slotSwaps(view, manifest, "/");
		expect(shownHere.swaps.map((one) => one.slot)).toEqual(["hero"]);
		expect(shownHere.nested).toEqual(["badge"]);
		const html = served(taken.html, shownHere.swaps);
		expect(html).toContain("<div>Bold<plovent-slot");
		expect(html).toContain("<em>own</em>");
		window.__PLOVENT_BOOTSTRAP__ = head(shownSlots(shownHere.swaps));
		const { client, reported } = clientReporting();
		expect(await hydrate(html, client)).toEqual([]);
		expect(reported).toEqual([{ key: "hero-test", slot: "hero" }]);
		expect(hashOf(OUTER)).toBe(shownHere.swaps[0]?.spec);
	});

	it("is a mismatch React reports where the head names the inner one's variant as well, which the Worker no longer writes", async () => {
		const taken = takeFragments(prerendered());
		const manifest = manifestOf(taken);
		// As before the fix: the inner slot's variant chosen too, though its markup within the outer's
		// fragment is the code's own.
		const all = await slotSwaps(view, { ...manifest, nested: {} }, "/");
		expect(all.swaps.map((one) => one.slot).sort()).toEqual(["badge", "hero"]);
		window.__PLOVENT_BOOTSTRAP__ = head(shownSlots(all.swaps));
		const { client } = clientReporting();
		const problems = await hydrate(served(taken.html, all.swaps), client);
		expect(problems.length).toBeGreaterThan(0);
	});
});
