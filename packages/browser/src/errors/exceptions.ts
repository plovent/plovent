/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/posthog-exceptions.ts.
 *
 * Changed for plovent:
 * - The sender is handed what it decides by (the suppression rules, whether
 *   browser extensions' exceptions are kept) rather than reading posthog-js's
 *   persistence; the extension keeps those (`index.ts`).
 * - There is no check for posthog-js's own CDN scripts: this library is
 *   bundled into the site, not loaded from a CDN of its own.
 * - Exception steps (breadcrumbs) are not ported.
 */

import { ErrorPropertiesBuilder } from "./error-properties-builder.ts";
import {
	DOMExceptionCoercer,
	ErrorCoercer,
	ErrorEventCoercer,
	EventCoercer,
	ObjectCoercer,
	PrimitiveCoercer,
	PromiseRejectionEventCoercer,
	StringCoercer,
} from "./coercers/index.ts";
import { createDefaultStackParser } from "./parsers/index.ts";
import { type PropertyOperator, propertyComparisons } from "./property-matching.ts";
import { getInjectedReleaseId } from "./release.ts";
import { isArray, isNullish, isString } from "./type-utils.ts";
import type { ExceptionList } from "./types.ts";

/** One value of a suppression rule, as plovent's remote config sends it (`errorTracking.suppressionRules`). */
export interface SuppressionRuleValue {
	key: string;
	value: string | string[];
	operator: PropertyOperator;
	type?: string;
}

/** A suppression rule: an exception matching it is not sent. */
export interface SuppressionRule {
	type: "AND" | "OR";
	values: SuppressionRuleValue[];
}

// Safari masks the URL of extension content scripts as `webkit-masked-url://hidden/`. It masks
// some of the page's own scripts the same way, so a masked frame alone does not prove the
// exception came from an extension (see _isExtensionException).
const MASKED_URL_PREFIX = "webkit-masked-url:";

const MASKED_EXTENSION_EXCEPTION_VALUE = [
	{ value: "isolatedAPI.contexts.topHostname", exact: false },
	{ value: "No response from target", exact: true },
];

// Browser extensions serve their content scripts from these schemes. `safari-extension:` and
// `safari-web-extension:` are synthesised by the stack parser (see extractSafariExtensionDetails)
// rather than being real URLs, but they mark the frame just as definitively.
const EXTENSION_URL_PREFIXES = [
	"chrome-extension://",
	"moz-extension://",
	"safari-extension:",
	"safari-web-extension:",
	MASKED_URL_PREFIX,
];

// Some mobile browsers inject their own user scripts into every page. These scripts read
// browser-private globals, and when a script runs before its global exists it throws. The
// browser attributes the injected script to the host document, so the frame filename is the
// page URL and EXTENSION_URL_PREFIXES cannot catch it. We match the private global in the
// exception value instead. No page or SDK code references these names.
const INJECTED_BROWSER_SCRIPT_GLOBALS = ["__firefox__", "__gCrWeb"];

export function buildErrorPropertiesBuilder(): ErrorPropertiesBuilder {
	return new ErrorPropertiesBuilder(
		[
			new DOMExceptionCoercer(),
			new PromiseRejectionEventCoercer(),
			new ErrorEventCoercer(),
			new ErrorCoercer(),
			new EventCoercer(),
			new ObjectCoercer(),
			new StringCoercer(),
			new PrimitiveCoercer(),
		],
		createDefaultStackParser(),
	);
}

/** Why an exception was not sent: what the sender's own log says. */
export type DropReason = "suppression_rule" | "browser_extension" | "injected_browser_script";

export interface ExceptionSenderOptions {
	/** Captures the `$exception`; whether it was admitted. */
	capture(properties: Record<string, unknown>): boolean;
	/** The suppression rules in force. */
	suppressionRules(): readonly SuppressionRule[];
	/** Whether browser extensions' exceptions are sent too. */
	captureExtensionExceptions(): boolean;
	/** Told what was dropped and why. */
	dropped?(reason: DropReason): void;
	/** Told that something went wrong. Never console.error: it may be instrumented. */
	failed?(message: string, error: unknown): void;
}

/** posthog-js's `PostHogExceptions.sendExceptionEvent`: an exception's properties, sent unless a rule or a filter drops them. */
export class ExceptionSender {
	private readonly _options: ExceptionSenderOptions;

	constructor(options: ExceptionSenderOptions) {
		this._options = options;
	}

	send(properties: Record<string, unknown>): boolean {
		try {
			const exceptionList = properties.$exception_list;

			if (this._isExceptionList(exceptionList)) {
				if (this._matchesSuppressionRule(exceptionList)) {
					this._options.dropped?.("suppression_rule");
					return false;
				}

				const keepExtensions = this._options.captureExtensionExceptions();
				if (!keepExtensions && this._isExtensionException(exceptionList)) {
					this._options.dropped?.("browser_extension");
					return false;
				}

				if (!keepExtensions && this._isInjectedBrowserScriptException(exceptionList)) {
					this._options.dropped?.("injected_browser_script");
					return false;
				}
			}

			const propertiesForExceptionCapture = { ...properties };
			const injectedReleaseId = getInjectedReleaseId();
			if (injectedReleaseId) {
				propertiesForExceptionCapture.$release_id = injectedReleaseId;
			}

			try {
				return this._options.capture(propertiesForExceptionCapture);
			} catch (error) {
				this._options.failed?.(
					"Failed to capture exception event. Dropping this exception.",
					error,
				);
				return false;
			}
		} catch (error) {
			this._options.failed?.("Failed to process exception event. Ignoring this exception.", error);
			return false;
		}
	}

	private _matchesSuppressionRule(exceptionList: ExceptionList): boolean {
		if (exceptionList.length === 0) {
			return false;
		}

		try {
			const exceptionValues = exceptionList.reduce(
				(acc, { type, value }) => {
					if (isString(type) && type.length > 0) {
						acc.$exception_types.push(type);
					}
					if (isString(value) && value.length > 0) {
						acc.$exception_values.push(value);
					}
					return acc;
				},
				{
					$exception_types: [] as string[],
					$exception_values: [] as string[],
				},
			);

			return this._options.suppressionRules().some((rule) => {
				const results = rule.values.map((v) => {
					const compare: ((targets: string[], values: string[]) => boolean) | undefined =
						propertyComparisons[v.operator];
					const values: string[] | undefined =
						v.key === "$exception_types" || v.key === "$exception_values"
							? exceptionValues[v.key]
							: undefined;

					if (!compare || !values) {
						return false;
					}

					const targets = isArray(v.value) ? (v.value as string[]) : [v.value as string];
					return targets.length > 0 ? compare(targets, values) : false;
				});
				return rule.type === "OR" ? results.some(Boolean) : results.every(Boolean);
			});
		} catch (error) {
			// Suppression only ever filters what we capture, so failing to evaluate it must not cost
			// us the exception. Letting this throw reaches the handler in send, which
			// drops the event entirely.
			this._options.failed?.(
				"Failed to evaluate suppression rules. Capturing the exception.",
				error,
			);
			return false;
		}
	}

	private _isExtensionException(exceptionList: ExceptionList): boolean {
		const frames = exceptionList.flatMap((e) => e.stacktrace?.frames ?? []);
		const extensionFrames = frames.filter(
			({ filename }) =>
				!!filename && EXTENSION_URL_PREFIXES.some((prefix) => filename.startsWith(prefix)),
		);
		if (extensionFrames.length === 0) {
			return false;
		}

		// Safari also masks blob, eval'd, and injected application code, so a masked URL alone does
		// not prove the exception came from an extension. For an all-masked stack, require a known
		// extension-only signature and no remaining page frame. Ignore masked frames when checking
		// for page code because the Sentry integration may forward them with `in_app: true`.
		const onlyMaskedExtensionFrames = extensionFrames.every(
			({ filename }) => !!filename && filename.startsWith(MASKED_URL_PREFIX),
		);
		if (onlyMaskedExtensionFrames) {
			const hasKnownExtensionSignature = exceptionList.some(
				({ type, value }) =>
					type === "NoResponse" ||
					(isString(value) &&
						MASKED_EXTENSION_EXCEPTION_VALUE.some(({ value: signature, exact }) =>
							exact ? value === signature : value.includes(signature),
						)),
			);
			return (
				hasKnownExtensionSignature &&
				!frames.some(({ in_app, filename }) => in_app && !filename?.startsWith(MASKED_URL_PREFIX))
			);
		}

		return true;
	}

	private _isInjectedBrowserScriptException(exceptionList: ExceptionList): boolean {
		return exceptionList.some(({ value }) => {
			return (
				isString(value) && INJECTED_BROWSER_SCRIPT_GLOBALS.some((global) => value.includes(global))
			);
		});
	}

	private _isExceptionList(candidate: unknown): candidate is ExceptionList {
		return !isNullish(candidate) && isArray(candidate);
	}
}
