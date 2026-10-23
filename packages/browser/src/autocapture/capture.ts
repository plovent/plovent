/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/autocapture.ts (`Autocapture`) and
 * autocapture-config.ts: clicks, changes and submits captured as
 * `$autocapture`, rage clicks as `$rageclick`, and, where asked, cut, copy
 * and paste as `$copy_autocapture`.
 *
 * Changed for Plovent:
 * - This is the part `autocapture()` loads with a dynamic import, once the
 *   project's remote config lets it capture (index.ts), so a page that does
 *   not autocapture never downloads it.
 * - `$elements_chain` alone is sent from the start, where posthog-js also
 *   sends the deprecated `$elements` until remote config's
 *   `elementsChainAsString` says not to; Plovent's remote config always does.
 * - `ph-no-capture` and `ph-sensitive` have Plovent's equivalents,
 *   `plovent-no-capture` and `plovent-sensitive`.
 * - A page marked sensitive on its `<html>` or `<body>` keeps a recovered
 *   click, as it keeps any other, with what was clicked dropped
 *   (`pageMarked`); posthog-js drops the click.
 * - posthog-js's element selectors (`setElementSelectors`, the
 *   `$element_selectors` property), which its surveys and product tours
 *   set, are kept, though nothing here sets them yet.
 */

import type { Client, DeepReadonly, Disposable, RemoteConfigResult } from "../common/index.ts";
import {
	DEFAULT_AUTOCAPTURE_IGNORE_LIST,
	elementMatchesCSSSelector,
	getClassNames,
	getEventTarget,
	hasPrivacyClass,
	isSensitiveElement,
	makeSafeText,
	MAX_DOM_ANCESTOR_DEPTH,
	shouldCaptureDomEvent,
	shouldCaptureElement,
	shouldCaptureRageclick,
} from "../dom/autocapture-utils.ts";
import { isElementNode, isShadowRoot, isTag, isTextNode } from "../dom/element-utils.ts";
import { autocapturePropertiesForElement } from "../dom/elements.ts";
import { RageClick, rageclickConfig } from "../dom/rageclick.ts";
import type { AutocaptureConfig as DomAutocaptureConfig, RageclickConfig } from "../dom/types.ts";
import { globals } from "../web/globals.ts";
import { addEventListener, isFunction, isNull } from "../web/helpers.ts";
import { AUTOCAPTURE_DISABLED_SERVER_SIDE, type AutocaptureOptions } from "./options.ts";

const COPY_AUTOCAPTURE_EVENT = "$copy_autocapture";

const isBoolean = (x: unknown): x is boolean =>
	Object.prototype.toString.call(x) === "[object Boolean]";

/** posthog-js's autocapture-config.ts: the settings autocapture reads, refreshed as it runs. */
export interface AutocaptureConfig extends DomAutocaptureConfig {
	enabled: boolean;
	rageclick: boolean | RageclickConfig;
	maskAllElementAttributes: boolean;
	maskAllText: boolean;
	disableCaptureUrlHashes: boolean;
	getCurrentUrl?: ((defaultUrl: string) => string) | undefined;
	/** Start without waiting for remote config: posthog-js's for a client that asks for none. */
	remoteRequestsDisabled: boolean;
}

export interface AutocaptureConfigSource {
	refresh(config: AutocaptureConfig): void;
}

export class DomAutocapture {
	readonly name = "autocapture";
	_initialized: boolean = false;
	_isDisabledServerSide: boolean | null = null;
	_hasReceivedConfigResponse: boolean = false;
	_elementSelectors: Set<string> | null;
	private _elementSelectorsByOwner = new Map<object, Set<string>>();
	rageclicks: RageClick;
	/** Send `$elements_chain` alone: Plovent's default; posthog-js's once remote config asks. */
	_elementsChainAsString = true;
	private _client?: Client | undefined;
	private readonly _config: AutocaptureConfig = {
		enabled: false,
		rageclick: false,
		maskAllElementAttributes: false,
		maskAllText: false,
		disableCaptureUrlHashes: false,
		remoteRequestsDisabled: false,
	};
	private _remoteConfigSubscription?: Disposable | undefined;
	private _domEventHandler?: EventListener | undefined;
	private _copiedTextHandler?: EventListener | undefined;
	private _disposed = false;
	private _pointerDown?:
		| {
				target: Element;
				excluded: boolean;
				id: number;
				x: number;
				y: number;
				released: boolean;
				distinctId: string | undefined;
		  }
		| undefined;
	private _pointerExpiry?: ReturnType<typeof setTimeout> | undefined;

