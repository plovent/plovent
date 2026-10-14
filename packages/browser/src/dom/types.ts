/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/types/src/posthog-config.ts (`AutocaptureConfig`,
 * `RageclickConfig`, `DeadClicksAutoCaptureConfig`, `HeatmapConfig`,
 * `DeadClickCandidate`), the settings the ported autocapture, heatmaps and
 * dead-click code reads, in posthog-js's own names.
 *
 * Changed for plovent: these are the internal settings; each extension takes
 * its options in camel case (autocapture/, heatmaps/, dead-clicks/) and maps
 * them here.
 */

/** Event properties, as the ported code builds them. */
export type Properties = Record<string, any>;

export type DomAutocaptureEvents = "click" | "change" | "submit";

/** The elements autocapture reads text from. */
export type AutocaptureCompatibleElement =
	| "a"
	| "button"
	| "form"
	| "input"
	| "select"
	| "textarea"
	| "label";

export interface AutocaptureConfig {
	/**
	 * URLs to allow autocapture on, strings to match or regular expressions.
	 * Checked before the ignorelist, which can override it.
	 */
	url_allowlist?: (string | RegExp)[] | undefined;
	/** URLs not to autocapture on. */
	url_ignorelist?: (string | RegExp)[] | undefined;
	/** The DOM events to capture, e.g. `['click', 'change', 'submit']`. */
	dom_event_allowlist?: DomAutocaptureEvents[] | undefined;
	/**
	 * The elements to capture on: a click is captured where any element from
	 * the target up has one of these tags.
	 */
	element_allowlist?: AutocaptureCompatibleElement[] | undefined;
	/** CSS selectors to capture on: any element from the target up must match one. */
	css_selector_allowlist?: string[] | undefined;
	/**
	 * CSS selectors not to capture on. Unset, `.ph-no-autocapture`,
	 * `[data-ph-no-autocapture]` and plovent's `.plovent-no-autocapture` and
	 * `[data-plovent-no-autocapture]`; a list replaces them.
	 */
	css_selector_ignorelist?: string[] | undefined;
	/** Element attributes never to capture, e.g. `['aria-label']`. */
	element_attribute_ignorelist?: string[] | undefined;
	/** Capture cut, copy and paste (`$copy_autocapture`). Pasted text is never kept. */
	capture_copied_text?: boolean | undefined;
}

export interface RageclickConfig {
	/**
	 * CSS selectors not to count rage clicks on. Unset, `.ph-no-rageclick`
	 * and `.ph-no-capture`, and plovent's `.plovent-no-rageclick` and
	 * `.plovent-no-capture`; a list replaces them.
	 */
	css_selector_ignorelist?: string[] | undefined;
	/**
	 * Leave out controls by their text or aria-label, case-insensitive: `true`
	 * for the default keywords (next, previous and arrow glyphs), a list of
	 * keywords, or `false`.
	 */
	content_ignorelist?: boolean | string[] | undefined;
	/** Leave out text-editing surfaces, where fast clicks select text. */
	ignore_text_selection?: boolean | undefined;
	/** How far apart clicks may be and still be one rage click. Default 30. */
	threshold_px?: number | undefined;
	/** How many clicks make one. Default 3. */
	click_count?: number | undefined;
	/** Within how many milliseconds. Default 1000. */
	timeout_ms?: number | undefined;
}

/** posthog-js's `RageclickConfig`, in camel case. */
export interface RageclickOptions {
	/**
	 * CSS selectors not to count rage clicks on. Unset, `.ph-no-rageclick`,
	 * `.ph-no-capture`, `.plovent-no-rageclick` and `.plovent-no-capture`;
	 * a list replaces them.
	 */
	cssSelectorIgnorelist?: string[] | undefined;
	/**
	 * Leave out controls by their text or aria-label: `true` for the default
	 * keywords, a list of your own, or `false`. Unset, the default keywords
	 * and the `+`/`-` steppers.
	 */
	contentIgnorelist?: boolean | string[] | undefined;
	/** Leave out text-editing surfaces, where fast clicks select text. Default `true`. */
	ignoreTextSelection?: boolean | undefined;
	/** How far apart clicks may be and still be one rage click. Default 30. */
	thresholdPx?: number | undefined;
	/** How many clicks make one. Default 3. */
	clickCount?: number | undefined;
	/** Within how many milliseconds. Default 1000. */
	timeoutMs?: number | undefined;
}

export interface DeadClickCandidate {
	node: Element;
	/** Clicks carry a MouseEvent, swipes the TouchEvent that ended the gesture. */
	originalEvent: MouseEvent | TouchEvent;
	timestamp: number;
	/** Whether this candidate came from a click (the default) or a touch swipe. */
	type?: "click" | "swipe" | undefined;
	/** For a swipe, its dominant direction. */
	swipeDirection?: "left" | "right" | "up" | "down" | undefined;
	/** For a swipe, the straight-line distance between where it started and ended. */
	swipeDistancePx?: number | undefined;
	/** Between the click and the most recent scroll. */
	scrollDelayMs?: number | undefined;
	/** Between the click and the most recent mutation. */
	mutationDelayMs?: number | undefined;
	/** To the closest selection change; one before the click only within the suppression window. */
	selectionChangedDelayMs?: number | undefined;
	/** To the nearest visibility change within the suppression window, either side of the click. */
	visibilityChangedDelayMs?: number | undefined;
	/** As above, for window focus and blur. */
	focusChangedDelayMs?: number | undefined;
	/** Where neither a scroll nor a mutation was seen before the threshold. */
	absoluteDelayMs?: number | undefined;
}

export type DeadClicksAutoCaptureConfig = {
	/** Not dead if a scroll follows within this. Default 100. */
	scroll_threshold_ms?: number | undefined;
	/**
	 * Not dead if it selects or unselects text, or moves an editable caret,
	 * during its mouse gesture, or a selection changes within this either side
	 * of it. 0 turns selection suppression off. Default 100.
	 */
	selection_change_threshold_ms?: number | undefined;
	/** Not dead if the DOM changes within this. Default 2500. */
	mutation_threshold_ms?: number | undefined;
	/** Count clicks with ctrl, shift, alt or meta held. Default false. */
	capture_clicks_with_modifier_keys?: boolean | undefined;
	/** Also detect touch swipes that change nothing, as `$dead_swipe`. Default true. */
	capture_dead_swipes?: boolean | undefined;
	/** How far a touch must move to be a swipe. Default 30. */
	swipe_threshold_px?: number | undefined;
	/** At most this many dead swipes a page load. Default 10. */
	max_dead_swipes_per_page_load?: number | undefined;
	/**
	 * CSS selectors not to count dead clicks on. Unset, `.ph-no-deadclick` and
	 * `.ph-no-capture`, and plovent's `.plovent-no-deadclick` and
	 * `.plovent-no-capture`; a list replaces them.
	 */
	css_selector_ignorelist?: string[] | undefined;
	/**
	 * What to do with a dead click instead of capturing it: for heatmaps,
	 * which plot its point. Only the library's own.
	 */
	__onCapture?: ((click: DeadClickCandidate, properties: Properties) => void) | undefined;
} & Pick<AutocaptureConfig, "element_attribute_ignorelist">;

/** What the URL checks read: posthog-js's `get_current_url`. */
export interface UrlTargetingInstance {
	config: { get_current_url?: ((defaultUrl: string) => string) | undefined };
}
