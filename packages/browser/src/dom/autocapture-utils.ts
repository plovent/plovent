/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-common/src/utils/autocapture-utils.ts, with
 * `getTargetingUrl` from url-targeting-utils.ts.
 *
 * Changed for Plovent:
 * - Every class posthog-js reads with a `ph-` prefix is also read with
 *   Plovent's own: `plovent-no-capture`, `plovent-sensitive` and
 *   `plovent-include`, and the default ignore lists hold Plovent's
 *   selectors (`.plovent-no-autocapture`, `[data-plovent-no-autocapture]`,
 *   `.plovent-no-rageclick`, `.plovent-no-deadclick`) beside PostHog's, so
 *   markup written for either is kept private.
 * - What posthog-js logs here (an over-long content ignorelist, a span it
 *   could not read) is dropped: the library never writes to the console
 *   unasked.
 */

import { globals } from "../web/globals.ts";
import {
	each,
	includes,
	isArray,
	isFunction,
	isNullish,
	isString,
	isUndefined,
} from "../web/helpers.ts";
import { isElementNode, isShadowRoot, isTag, isTextNode } from "./element-utils.ts";
import type {
	AutocaptureConfig,
	DeadClicksAutoCaptureConfig,
	Properties,
	RageclickConfig,
	UrlTargetingInstance,
} from "./types.ts";

const isBoolean = (x: unknown): x is boolean =>
	Object.prototype.toString.call(x) === "[object Boolean]";

const trim = (str: string): string => str.trim();

// Real DOM trees are at most a few hundred nodes deep; a patched parentNode
// chain could otherwise trap ancestor walks in an unbounded loop.
export const MAX_DOM_ANCESTOR_DEPTH = 1000;

/** Whether an element's classes hold `ph-<name>` or Plovent's `plovent-<name>`. */
export const hasPrivacyClass = (classes: string[], name: string): boolean =>
	includes(classes, `ph-${name}`) || includes(classes, `plovent-${name}`);

/**
 * Whether the page itself is marked `ph-<name>` or `plovent-<name>`, on its
 * `<html>` or `<body>`, which posthog-js's checks stop below. Plovent reads a
 * page-wide mark as covering the whole page, a dialog rendered straight into
 * `<body>` among it: `sensitive` keeps each click with its element text and
 * attributes dropped, and `no-capture` captures none. Never less than
 * posthog-js leaves out.
 */
export function pageMarked(el: Element, name: "sensitive" | "no-capture"): boolean {
	const doc = el.ownerDocument;
	return [doc?.documentElement, doc?.body].some(
		(root) => !!root && hasPrivacyClass(getClassNames(root), name),
	);
}

export function splitClassString(s: string): string[] {
	return s ? trim(s).split(/\s+/) : [];
}

/**
 * The URL targeting reads: `window.location.href`, through `get_current_url`
 * where the instance has one that answers a string.
 */
export function getTargetingUrl(instance: UrlTargetingInstance | undefined): string | undefined {
	const defaultUrl = globals.window?.location?.href;
	if (isUndefined(defaultUrl)) {
		return undefined;
	}
	const override = instance?.config?.get_current_url;
	if (!isFunction(override)) {
		return defaultUrl;
	}
	try {
		const result = override(defaultUrl);
		return isString(result) && result ? result : defaultUrl;
	} catch {
		return defaultUrl;
	}
}

function checkForURLMatches(
	urlsList: (string | RegExp)[],
	instance?: UrlTargetingInstance,
): boolean {
	const url = getTargetingUrl(instance);
	return !!(url && urlsList && urlsList.some((regex) => url.match(regex)));
}

/*
 * The className of an element, where element.className may be an object (an
 * SVG's), split safely: it can hold unexpected characters.
 */
export function getClassNames(el: Element): string[] {
	let className = "";
	switch (typeof el.className) {
		case "string":
			className = el.className;
			break;
		case "object": // an SVGAnimatedString, or some other object
			className =
				(el.className && "baseVal" in (el.className as object)
					? (el.className as any).baseVal
					: null) ||
				el.getAttribute("class") ||
				"";
			break;
		default:
			className = "";
	}

	return splitClassString(className);
}

