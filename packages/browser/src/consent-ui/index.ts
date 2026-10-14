/*
 * `<plovent-consent>`: the consent banner. Small, and loaded only where a
 * page needs it: when the client says a visitor must be asked
 * (`getConsent().ask`), or when the visitor opens their privacy choices.
 *
 * - It asks one plain question, with Accept and Reject given the same weight:
 *   the same size, the same style, side by side. A short line links the
 *   site's privacy page.
 * - It is not a modal. It covers a corner of the page and blocks nothing; it
 *   takes no focus when it appears by itself, and is a labelled region that
 *   screen readers announce politely. Opened by the visitor, it takes focus,
 *   closes with Escape, and gives focus back.
 * - It follows the site's theme: system colours (`Canvas`, `CanvasText`) by
 *   default, which follow the page's `color-scheme`, and CSS variables
 *   (`--plovent-consent-*`) and parts (`::part(banner)`, …) to style it.
 *   Its motion is a short fade, none under `prefers-reduced-motion`.
 * - A browser that says no for the visitor (Global Privacy Control, or Do
 *   Not Track where respected) is not asked: opened, it says why.
 *
 * Accept calls the client's `optIn()`, Reject its `optOut()`. The element
 * finds the client it is given (`element.client`, or `mountConsent`), else
 * the page's from `@plovent/vite` or `@plovent/astro` (`window.__plovent`).
 */

import {
	CONSENT_OPEN_ATTRIBUTE,
	type ConsentOptions,
	type ConsentPosition,
	type ConsentText,
	DEFAULT_TEXT,
} from "../consent-options.ts";
import type { ConsentStatus } from "../consent.ts";

export { CONSENT_OPEN_ATTRIBUTE, DEFAULT_TEXT };
export type { ConsentOptions, ConsentPosition, ConsentText };

/** What the banner needs of the client: `@plovent/browser`'s, or anything that does the same. */
export interface ConsentClient {
	getConsent(): ConsentStatus;
	onConsent(listener: (status: ConsentStatus) => void): { dispose(): void };
	optIn(): void;
	optOut(): void;
}

/** The element's tag. */
export const CONSENT_ELEMENT = "plovent-consent";

const TEXT_ATTRIBUTES: Record<keyof ConsentText, string> = {
	message: "message",
	accept: "accept-label",
	reject: "reject-label",
	privacy: "privacy-label",
	close: "close-label",
	granted: "granted-message",
	denied: "denied-message",
	signal: "signal-message",
	label: "label",
};

const STYLE = `
:host{--_bg:var(--plovent-consent-background,Canvas);--_fg:var(--plovent-consent-color,CanvasText);--_border:var(--plovent-consent-border,color-mix(in srgb,var(--_fg) 16%,transparent));--_button:var(--plovent-consent-button-background,color-mix(in srgb,var(--_fg) 7%,var(--_bg)));--_button-hover:var(--plovent-consent-button-hover,color-mix(in srgb,var(--_fg) 13%,var(--_bg)));--_button-fg:var(--plovent-consent-button-color,var(--_fg));--_focus:var(--plovent-consent-focus,Highlight);--_radius:var(--plovent-consent-radius,14px);font:var(--plovent-consent-font,inherit);display:block}
[hidden]{display:none!important}
.said{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.banner{box-sizing:border-box;position:fixed;z-index:var(--plovent-consent-z-index,2147483000);bottom:16px;left:16px;width:min(var(--plovent-consent-width,26rem),calc(100vw - 32px));padding:16px;background:var(--_bg);color:var(--_fg);border:1px solid var(--_border);border-radius:var(--_radius);box-shadow:var(--plovent-consent-shadow,0 12px 32px -12px rgb(0 0 0 / .35));font-size:.9375rem;line-height:1.45;animation:enter 160ms cubic-bezier(.2,.8,.2,1)}
:host([position=bottom-right]) .banner{left:auto;right:16px}
:host([position=bottom]) .banner{left:16px;right:16px;width:auto;max-width:none}
:host([position=inline]) .banner{position:static;width:auto;box-shadow:none;animation:none}
@media (max-width:30rem){.banner{left:8px;right:8px;bottom:8px;width:auto}}
@keyframes enter{from{opacity:0;transform:translateY(8px)}}
p{margin:0 32px 0 0}
p+p{margin-top:8px}
a{color:inherit;text-underline-offset:2px}
.actions{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:14px}
button{font:inherit;font-weight:600;min-height:44px;padding:0 16px;color:var(--_button-fg);background:var(--_button);border:1px solid var(--_border);border-radius:calc(var(--_radius) - 4px);cursor:pointer;transition:background-color 160ms ease-out,transform 160ms ease-out}
button:active{transform:scale(.97)}
button:focus-visible,a:focus-visible{outline:2px solid var(--_focus);outline-offset:2px}
@media (hover:hover) and (pointer:fine){button:hover{background:var(--_button-hover)}}
.close{position:absolute;top:8px;right:8px;min-height:32px;width:32px;padding:0;background:transparent;border-color:transparent;font-size:1.25rem;line-height:1}
@media (prefers-reduced-motion:reduce){.banner{animation:none}button{transition:none}button:active{transform:none}}
`;

