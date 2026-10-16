/**
 * `@plovent/vite/react`: consent and the privacy notice in a React site,
 * TanStack Start's among them. Thin: the banner is `<plovent-consent>`, which
 * the plugin already shows where a visitor must be asked; these place it
 * yourself, open the visitor's choices, and render the deployment's notice.
 *
 * ```tsx
 * import { ConsentBanner, PrivacyChoices, PrivacyNotice } from "@plovent/vite/react";
 *
 * <PrivacyChoices>Privacy choices</PrivacyChoices>   // in the footer
 * <PrivacyNotice notice={loaderData.notice} />       // on the privacy page
 * ```
 *
 * The notice is the deployment's, written from what the project actually
 * does: fetch it where the page renders (`privacyNotice()` from
 * `virtual:plovent/privacy`, in a loader) and hand it over, or leave it out
 * and it is fetched in the browser.
 */

import type { ConsentPosition, ConsentText } from "@plovent/browser";
import { type NoticeHtmlOptions, noticeHtml, type PrivacyNotice } from "@plovent/browser/privacy";
import {
	type ButtonHTMLAttributes,
	createElement,
	type ReactElement,
	type ReactNode,
	useEffect,
	useState,
} from "react";

export interface ConsentBannerProps {
	/** The site's privacy page. Default: the plugin's (`capture.consent.banner.privacyUrl`), else the deployment's notice. */
	privacyUrl?: string | undefined;
	/** A corner (default `bottom-left`), the bottom edge, or `inline`, where it is placed. */
	position?: ConsentPosition | undefined;
	/** Words in place of the defaults. */
	text?: Partial<ConsentText> | undefined;
}

const ATTRIBUTES: Record<keyof ConsentText, string> = {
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

/**
 * `<plovent-consent>`, placed here rather than at the start of the page: shown
 * only where the visitor must be asked, or opens their choices. Its code
 * loads in the browser, once this renders.
 */
export function ConsentBanner({ privacyUrl, position, text }: ConsentBannerProps): ReactElement {
	useEffect(() => {
		void import("virtual:plovent/consent").then((banner) => banner.defineConsentElement());
	}, []);
	const attributes: Record<string, string | undefined> = { "privacy-url": privacyUrl, position };
	for (const [key, attribute] of Object.entries(ATTRIBUTES) as Array<[keyof ConsentText, string]>) {
		if (text?.[key]) attributes[attribute] = text[key];
	}
	return createElement("plovent-consent", attributes);
}

/**
 * A button that opens the visitor's privacy choices, where they can say yes or
 * no again: for a footer, as the law asks the choice be as easy to change as
 * to make. Its text defaults to "Privacy choices".
 */
export function PrivacyChoices({
	children,
	...props
}: ButtonHTMLAttributes<HTMLButtonElement>): ReactElement {
	return createElement(
		"button",
		{ type: "button", ...props, "data-plovent-consent-open": "" },
		children ?? "Privacy choices",
	);
}

export interface PrivacyNoticeProps extends NoticeHtmlOptions {
	/** The notice, fetched where the page rendered (`privacyNotice()`); without it, fetched in the browser. */
	notice?: PrivacyNotice | undefined;
	className?: string | undefined;
	/** What shows until it is fetched, or where it cannot be. */
	fallback?: ReactNode;
}

/**
 * The deployment's privacy notice for the project, its sections in the
 * page's own markup and styles: headings, paragraphs and lists, escaped.
 */
export function PrivacyNotice({
	notice,
	className,
	headingLevel,
	title,
	fallback = null,
}: PrivacyNoticeProps): ReactNode {
	const [fetched, setFetched] = useState<PrivacyNotice | undefined>(undefined);
	useEffect(() => {
		if (notice) return;
		let live = true;
		void import("virtual:plovent/privacy")
			.then((privacy) => privacy.privacyNotice())
			.then(
				(found) => {
					if (live) setFetched(found);
				},
				() => {},
			);
		return () => {
			live = false;
		};
	}, [notice]);
	const shown = notice ?? fetched;
	if (!shown) return fallback;
	return createElement("div", {
		className,
		dangerouslySetInnerHTML: { __html: noticeHtml(shown, { headingLevel, title }) },
	});
}