export function makeSafeText(s: string | null | undefined): string | null {
	if (isNullish(s)) {
		return null;
	}

	return (
		trim(s)
			// scrub potentially sensitive values
			.split(/(\s+)/)
			.filter((part) => shouldCaptureValue(part))
			.join("")
			// normalize whitespace
			.replace(/[\r\n]/g, " ")
			.replace(/[ ]+/g, " ")
			// truncate
			.substring(0, 255)
	);
}

/*
 * The direct text of an element: the text of its own text nodes, never its
 * children's, which may be sensitive, and with values that look like card or
 * social security numbers scrubbed.
 */
export function getSafeText(el: Element, separator = ""): string {
	let elText = "";

	if (
		shouldCaptureElement(el) &&
		!isSensitiveElement(el) &&
		el.childNodes &&
		el.childNodes.length
	) {
		each(el.childNodes, (child) => {
			if (isTextNode(child) && child.textContent) {
				const safe = makeSafeText(child.textContent);
				if (safe) elText += (elText ? separator : "") + safe;
			}
		});
	}

	return trim(elText);
}

export function getEventTarget(e: Event): Element | null {
	// https://developer.mozilla.org/en-US/docs/Web/API/Event/target#Compatibility_notes
	if (isUndefined(e.target)) {
		return ((e as any).srcElement as Element) || null;
	}
	if ((e.target as HTMLElement)?.shadowRoot) {
		return (e.composedPath()[0] as Element) || null;
	}
	return (e.target as Element) || null;
}

export const autocaptureCompatibleElements = [
	"a",
	"button",
	"form",
	"input",
	"select",
	"textarea",
	"label",
];

/*
 * With no allow list every element is allowed; with one, the tree is allowed
 * where any element in it has a listed tag. Its parents are checked elsewhere.
 */
function checkIfElementTreePassesElementAllowList(
	elements: Element[],
	autocaptureConfig: AutocaptureConfig | undefined,
): boolean {
	const allowlist = autocaptureConfig?.element_allowlist;
	if (isUndefined(allowlist)) {
		return true;
	}

	for (const el of elements) {
		if (allowlist.some((elementType) => el.tagName.toLowerCase() === elementType)) {
			return true;
		}
	}

	return false;
}

export function elementMatchesCSSSelector(el: Element, selector: string): boolean {
	const matches =
		el.matches ||
		(el as any).matchesSelector ||
		(el as any).msMatchesSelector ||
		(el as any).mozMatchesSelector ||
		(el as any).webkitMatchesSelector ||
		(el as any).oMatchesSelector;
	try {
		return matches ? matches.call(el, selector) : false;
	} catch {
		return false;
	}
}

/*
 * With no selector list (undefined) any element matches; with an empty list
 * none does; else any element matching any selector.
 */
function checkIfElementsMatchCSSSelector(
	elements: Element[],
	selectorList: string[] | undefined,
): boolean {
	if (isUndefined(selectorList)) {
		return true;
	}

	for (const el of elements) {
		if (selectorList.some((selector) => elementMatchesCSSSelector(el, selector))) {
			return true;
		}
	}

	return false;
}

export function getParentElement(curEl: Element): Element | false {
	const parentNode = curEl.parentNode;
	if (!parentNode || !isElementNode(parentNode as Node)) return false;
	return parentNode as Element;
}

export const DEFAULT_AUTOCAPTURE_IGNORE_LIST = [
	".ph-no-autocapture",
	"[data-ph-no-autocapture]",
	".plovent-no-autocapture",
	"[data-plovent-no-autocapture]",
];
// pagers and carousel controls are built to be clicked repeatedly, in words or in arrow glyphs
const DEFAULT_CONTENT_IGNORELIST = [
	"next",
	"previous",
	"prev",
	">",
	"<",
	"→",
	"←",
	"›",
	"‹",
	"»",
	"«",
	"▶",
	"◀",
	"❯",
	"❮",
];
// +/- steppers are built to be clicked repeatedly too
export const DEFAULT_CONTENT_IGNORELIST_WITH_STEPPERS = [
	...DEFAULT_CONTENT_IGNORELIST,
	"+",
	"-",
	"−",
	"–",
];
// the cap guards against over-long user lists; it clears the longest default list with room to
// spare, so copying the defaults and adding a few keywords of your own still works
const MAX_CONTENT_IGNORELIST_ENTRIES = DEFAULT_CONTENT_IGNORELIST_WITH_STEPPERS.length + 10;

