// @vitest-environment jsdom
/**
 * The props editor at the site's edge (§5.67): the frame's headers (the
 * app's origin alone may frame the page, the rest of the page's policy
 * kept), the session's cookie kept in the app's frame alone, and the
 * overlay, run in a page: it outlines `<plovent-slot>` elements in a closed
 * shadow root and changes nothing of the page, tells the app's origin alone
 * what is clicked, hears only the app's frame, and touches no cookie,
 * storage or network.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	EDIT_COOKIE,
	editCookie,
	editCookieOf,
	editorHeaders,
	editorOverlay,
	editorScript,
	editorScriptTag,
	framedBy,
	forgetEditCookie,
	type OverlayDocument,
	type OverlayWindow,
} from "./editor.ts";

/**
 * jsdom's DOM, which this package's own types (the Worker's) do not name:
 * read off the global loosely, as the overlay's own types are its few
 * members alone.
 */
// oxlint-disable-next-line typescript/no-explicit-any
type Loose = any;
const {
	document,
	window,
	Range,
	DOMRect,
	HTMLElement,
	Element,
}: {
	document: Loose;
	window: Loose;
	Range: Loose;
	DOMRect: Loose;
	HTMLElement: Loose;
	Element: Loose;
} = globalThis as Loose;
type ShadowRoot = Loose;
type ShadowRootInit = Loose;

const APP = "https://plovent.shop.example";

// jsdom lays nothing out: a range's box is none, as an empty element's is.
Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);

/** The overlay run with each shadow root it attaches seen, and how. */
function runSeeingRoots(w: OverlayWindow): { root: ShadowRoot; init: ShadowRootInit }[] {
	const real = HTMLElement.prototype.attachShadow;
	const seen: { root: ShadowRoot; init: ShadowRootInit }[] = [];
	HTMLElement.prototype.attachShadow = function (this: Loose, init: ShadowRootInit) {
		const root = real.call(this, init);
		seen.push({ root, init });
		return root;
	};
	try {
		editorOverlay(w, document as unknown as OverlayDocument, APP);
	} finally {
		HTMLElement.prototype.attachShadow = real;
	}
	return seen;
}
const NOW = Date.parse("2026-11-18T12:00:00Z");

describe("the editor's frame", () => {
	it("lets the app's origin alone frame the page, the page's own policy otherwise kept", () => {
		expect(framedBy("default-src 'self'; frame-ancestors 'none'; img-src *", APP)).toBe(
			`default-src 'self'; img-src *; frame-ancestors ${APP}`,
		);
		const page = new Response("<p>hi</p>", {
			headers: {
				"content-type": "text/html",
				"content-security-policy": "script-src 'nonce-abc'; frame-ancestors 'self'",
				"x-frame-options": "DENY",
				"content-security-policy-report-only": "frame-ancestors 'none'",
			},
		});
		const framed = editorHeaders(page, APP);
		expect(framed.headers.get("content-security-policy")).toBe(
			`script-src 'nonce-abc'; frame-ancestors ${APP}`,
		);
		expect(framed.headers.has("x-frame-options")).toBe(false);
		expect(framed.headers.get("content-security-policy-report-only")).toBe(
			"frame-ancestors 'none'",
		);
		// A page with no policy gets the one directive.
		const bare = editorHeaders(
			new Response("", { headers: { "x-frame-options": "sameorigin" } }),
			APP,
		);
		expect(bare.headers.get("content-security-policy")).toBe(`frame-ancestors ${APP}`);
		expect(bare.headers.has("x-frame-options")).toBe(false);
	});

	it("keeps the session in a partitioned cookie for the framing site alone, never past its lapse", () => {
		const cookie = editCookie("pe1.a.b", NOW + 90_000, NOW);
		expect(cookie).toContain(`${EDIT_COOKIE}=pe1.a.b`);
		for (const part of ["HttpOnly", "Secure", "SameSite=None", "Partitioned", "Max-Age=90"]) {
			expect(cookie).toContain(part);
		}
		expect(forgetEditCookie()).toContain("Max-Age=0");
		const request = new Request("https://shop.example/", {
			headers: { cookie: `a=1; ${EDIT_COOKIE}=pe1.x.y; plovent_preview=pv1.z` },
		});
		expect(editCookieOf(request)).toBe("pe1.x.y");
	});

	it("loads its script from the site's own origin, under the page's nonce", () => {
		expect(editorScriptTag("/_p", 'n"1')).toBe(
			'<script src="/_p/editor.js" async nonce="n&quot;1"></script>',
		);
		expect(editorScriptTag("/_p")).toBe('<script src="/_p/editor.js" async></script>');
	});
});