const isClient = (value: unknown): value is ConsentClient =>
	typeof value === "object" &&
	value !== null &&
	typeof (value as ConsentClient).getConsent === "function" &&
	typeof (value as ConsentClient).onConsent === "function";

/** A privacy page's URL, where it is one a link may go to: http(s), or relative to the page. */
const safeUrl = (value: string | null): string | undefined => {
	if (!value) return undefined;
	try {
		const url = new URL(value, globalThis.location?.href ?? "https://example.invalid/");
		return url.protocol === "https:" || url.protocol === "http:" ? value : undefined;
	} catch {
		return undefined;
	}
};

let defined: CustomElementConstructor | undefined;
let sheet: CSSStyleSheet | null | undefined;

/**
 * The banner's styles as a constructed stylesheet, shared by every banner:
 * a page's Content-Security-Policy governs `<style>` elements, not these, so
 * a site with a strict `style-src` shows the banner styled. Null where the
 * browser cannot construct one; a `<style>` then.
 */
const consentSheet = (): CSSStyleSheet | null => {
	if (sheet !== undefined) return sheet;
	try {
		sheet = new CSSStyleSheet();
		sheet.replaceSync(STYLE);
	} catch {
		sheet = null;
	}
	return sheet;
};

/** The banner's styles, as its shadow root carries them. */
export const CONSENT_STYLE = STYLE;

/**
 * Defines `<plovent-consent>` in this page, once; undefined where there is no
 * page (a server rendering it), so importing this module anywhere is safe.
 */
