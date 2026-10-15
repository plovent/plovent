/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/autocapture.ts, its functions: what an
 * autocaptured element, and its ancestors, are as event properties
 * (`$elements_chain`, `$el_text`, `$external_click_url` and an element's
 * `data-ph-capture-attribute-*`). Dead-click capture reads them too.
 *
 * Changed for plovent:
 * - `ph-no-capture` has plovent's equivalent, `plovent-no-capture`, and
 *   `data-ph-capture-attribute-<name>` plovent's
 *   `data-plovent-capture-attribute-<name>`.
 * - A page marked sensitive on its `<html>` or `<body>` (`pageMarked`),
 *   which posthog-js's checks stop below, keeps its clicks with every
 *   element's text and attributes dropped; one marked not to capture
 *   captures none.
 * - `$elements`, the deprecated array, goes with `$elements_chain` only where
 *   the caller asks for it (`elementsChainAsString: false`), as posthog-js
 *   does before remote config says otherwise. plovent's own callers send the
 *   chain alone, which is what plovent reads.
 */

import { globals } from "../web/globals.ts";
import { each, extend, stripUrlHash } from "../web/helpers.ts";
import { convertToURL } from "../web/request-utils.ts";
import {
	autocaptureCompatibleElements,
	getClassNames,
	getDirectAndNestedSpanText,
	getElementsChainString,
	getSafeText,
	hasPrivacyClass,
	isAngularStyleAttr,
	isSensitiveElement,
	MAX_DOM_ANCESTOR_DEPTH,
	pageMarked,
	shouldCaptureElement,
	shouldCaptureValue,
	splitClassString,
} from "./autocapture-utils.ts";
import { isElementNode, isShadowRoot, isTag } from "./element-utils.ts";
import type { Properties } from "./types.ts";

/** The attribute prefixes whose values an element adds to its event, PostHog's and plovent's. */
const CAPTURE_ATTRIBUTE_PREFIXES = [
	"data-ph-capture-attribute-",
	"data-plovent-capture-attribute-",
];

function limitText(length: number, text: string): string {
	if (text.length > length) {
		return text.slice(0, length) + "...";
	}
	return text;
}

export function getAugmentPropertiesFromElement(elem: Element): Properties {
	const shouldCaptureEl = shouldCaptureElement(elem);
	if (!shouldCaptureEl) {
		return {};
	}

	const props: Properties = {};

	each(elem.attributes, (attr: Attr) => {
		const prefix = attr.name
			? CAPTURE_ATTRIBUTE_PREFIXES.find((candidate) => attr.name.indexOf(candidate) === 0)
			: undefined;
		if (prefix) {
			const propertyKey = attr.name.replace(prefix, "");
			const propertyValue = attr.value;
			if (propertyKey && propertyValue && shouldCaptureValue(propertyValue)) {
				props[propertyKey] = propertyValue;
			}
		}
	});

	return props;
}

export function previousElementSibling(el: Element): Element | null {
	if (el.previousElementSibling) {
		return el.previousElementSibling;
	}
	let _el: Element | null = el;
	do {
		_el = _el.previousSibling as Element | null; // a ChildNode, an Element's parent class
	} while (_el && !isElementNode(_el));
	return _el;
}

export function getDefaultProperties(eventType: string): Properties {
	return {
		$event_type: eventType,
		$ce_version: 1,
	};
}

export function getPropertiesFromElement(
	elem: Element,
	maskAllAttributes: boolean,
	maskText: boolean,
	elementAttributeIgnorelist: string[] | undefined,
	disableCaptureUrlHashes: boolean = false,
): Properties {
	const tag_name = elem.tagName.toLowerCase();
	const props: Properties = {
		tag_name: tag_name,
	};
	if (autocaptureCompatibleElements.indexOf(tag_name) > -1 && !maskText) {
		if (tag_name.toLowerCase() === "a" || tag_name.toLowerCase() === "button") {
			props["$el_text"] = limitText(1024, getDirectAndNestedSpanText(elem));
		} else {
			props["$el_text"] = limitText(1024, getSafeText(elem));
		}
	}

	const classes = getClassNames(elem);
	if (!maskAllAttributes && !elementAttributeIgnorelist?.includes("class") && classes.length > 0)
		props["classes"] = classes.filter((c) => c !== "");

	each(elem.attributes, (attr: Attr) => {
		// Only capture attributes we know are safe
		if (isSensitiveElement(elem) && ["name", "id", "class", "aria-label"].indexOf(attr.name) === -1)
			return;

		if (elementAttributeIgnorelist?.includes(attr.name)) return;

		if (!maskAllAttributes && shouldCaptureValue(attr.value) && !isAngularStyleAttr(attr.name)) {
			let value = attr.value;
			if (attr.name === "class") {
				// an attribute can hold line breaks, which the class string must not
				value = splitClassString(value).join(" ");
			}
			props["attr__" + attr.name] = limitText(
				1024,
				attr.name === "href" && disableCaptureUrlHashes ? stripUrlHash(value) : value,
			);
		}
	});

	let nthChild = 1;
	let nthOfType = 1;
	let currentElem: Element | null = elem;
	while ((currentElem = previousElementSibling(currentElem))) {
		nthChild++;
		if (currentElem.tagName === elem.tagName) {
			nthOfType++;
		}
	}
	props["nth_child"] = nthChild;
	props["nth_of_type"] = nthOfType;

	return props;
}