describe("the editor's script", () => {
	const source = editorScript(APP);

	it("reads no cookie or storage, asks the network for nothing, and writes no markup", () => {
		for (const banned of [
			"cookie",
			"localStorage",
			"sessionStorage",
			"indexedDB",
			"fetch(",
			"XMLHttpRequest",
			"sendBeacon",
			"innerHTML",
			"outerHTML",
			"insertAdjacentHTML",
			"eval(",
			'"*"',
		]) {
			expect(source, banned).not.toContain(banned);
		}
		expect(source).toContain(JSON.stringify(APP));
		// The origin is data, never code: a quote in it stays in its string.
		expect(editorScript('https://a.example"),alert(1)//')).toContain(
			JSON.stringify('https://a.example"),alert(1)//'),
		);
	});

	/** A page with two slots and some of the site's own, in a frame of the app's. */
	function framedPage() {
		for (const host of document.querySelectorAll("plovent-editor")) host.remove();
		document.body.innerHTML = `<header id="site">Shop</header>
			<plovent-slot data-slot="hero" data-spec="aaa" style="display:contents"><section><h1>Ship on Friday</h1></section></plovent-slot>
			<main><plovent-slot data-slot="pricing" data-spec="bbb"><p>$9</p></plovent-slot></main>`;
		const sent: { message: Record<string, unknown>; origin: string }[] = [];
		const parent = {
			postMessage: (message: Record<string, unknown>, origin: string) =>
				sent.push({ message, origin }),
		};
		const listeners = new Map<string, ((event: unknown) => void)[]>();
		const w = {
			parent,
			scrollY: 0,
			location: { pathname: "/pricing" },
			requestAnimationFrame: (callback: () => void) => callback(),
			matchMedia: () => ({ matches: true }),
			MutationObserver: window.MutationObserver,
			addEventListener: (type: string, listener: (event: unknown) => void) => {
				listeners.set(type, [...(listeners.get(type) ?? []), listener]);
			},
		} as unknown as OverlayWindow;
		const tell = (event: { source: unknown; origin: string; data: unknown }) => {
			for (const listener of listeners.get("message") ?? []) listener(event);
		};
		return { w, sent, parent, tell };
	}

	it("outlines the page's slots in a closed shadow root, changing nothing of the page", () => {
		const { w, sent } = framedPage();
		const before = document.body.innerHTML;
		const roots = runSeeingRoots(w);
		expect(roots.map((one) => one.init)).toEqual([{ mode: "closed" }]);
		// The site's own markup as it was; the overlay's host is beside the body, not in it.
		expect(document.body.innerHTML).toBe(before);
		const host = document.querySelector("plovent-editor");
		expect(host?.parentElement).toBe(document.documentElement);
		expect(host?.shadowRoot).toBeNull();
		expect(sent.every((one) => one.origin === APP)).toBe(true);
		expect(sent.find((one) => one.message.type === "slots")?.message).toMatchObject({
			source: "plovent-editor",
			path: "/pricing",
			slots: [
				{ slot: "hero", spec: "aaa" },
				{ slot: "pricing", spec: "bbb" },
			],
		});
		expect(sent.at(-1)?.message).toMatchObject({ type: "ready" });
	});

	it("says which slot is clicked, and hears only the app's frame", () => {
		const { w, sent, parent, tell } = framedPage();
		const root = runSeeingRoots(w)[0]?.root;
		const labels = [...(root?.querySelectorAll("button") ?? [])];
		expect(labels.map((one) => one.textContent)).toEqual(["hero", "pricing"]);
		labels[1]?.click();
		expect(sent.at(-1)).toEqual({
			message: { source: "plovent-editor", type: "select", slot: "pricing" },
			origin: APP,
		});
		expect(labels[1]?.getAttribute("aria-pressed")).toBe("true");
		// Another origin, or another window, is not heard.
		tell({
			source: parent,
			origin: "https://evil.example",
			data: { source: "plovent-editor", type: "highlight", slot: "hero" },
		});
		tell({
			source: {},
			origin: APP,
			data: { source: "plovent-editor", type: "highlight", slot: "hero" },
		});
		expect(labels[0]?.getAttribute("aria-pressed")).toBe("false");
		const scrolled = vi.fn();
		Element.prototype.scrollIntoView = scrolled;
		tell({
			source: parent,
			origin: APP,
			data: { source: "plovent-editor", type: "highlight", slot: "hero" },
		});
		expect(labels[0]?.getAttribute("aria-pressed")).toBe("true");
		expect(scrolled).toHaveBeenCalledWith({ block: "center", behavior: "auto" });
	});

	it("does nothing on a page that is not framed", () => {
		document.querySelector("plovent-editor")?.remove();
		document.body.innerHTML = `<plovent-slot data-slot="hero"><p>x</p></plovent-slot>`;
		const w = window as unknown as OverlayWindow;
		editorOverlay(w, document as unknown as OverlayDocument, APP);
		expect(document.querySelector("plovent-editor")).toBeNull();
	});

	it("runs as served once a site's bundler kept its functions' names, as wrangler does", async () => {
		// esbuild's own binary, apart from this page's realm, as a site's build runs it.
		const code = execFileSync(
			createRequire(resolve("packages/worker/package.json")).resolve("esbuild/bin/esbuild"),
			[
				[resolve("packages/worker/src/editor.ts"), resolve("src/editor.ts")].find((one) =>
					existsSync(one),
				) ?? "",
				"--bundle",
				"--format=esm",
				"--platform=neutral",
				"--target=es2022",
				"--keep-names",
				"--external:@plovent/*",
			],
			{ encoding: "utf8" },
		);
		expect(code).toContain("__name(");
		const module = (await import(
			`data:text/javascript;base64,${Buffer.from(code.replace(/^import .*$/gmu, "")).toString("base64")}`
		)) as { editorScript: (origin: string) => string };
		const { w, sent } = framedPage();
		// oxlint-disable-next-line typescript/no-implied-eval
		new Function("window", "document", module.editorScript(APP))(w, document);
		expect(sent.some((one) => one.message.type === "ready" && one.origin === APP)).toBe(true);
	});

	it("runs as served, standing alone", () => {
		const { w, sent } = framedPage();
		// The served source, run with nothing of this module's in scope, as a page runs a script.
		// oxlint-disable-next-line typescript/no-implied-eval
		new Function("window", "document", source)(w, document);
		expect(sent.some((one) => one.message.type === "ready" && one.origin === APP)).toBe(true);
	});
});