interface ElementWithText {
	safeText: string;
	ariaLabel: string;
}

const INTERACTIVE_TAGS = ["button", "a", "input", "select", "textarea", "label"];
const INTERACTIVE_ROLES = ["button", "link", "tab", "menuitem", "option"];

// symbol keywords (e.g. +, -, >) match exactly so we don't suppress "sign-up", "5 > 3", "C++", etc.
// a shipped word keyword matches whole words wherever it appears, including inside a list the user
// built themselves, so "prev" doesn't suppress "preview"; any other word keyword the user adds keeps
// matching as a substring
const matchesContentKeyword = (text: string, keyword: string): boolean => {
	if (!/[a-z0-9]/i.test(keyword)) {
		return text === keyword;
	}
	return includes(DEFAULT_CONTENT_IGNORELIST_WITH_STEPPERS, keyword)
		? new RegExp(`\\b${keyword}\\b`).test(text)
		: text.includes(keyword);
};

function shouldIgnoreByContent(
	contentIgnorelist: true | string[],
	{ safeText, ariaLabel }: ElementWithText,
): boolean {
	let keywords: string[];
	if (contentIgnorelist === true) {
		keywords = DEFAULT_CONTENT_IGNORELIST;
	} else if (isArray(contentIgnorelist)) {
		if (contentIgnorelist.length > MAX_CONTENT_IGNORELIST_ENTRIES) {
			// posthog-js logs that the list is too long; use css_selector_ignorelist instead
			return false;
		}
		keywords = contentIgnorelist.map((k) => k.toLowerCase());
	} else {
		return false;
	}

	return keywords.some(
		(keyword) =>
			matchesContentKeyword(safeText, keyword) || matchesContentKeyword(ariaLabel, keyword),
	);
}

const isInteractiveElement = (el: Element): boolean =>
	includes(INTERACTIVE_TAGS, el.tagName.toLowerCase()) ||
	includes(INTERACTIVE_ROLES, (el.getAttribute("role") || "").toLowerCase());

// keywords describe the control that was clicked, so we read the label of the nearest interactive
// ancestor: a region labelled "Featured carousel" must not suppress the "Buy now" button inside it
function clickedControlText(el: Element, targetElementList: Element[]): ElementWithText {
	for (const candidate of targetElementList) {
		if (isInteractiveElement(candidate)) {
			return controlLabelText(candidate);
		}
	}

	// a non-semantic control is often a cursor:pointer wrapper, the same rule shouldCaptureDomEvent
	// uses. cursor inherits, so we walk the contiguous pointer run from the click target up and stop
	// at its first labelled element.
	for (const candidate of targetElementList) {
		try {
			if (globals.window?.getComputedStyle(candidate).getPropertyValue("cursor") !== "pointer") {
				break;
			}
		} catch {
			break;
		}
		const label = controlLabelText(candidate);
		if (label.safeText || label.ariaLabel) {
			return label;
		}
	}

	return controlLabelText(el);
}

// the label is read from the control's whole subtree, so it never depends on which descendant was
// clicked. a control's own aria-label wins; an icon's aria-label inside it is used only when the
// control has no text
function controlLabelText(control: Element): ElementWithText {
	let text = "";
	let firstAriaLabel = "";
	const collect = (node: Element) => {
		if (isElementNode(node) && shouldCaptureElement(node) && !isSensitiveElement(node)) {
			// Keep control labels readable across icons without changing captured event text.
			text += ` ${getSafeText(node, " ")}`;
			firstAriaLabel = firstAriaLabel || node.getAttribute("aria-label") || "";
			each(node.childNodes, collect);
		}
	};
	collect(control);

	text = trim(text.replace(/\s+/g, " "));
	const safeText = (shouldCaptureValue(text) ? text : "").toLowerCase();
	const ariaLabel = control.getAttribute("aria-label") || (safeText ? "" : firstAriaLabel);

	return { safeText, ariaLabel: trim(ariaLabel).toLowerCase() };
}