	private _clearPointer(): void {
		this._pointerDown = undefined;
		clearTimeout(this._pointerExpiry);
		this._pointerExpiry = undefined;
	}

	private _isExcludedPointerTarget(target: Element): boolean {
		if (!shouldCaptureElement(target)) return true;

		const ignorelist =
			this._refreshConfig().css_selector_ignorelist ?? DEFAULT_AUTOCAPTURE_IGNORE_LIST;
		const seen = new Set<Element>();
		let el: Element | null = target;
		while (el) {
			if (seen.size >= MAX_DOM_ANCESTOR_DEPTH || seen.has(el)) return true;
			seen.add(el);
			const current = el;
			const classes = getClassNames(current);
			// The page's own sensitive mark keeps the click, its text and attributes dropped.
			const page = isTag(current, "html") || isTag(current, "body");
			if (
				hasPrivacyClass(classes, "no-capture") ||
				(!page && hasPrivacyClass(classes, "sensitive")) ||
				isSensitiveElement(current) ||
				ignorelist.some((selector) => elementMatchesCSSSelector(current, selector))
			) {
				return true;
			}
			const parent: ParentNode | null = el.parentNode;
			el = isShadowRoot(parent)
				? parent.host
				: parent && isElementNode(parent as Node)
					? (parent as Element)
					: null;
		}
		return false;
	}

	private _trackPointer(e: PointerEvent): void {
		if (!this.isEnabled || e.type === "pointercancel") {
			this._clearPointer();
			return;
		}
		if (e.type === "pointerdown") {
			this._clearPointer();
			const target = getEventTarget(e);
			if (e.isPrimary && e.button === 0 && !e.ctrlKey && target && isElementNode(target)) {
				this._pointerDown = {
					target,
					excluded: this._isExcludedPointerTarget(target),
					id: e.pointerId,
					x: e.clientX,
					y: e.clientY,
					released: false,
					distinctId: this._client?.distinctId,
				};
			}
			return;
		}
		const down = this._pointerDown;
		if (!down) return;
		if (
			e.pointerId !== down.id ||
			Math.abs(e.clientX - down.x) > 5 ||
			Math.abs(e.clientY - down.y) > 5
		) {
			this._clearPointer();
		} else if (e.type === "pointerup") {
			down.released = true;
			// The matching click follows pointerup. Never retain an origin for a later gesture.
			this._pointerExpiry = setTimeout(() => this._clearPointer(), 0);
		}
	}

	private _recoverClickTarget(e: PointerEvent): Element | null | undefined {
		const down = this._pointerDown;
		this._clearPointer();
		const target = getEventTarget(e);
		if (
			down?.released &&
			down.target.isConnected &&
			down.distinctId === this._client?.distinctId &&
			e.pointerId === down.id &&
			(e.detail > 0 || e.pointerType === "touch" || e.pointerType === "pen") &&
			e.button === 0 &&
			Math.abs(e.clientX - down.x) <= 5 &&
			Math.abs(e.clientY - down.y) <= 5 &&
			target &&
			(isTag(target, "html") || isTag(target, "body"))
		) {
			// DOM changes after pointerdown must not erase the origin's privacy exclusions.
			if (down.excluded) return null;

			// The origin's normal checks stop at body. Recovery must also respect
			// opt-outs on the actual root hit by the click, including html. A root
			// marked sensitive keeps the click, as the main path keeps it, with what
			// was clicked dropped (`pageMarked`).
			const ignorelist =
				this._refreshConfig().css_selector_ignorelist ?? DEFAULT_AUTOCAPTURE_IGNORE_LIST;
			const document = globals.document;
			const excludedRoot = [target, document?.documentElement, document?.body].some((root) => {
				if (!root) return false;
				return (
					hasPrivacyClass(getClassNames(root), "no-capture") ||
					isSensitiveElement(root) ||
					ignorelist.some((selector) => elementMatchesCSSSelector(root, selector))
				);
			});
			if (excludedRoot) return null;
			return down.target;
		}
		return undefined;
	}

