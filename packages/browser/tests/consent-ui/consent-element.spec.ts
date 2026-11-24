// @vitest-environment jsdom
/*
 * `<plovent-consent>`: shown only when the visitor must be asked, Accept and
 * Reject of equal weight, not a modal, keyboard and screen-reader friendly,
 * themable, and calling the client's opt-in or opt-out.
 */

import type { ConsentStatus } from "../../src/consent.ts";
import {
	CONSENT_ELEMENT,
	CONSENT_STYLE,
	type ConsentClient,
	type ConsentElement,
	DEFAULT_TEXT,
	defineConsentElement,
	mountConsent,
	openConsent,
} from "../../src/consent-ui/index.ts";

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

/** A client as the banner sees it: its status, and the answers given. */
function fakeClient(initial: ConsentStatus = status()) {
	let current = initial;
	const listeners = new Set<(next: ConsentStatus) => void>();
	const answers: string[] = [];
	const set = (next: ConsentStatus) => {
		current = next;
		for (const listener of [...listeners]) listener(next);
	};
	const client: ConsentClient = {
		getConsent: () => current,
		onConsent: (listener) => {
			listeners.add(listener);
			return { dispose: () => void listeners.delete(listener) };
		},
		optIn: (options) => {
			const advertising = options?.advertising;
			answers.push(advertising === undefined ? "yes" : `yes, advertising ${advertising}`);
			set(
				status({
					choice: "granted",
					mode: "full",
					ask: false,
					advertisingPartners: current.advertisingPartners,
					advertising:
						advertising === undefined ? current.advertising : advertising ? "granted" : "denied",
				}),
			);
		},
		optOut: () => {
			answers.push("no");
			set(status({ choice: "denied", mode: "cookieless", ask: false }));
		},
	};
	return { client, answers, set, listeners };
}

const shadow = (element: Element) => element.shadowRoot as ShadowRoot;
/** The styles the banner's shadow root carries: its adopted sheet's, or its `<style>`'s. */
const styleOf = (element: Element): string => {
	const root = shadow(element);
	const adopted = [...(root.adoptedStyleSheets ?? [])];
	return adopted.length > 0 ? CONSENT_STYLE : (root.querySelector("style")?.textContent ?? "");
};
const banner = (element: Element) => shadow(element).querySelector(".banner") as HTMLElement;
const part = (element: Element, name: string) =>
	shadow(element).querySelector(`[part~="${name}"]`) as HTMLElement;