// dead click capture does not run through autocapture's ph-no-capture check,
// so we include it here so that ph-no-capture also suppresses dead click capture
const DEFAULT_DEAD_CLICK_IGNORE_LIST = [
	".ph-no-deadclick",
	".ph-no-capture",
	".plovent-no-deadclick",
	".plovent-no-capture",
];
export function shouldCaptureDeadClick(
	el: Element | null,
	_config: boolean | DeadClicksAutoCaptureConfig | undefined,
): boolean {
	if (!globals.window || cannotCheckForAutocapture(el)) {
		return false;
	}

	const selectorIgnoreList = isBoolean(_config)
		? DEFAULT_DEAD_CLICK_IGNORE_LIST
		: (_config?.css_selector_ignorelist ?? DEFAULT_DEAD_CLICK_IGNORE_LIST);

	const { targetElementList } = getElementAndParentsForElement(el as Element, false);

	// we don't capture if we match the ignore list
	return !checkIfElementsMatchCSSSelector(targetElementList, selectorIgnoreList);
}

// autocapture check will already filter for ph-no-capture,
// but we include it here to protect against future changes accidentally removing that check
const DEFAULT_RAGE_CLICK_IGNORE_LIST = [
	".ph-no-rageclick",
	".ph-no-capture",
	".plovent-no-rageclick",
	".plovent-no-capture",
];

const TEXT_SELECTION_INPUT_TYPES = [
	"",
	"text",
	"search",
	"email",
	"password",
	"url",
	"tel",
	"number",
];

function isContentEditableTarget(el: Element): boolean {
	if ((el as Partial<HTMLElement>).isContentEditable) {
		return true;
	}
	const contentEditable = el.getAttribute?.("contenteditable");
	return contentEditable === "true" || contentEditable === "";
}

// repeated fast clicks on a text-editing surface are double/triple-click text selection, not rage
export function isTextSelectionTarget(el: Element | null): boolean {
	if (!el || !isElementNode(el)) {
		return false;
	}
	if (isTag(el, "textarea")) {
		return true;
	}
	if (isTag(el, "input")) {
		return includes(TEXT_SELECTION_INPUT_TYPES, (el.getAttribute("type") || "").toLowerCase());
	}
	return isContentEditableTarget(el);
}

export function shouldCaptureRageclick(
	el: Element | null,
	_config: boolean | RageclickConfig | undefined,
): boolean {
	if (!globals.window || cannotCheckForAutocapture(el)) {
		return false;
	}

	let selectorIgnoreList: string[] | boolean;
	let contentIgnorelist: boolean | string[] | undefined;
	let ignoreTextSelection: boolean;
	if (isBoolean(_config)) {
		selectorIgnoreList = _config ? DEFAULT_RAGE_CLICK_IGNORE_LIST : false;
		// `rageclick: true` keeps content filtering off, as posthog-js has it; opt in with
		// { content_ignorelist: true }
		contentIgnorelist = undefined;
		ignoreTextSelection = false;
	} else {
		selectorIgnoreList = _config?.css_selector_ignorelist ?? DEFAULT_RAGE_CLICK_IGNORE_LIST;
		contentIgnorelist = _config?.content_ignorelist;
		ignoreTextSelection = _config?.ignore_text_selection ?? false;
	}

	if (selectorIgnoreList === false) {
		return false;
	}

	if (ignoreTextSelection && isTextSelectionTarget(el)) {
		return false;
	}

	const { targetElementList } = getElementAndParentsForElement(el as Element, false);

	if (
		contentIgnorelist &&
		shouldIgnoreByContent(contentIgnorelist, clickedControlText(el as Element, targetElementList))
	) {
		return false;
	}

	// we don't capture if we match the ignore list
	return !checkIfElementsMatchCSSSelector(targetElementList, selectorIgnoreList as string[]);
}

