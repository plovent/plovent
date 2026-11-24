/*
 * The consent banner's options and words, apart from both the banner
 * (`consent-ui/`) and the core's lazy loader of it (`consent-banner.ts`), so
 * that the loader imports the banner one way only.
 */

/** What a page's "Privacy choices" link or button carries for the banner to open on its click. */
export const CONSENT_OPEN_ATTRIBUTE = "data-plovent-consent-open";

/** The banner's words, each replaceable. */
export interface ConsentText {
	/** The question. */
	message: string;
	accept: string;
	reject: string;
	/** The link to the site's privacy page. */
	privacy: string;
	/** The close button's label, for screen readers. */
	close: string;
	/** Said when the visitor reopens their choices after a yes. */
	granted: string;
	/** Said when the visitor reopens their choices after a no. */
	denied: string;
	/**
	 * The question where an experiment keeps the visit's variants before an
	 * answer (remote config's `consent.visit`, API.md §5.46): the one cookie
	 * kept without a yes, said.
	 */
	visitMessage: string;
	/** Said when the visitor's browser said no for them. */
	signal: string;
	/** The region's name, for screen readers. */
	label: string;
	/**
	 * The second choice, about advertising, asked only where the site sends
	 * conversions to ad platforms: `{partners}` is their names, such as
	 * `Google Ads, Meta`.
	 */
	advertising: string;
}

export const DEFAULT_TEXT: ConsentText = {
	message:
		"May we use cookies to see how this site is used? Without them, we only count visits, and store nothing on your device.",
	accept: "Accept",
	reject: "Reject",
	privacy: "Privacy notice",
	close: "Close",
	visitMessage:
		"May we use cookies to see how this site is used? Without them, we only count visits, and keep just which version of this site you see until you close your browser.",
	granted: "You allowed cookies.",
	denied: "You declined cookies.",
	signal:
		"Your browser asks sites not to track you, so this site counts visits without cookies and stores nothing on your device.",
	label: "Privacy choices",
	advertising:
		"Also share my visits with our advertising partners ({partners}) to measure our ads.",
};

export type ConsentPosition = "bottom" | "bottom-left" | "bottom-right" | "inline";

export interface ConsentOptions {
	/** The site's privacy page. Without one, no link is shown. */
	privacyUrl?: string | undefined;
	/** Where the banner sits: a corner (default `bottom-left`), the bottom edge, or in place (`inline`). */
	position?: ConsentPosition | undefined;
	/** Words to use in place of the defaults. */
	text?: Partial<ConsentText> | undefined;
}