	constructor(private readonly _configSource: AutocaptureConfigSource) {
		this._configSource.refresh(this._config);
		this.rageclicks = new RageClick(this._config.rageclick);
		this._elementSelectors = null;
	}

	setup(client: Client): void {
		this._compileUrlPatterns();
		this._client = client;
		const subscription = client.onRemoteConfig((result) => this.onRemoteConfig(result));
		if (this._disposed) {
			subscription.dispose();
			return;
		}
		this._remoteConfigSubscription = subscription;
		this.startIfEnabled();
	}

	dispose(): void {
		if (this._disposed) {
			return;
		}
		this._disposed = true;
		this._client = undefined;
		this._remoteConfigSubscription?.dispose();
		this._remoteConfigSubscription = undefined;
		this._elementSelectorsByOwner.clear();
		this._elementSelectors = null;
		this._removeDomEventHandlers();
	}

	private _refreshConfig(): Readonly<AutocaptureConfig> {
		this._configSource.refresh(this._config);
		return this._config;
	}

	private _compileUrlPatterns(): Readonly<AutocaptureConfig> {
		this._refreshConfig();
		this._config.url_allowlist = this._config.url_allowlist?.map((url) => new RegExp(url));
		this._config.url_ignorelist = this._config.url_ignorelist?.map((url) => new RegExp(url));
		return this._config;
	}

	_addDomEventHandlers(): void {
		if (!this.isBrowserSupported()) {
			this._client?.logger.info(
				"Disabling Automatic Event Collection because this browser is not supported",
			);
			return;
		}

		const window = globals.window;
		const document = globals.document;
		if (!window || !document) {
			return;
		}

		const handler = (this._domEventHandler = (e: Event) => {
			e = e || (window as any)?.event;
			try {
				if (e.type === "blur") {
					this._clearPointer();
					return;
				}
				if (e.type.indexOf("pointer") === 0) {
					this._trackPointer(e as PointerEvent);
					return;
				}
				const target = e.type === "click" ? this._recoverClickTarget(e as PointerEvent) : undefined;
				if (isNull(target)) return;
				this._captureEvent(e, "$autocapture", target);
			} catch (error) {
				this._client?.logger.error("Failed to capture event", error);
			}
		});

		addEventListener(window, "blur", handler);
		addEventListener(document, "submit", handler, { capture: true });
		addEventListener(document, "change", handler, { capture: true });
		addEventListener(document, "click", handler, { capture: true });
		for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
			addEventListener(document, type, handler, { capture: true });
		}