describe("<plovent-consent>", () => {
	afterEach(() => {
		document.body.replaceChildren();
		vi.restoreAllMocks();
	});

	it("is defined once, and only where there is a page to define it in", () => {
		const first = defineConsentElement();
		expect(first).toBeDefined();
		expect(defineConsentElement()).toBe(first);
		expect(customElements.get(CONSENT_ELEMENT)).toBe(first);
	});

	it("asks only a visitor who must be asked", () => {
		const { client, set } = fakeClient(status({ ask: false, required: false, mode: "full" }));
		const element = mountConsent(client) as ConsentElement;
		expect(element.isConnected).toBe(true);
		expect(banner(element).hidden).toBe(true);
		set(status());
		expect(banner(element).hidden).toBe(false);
		expect(part(element, "message").textContent).toBe(DEFAULT_TEXT.message);
	});

	it("gives Accept and Reject the same weight: the same element, size and style, side by side", () => {
		const { client } = fakeClient();
		const element = mountConsent(client) as ConsentElement;
		const accept = part(element, "accept");
		const reject = part(element, "reject");
		expect(accept.tagName).toBe("BUTTON");
		expect(reject.tagName).toBe("BUTTON");
		expect(accept.className).toBe(reject.className);
		expect(accept.getAttribute("part")).toBe("button accept");
		expect(reject.getAttribute("part")).toBe("button reject");
		expect(accept.parentElement).toBe(reject.parentElement);
		const style = styleOf(element);
		// One rule for both, and a grid of two equal columns.
		expect(style).toContain("grid-template-columns:1fr 1fr");
		expect(style).not.toMatch(/\.accept|\.reject|part\(accept\)/);
	});

	it("calls the client's opt-in or opt-out, says so, and closes", () => {
		const { client, answers } = fakeClient();
		const element = mountConsent(client) as ConsentElement;
		const heard: string[] = [];
		element.addEventListener("consent", (event) =>
			heard.push((event as CustomEvent<{ choice: string }>).detail.choice),
		);
		part(element, "accept").click();
		expect(answers).toEqual(["yes"]);
		expect(heard).toEqual(["granted"]);
		expect(banner(element).hidden).toBe(true);
	});

	describe("advertising, asked apart where the site has advertising partners", () => {
		const PARTNERS = ["Google Ads", "Meta"];
		const tick = (element: Element) =>
			part(element, "advertising").querySelector("input") as HTMLInputElement;

		it("asks nothing of it where the site has none", () => {
			const { client, answers } = fakeClient();
			const element = mountConsent(client) as ConsentElement;
			expect(part(element, "advertising").hidden).toBe(true);
			part(element, "accept").click();
			expect(answers).toEqual(["yes"]);
		});

		it("names the partners in a checkbox of its own, its words its label, unticked, before the answers", () => {
			const { client } = fakeClient(status({ advertisingPartners: PARTNERS }));
			const element = mountConsent(client) as ConsentElement;
			const ads = part(element, "advertising");
			expect(ads.hidden).toBe(false);
			expect(ads.tagName).toBe("LABEL");
			expect(ads.textContent).toBe(
				"Also share my visits with our advertising partners (Google Ads, Meta) to measure our ads.",
			);
			expect(tick(element).type).toBe("checkbox");
			expect(tick(element).checked).toBe(false);
			// In the tab order after the question and before Reject and Accept.
			expect(
				tick(element).compareDocumentPosition(part(element, "reject")) &
					Node.DOCUMENT_POSITION_FOLLOWING,
			).toBeTruthy();
		});

		it("answers it with Accept as ticked, and Reject as a no to both", () => {
			const ticked = fakeClient(status({ advertisingPartners: PARTNERS }));
			const element = mountConsent(ticked.client) as ConsentElement;
			const heard: unknown[] = [];
			element.addEventListener("consent", (event) => heard.push((event as CustomEvent).detail));
			tick(element).click();
			part(element, "accept").click();
			expect(ticked.answers).toEqual(["yes, advertising true"]);
			expect(heard).toEqual([{ choice: "granted", advertising: "granted" }]);
			document.body.replaceChildren();

			const unticked = fakeClient(status({ advertisingPartners: PARTNERS }));
			part(mountConsent(unticked.client) as ConsentElement, "accept").click();
			expect(unticked.answers).toEqual(["yes, advertising false"]);
			document.body.replaceChildren();

			const rejected = fakeClient(status({ advertisingPartners: PARTNERS }));
			const again = mountConsent(rejected.client) as ConsentElement;
			tick(again).click();
			part(again, "reject").click();
			expect(rejected.answers).toEqual(["no"]);
		});

		it("asks it ticked where advertising is an opt-out (Switzerland), Accept a yes unless the visitor unticks it", () => {
			const kept = fakeClient(status({ advertisingPartners: PARTNERS, advertisingOptOut: true }));
			const element = mountConsent(kept.client) as ConsentElement;
			expect(tick(element).checked).toBe(true);
			part(element, "accept").click();
			expect(kept.answers).toEqual(["yes, advertising true"]);
			document.body.replaceChildren();

			const refused = fakeClient(
				status({ advertisingPartners: PARTNERS, advertisingOptOut: true }),
			);
			const again = mountConsent(refused.client) as ConsentElement;
			tick(again).click();
			part(again, "accept").click();
			expect(refused.answers).toEqual(["yes, advertising false"]);
			document.body.replaceChildren();

			// An answer given stays as given: a no is unticked, even there.
			const answered = fakeClient(
				status({
					choice: "granted",
					mode: "full",
					advertising: "denied",
					advertisingPartners: PARTNERS,
					advertisingOptOut: true,
				}),
			);
			expect(
				tick(openConsent(answered.client, { position: "inline" }) as ConsentElement).checked,
			).toBe(false);
		});

		it("shows the answer given when opened again, to change", () => {
			const { client, answers } = fakeClient(
				status({
					choice: "granted",
					mode: "full",
					ask: false,
					advertising: "granted",
					advertisingPartners: PARTNERS,
				}),
			);
			const element = openConsent(client, { position: "inline" }) as ConsentElement;
			expect(part(element, "advertising").hidden).toBe(false);
			expect(tick(element).checked).toBe(true);
			tick(element).click();
			part(element, "accept").click();
			expect(answers).toEqual(["yes, advertising false"]);
		});

		it("keeps the visitor's tick while the banner stays, and asks as the partners become known", () => {
			const { client, set } = fakeClient();
			const element = mountConsent(client) as ConsentElement;
			expect(part(element, "advertising").hidden).toBe(true);
			set(status({ advertisingPartners: PARTNERS }));
			expect(part(element, "advertising").hidden).toBe(false);
			tick(element).click();
			set(status({ advertisingPartners: PARTNERS, country: "FR" }));
			expect(tick(element).checked).toBe(true);
		});

		it("asks nothing of it of a visitor whose browser said no", () => {
			const { client } = fakeClient(
				status({
					choice: "denied",
					signal: "gpc",
					ask: false,
					advertising: "denied",
					advertisingPartners: PARTNERS,
				}),
			);
			const element = openConsent(client) as ConsentElement;
			expect(part(element, "advertising").hidden).toBe(true);
		});

		it("takes its words from options or its attribute", () => {
			const { client } = fakeClient(status({ advertisingPartners: PARTNERS }));
			const element = mountConsent(client, {
				text: { advertising: "Mit Werbepartnern teilen: {partners}" },
			}) as ConsentElement;
			expect(part(element, "advertising").textContent).toBe(
				"Mit Werbepartnern teilen: Google Ads, Meta",
			);
		});
	});

	it("is not a modal: a labelled region, taking no focus when it appears, announced politely", () => {
		vi.useFakeTimers();
		try {
			const page = document.createElement("button");
			document.body.append(page);
			page.focus();
			const { client } = fakeClient();
			const element = mountConsent(client) as ConsentElement;
			const region = banner(element);
			expect(region.getAttribute("role")).toBe("region");
			expect(region.getAttribute("aria-label")).toBe(DEFAULT_TEXT.label);
			expect(region.getAttribute("aria-modal")).toBeNull();
			expect(document.activeElement).toBe(page);
			// Said a moment after the live region is in the page, never as it enters it,
			// when screen readers do not hear it.
			const said = shadow(element).querySelector("[aria-live=polite]");
			expect(said?.textContent).toBe("");
			vi.advanceTimersByTime(100);
			expect(said?.textContent).toBe(`${DEFAULT_TEXT.label}: ${DEFAULT_TEXT.message}`);
			// A visitor who must be asked answers: there is no close.
			expect(part(element, "close").hidden).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("says itself once as it appears, and nothing more as it changes", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const { client, set } = fakeClient();
			const element = mountConsent(client) as ConsentElement;
			const said = shadow(element).querySelector("[aria-live=polite]") as HTMLElement;
			const heard: string[] = [];
			const watch = new MutationObserver(() => heard.push(said.textContent ?? ""));
			watch.observe(said, { childList: true, characterData: true, subtree: true });
			vi.advanceTimersByTime(100);
			await Promise.resolve();
			// A change while it shows, its words among them, says nothing new.
			set(status({ country: "FR" }));
			element.setAttribute("accept-label", "OK");
			vi.advanceTimersByTime(1000);
			await Promise.resolve();
			watch.disconnect();
			expect(heard).toEqual([`${DEFAULT_TEXT.label}: ${DEFAULT_TEXT.message}`]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("says nothing where it is answered before it would, or the visitor opened it", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const quick = mountConsent(fakeClient().client) as ConsentElement;
			part(quick, "reject").click();
			vi.advanceTimersByTime(1000);
			expect(shadow(quick).querySelector("[aria-live=polite]")?.textContent).toBe("");
			// Opened, it takes focus, which says it: the live region stays quiet.
			document.body.replaceChildren();
			const granted = fakeClient(status({ choice: "granted", mode: "full", ask: false }));
			const opened = openConsent(granted.client) as ConsentElement;
			vi.advanceTimersByTime(1000);
			expect(banner(opened).hidden).toBe(false);
			expect(shadow(opened).querySelector("[aria-live=polite]")?.textContent).toBe("");
		} finally {
			vi.useRealTimers();
		}
	});

	it("comes first in the page's tab order, wherever it sits on screen", () => {
		document.body.innerHTML = "<header><a href='#main'>Skip</a></header><main id='main'></main>";
		const element = mountConsent(fakeClient().client) as ConsentElement;
		expect(document.body.firstElementChild).toBe(element);
	});

	it("gives focus back where it came from once answered", () => {
		const before = document.createElement("a");
		before.href = "#article";
		document.body.append(before);
		const element = mountConsent(fakeClient().client) as ConsentElement;
		before.focus();
		const reject = part(element, "reject");
		reject.focus();
		reject.dispatchEvent(new FocusEvent("focusin", { bubbles: true, relatedTarget: before }));
		reject.click();
		expect(banner(element).hidden).toBe(true);
		expect(document.activeElement).toBe(before);
	});

	it("makes room at the page's end for a focused control still behind it, and gives it back", () => {
		const page = document.documentElement;
		const frames = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((frame) => {
			frame(0);
			return 0;
		});
		try {
			const footer = document.createElement("button");
			footer.textContent = "Privacy choices";
			document.body.append(footer);
			const element = mountConsent(fakeClient().client) as ConsentElement;
			// The banner's corner, and the footer's last control under it, at the page's end.
			vi.spyOn(banner(element), "getBoundingClientRect").mockReturnValue(
				DOMRect.fromRect({ x: 16, y: 500, width: 416, height: 200 }),
			);
			vi.spyOn(footer, "getBoundingClientRect").mockReturnValue(
				DOMRect.fromRect({ x: 16, y: 640, width: 140, height: 24 }),
			);
			const scrolled = vi.fn();
			footer.scrollIntoView = scrolled;
			footer.focus();
			expect(page.style.getPropertyValue("padding-bottom")).not.toBe("");
			expect(scrolled).toHaveBeenCalledWith({ block: "nearest" });
			part(element, "reject").click();
			expect(page.style.getPropertyValue("padding-bottom")).toBe("");
			expect(page.style.getPropertyValue("scroll-padding-bottom")).toBe("");
		} finally {
			frames.mockRestore();
		}
	});

	it("keeps the control the keyboard focuses clear of it while it covers the page, and lets go after", () => {
		const page = document.documentElement;
		page.style.setProperty("scroll-padding-bottom", "4px");
		try {
			const element = mountConsent(fakeClient().client) as ConsentElement;
			// jsdom lays nothing out: the banner is 0 high, 16 px off the bottom, and 8 px of room.
			expect(page.style.getPropertyValue("scroll-padding-bottom")).toBe("24px");
			part(element, "accept").click();
			expect(page.style.getPropertyValue("scroll-padding-bottom")).toBe("4px");
			// Placed inline, it covers nothing.
			document.body.replaceChildren();
			mountConsent(fakeClient().client, { position: "inline" });
			expect(page.style.getPropertyValue("scroll-padding-bottom")).toBe("4px");
		} finally {
			page.style.removeProperty("scroll-padding-bottom");
		}
	});

	it("opens on request, takes focus, closes on Escape and gives focus back", () => {
		const { client } = fakeClient(status({ choice: "granted", mode: "full", ask: false }));
		const opener = document.createElement("button");
		document.body.append(opener);
		opener.focus();
		const element = openConsent(client) as ConsentElement;
		expect(banner(element).hidden).toBe(false);
		expect(shadow(element).activeElement).toBe(part(element, "reject"));
		expect(part(element, "note").textContent).toContain(DEFAULT_TEXT.granted);
		expect(part(element, "close").hidden).toBe(false);
		banner(element).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(banner(element).hidden).toBe(true);
		expect(document.activeElement).toBe(opener);
	});

	it("says the one cookie kept before an answer where an experiment keeps the visit", () => {
		const kept = openConsent(
			fakeClient(status({ ask: true, required: true, mode: "cookieless", visit: true })).client,
		) as ConsentElement;
		expect(part(kept, "message").textContent).toBe(DEFAULT_TEXT.visitMessage);
	});

	it("tells a visitor whose browser said no why it does not ask, and offers no choice", () => {
		const { client } = fakeClient(
			status({ choice: "denied", signal: "gpc", ask: false, mode: "cookieless" }),
		);
		const element = openConsent(client) as ConsentElement;
		expect(part(element, "message").textContent).toBe(DEFAULT_TEXT.signal);
		expect(part(element, "actions").hidden).toBe(true);
		expect(shadow(element).activeElement).toBe(part(element, "close"));
	});

	it("links the site's privacy page, never a script", () => {
		const { client } = fakeClient();
		const element = mountConsent(client, { privacyUrl: "/privacy" }) as ConsentElement;
		const link = part(element, "link") as HTMLAnchorElement;
		expect(link.getAttribute("href")).toBe("/privacy");
		expect(link.textContent).toBe(DEFAULT_TEXT.privacy);
		element.setAttribute("privacy-url", "javascript:alert(1)");
		expect(part(element, "note").hidden).toBe(true);
	});

	it("takes its words from options or attributes, as text, never markup", () => {
		const { client } = fakeClient();
		const element = mountConsent(client, {
			text: { accept: "Akzeptieren", reject: "Ablehnen" },
		}) as ConsentElement;
		element.setAttribute("message", "<img src=x onerror=alert(1)> Kekse?");
		expect(part(element, "accept").textContent).toBe("Akzeptieren");
		expect(part(element, "reject").textContent).toBe("Ablehnen");
		expect(part(element, "message").textContent).toBe("<img src=x onerror=alert(1)> Kekse?");
		expect(shadow(element).querySelector("img")).toBeNull();
	});

	it("carries its styles as a constructed sheet where it can, which a page's CSP does not block", () => {
		const { client } = fakeClient();
		const element = mountConsent(client) as ConsentElement;
		const root = shadow(element);
		if ("adoptedStyleSheets" in root && typeof CSSStyleSheet === "function") {
			expect(root.adoptedStyleSheets).toHaveLength(1);
			expect(root.querySelector("style")).toBeNull();
		} else {
			expect(root.querySelector("style")?.textContent).toBe(CONSENT_STYLE);
		}
	});

	it("follows the site's theme and its motion preference", () => {
		const { client } = fakeClient();
		const element = mountConsent(client) as ConsentElement;
		const style = styleOf(element);
		expect(style).toContain("var(--plovent-consent-background,Canvas)");
		expect(style).toContain("var(--plovent-consent-color,CanvasText)");
		expect(style).toContain("@media (prefers-reduced-motion:reduce)");
		// The focus ring in the text's colour, never Highlight, pale against a light banner;
		// and text that reads on a background a site sets alone, where the browser can choose it.
		expect(style).toContain("--_focus:var(--plovent-consent-focus,var(--_fg))");
		expect(style).not.toContain("Highlight");
		expect(style).toContain("--_fg:var(--plovent-consent-color,contrast-color(var(--_bg)))");
		expect(style).toContain(
			"--_button-fg:var(--plovent-consent-button-color,contrast-color(var(--_button)))",
		);
	});

	it("uses a banner the page placed, finding the page's client itself", async () => {
		const { client, listeners } = fakeClient();
		(globalThis as { __plovent?: unknown }).__plovent = Promise.resolve(client);
		try {
			defineConsentElement();
			document.body.innerHTML = '<plovent-consent position="bottom-right"></plovent-consent>';
			const placed = document.querySelector(CONSENT_ELEMENT) as ConsentElement;
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(placed.client).toBe(client);
			expect(banner(placed).hidden).toBe(false);
			expect(mountConsent(client)).toBe(placed);
			expect(document.querySelectorAll(CONSENT_ELEMENT)).toHaveLength(1);
			placed.remove();
			expect(listeners.size).toBe(0);
		} finally {
			delete (globalThis as { __plovent?: unknown }).__plovent;
		}
	});
});