const cannotCheckForAutocapture = (el: Element | null) => {
	return !el || isTag(el, "html") || !isElementNode(el);
};

const getElementAndParentsForElement = (
	el: Element,
	captureOnAnyElement: false | true | undefined,
) => {
	if (!globals.window || cannotCheckForAutocapture(el)) {
		return { parentIsUsefulElement: false, targetElementList: [] as Element[] };
	}

	let parentIsUsefulElement = false;
	const targetElementList: Element[] = [el];
	let curEl: Element = el;
	while (curEl.parentNode && !isTag(curEl, "body")) {
		if (isShadowRoot(curEl.parentNode)) {
			targetElementList.push(curEl.parentNode.host);
			curEl = curEl.parentNode.host;
			continue;
		}
		const parentNode = getParentElement(curEl);
		if (!parentNode) break;
		if (
			captureOnAnyElement ||
			autocaptureCompatibleElements.indexOf(parentNode.tagName.toLowerCase()) > -1
		) {
			parentIsUsefulElement = true;
		} else {
			try {
				const compStyles = globals.window.getComputedStyle(parentNode);
				if (compStyles && compStyles.getPropertyValue("cursor") === "pointer") {
					parentIsUsefulElement = true;
				}
			} catch {
				// an element from another realm, say: not useful
			}
		}

		targetElementList.push(parentNode);
		curEl = parentNode;
	}
	return { parentIsUsefulElement, targetElementList };
};

// dead-click skips a click only when the click target is, or is inside, an <a>. Anchors navigate,
// download or open a new window through the browser, with no signal to observe (no mutation, no
// scroll). For every other element the mutation, scroll, selection and visibility observers catch
// the effect of a handler that ran, and a broken <button> with no handler is rightly flagged.
export function shouldSkipDeadClick(el: Element | null): boolean {
	if (!globals.window || cannotCheckForAutocapture(el)) {
		return false;
	}
	const { targetElementList } = getElementAndParentsForElement(el as Element, false);
	return targetElementList.some((node) => isTag(node, "a"));
}

/*
 * Whether a DOM event should be captured, or may carry sensitive data.
 * `captureOnAnyElement`: clipboard autocapture does not restrict itself to
 * clickable elements. `allowedEventTypes`: the event types to capture,
 * normally just 'click'; some elements have their own (a form's "submit").
 */
export function shouldCaptureDomEvent(
	el: Element,
	event: Event,
	autocaptureConfig: AutocaptureConfig | undefined = undefined,
	captureOnAnyElement?: boolean,
	allowedEventTypes?: string[],
	instance?: UrlTargetingInstance,
): boolean {
	const window = globals.window;
	if (!window || cannotCheckForAutocapture(el)) {
		return false;
	}

	if (autocaptureConfig?.url_allowlist) {
		// if the current URL is not in the allow list, don't capture
		if (!checkForURLMatches(autocaptureConfig.url_allowlist, instance)) {
			return false;
		}
	}

	if (autocaptureConfig?.url_ignorelist) {
		// if the current URL is in the ignore list, don't capture
		if (checkForURLMatches(autocaptureConfig.url_ignorelist, instance)) {
			return false;
		}
	}

	if (autocaptureConfig?.dom_event_allowlist) {
		const allowlist = autocaptureConfig.dom_event_allowlist;
		if (allowlist && !allowlist.some((eventType) => event.type === eventType)) {
			return false;
		}
	}

	const { parentIsUsefulElement, targetElementList } = getElementAndParentsForElement(
		el,
		captureOnAnyElement,
	);

	if (!checkIfElementTreePassesElementAllowList(targetElementList, autocaptureConfig)) {
		return false;
	}

	if (
		!checkIfElementsMatchCSSSelector(targetElementList, autocaptureConfig?.css_selector_allowlist)
	) {
		return false;
	}

	const selectorIgnoreList =
		autocaptureConfig?.css_selector_ignorelist ?? DEFAULT_AUTOCAPTURE_IGNORE_LIST;
	if (checkIfElementsMatchCSSSelector(targetElementList, selectorIgnoreList)) {
		return false;
	}

	try {
		const compStyles = window.getComputedStyle(el);
		if (
			compStyles &&
			compStyles.getPropertyValue("cursor") === "pointer" &&
			event.type === "click"
		) {
			return true;
		}
	} catch {
		// an element from another realm, say: decide by its tag
	}

	const tag = el.tagName.toLowerCase();
	switch (tag) {
		case "html":
			return false;
		case "form":
			return (allowedEventTypes || ["submit"]).indexOf(event.type) >= 0;
		case "input":
		case "select":
		case "textarea":
			return (allowedEventTypes || ["change", "click"]).indexOf(event.type) >= 0;
		default:
			if (parentIsUsefulElement) return (allowedEventTypes || ["click"]).indexOf(event.type) >= 0;
			return (
				(allowedEventTypes || ["click"]).indexOf(event.type) >= 0 &&
				(autocaptureCompatibleElements.indexOf(tag) > -1 ||
					el.getAttribute("contenteditable") === "true")
			);
	}
}

