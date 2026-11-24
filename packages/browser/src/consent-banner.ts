/*
 * The consent banner where a page needs it, and nowhere else: its code
 * (`@plovent/browser/consent`) loads only when the client says the visitor
 * must be asked, or when the visitor opens their privacy choices from a link
 * or button carrying `data-plovent-consent-open`. A page whose visitors are
 * never asked pays for none of it.
 */

import type { Disposable } from "./common/index.ts";
import { CONSENT_OPEN_ATTRIBUTE, type ConsentOptions } from "./consent-options.ts";
import type { ConsentStatus } from "./consent.ts";

export { CONSENT_OPEN_ATTRIBUTE };

/** What the banner needs of the client. */
export interface ConsentBannerClient {
	getConsent(): ConsentStatus;
	onConsent(listener: (status: ConsentStatus) => void): Disposable;
	/** A yes; `advertising`, where the banner asked about it, the answer to that too. */
	optIn(options?: { advertising?: boolean }): void;
	optOut(): void;
}

/**
 * Shows `<plovent-consent>` whenever `client` says the visitor must be asked,
 * and opens it on a click on anything with `data-plovent-consent-open`.
 */
export function consentBanner(
	client: ConsentBannerClient,
	options: ConsentOptions = {},
): Disposable {
	const document = (globalThis as { document?: Document }).document;
	if (!document) {
		return { dispose() {} };
	}
	let loading: Promise<typeof import("./consent-ui/index.ts")> | undefined;
	const load = () => (loading ??= import("./consent-ui/index.ts"));
	const show = (status: ConsentStatus): void => {
		if (status.ask) {
			void load()
				.then((banner) => banner.mountConsent(client, options))
				.catch(() => {});
		}
	};
	const onClick = (event: Event): void => {
		const target = event.target as Element | null;
		if (!target?.closest?.(`[${CONSENT_OPEN_ATTRIBUTE}]`)) {
			return;
		}
		event.preventDefault();
		void load()
			.then((banner) => banner.openConsent(client, options))
			.catch(() => {});
	};
	let subscription: Disposable | undefined;
	try {
		show(client.getConsent());
		subscription = client.onConsent(show);
		// oxlint-disable-next-line posthog-js/no-add-event-listener
		document.addEventListener("click", onClick);
	} catch {
		// A page without consent handling has no banner to show.
	}
	return {
		dispose() {
			subscription?.dispose();
			document.removeEventListener("click", onClick);
		},
	};
}