export function defineConsentElement(): CustomElementConstructor | undefined {
	if (defined) return defined;
	const registry = (globalThis as { customElements?: CustomElementRegistry }).customElements;
	if (!registry || typeof HTMLElement === "undefined") return undefined;
	const existing = registry.get(CONSENT_ELEMENT);
	if (existing) return (defined = existing);

	class PloventConsentElement extends HTMLElement {
		static observedAttributes = [...Object.values(TEXT_ATTRIBUTES), "privacy-url", "position"];

		#client: ConsentClient | undefined;
		#subscription: { dispose(): void } | undefined;
		#status: ConsentStatus | undefined;
		#opened = false;
		#opener: Element | null = null;
		#text: Partial<ConsentText> = {};
		#parts: Record<string, HTMLElement> = {};
		#onKey = (event: KeyboardEvent): void => {
			if (event.key === "Escape" && this.#opened) {
				event.stopPropagation();
				this.close();
			}
		};

		constructor() {
			super();
			const root = this.attachShadow({ mode: "open" });
			const shared = consentSheet();
			let style: HTMLStyleElement | undefined;
			if (shared && "adoptedStyleSheets" in root) {
				root.adoptedStyleSheets = [shared];
			} else {
				style = document.createElement("style");
				style.textContent = STYLE;
			}
			const banner = document.createElement("div");
			banner.className = "banner";
			banner.setAttribute("part", "banner");
			banner.setAttribute("role", "region");
			banner.hidden = true;
			// Said once as the banner appears by itself, which a screen reader would not otherwise notice.
			const said = document.createElement("div");
			said.className = "said";
			said.setAttribute("aria-live", "polite");
			const message = document.createElement("p");
			message.setAttribute("part", "message");
			message.id = "message";
			const note = document.createElement("p");
			note.setAttribute("part", "note");
			const link = document.createElement("a");
			link.setAttribute("part", "link");
			const actions = document.createElement("div");
			actions.className = "actions";
			actions.setAttribute("part", "actions");
			const reject = this.#button("reject", () => this.#choose(false));
			const accept = this.#button("accept", () => this.#choose(true));
			const close = this.#button("close", () => this.close());
			close.className = "close";
			close.textContent = "×";
			actions.append(reject, accept);
			banner.append(close, message, note, actions);
			banner.setAttribute("aria-describedby", "message");
			banner.addEventListener("keydown", this.#onKey);
			if (style) root.append(style);
			root.append(said, banner);
			this.#parts = { banner, message, note, link, actions, reject, accept, close, said };
		}

		#button(name: string, onClick: () => void): HTMLButtonElement {
			const button = document.createElement("button");
			button.type = "button";
			button.setAttribute("part", name === "close" ? "close" : `button ${name}`);
			button.addEventListener("click", onClick);
			return button;
		}

		/** The client the banner answers for. */
		get client(): ConsentClient | undefined {
			return this.#client;
		}

		set client(value: ConsentClient | undefined) {
			if (value === this.#client) return;
			this.#subscription?.dispose();
			this.#subscription = undefined;
			this.#client = isClient(value) ? value : undefined;
			if (this.#client && this.isConnected) this.#subscribe();
			this.#render();
		}

		/** Words for this banner, over the defaults and its attributes. */
		set text(value: Partial<ConsentText> | undefined) {
			this.#text = { ...value };
			this.#render();
		}

		/** The visitor's choice as the client sees it. */
		get status(): ConsentStatus | undefined {
			return this.#status;
		}

		connectedCallback(): void {
			if (this.#client) {
				this.#subscribe();
			} else {
				// The page's own client, which @plovent/vite and @plovent/astro start.
				const page = (globalThis as { __plovent?: unknown }).__plovent;
				void Promise.resolve(page).then((found) => {
					if (!this.#client && isClient(found)) this.client = found;
				});
			}
			this.#render();
		}

		disconnectedCallback(): void {
			this.#subscription?.dispose();
			this.#subscription = undefined;
		}

		attributeChangedCallback(): void {
			this.#render();
		}

		/** Shows the visitor their choices, whatever they chose before, and takes focus. */
		open(): void {
			this.#opener = document.activeElement;
			this.#opened = true;
			this.#render();
			const first = this.#status?.signal
				? this.#parts.close
				: (this.#parts.reject as HTMLButtonElement);
			first?.focus();
		}

		/** Closes what `open()` showed, giving focus back. A visitor who must be asked is still asked. */
		close(): void {
			const wasOpened = this.#opened;
			this.#opened = false;
			this.#render();
			if (wasOpened && this.#opener instanceof HTMLElement) this.#opener.focus();
			this.#opener = null;
		}

		#subscribe(): void {
			const client = this.#client;
			if (!client || this.#subscription) return;
			try {
				this.#status = client.getConsent();
				this.#subscription = client.onConsent((status) => {
					this.#status = status;
					this.#render();
				});
			} catch {
				this.#status = undefined;
			}
		}

		#choose(yes: boolean): void {
			const client = this.#client;
			if (!client) return;
			try {
				if (yes) client.optIn();
				else client.optOut();
			} catch {
				// The client's own failure: the banner closes either way.
			}
			this.#status = client.getConsent();
			const choice = yes ? "granted" : "denied";
			this.dispatchEvent(
				new CustomEvent("consent", { detail: { choice }, bubbles: true, composed: true }),
			);
			this.close();
		}

		#words(): ConsentText {
			const words = { ...DEFAULT_TEXT };
			for (const [key, attribute] of Object.entries(TEXT_ATTRIBUTES) as Array<
				[keyof ConsentText, string]
			>) {
				const value = this.#text[key] ?? this.getAttribute(attribute);
				if (typeof value === "string" && value.trim()) words[key] = value;
			}
			return words;
		}

		#render(): void {
			const parts = this.#parts;
			const banner = parts.banner as HTMLElement;
			const status = this.#status;
			const visible = !!status && (status.ask || this.#opened);
			const appearing = visible && banner.hidden;
			banner.hidden = !visible;
			if (!visible || !status) {
				(parts.said as HTMLElement).textContent = "";
				return;
			}
			const words = this.#words();
			banner.setAttribute("aria-label", words.label);
			const signal = status.choice === "denied" && status.signal !== undefined;
			(parts.message as HTMLElement).textContent = signal ? words.signal : words.message;
			const note = parts.note as HTMLElement;
			const link = parts.link as HTMLAnchorElement;
			const href = safeUrl(this.getAttribute("privacy-url"));
			const said =
				!signal && this.#opened && status.choice !== "pending"
					? status.choice === "granted"
						? words.granted
						: words.denied
					: "";
			note.replaceChildren();
			if (said) note.append(`${said} `);
			if (href) {
				link.href = href;
				link.textContent = words.privacy;
				note.append(link);
			}
			note.hidden = !said && !href;
			(parts.actions as HTMLElement).hidden = signal;
			(parts.accept as HTMLElement).textContent = words.accept;
			(parts.reject as HTMLElement).textContent = words.reject;
			const close = parts.close as HTMLElement;
			// A visitor who must be asked answers; one who opened their choices may just close them.
			close.hidden = status.ask && !signal;
			close.setAttribute("aria-label", words.close);
			if (appearing && !this.#opened) {
				(parts.said as HTMLElement).textContent =
					`${words.label}: ${parts.message?.textContent ?? ""}`;
			}
		}
	}

	registry.define(CONSENT_ELEMENT, PloventConsentElement);
	defined = PloventConsentElement;
	return defined;
}