/*
 * Whether an element should be captured, or may hold sensitive data: not
 * inside anything marked sensitive or not to capture, not hidden or a
 * password, and not named like a card, password or social security field.
 */
export function shouldCaptureElement(el: Element): boolean {
	const seen = new Set<Node>();
	let depth = 0;
	for (
		let curEl = el;
		curEl.parentNode && !isTag(curEl, "body");
		curEl = curEl.parentNode as Element
	) {
		// Abnormal (too deep or cyclic) chain: we can't finish the sensitivity
		// checks, so fail closed and don't capture.
		if (depth++ >= MAX_DOM_ANCESTOR_DEPTH || seen.has(curEl)) {
			return false;
		}
		seen.add(curEl);

		const classes = getClassNames(curEl);
		if (hasPrivacyClass(classes, "sensitive") || hasPrivacyClass(classes, "no-capture")) {
			return false;
		}
	}

	if (hasPrivacyClass(getClassNames(el), "include")) {
		return true;
	}

	// don't include hidden or password fields
	const type = (el as HTMLInputElement).type || "";
	if (isString(type)) {
		// it's possible for el.type to be a DOM element if el is a form with a child input[name="type"]
		switch (type.toLowerCase()) {
			case "hidden":
				return false;
			case "password":
				return false;
		}
	}

	// filter out data from fields that look like sensitive fields
	const name = (el as HTMLInputElement).name || el.id || "";
	// el.name or el.id can be a DOM element where el is a form with a child named so
	if (isString(name)) {
		const sensitiveNameRegex =
			/^cc|cardnum|ccnum|creditcard|csc|cvc|cvv|exp|pass|pwd|routing|seccode|securitycode|securitynum|socialsec|socsec|ssn/i;
		if (sensitiveNameRegex.test(name.replace(/[^a-zA-Z0-9]/g, ""))) {
			return false;
		}
	}

	return true;
}

/*
 * Whether an element is sensitive, so only limited data is captured: inputs
 * other than buttons and checkboxes, selects, textareas and editable content,
 * where client-side code may put sensitive data in attributes.
 */
export function isSensitiveElement(el: Element): boolean {
	const allowedInputTypes = ["button", "checkbox", "submit", "reset"];
	if (
		(isTag(el, "input") && !allowedInputTypes.includes((el as HTMLInputElement).type)) ||
		isTag(el, "select") ||
		isTag(el, "textarea") ||
		el.getAttribute("contenteditable") === "true"
	) {
		return true;
	}
	return false;
}

// The core pattern for matching credit card numbers
const coreCCPattern = `(4[0-9]{12}(?:[0-9]{3})?)|(5[1-5][0-9]{14})|(6(?:011|5[0-9]{2})[0-9]{12})|(3[47][0-9]{13})|(3(?:0[0-5]|[68][0-9])[0-9]{11})|((?:2131|1800|35[0-9]{3})[0-9]{11})`;
const anchoredCCRegex = new RegExp(`^(?:${coreCCPattern})$`);
// Network bodies are free-form strings, so only inspect complete, delimited number-like runs.
const networkCCCandidateRegex = /(^|[^0-9A-Za-z_])([0-9][0-9 -]*[0-9])(?=$|[^0-9A-Za-z_])/g;
const networkCCLengths = [16, 15, 14, 13];

