/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-common/src/utils/prototype-utils.ts, with
 * `isNativeFunction` and `isWebKit` from @posthog/core and
 * `isAngularZonePresent` from browser-common's type-utils.ts. Portions of
 * that file derive from getsentry/sentry-javascript (MIT, (c) Functional
 * Software, Inc. dba Sentry) and PostHog's rrweb.
 *
 * The browser's own MutationObserver, which Angular's zone.js (and other
 * patching) would otherwise slow down: from the window where it is native,
 * else from a sandboxed iframe's.
 */

type BrowserWindow = Window & typeof globalThis;

let cached: typeof MutationObserver | undefined;

const isFunction = (x: unknown): x is (...args: any[]) => any => typeof x === "function";

const isNativeFunction = (x: unknown): boolean =>
	isFunction(x) && x.toString().indexOf("[native code]") !== -1;

const isWebKit = (userAgent: string): boolean =>
	userAgent.includes("AppleWebKit") && !userAgent.includes("Chrome");

const isAngularZonePresent = (window: BrowserWindow): boolean => !!(window as any)?.Zone;

export function getNativeMutationObserverImplementation(
	window: BrowserWindow,
): typeof MutationObserver {
	if (cached) {
		return cached;
	}

	let impl = window.MutationObserver;

	if (isNativeFunction(impl) && !isAngularZonePresent(window)) {
		return (cached = impl.bind(window) as typeof MutationObserver);
	}

	const document = window.document;
	if (document && isFunction(document.createElement)) {
		let sandbox: HTMLIFrameElement | undefined;
		let keepSandboxAttached = false;
		try {
			sandbox = document.createElement("iframe");
			sandbox.hidden = true;
			document.head.appendChild(sandbox);
			const contentWindow = sandbox.contentWindow as BrowserWindow | null;
			if (contentWindow?.MutationObserver) {
				impl = contentWindow.MutationObserver;

				// WebKit tears down a detached iframe's ScriptExecutionContext, which drops
				// MutationObserver callbacks from its realm without a word. Keep the iframe
				// for the life of the cached constructor (https://webkit.org/b/179224).
				if (isWebKit(window.navigator?.userAgent ?? "")) {
					sandbox.classList.add("rr-block", "ph-no-capture", "plovent-no-capture");
					keepSandboxAttached = true;
				}
			}
		} catch {
			// no sandbox iframe: the window's own
		} finally {
			if (!keepSandboxAttached && sandbox?.parentNode) {
				sandbox.parentNode.removeChild(sandbox);
			}
		}
	}

	// in tests, an environment may have none at all: leave it uncached
	if (!impl || !isFunction(impl)) {
		return impl;
	}

	return (cached = impl.bind(window) as typeof MutationObserver);
}