/** The banner the element is, as far as a page drives it. */
export interface ConsentElement extends HTMLElement {
	client: ConsentClient | undefined;
	text: Partial<ConsentText> | undefined;
	readonly status: ConsentStatus | undefined;
	open(): void;
	close(): void;
}

const applyOptions = (element: Element, options: ConsentOptions): void => {
	if (options.privacyUrl && !element.hasAttribute("privacy-url")) {
		element.setAttribute("privacy-url", options.privacyUrl);
	}
	if (options.position && !element.hasAttribute("position")) {
		element.setAttribute("position", options.position);
	}
	if (options.text) (element as ConsentElement).text = options.text;
};

/**
 * The page's banner for `client`: the `<plovent-consent>` already in it,
 * such as one a component placed, else a new one at the end of the body.
 * It shows only when the visitor must be asked. Undefined where there is no
 * page.
 */
export function mountConsent(
	client: ConsentClient,
	options: ConsentOptions = {},
): ConsentElement | undefined {
	if (!defineConsentElement()) return undefined;
	const document = globalThis.document;
	let element = document.querySelector(CONSENT_ELEMENT) as ConsentElement | null;
	if (!element) {
		element = document.createElement(CONSENT_ELEMENT) as ConsentElement;
		applyOptions(element, options);
		element.client = client;
		document.body.append(element);
		return element;
	}
	applyOptions(element, options);
	element.client ??= client;
	return element;
}

/** Opens the visitor's privacy choices: the page's banner, made if need be. */
export function openConsent(
	client: ConsentClient,
	options: ConsentOptions = {},
): ConsentElement | undefined {
	const element = mountConsent(client, options);
	element?.open();
	return element;
}