// The core pattern for matching SSNs, with optional dashes
const coreSSNPattern = `\\d{3}-?\\d{2}-?\\d{4}`;
const anchoredSSNRegex = new RegExp(`^(${coreSSNPattern})$`);
// Network bodies exclude invalid SSN/ITIN groups and candidates within longer digit runs.
const networkSSNPattern = `(?!000|666)[0-9]{3}-?(?!00)[0-9]{2}-?(?!0000)[0-9]{4}`;
const networkSSNCandidateRegex = new RegExp(`(^|[^0-9])(${networkSSNPattern})(?=$|([^0-9]))`, "g");
const identifierCharacterRegex = /[0-9A-Za-z_]/;

function passesLuhnCheck(value: string): boolean {
	let sum = 0;
	let shouldDouble = false;

	for (let i = value.length - 1; i >= 0; i--) {
		let digit = value.charCodeAt(i) - 48;
		if (shouldDouble) {
			digit *= 2;
			if (digit > 9) {
				digit -= 9;
			}
		}
		sum += digit;
		shouldDouble = !shouldDouble;
	}

	return sum % 10 === 0;
}

function containsCreditCardNumber(value: string): boolean {
	networkCCCandidateRegex.lastIndex = 0;
	let match: RegExpExecArray | null;

	while ((match = networkCCCandidateRegex.exec(value))) {
		const matchedCandidate = match[2];
		if (!matchedCandidate) {
			continue;
		}

		const candidate = matchedCandidate.replace(/[- ]/g, "");

		for (let start = 0; start < candidate.length; start++) {
			for (const length of networkCCLengths) {
				const end = start + length;
				if (end <= candidate.length) {
					const possibleCardNumber = candidate.slice(start, end);
					if (anchoredCCRegex.test(possibleCardNumber) && passesLuhnCheck(possibleCardNumber)) {
						return true;
					}
				}
			}
		}
	}

	return false;
}

function containsSSN(value: string): boolean {
	networkSSNCandidateRegex.lastIndex = 0;
	let match: RegExpExecArray | null;

	while ((match = networkSSNCandidateRegex.exec(value))) {
		const characterBefore = match[1];
		const characterAfter = match[3];

		// UUID fragments and similar identifiers have identifier characters on both sides.
		if (
			characterBefore &&
			characterAfter &&
			identifierCharacterRegex.test(characterBefore) &&
			identifierCharacterRegex.test(characterAfter)
		) {
			continue;
		}

		return true;
	}

	return false;
}

/*
 * Whether a string should be captured, or may be sensitive: not a card or a
 * social security number, the whole value where `anchorRegexes`, else any
 * delimited run in it.
 */
export function shouldCaptureValue(value: string, anchorRegexes = true): boolean {
	if (isNullish(value)) {
		return false;
	}

	if (isString(value)) {
		value = trim(value);

		// does the value look like a credit card number
		const containsCreditCard = anchorRegexes
			? anchoredCCRegex.test((value || "").replace(/[- ]/g, ""))
			: containsCreditCardNumber(value);
		if (containsCreditCard) {
			return false;
		}

		// does it look like a social security number
		const containsSocialSecurityNumber = anchorRegexes
			? anchoredSSNRegex.test(value)
			: containsSSN(value);
		if (containsSocialSecurityNumber) {
			return false;
		}
	}

	return true;
}

/*
 * Whether an attribute is one of Angular's `_ngcontent` or `_nghost`, which
 * change with every build and add only noise to the element chain.
 */
export function isAngularStyleAttr(attributeName: string): boolean {
	if (isString(attributeName)) {
		return (
			attributeName.substring(0, 10) === "_ngcontent" || attributeName.substring(0, 7) === "_nghost"
		);
	}
	return false;
}

/*
 * The direct text of an element and of its span children, separated by spaces.
 */