		if (this._refreshConfig().capture_copied_text) {
			const copiedTextHandler = (this._copiedTextHandler = (e: Event) => {
				e = e || (window as any)?.event;
				try {
					this._captureEvent(e, COPY_AUTOCAPTURE_EVENT);
				} catch (error) {
					this._client?.logger.error("Failed to capture clipboard event", error);
				}
			});

			addEventListener(document, "copy", copiedTextHandler, { capture: true });
			addEventListener(document, "cut", copiedTextHandler, { capture: true });
			addEventListener(document, "paste", copiedTextHandler, { capture: true });
		}
	}

	private _removeDomEventHandlers(): void {
		this._clearPointer();
		const window = globals.window;
		const document = globals.document;
		if (this._domEventHandler) {
			window?.removeEventListener("blur", this._domEventHandler);
			for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
				document?.removeEventListener(type, this._domEventHandler, true);
			}
			document?.removeEventListener("submit", this._domEventHandler, true);
			document?.removeEventListener("change", this._domEventHandler, true);
			document?.removeEventListener("click", this._domEventHandler, true);
			this._domEventHandler = undefined;
		}
		if (this._copiedTextHandler) {
			document?.removeEventListener("copy", this._copiedTextHandler, true);
			document?.removeEventListener("cut", this._copiedTextHandler, true);
			document?.removeEventListener("paste", this._copiedTextHandler, true);
			this._copiedTextHandler = undefined;
		}
		this._initialized = false;
	}

	public startIfEnabled(): void {
		if (!this.isEnabled) {
			this._clearPointer();
		}
		if (!this._disposed && this._client && this.isEnabled && !this._initialized) {
			this._addDomEventHandlers();
			this._initialized = true;
		}
	}

	public onRemoteConfig(result: DeepReadonly<RemoteConfigResult>): void {
		if (this._disposed) {
			return;
		}
		this._hasReceivedConfigResponse = true;
		if (!result.ok) {
			// Failed fetch = opt-out unknown: keep the last known persisted server
			// value instead of defaulting to enabled, so a network error cannot turn
			// autocapture on for an opted-out project. No persistence write.
			this.startIfEnabled();
			return;
		}

		const response = result.config as Readonly<Record<string, unknown>>;
		if (response.elementsChainAsString) {
			this._elementsChainAsString = !!response.elementsChainAsString;
		}

		// A missing autocapture_opt_out carries no opt-out information:
		// keep the last known server value, as with a failed fetch.
		const optOut = response["autocapture_opt_out"];
		if (isBoolean(optOut)) {
			this._client?.kv.set(AUTOCAPTURE_DISABLED_SERVER_SIDE, optOut);
			// store this in-memory in case persistence is disabled
			this._isDisabledServerSide = optOut;
		}
		this.startIfEnabled();
	}

	public setElementSelectors(selectors: Set<string>, owner: object = this): void {
		if (this._disposed) {
			return;
		}
		if (selectors.size) {
			this._elementSelectorsByOwner.set(owner, new Set(selectors));
		} else {
			this._elementSelectorsByOwner.delete(owner);
		}
		// Survey and product-tour actions can watch the same selector independently.
		const combined = new Set<string>();
		this._elementSelectorsByOwner.forEach((contribution) => {
			contribution.forEach((selector) => combined.add(selector));
		});
		this._elementSelectors = combined;
	}

	public getElementSelectors(
		element: Element | null,
		additionalElement?: Element,
	): string[] | null {
		const elementSelectors: string[] = [];

		this._elementSelectors?.forEach((selector) => {
			const matchedElements = globals.document?.querySelectorAll(selector);
			matchedElements?.forEach((matchedElement: Element) => {
				if (
					(element === matchedElement || additionalElement === matchedElement) &&
					!elementSelectors.includes(selector)
				) {
					elementSelectors.push(selector);
				}
			});
		});

		return elementSelectors;
	}

	public get isEnabled(): boolean {
		if (this._disposed) {
			return false;
		}
		const persistedServerDisabled = this._client?.kv.get<boolean>(AUTOCAPTURE_DISABLED_SERVER_SIDE);
		const memoryDisabled = this._isDisabledServerSide;

		const config = this._refreshConfig();
		// Cached enablement may be stale. Wait for the initial config outcome unless
		// remote requests are disabled; failures still use the last known server value.
		if (!config.remoteRequestsDisabled && !this._hasReceivedConfigResponse) {
			return false;
		}

		// The no-remote-config bypass only applies while no config outcome has arrived;
		// once a response (or failure) has been seen, an unknown opt-out stays off.
		const clientConfigOnly = config.remoteRequestsDisabled && !this._hasReceivedConfigResponse;
		if (isNull(memoryDisabled) && !isBoolean(persistedServerDisabled) && !clientConfigOnly) {
			// We only enable if we know that the server has not disabled it
			return false;
		}

		const disabledServer = this._isDisabledServerSide ?? !!persistedServerDisabled;
		const disabledClient = !config.enabled;
		return !disabledClient && !disabledServer;
	}

	private _captureEvent(
		e: Event,
		eventName: string = "$autocapture",
		targetOverride?: Element,
	): boolean | void {
		if (!this.isEnabled) {
			this._clearPointer();
			return;
		}

		let target = targetOverride || getEventTarget(e);
		if (isTextNode(target)) {
			// defeat Safari bug (see: http://www.quirksmode.org/js/events_properties.html)
			target = (target.parentNode || null) as Element | null;
		}

		const config = this._compileUrlPatterns();
		if (
			eventName === "$autocapture" &&
			e.type === "click" &&
			typeof MouseEvent !== "undefined" &&
			e instanceof MouseEvent
		) {
			if (
				!!config.rageclick &&
				this.rageclicks?.isRageClick(e.clientX, e.clientY, e.timeStamp || new Date().getTime())
			) {
				if (shouldCaptureRageclick(target, config.rageclick)) {
					this._captureEvent(e, "$rageclick", targetOverride);
				}
			}
		}

		const isClipboardAutocapture = eventName === COPY_AUTOCAPTURE_EVENT;
		const eventConfig = isClipboardAutocapture
			? { ...config, dom_event_allowlist: undefined }
			: config;
		if (
			target &&
			shouldCaptureDomEvent(
				target,
				e,
				eventConfig,
				// mostly this cares about the target element, but for clipboard events we want some of
				// its work without insisting on the target element's type
				isClipboardAutocapture,
				// nor restricting clipboard checks to clicks
				isClipboardAutocapture ? ["copy", "cut", "paste"] : undefined,
				{ config: { get_current_url: config.getCurrentUrl } },
			)
		) {
			const {
				props,
				explicitNoCapture,
				target: attributedTarget,
			} = autocapturePropertiesForElement(target, {
				e,
				maskAllElementAttributes: config.maskAllElementAttributes,
				maskAllText: config.maskAllText,
				elementAttributeIgnoreList: config.element_attribute_ignorelist,
				elementsChainAsString: this._elementsChainAsString,
				disableCaptureUrlHashes: config.disableCaptureUrlHashes,
			});

			if (explicitNoCapture) {
				return false;
			}

			const elementSelectors = this.getElementSelectors(target, attributedTarget);
			if (elementSelectors && elementSelectors.length > 0) {
				props["$element_selectors"] = elementSelectors;
			}

			if (eventName === COPY_AUTOCAPTURE_EVENT) {
				const clipType = e.type || "clipboard";

				// Don't add the contents for paste events, as usually the page emits an input change with the new value
				if (clipType !== "paste") {
					const selectedText = globals.window?.getSelection()?.toString();
					const selectedContent = makeSafeText(selectedText);
					if (!selectedContent) {
						return false;
					}
					props["$selected_content"] = selectedContent;
					props["$clipboard_text_length"] = selectedText?.length ?? 0;
				}
				props["$copy_type"] = clipType;
			}

			this._client?.capture(eventName, props);
			return true;
		}
	}

	isBrowserSupported(): boolean {
		return isFunction(globals.document?.querySelectorAll);
	}
}

