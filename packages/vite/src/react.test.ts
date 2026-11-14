/**
 * Variants in React, from a page's view: a page rendered on the server with
 * an experiment hydrates in the browser with no mismatch, a page kept for
 * one visitor and served to the next included, and reports the visitor's
 * own decision, their head's, once it is mounted (or seen, with `visible`);
 * a flag the view has no value for shows its default and reports nothing;
 * a new view, at a navigation, is what changes a variant.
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
import {
	type ExposureClient,
	forgetExposures,
	type PloventSource,
	type PloventView,
} from "./variants.ts";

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
/** The page's globals, where its head leaves the visitor's snapshot: the test's, as jsdom's were copied onto it. */
const window = globalThis as { __PLOVENT_BOOTSTRAP__?: unknown };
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

const record = (
	key: string,
	value: FlagRecord["value"],
	variantKey?: string,
	code = variantKey ? "experiment_split" : "targeting_match",
): FlagRecord => ({
	key,
	value,
	reason: { code, condition_index: 0 },
	metadata: {
		id: 1,
		version: 1,
		config_version: 2,
		...(variantKey ? { variant_key: variantKey, experiment_id: 9, has_experiment: true } : {}),
	},
});

/** A visitor's snapshot, as the Worker writes it into their head. */
const snapshotOf = (...records: FlagRecord[]): FlagsBootstrap => ({
	distinctId: "visitor-1",
	feedVersion: "local-feed-1",
	response: {
		flags: Object.fromEntries(records.map((one) => [one.key, one])),
		errorsWhileComputingFlags: false,
	},
});

/** A page's view: the experiments it shows, anyone's shown them. */
const viewShowing = (shown: Record<string, string>): PloventView => ({
	experiments: Object.fromEntries(
		Object.entries(shown).map(([key, variant]) => [key, { variant, value: variant }]),
	),
});

/** A client whose flags count what is reported as shown, with what it reported and captured. */
function clientReporting() {
	const shown: Array<{ key: string; record: FlagRecord; properties: Record<string, unknown> }> = [];
	const captured: Array<Record<string, unknown> | undefined> = [];
	const flags = {
		hasLoadedFlags: true,
		reportShown: (key: string, decided: FlagRecord, properties: Record<string, unknown> = {}) => {
			shown.push({ key, record: decided, properties });
			return true;
		},
	};
	const client = {
		capture: (_event: string, properties?: Record<string, unknown>) => captured.push(properties),
		getExtension: (name: string) => (name === "featureFlags" ? flags : undefined),
	} as unknown as ExposureClient;
	return { client, shown, captured, reported: () => shown.map((one) => one.key) };
}