export function autocapturePropertiesForElement(
	target: Element,
	{
		e,
		maskAllElementAttributes,
		maskAllText,
		elementAttributeIgnoreList,
		elementsChainAsString,
		disableCaptureUrlHashes,
	}: {
		e: Event;
		maskAllElementAttributes: boolean;
		maskAllText: boolean;
		elementAttributeIgnoreList?: string[] | undefined;
		elementsChainAsString: boolean;
		disableCaptureUrlHashes: boolean;
	},
): { props: Properties; explicitNoCapture?: boolean; target?: Element } {
	if (!isElementNode(target)) {
		return { props: {} };
	}

	const targetElementList: Element[] = [target];
	const seen = new Set<Node>([target]);
	let curEl: Element = target;
	while (curEl.parentNode && !isTag(curEl, "body")) {
		// bail out of abnormally deep or cyclic (patched parentNode) ancestor chains
		if (targetElementList.length >= MAX_DOM_ANCESTOR_DEPTH) {
			break;
		}
		if (isShadowRoot(curEl.parentNode)) {
			const host = curEl.parentNode.host;
			if (seen.has(host)) {
				break;
			}
			seen.add(host);
			targetElementList.push(host);
			curEl = host;
			continue;
		}
		if (!isElementNode(curEl.parentNode as Node)) {
			break;
		}
		if (seen.has(curEl.parentNode)) {
			break;
		}
		seen.add(curEl.parentNode);
		targetElementList.push(curEl.parentNode as Element);
		curEl = curEl.parentNode as Element;
	}

	// Keep the original path for privacy and selector checks, but attribute icon clicks
	// to their enclosing control rather than an SVG implementation detail.
	const controlIndex =
		e.type === "click" && target.namespaceURI === "http://www.w3.org/2000/svg"
			? targetElementList.findIndex((el) => isTag(el, "button") || isTag(el, "a"))
			: -1;
	if (controlIndex > 0) {
		maskAllText =
			maskAllText ||
			targetElementList
				.slice(0, controlIndex + 1)
				.some((el) => !shouldCaptureElement(el) || isSensitiveElement(el));
	}

	// A page marked sensitive as a whole keeps the click, and nothing of what was clicked.
	const pageSensitive = pageMarked(target, "sensitive");
	if (pageSensitive) {
		maskAllText = true;
		maskAllElementAttributes = true;
	}

	const elementsJson: Properties[] = [];
	const autocaptureAugmentProperties: Properties = {};
	let href: string | false = false;
	let explicitNoCapture = pageMarked(target, "no-capture");

	each(targetElementList, (el: Element) => {
		const shouldCaptureEl = shouldCaptureElement(el);

		// if the element or a parent element is an anchor tag
		// include the href as a property
		if (
			isTag(el, "a") &&
			!maskAllElementAttributes &&
			!elementAttributeIgnoreList?.includes("href")
		) {
			const hrefAttr = el.getAttribute("href");
			href =
				shouldCaptureEl && !!hrefAttr && shouldCaptureValue(hrefAttr)
					? disableCaptureUrlHashes
						? stripUrlHash(hrefAttr)
						: hrefAttr
					: false;
		}

		// an element, or one above it, marked `ph-no-capture` or `plovent-no-capture` is never captured
		const classes = getClassNames(el);
		if (hasPrivacyClass(classes, "no-capture")) {
			explicitNoCapture = true;
		}

		elementsJson.push(
			getPropertiesFromElement(
				el,
				maskAllElementAttributes,
				maskAllText,
				elementAttributeIgnoreList,
				disableCaptureUrlHashes,
			),
		);

		const augmentProperties = pageSensitive ? {} : getAugmentPropertiesFromElement(el);
		each(augmentProperties, (value, key) => {
			// Elements are ordered from the target to its ancestors, so retain the closest value.
			if (!Object.prototype.hasOwnProperty.call(autocaptureAugmentProperties, key)) {
				autocaptureAugmentProperties[key] = value;
			}
		});
	});

	if (explicitNoCapture) {
		return { props: {}, explicitNoCapture };
	}

	if (controlIndex > 0) {
		target = targetElementList[controlIndex] as Element;
		elementsJson.splice(0, controlIndex);
	}

	const first = elementsJson[0] as Properties;
	if (!maskAllText) {
		// a button's or anchor's text includes the text of the spans inside it
		if (isTag(target, "a") || isTag(target, "button")) {
			first["$el_text"] = getDirectAndNestedSpanText(target);
		} else {
			first["$el_text"] = getSafeText(target);
		}
	}

	let externalHref: string | undefined;
	if (href) {
		first["attr__href"] = href;
		const hrefHost = convertToURL(href)?.host;
		const locationHost = globals.window?.location?.host;
		if (hrefHost && locationHost && hrefHost !== locationHost) {
			externalHref = href;
		}
	}

	const props = extend(
		getDefaultProperties(e.type),
		// the deprecated $elements only where asked for
		!elementsChainAsString ? { $elements: elementsJson } : {},
		// always $elements_chain, which plovent reads
		{ $elements_chain: getElementsChainString(elementsJson) },
		first?.["$el_text"] ? { $el_text: first["$el_text"] } : {},
		externalHref && e.type === "click" ? { $external_click_url: externalHref } : {},
		autocaptureAugmentProperties,
	);

	return { props, target };
}