/** posthog-js's `BrowserAutocaptureConfigSource`, from `autocapture()`'s options. */
export function configSourceFor(options: AutocaptureOptions): AutocaptureConfigSource {
	const rageclick = rageclickConfig(options.rageclick);
	return {
		refresh(target) {
			target.enabled = true;
			target.rageclick = rageclick;
			target.maskAllElementAttributes = options.maskAllElementAttributes === true;
			target.maskAllText = options.maskAllText === true;
			target.disableCaptureUrlHashes = options.disableCaptureUrlHashes === true;
			target.getCurrentUrl = options.getCurrentUrl;
			target.remoteRequestsDisabled = options.waitForRemoteConfig === false;
			target.url_allowlist = options.urlAllowlist;
			target.url_ignorelist = options.urlIgnorelist;
			target.dom_event_allowlist = options.domEventAllowlist;
			target.element_allowlist = options.elementAllowlist;
			target.css_selector_allowlist = options.cssSelectorAllowlist;
			target.css_selector_ignorelist = options.cssSelectorIgnorelist;
			target.element_attribute_ignorelist = options.elementAttributeIgnorelist;
			target.capture_copied_text = options.captureCopiedText;
		},
	};
}

/** Autocapture, made as `autocapture()` loads it: what index.ts imports. */
export const createAutocapture = (options: AutocaptureOptions): DomAutocapture =>
	new DomAutocapture(configSourceFor(options));
