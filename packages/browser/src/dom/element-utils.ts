/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-common/src/utils/element-utils.ts, with the
 * toolbar's id and class from packages/browser-common/src/constants.ts.
 *
 * Changed for Plovent: `isElementInToolbar` asks whether `Element` exists
 * before using it, so these can be loaded where there is no DOM.
 */

/** PostHog's toolbar: nothing inside it is captured. */
export const TOOLBAR_ID = "__POSTHOG_TOOLBAR__";
export const TOOLBAR_CONTAINER_CLASS = "toolbar-global-fade-container";

// Node.nodeType integer constants, used directly rather than through the
// global `Node`, which may not exist where this loads.
const NODE_TYPE_ELEMENT = 1;
const NODE_TYPE_TEXT = 3;
const NODE_TYPE_DOCUMENT_FRAGMENT = 11;

export function isElementInToolbar(el: EventTarget | null): boolean {
	if (typeof Element !== "undefined" && el instanceof Element) {
		return el.id === TOOLBAR_ID || !!el.closest?.("." + TOOLBAR_CONTAINER_CLASS);
	}
	return false;
}

/** Whether a node is an element (`Node.ELEMENT_NODE`). */
export function isElementNode(el: Node | Element | undefined | null): el is Element {
	return !!el && el.nodeType === NODE_TYPE_ELEMENT;
}

/**
 * Whether an element has a tag, by its name rather than by reference, which a
 * polyfilled element would not match.
 */
export function isTag(el: Element | undefined | null, tag: string): el is HTMLElement {
	return !!el && !!el.tagName && el.tagName.toLowerCase() === tag.toLowerCase();
}

/** Whether a node is text (`Node.TEXT_NODE`). */
export function isTextNode(el: Element | undefined | null): el is HTMLElement {
	return !!el && el.nodeType === NODE_TYPE_TEXT;
}

/**
 * Whether a node is a shadow root: a document fragment with an element as its
 * `host`. A plain fragment, such as a `<template>`'s content, has none.
 */
export function isShadowRoot(el: Node | ParentNode | undefined | null): el is ShadowRoot {
	return (
		!!el && el.nodeType === NODE_TYPE_DOCUMENT_FRAGMENT && isElementNode((el as ShadowRoot).host)
	);
}
