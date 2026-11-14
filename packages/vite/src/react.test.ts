/**
 * Variants in React, from one snapshot: a page rendered on the server with
 * an experiment hydrates in the browser with no mismatch, whatever the
 * browser's own flags say by then, and reports the visitor's exposure once
 * it is mounted (or seen, with `visible`); a flag the snapshot has no value
 * for shows its default and reports nothing; a new snapshot, at a
 * navigation, is what changes a variant.
 *
 * In jsdom, made the test's globals here rather than by `@vitest-environment
 * jsdom`, which transforms modules as a browser's and so cannot leave the
 * plugin's virtual modules to `vi.mock`.
 */

import type { FlagRecord, FlagsBootstrap } from "@plovent/browser/flags";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { populateGlobal } from "vitest/runtime";
import { Experiment, PloventProvider, ploventContext, useVariant } from "./react.ts";
import { type ExposureClient, forgetExposures } from "./variants.ts";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "https://site.example/",
	pretendToBeVisual: true,
});
populateGlobal(globalThis, dom.window, { bindFunctions: true });

/** An element, as far as these tests read one: the package's types have no DOM. */
interface Element {
	innerHTML: string;
	readonly textContent: string | null;
	readonly tagName: string;
	querySelector(selector: string): Element | null;
	append(child: Element): void;
	remove(): void;
}
const document = dom.window.document as { createElement(tag: string): Element; body: Element };
const window = dom.window as { __PLOVENT_BOOTSTRAP__?: unknown };
/** React's container: an element, as its types name one. */
const asContainer = (element: Element) => element as unknown as Parameters<typeof hydrateRoot>[0];
// Loaded once there is a DOM, which React's client reads as it loads.
const { hydrateRoot } = await import("react-dom/client");
type Root = ReturnType<typeof hydrateRoot>;