/** A client whose flags hold `held`, as the browser's are at a navigation. */
function clientHolding(held: Record<string, FlagRecord>, loaded = true) {
	const flags = {
		hasLoadedFlags: loaded,
		getAllFeatureFlags: () =>
			Object.values(held).map((one) => ({
				key: one.key,
				value: one.value,
				reason: one.reason,
				metadata: one.metadata,
			})),
		onFeatureFlags: () => ({ dispose() {} }),
	};
	return {
		client: {
			capture: () => {},
			getExtension: (name: string) => (name === "featureFlags" ? flags : undefined),
		} as unknown as ExposureClient,
	};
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

const app = (source: PloventSource | null, client?: ExposureClient) =>
	createElement(
		PloventProvider,
		{ bootstrap: source, client },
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

/** What a page's view goes through between the server and the browser: JSON, dehydrated with it. */
const dehydrated = (view: PloventView): PloventView =>
	JSON.parse(JSON.stringify(view)) as PloventView;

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

	/** The page shown `hero-test`'s `bold` and `pricing`'s variant with a payload. */
	const view: PloventView = {
		experiments: {
			"hero-test": { variant: "bold", value: "bold" },
			pricing: { variant: "annual", value: { monthly: 9 } },
		},
	};

	it("hydrates an experiment rendered on the server from the view with no mismatch, and reports the visitor's own decision once mounted", async () => {
		// The visitor's own snapshot, in the page's head: what the exposure reports.
		const own = record("hero-test", "bold", "bold");
		window.__PLOVENT_BOOTSTRAP__ = snapshotOf(own, record("pricing", { monthly: 9 }, "annual"));
		const { client, shown, captured } = clientReporting();
		const { html, parsed, problems } = await serveAndHydrate(
			app(view, client),
			app(dehydrated(view), client),
		);
		expect(html).toContain("Ship faster");
		expect(html).toContain("annual {&quot;monthly&quot;:9}");
		expect(problems).toEqual([]);
		// Hydrated as it was served: nothing re-rendered.
		expect(container.innerHTML).toBe(parsed);
		expect(shown).toEqual([
			{
				key: "hero-test",
				record: own,
				properties: {
					$feature_flag_bootstrapped_response: "bold",
					$used_bootstrap_value: true,
					$feature_flag_feed_version: "local-feed-1",
				},
			},
		]);
		expect(captured).toEqual([]);
	});

	it("hydrates a page kept for one visitor and served to the next as it was rendered, and reports the next one's own decisions alone", async () => {
		// Rendered for Ada, shown `bold` and the pricing experiment's control; the page kept by its
		// variants (`hero-test:bold`), its view dehydrated with it.
		const served = renderToString(app(viewShowing({ "hero-test": "bold", pricing: "control" })));
		expect(served).toContain("Ship faster");
		expect(served).toContain("control null");
		// Served to Grace, shown the same variants: her head is her own. She was split to `bold`
		// too, and missed the pricing experiment's rollout, so she is shown its control's page and
		// is in no arm of it.
		window.__PLOVENT_BOOTSTRAP__ = {
			...snapshotOf(
				record("hero-test", "bold", "bold"),
				record("pricing", null, undefined, "rollout_miss"),
			),
			distinctId: "grace",
			feedVersion: "local-feed-2",
		};
		container.innerHTML = served;
		const parsed = container.innerHTML;
		const { client, shown } = clientReporting();
		const problems: unknown[] = [];
		const errors = vi.spyOn(console, "error").mockImplementation((...args) => problems.push(args));
		await act(async () => {
			root = hydrateRoot(
				asContainer(container),
				app(dehydrated(viewShowing({ "hero-test": "bold", pricing: "control" })), client),
				{ onRecoverableError: (error) => problems.push(error) },
			);
		});
		await settle();
		errors.mockRestore();
		expect(problems).toEqual([]);
		expect(container.innerHTML).toBe(parsed);
		// Her exposure, from her own snapshot and its feed; none for the experiment she is in no arm of.
		expect(shown).toEqual([
			{
				key: "hero-test",
				record: record("hero-test", "bold", "bold"),
				properties: {
					$feature_flag_bootstrapped_response: "bold",
					$used_bootstrap_value: true,
					$feature_flag_feed_version: "local-feed-2",
				},
			},
		]);
	});

	it("is a mismatch React reports where the browser hydrates with another view, which this never does", async () => {
		const { problems } = await serveAndHydrate(
			app(view),
			app(viewShowing({ "hero-test": "control" })),
		);
		expect(problems).not.toEqual([]);
	});

	it("reports nothing where the visitor's own snapshot decided another variant than the one shown", async () => {
		window.__PLOVENT_BOOTSTRAP__ = snapshotOf(record("hero-test", "control", "control"));
		const { client, reported, captured } = clientReporting();
		const { problems } = await serveAndHydrate(app(view, client));
		expect(problems).toEqual([]);
		expect(container.textContent).toContain("Ship faster");
		expect([...reported(), ...captured]).toEqual([]);
	});

	it("shows the default, the control's branch, and reports nothing, where the view has no value", async () => {
		window.__PLOVENT_BOOTSTRAP__ = snapshotOf(record("hero-test", "bold", "bold"));
		const { client, reported } = clientReporting();
		const { html, problems } = await serveAndHydrate(app(null, client));
		expect(problems).toEqual([]);
		expect(html).toContain("<h1>Ship</h1>");
		expect(html).toContain("default null");
		expect(reported()).toEqual([]);
	});

	it("shows the default for a variant with no branch, and reports that variant, as it was decided", async () => {
		window.__PLOVENT_BOOTSTRAP__ = snapshotOf(record("hero-test", "wild", "wild"));
		const { client, reported } = clientReporting();
		await serveAndHydrate(app(viewShowing({ "hero-test": "wild" }), client));
		expect(container.textContent).toContain("Ship");
		expect(container.textContent).not.toContain("faster");
		expect(reported()).toEqual(["hero-test"]);
	});

	it("reports the control's visitors where only the test has a branch and the fallback is the control's", async () => {
		// As a site writes an experiment whose control is the page as it was.
		const Landing = (): ReactNode =>
			createElement(Experiment<"checkout">, {
				flag: "checkout",
				variants: { test: createElement("p", null, "one page") },
				fallback: createElement("p", null, "two pages"),
			});
		const landing = (source: PloventSource | null, client: ExposureClient) =>
			createElement(PloventProvider, { bootstrap: source, client }, createElement(Landing));
		window.__PLOVENT_BOOTSTRAP__ = snapshotOf(record("checkout", "control", "control"));
		const control = clientReporting();
		await serveAndHydrate(landing(viewShowing({ checkout: "control" }), control.client));
		expect(container.textContent).toBe("two pages");
		expect(control.reported()).toEqual(["checkout"]);
		await act(async () => root?.unmount());
		root = undefined;
		forgetExposures();
		// With no value, the fallback is the page's default and no one's exposure.
		const none = clientReporting();
		container.innerHTML = "";
		await serveAndHydrate(landing(null, none.client));
		expect(container.textContent).toBe("two pages");
		expect(none.reported()).toEqual([]);
	});

	it("renders a snapshot handed to it as it is, and reports its own records", async () => {
		const own = record("hero-test", "bold", "bold");
		const { client, shown } = clientReporting();
		await serveAndHydrate(app(snapshotOf(own), client));
		expect(container.textContent).toContain("Ship faster");
		expect(shown.map((one) => [one.key, one.record])).toEqual([["hero-test", own]]);
	});

	it("changes a variant only with a new view, as a navigation gives", async () => {
		const { client } = clientReporting();
		await serveAndHydrate(app(view, client));
		expect(container.textContent).toContain("Ship faster");
		await act(async () => {
			root?.render(app(viewShowing({ "hero-test": "control" }), client));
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
		window.__PLOVENT_BOOTSTRAP__ = snapshotOf(record("hero-test", "bold", "bold"));
		const { client, reported } = clientReporting();
		const below = createElement(
			PloventProvider,
			{ bootstrap: view, client },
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
		expect(reported()).toEqual([]);
		watched[0]?.seen([{ isIntersecting: false }]);
		await settle();
		expect(reported()).toEqual([]);
		watched[0]?.seen([{ isIntersecting: true }]);
		await settle();
		expect(reported()).toEqual(["hero-test"]);
		vi.unstubAllGlobals();
	});
});

describe("ploventContext", () => {
	afterEach(() => {
		page.plovent = undefined;
	});

	const snapshot = {
		...snapshotOf(record("hero-test", "bold", "bold"), record("beta-banner", true)),
		isIdentified: true,
		partial: true,
		consent: { required: false, country: "FR" },
	};
	/** The request's context, as `ploventRequest` gives it: the Worker's view and the visitor's snapshot. */
	const serverContext = () => {
		const asked = vi.fn(async () => snapshot);
		const viewed = vi.fn(async () => ({
			experiments: { "hero-test": { variant: "bold", value: "bold" } },
		}));
		return { asked, viewed, context: { plovent: { snapshot: asked, view: viewed } } };
	};

	it("on the server, is the page's view, never the visitor's snapshot, and nothing of who they are", async () => {
		const { asked, viewed, context } = serverContext();
		const { plovent } = await ploventContext({ serverContext: context });
		expect(plovent).toEqual({ experiments: { "hero-test": { variant: "bold", value: "bold" } } });
		const written = JSON.stringify(plovent);
		for (const theirs of ["visitor-1", "FR", "local-feed-1", "beta-banner", "experiment_split"]) {
			expect(written).not.toContain(theirs);
		}
		expect(viewed).toHaveBeenCalledOnce();
		// Not read: the page may be kept for the next visitor shown its variants.
		expect(asked).not.toHaveBeenCalled();
	});

	it("on the server, reads the visitor's snapshot for a flag that is no experiment's only where named", async () => {
		const { asked, context } = serverContext();
		const { plovent } = await ploventContext(
			{ serverContext: context },
			{ flags: ["beta-banner"] },
		);
		expect(asked).toHaveBeenCalledOnce();
		expect(plovent).toEqual({
			experiments: { "hero-test": { variant: "bold", value: "bold" } },
			flags: { "beta-banner": { value: true } },
		});
		expect(JSON.stringify(plovent)).not.toContain("visitor-1");
	});

	it("at a navigation, is the browser's flags as they are now, as a view of the experiments", async () => {
		const held = {
			"hero-test": record("hero-test", "control", "control"),
			"beta-banner": record("beta-banner", true),
		};
		page.plovent = Promise.resolve(clientHolding(held).client);
		const { plovent } = await ploventContext({});
		expect((plovent as PloventView).experiments).toEqual({
			"hero-test": { variant: "control", value: "control" },
		});
		expect((plovent as PloventView).own?.response?.flags["hero-test"]?.value).toBe("control");
		const named = await ploventContext({}, { flags: ["beta-banner"] });
		expect((named.plovent as PloventView).flags).toEqual({ "beta-banner": { value: true } });
	});

	it("at a navigation, goes on showing a visitor in no arm the control the server showed them, where the flag is still theirs", async () => {
		// The server's view: `pricing` and `checkout` at their control (the visitor in no arm of
		// either), `promo` at a variant that is no control.
		const served: PloventView = dehydrated({
			experiments: {
				"hero-test": { variant: "bold", value: "bold" },
				pricing: { variant: "control", value: "control", control: true },
				checkout: { variant: "control", value: "control", control: true },
				promo: { variant: "wide", value: "wide" },
			},
		});
		container = document.createElement("div");
		let mounted: Root | undefined;
		await act(async () => {
			mounted = hydrateRoot(
				asContainer(container),
				createElement(PloventProvider, { bootstrap: served }),
			);
		});
		// The browser's flags: `pricing` and `promo` give no variant (a rollout's miss), `checkout`
		// is gone (its experiment ended, its flag deleted).
		page.plovent = Promise.resolve(
			clientHolding({
				"hero-test": record("hero-test", "bold", "bold"),
				pricing: record("pricing", false, undefined, "out_of_rollout_bound"),
				promo: record("promo", false, undefined, "out_of_rollout_bound"),
			}).client,
		);
		const { plovent } = await ploventContext({});
		expect((plovent as PloventView).experiments).toEqual({
			"hero-test": { variant: "bold", value: "bold" },
			pricing: { variant: "control", value: "control", control: true },
		});
		await act(async () => mounted?.unmount());
	});

	it("at a navigation before the browser's flags have loaded, is what is shown", async () => {
		const shown = viewShowing({ "hero-test": "bold" });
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
