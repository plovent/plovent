// @vitest-environment jsdom
/*
 * `consentBanner`: the banner's code loads only when a visitor must be asked,
 * or opens their choices from a "Privacy choices" link; a page whose visitors
 * are never asked loads none of it.
 */

import { CONSENT_OPEN_ATTRIBUTE, consentBanner } from "../../src/consent-banner.ts";
import type { ConsentStatus } from "../../src/consent.ts";

const status = (overrides: Partial<ConsentStatus> = {}): ConsentStatus => ({
	choice: "pending",
	signal: undefined,
	required: false,
	country: "US",
	mode: "full",
	ask: false,
	advertising: "pending",
	advertisingPartners: [],
	advertisingOptOut: false,
	visit: false,
	...overrides,
});

function fakeClient(initial: ConsentStatus) {
	let current = initial;
	const listeners = new Set<(next: ConsentStatus) => void>();
	return {
		set(next: ConsentStatus) {
			current = next;
			for (const listener of [...listeners]) listener(next);
		},
		client: {
			getConsent: () => current,
			onConsent: (listener: (next: ConsentStatus) => void) => {
				listeners.add(listener);
				return { dispose: () => void listeners.delete(listener) };
			},
			optIn: vi.fn(),
			optOut: vi.fn(),
		},
	};
}

const banner = () => document.querySelector("plovent-consent") as HTMLElement & { open(): void };
const loaded = () => customElements.get("plovent-consent") !== undefined;

describe("consentBanner", () => {
	afterEach(() => document.body.replaceChildren());

	it("loads nothing for a visitor who is not asked, then the banner once one must be", async () => {
		const { client, set } = fakeClient(status());
		const banners = consentBanner(client, { privacyUrl: "/privacy" });
		await vi.waitFor(() => Promise.resolve());
		expect(loaded()).toBe(false);
		expect(banner()).toBeNull();

		set(status({ ask: true, required: true, mode: "cookieless", country: "DE" }));
		await vi.waitFor(() => expect(banner()).not.toBeNull());
		expect(loaded()).toBe(true);
		expect(banner().getAttribute("privacy-url")).toBe("/privacy");
		banners.dispose();
	});

	it("opens the visitor's choices from a link or button that says so, instead of following it", async () => {
		const { client } = fakeClient(status({ choice: "granted" }));
		const banners = consentBanner(client);
		document.body.innerHTML = `<a href="/privacy#choices" ${CONSENT_OPEN_ATTRIBUTE}><span>Privacy choices</span></a>`;
		const click = new MouseEvent("click", { bubbles: true, cancelable: true });
		document.querySelector("span")?.dispatchEvent(click);
		expect(click.defaultPrevented).toBe(true);
		await vi.waitFor(() => expect(banner()).not.toBeNull());
		const region = banner().shadowRoot?.querySelector(".banner") as HTMLElement;
		await vi.waitFor(() => expect(region.hidden).toBe(false));
		banners.dispose();
	});
});