const page = vi.hoisted(() => ({ plovent: undefined as Promise<unknown> | undefined }));
vi.mock("virtual:plovent/consent", () => ({ defineConsentElement() {} }));
vi.mock("virtual:plovent/privacy", () => ({ privacyNotice: async () => null }));
vi.mock("virtual:plovent/client", () => ({
	get plovent() {
		return page.plovent;
	},
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const record = (key: string, value: FlagRecord["value"], variantKey?: string): FlagRecord => ({
	key,
	value,
	reason: { code: variantKey ? "experiment_split" : "targeting_match", condition_index: 0 },
	metadata: {
		id: 1,
		version: 1,
		config_version: 2,
		...(variantKey ? { variant_key: variantKey, experiment_id: 9, has_experiment: true } : {}),
	},
});

const snapshotOf = (...records: FlagRecord[]): FlagsBootstrap => ({
	distinctId: "visitor-1",
	response: {
		flags: Object.fromEntries(records.map((one) => [one.key, one])),
		errorsWhileComputingFlags: false,
	},
});

/** A client whose flags hold `held`, with what it reported. */
function clientHolding(held: Record<string, FlagRecord["value"]>, loaded = true) {
	const reported: string[] = [];
	const captured: Array<Record<string, unknown> | undefined> = [];
	const flags = {
		hasLoadedFlags: loaded,
		getFeatureFlag: (key: string, options?: { sendEvent?: boolean }) => {
			if (options?.sendEvent !== false) reported.push(key);
			return key in held ? { key, value: held[key] } : undefined;
		},
		getAllFeatureFlags: () =>
			Object.entries(held).map(([key, value]) => ({
				key,
				value,
				reason: undefined,
				metadata: undefined,
			})),
		onFeatureFlags: () => ({ dispose() {} }),
	};
	const client = {
		capture: (_event: string, properties?: Record<string, unknown>) => captured.push(properties),
		getExtension: (name: string) => (name === "featureFlags" ? flags : undefined),
	} as unknown as ExposureClient;
	return { client, reported, captured };
}

function Hero(): ReactNode {
	return createElement(Experiment<"hero-test">, {
		flag: "hero-test",
		variants: {
			control: createElement("h1", null, "Ship"),
			bold: createElement("h1", null, "Ship faster"),
		},
	});
}

function Price(): ReactNode {
	const { variant, payload } = useVariant("pricing");
	return createElement(
		"p",
		null,
		`${String(variant ?? "default")} ${JSON.stringify(payload ?? null)}`,
	);
}

const app = (snapshot: FlagsBootstrap | null, client?: ExposureClient) =>
	createElement(
		PloventProvider,
		{ bootstrap: snapshot, client },
		createElement("main", null, createElement(Hero), createElement(Price)),
	);

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

let root: Root | undefined;
let container: Element;

/** The server's HTML for `served`, hydrated in the browser as `hydrated`: what React said of it. */
async function serveAndHydrate(served: ReactNode, hydrated: ReactNode = served) {
	const html = renderToString(served);
	container.innerHTML = html;
	const parsed = container.innerHTML;
	const problems: unknown[] = [];
	const errors = vi.spyOn(console, "error").mockImplementation((...args) => problems.push(args));
	await act(async () => {
		root = hydrateRoot(asContainer(container), hydrated, {
			onRecoverableError: (error) => problems.push(error),
		});
	});
	await settle();
	errors.mockRestore();
	return { html, parsed, problems };
}

describe("PloventProvider, useVariant and Experiment", () => {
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

	const snapshot = snapshotOf(
		record("hero-test", "bold", "bold"),
		record("pricing", { monthly: 9 }),
	);

	it("hydrates an experiment rendered on the server with no mismatch, and reports it once mounted", async () => {
		// The browser's own flags have moved on since the page was rendered, and the page's
		// head says something else again: neither is read, the snapshot alone is.
		window.__PLOVENT_BOOTSTRAP__ = snapshotOf(record("hero-test", "control", "control"));
		const { client, reported, captured } = clientHolding({ "hero-test": "bold" });
		const { html, parsed, problems } = await serveAndHydrate(app(snapshot, client));
		expect(html).toContain("Ship faster");
		expect(html).toContain("true {&quot;monthly&quot;:9}");
		expect(problems).toEqual([]);
		// Hydrated as it was served: nothing re-rendered.
		expect(container.innerHTML).toBe(parsed);
		// Reported through the browser's flags, which hold what was shown.
		expect(reported).toEqual(["hero-test"]);
		expect(captured).toEqual([]);
	});

	it("is a mismatch React reports where the browser hydrates with another snapshot, which this never does", async () => {
		const { problems } = await serveAndHydrate(
			app(snapshot),
			app(snapshotOf(record("hero-test", "control", "control"))),
		);
		expect(problems).not.toEqual([]);
	});

	it("reports what was shown where the browser's flags now say otherwise", async () => {
		const { client, reported, captured } = clientHolding({ "hero-test": "control" });
		const { problems } = await serveAndHydrate(app(snapshot, client));
		expect(problems).toEqual([]);
		expect(container.textContent).toContain("Ship faster");
		expect(reported).toEqual([]);
		// Reported as the snapshot has it once the browser's own report of a flag is had.
		await vi.waitFor(() =>
			expect(captured).toMatchObject([
				{
					$feature_flag: "hero-test",
					$feature_flag_variant: "bold",
					$feature_flag_response: "bold",
				},
			]),
		);
	});

	it("shows the default, the control's branch, and reports nothing, where the snapshot has no value", async () => {
		const { client, reported, captured } = clientHolding({ "hero-test": "bold" });
		const { html, problems } = await serveAndHydrate(app(null, client));
		expect(problems).toEqual([]);
		expect(html).toContain("<h1>Ship</h1>");
		expect(html).toContain("default null");
		expect([...reported, ...captured]).toEqual([]);
	});

	it("shows the default for a variant with no branch, and reports that variant, as it was decided", async () => {
		const { client, reported, captured } = clientHolding({ "hero-test": "wild" });
		await serveAndHydrate(app(snapshotOf(record("hero-test", "wild", "wild")), client));
		expect(container.textContent).toContain("Ship");
		expect(container.textContent).not.toContain("faster");
		expect(reported).toEqual(["hero-test"]);
		expect(captured).toEqual([]);
	});

	it("reports the control's visitors where only the test has a branch and the fallback is the control's", async () => {
		// As a site writes an experiment whose control is the page as it was.
		const Landing = (): ReactNode =>
			createElement(Experiment<"checkout">, {
				flag: "checkout",
				variants: { test: createElement("p", null, "one page") },
				fallback: createElement("p", null, "two pages"),
			});
		const landing = (snapshot: FlagsBootstrap | null, client: ExposureClient) =>
			createElement(PloventProvider, { bootstrap: snapshot, client }, createElement(Landing));
		const control = clientHolding({ checkout: "control" });
		await serveAndHydrate(
			landing(snapshotOf(record("checkout", "control", "control")), control.client),
		);
		expect(container.textContent).toBe("two pages");
		expect(control.reported).toEqual(["checkout"]);
		await act(async () => root?.unmount());
		root = undefined;
		forgetExposures();
		// With no value, the fallback is the page's default and no one's exposure.
		const none = clientHolding({});
		container.innerHTML = "";
		await serveAndHydrate(landing(null, none.client));
		expect(container.textContent).toBe("two pages");
		expect([...none.reported, ...none.captured]).toEqual([]);
	});

	it("changes a variant only with a new snapshot, as a navigation gives", async () => {
		const { client } = clientHolding({});
		await serveAndHydrate(app(snapshot, client));
		expect(container.textContent).toContain("Ship faster");
		await act(async () => {
			root?.render(app(snapshotOf(record("hero-test", "control", "control")), client));
		});
		expect(container.querySelector("h1")?.textContent).toBe("Ship");
	});

	it("with `visible`, reports once the branch is seen", async () => {
		const watched: Array<{
			seen: (entries: Array<{ isIntersecting: boolean }>) => void;
			targets: unknown[];
		}> = [];
		vi.stubGlobal(
			"IntersectionObserver",
			class {
				targets: unknown[] = [];
				constructor(seen: (entries: Array<{ isIntersecting: boolean }>) => void) {
					watched.push({ seen, targets: this.targets });
				}
				observe(target: unknown) {
					this.targets.push(target);
				}
				disconnect() {}
			},
		);
		const { client, reported } = clientHolding({ "hero-test": "bold" });
		const below = createElement(
			PloventProvider,
			{ bootstrap: snapshot, client },
			createElement(Experiment<"hero-test">, {
				flag: "hero-test",
				visible: true,
				variants: { bold: createElement("h1", null, "Ship faster") },
			}),
		);
		const { html, problems } = await serveAndHydrate(below);
		expect(problems).toEqual([]);
		expect(html).toBe(
			'<div style="display:contents" data-plovent-experiment="hero-test"><h1>Ship faster</h1></div>',
		);
		await vi.waitFor(() => expect(watched).toHaveLength(1));
		const target = watched[0]?.targets[0] as Element | undefined;
		expect(target?.tagName).toBe("H1");
		expect(reported).toEqual([]);
		watched[0]?.seen([{ isIntersecting: false }]);
		await settle();
		expect(reported).toEqual([]);
		watched[0]?.seen([{ isIntersecting: true }]);
		await settle();
		expect(reported).toEqual(["hero-test"]);
		vi.unstubAllGlobals();
	});
});

describe("ploventContext", () => {
	afterEach(() => {
		page.plovent = undefined;
	});

	it("on the server, is the request's snapshot's flags, which its middleware put in the context, and not who the visitor is", async () => {
		const snapshot = {
			...snapshotOf(record("hero-test", "bold", "bold")),
			isIdentified: true,
			partial: true,
			consent: { required: false, country: "FR" },
		};
		const asked = vi.fn(async () => snapshot);
		const { plovent } = await ploventContext({ serverContext: { plovent: { snapshot: asked } } });
		expect(plovent).toEqual({ response: snapshot.response, partial: true });
		expect(JSON.stringify(plovent)).not.toContain("visitor-1");
		expect(asked).toHaveBeenCalledOnce();
	});

	it("at a navigation, is the browser's flags as they are now", async () => {
		page.plovent = Promise.resolve(clientHolding({ "hero-test": "control" }).client);
		const { plovent } = await ploventContext({});
		expect(plovent?.response?.flags["hero-test"]?.value).toBe("control");
	});

	it("at a navigation before the browser's flags have loaded, is the snapshot shown", async () => {
		const shown = snapshotOf(record("hero-test", "bold", "bold"));
		container = document.createElement("div");
		let mounted: Root | undefined;
		await act(async () => {
			mounted = hydrateRoot(
				asContainer(container),
				createElement(PloventProvider, { bootstrap: shown }),
			);
		});
		page.plovent = Promise.resolve(clientHolding({}, false).client);
		expect(await ploventContext({})).toEqual({ plovent: shown });
		await act(async () => mounted?.unmount());
	});
});
