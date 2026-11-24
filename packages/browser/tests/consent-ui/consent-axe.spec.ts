// @vitest-environment jsdom
/*
 * `<plovent-consent>` through axe-core, its shadow root included: asked,
 * opened after an answer, and opened for a visitor whose browser said no. jsdom
 * lays nothing out, so contrast and target size are left to the real-browser
 * check (conformance/adapters/chrome/plovent-consent.js), which runs axe-core
 * in Chrome, Firefox and WebKit; what is checked here is the banner's roles,
 * names and structure, on every `pnpm test`.
 */

import axe from "axe-core";
import type { ConsentStatus } from "../../src/consent.ts";
import { type ConsentClient, mountConsent, openConsent } from "../../src/consent-ui/index.ts";

const status = (overrides: Partial<ConsentStatus> = {}): ConsentStatus => ({
	choice: "pending",
	signal: undefined,
	required: true,
	country: "DE",
	mode: "cookieless",
	ask: true,
	advertising: "pending",
	advertisingPartners: [],
	advertisingOptOut: false,
	visit: false,
	...overrides,
});

const client = (initial: ConsentStatus): ConsentClient => ({
	getConsent: () => initial,
	onConsent: () => ({ dispose() {} }),
	optIn: () => {},
	optOut: () => {},
});

/** A site's page, landmarks and all, so that what axe-core finds is the banner's. */
const sitePage = () => {
	document.documentElement.lang = "en";
	document.title = "A site";
	document.body.innerHTML = `
		<header><nav aria-label="Site"><a href="#home">Home</a></nav></header>
		<main><h1>A site that asks first</h1><p><a href="#article">An article</a></p></main>
		<footer><button type="button" data-plovent-consent-open>Privacy choices</button></footer>`;
};

// The rules that compare colours are off here: jsdom draws nothing, so axe-core could only say it cannot tell.
const violations = async () =>
	(
		await axe.run(document, {
			resultTypes: ["violations"],
			rules: { "color-contrast": { enabled: false }, "link-in-text-block": { enabled: false } },
		})
	).violations.map(
		(violation) =>
			`${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`,
	);

describe("<plovent-consent> through axe-core", () => {
	beforeEach(() => {
		// axe-core draws text on a canvas to tell icon fonts apart; jsdom has none to give it.
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
	});

	afterEach(() => {
		document.body.replaceChildren();
		vi.restoreAllMocks();
	});

	it("has no violation as it asks", async () => {
		sitePage();
		mountConsent(client(status()), { privacyUrl: "/privacy" });
		expect(await violations()).toEqual([]);
	});

	it("has no violation as it asks about advertising too", async () => {
		sitePage();
		mountConsent(client(status({ advertisingPartners: ["Google Ads", "Meta"] })), {
			privacyUrl: "/privacy",
		});
		expect(await violations()).toEqual([]);
	});

	it("has no violation opened after an answer", async () => {
		sitePage();
		openConsent(client(status({ choice: "granted", mode: "full", ask: false })), {
			privacyUrl: "/privacy",
		});
		expect(await violations()).toEqual([]);
	});

	it("has no violation opened for a visitor whose browser said no", async () => {
		sitePage();
		openConsent(client(status({ choice: "denied", signal: "gpc", ask: false })));
		expect(await violations()).toEqual([]);
	});
});