export function getDirectAndNestedSpanText(target: Element): string {
	let text = getSafeText(target);
	text = `${text} ${getNestedSpanText(target)}`.trim();
	return shouldCaptureValue(text) ? text : "";
}

/*
 * The text of an element's span children, and theirs, separated by spaces.
 */
export function getNestedSpanText(target: Element): string {
	let text = "";
	if (target && target.childNodes && target.childNodes.length) {
		each(target.childNodes, (child) => {
			if (child && child.tagName?.toLowerCase() === "span") {
				try {
					const spanText = getSafeText(child);
					text = `${text} ${spanText}`.trim();

					if (child.childNodes && child.childNodes.length) {
						text = `${text} ${getNestedSpanText(child)}`.trim();
					}
				} catch {
					// posthog-js logs it; a span that cannot be read adds nothing
				}
			}
		});
	}
	return text;
}

/*
 * The elements of an autocaptured event as one string, `elements_chain`, as
 * PostHog's ingestion once built it from `$elements`.
 */
export function getElementsChainString(elements: Properties[]): string {
	// guard JavaScript callers that bypass the array contract
	if (!isArray(elements)) {
		return "";
	}
	return elementsToString(extractElements(elements));
}

// PostHog's plugin-scaffold calls this `Element`, which a browser already has.
interface PHElement {
	text?: string | undefined;
	tag_name?: string | undefined;
	href?: string | undefined;
	attr_id?: string | undefined;
	attr_class?: string[] | undefined;
	nth_child?: number | undefined;
	nth_of_type?: number | undefined;
	attributes?: Record<string, any> | undefined;
	event_id?: number | undefined;
	order?: number | undefined;
	group_id?: number | undefined;
}

function escapeQuotes(input: string): string {
	return input.replace(/"|\\"/g, '\\"');
}

// Plain lexical (code-unit) comparison: String.prototype.localeCompare can
// throw a RangeError ("Icu error") on browsers with faulty ICU data, and
// attribute keys need no locale-aware order.
function lexicalCompare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function elementsToString(elements: PHElement[]): string {
	const ret = elements.map((element) => {
		let el_string = "";
		if (element.tag_name) {
			el_string += element.tag_name;
		}
		if (element.attr_class) {
			element.attr_class.sort();
			for (const single_class of element.attr_class) {
				el_string += `.${single_class.replace(/"/g, "")}`;
			}
		}
		const attributes: Record<string, any> = {
			...(element.text ? { text: element.text } : {}),
			"nth-child": element.nth_child ?? 0,
			"nth-of-type": element.nth_of_type ?? 0,
			...(element.href ? { href: element.href } : {}),
			...(element.attr_id ? { attr_id: element.attr_id } : {}),
			...element.attributes,
		};
		const sortedAttributes: Record<string, any> = {};
		Object.entries(attributes)
			.sort(([a], [b]) => lexicalCompare(a, b))
			.forEach(
				([key, value]) =>
					(sortedAttributes[escapeQuotes(key.toString())] = escapeQuotes(value.toString())),
			);
		el_string += ":";
		el_string += Object.entries(sortedAttributes)
			.map(([key, value]) => `${key}="${value}"`)
			.join("");
		return el_string;
	});
	return ret.join(";");
}

function extractElements(elements: Properties[]): PHElement[] {
	return elements.map((el) => {
		const attributes: { [id: string]: any } = {};
		const response = {
			text: el["$el_text"]?.slice(0, 400),
			tag_name: el["tag_name"],
			href: el["attr__href"]?.slice(0, 2048),
			attr_class: extractAttrClass(el),
			attr_id: el["attr__id"],
			nth_child: el["nth_child"],
			nth_of_type: el["nth_of_type"],
			attributes,
		};

		Object.entries(el)
			.filter(([key]) => key.indexOf("attr__") === 0)
			.forEach(([key, value]) => (response.attributes[key] = value));
		return response;
	});
}

function extractAttrClass(el: Properties): PHElement["attr_class"] {
	const attr_class = el["attr__class"];
	if (!attr_class) {
		return undefined;
	} else if (isArray(attr_class)) {
		return attr_class;
	} else {
		return splitClassString(attr_class);
	}
}
