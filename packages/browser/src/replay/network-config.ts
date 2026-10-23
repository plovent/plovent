/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/external/config.ts, and
 * `shouldCaptureValue`'s network checks from
 * packages/browser-common/src/utils/autocapture-utils.ts.
 *
 * What a recording keeps of a network request: headers that carry
 * credentials redacted always; bodies that look like they hold a password, a
 * token, a card or a social security number redacted unless the integrator
 * masks them; nothing over 1 MB; and none of the client's own requests.
 *
 * Changed for Plovent: the client's own requests are told by
 * `Client.isIngestionEndpoint`, its configured hosts with their paths, where
 * posthog-js also leaves out any path starting `/s/`, `/e/` or `/i/` past its
 * API host's, the page's own requests included; and posthog-js's deprecated
 * `maskNetworkRequestFn` is not taken.
 */

import type { CapturedNetworkRequest, NetworkRecordOptions } from "./network-types.ts";

const LOGGER_PREFIX = "[SessionRecording]";

const REDACTED = "redacted";

// the hard ceiling for a recorded request/response body — 1MB, even if a larger limit is configured
export const MAX_PAYLOAD_SIZE_BYTES = 1000000;

// the smallest of the 1MB ceiling or the configured limit if there is one
export function effectivePayloadLimitBytes(
	options: Pick<NetworkRecordOptions, "payloadSizeLimitBytes">,
): number {
	return Math.min(MAX_PAYLOAD_SIZE_BYTES, options.payloadSizeLimitBytes ?? MAX_PAYLOAD_SIZE_BYTES);
}

export const defaultNetworkOptions: Required<NetworkRecordOptions> = {
	initiatorTypes: [
		"audio",
		"beacon",
		"body",
		"css",
		"early-hint",
		"embed",
		"fetch",
		"frame",
		"iframe",
		"icon",
		"image",
		"img",
		"input",
		"link",
		"navigation",
		"object",
		"ping",
		"script",
		"track",
		"video",
		"xmlhttprequest",
	],
	maskRequestFn: (data: CapturedNetworkRequest) => data,
	recordHeaders: false,
	recordBody: false,
	recordInitialRequests: false,
	recordPerformance: false,
	performanceEntryTypeToObserve: [
		// 'event', // This is too noisy as it covers all browser events
		"first-input",
		// 'mark', // Mark is used too liberally. We would need to filter for specific marks
		// 'measure', // Measure is used too liberally. We would need to filter for specific measures
		"navigation",
		"paint",
		"resource",
	],
	payloadSizeLimitBytes: MAX_PAYLOAD_SIZE_BYTES,
	payloadHostDenyList: [
		".lr-ingest.io",
		".ingest.sentry.io",
		".clarity.ms",
		// NB no leading dot here
		// GA4/gtag beacons go to *.google-analytics.com; with Google Signals on they also hit
		// analytics.google.com (region1.analytics.google.com/g/collect), so deny both
		"google-analytics.com",
		"analytics.google.com",
		// New Relic browser agent (bam + bam-cell)
		"nr-data.net",
		// Datadog browser RUM intake
		"datadoghq.com",
		"datadoghq.eu",
		"ddog-gov.com",
		// other third-party analytics / session-replay vendors whose telemetry has no replay value
		"segment.io",
		"rudderstack.com",
		"amplitude.com",
		"mixpanel.com",
		// Hotjar uses both .com and .io for data collection
		"hotjar.com",
		"hotjar.io",
		"fullstory.com",
	],
	streamNetworkBody: false,
};

const HEADER_DENY_LIST = [
	"authorization",
	"x-forwarded-for",
	"authorization",
	"cookie",
	"set-cookie",
	"x-api-key",
	"x-real-ip",
	"remote-addr",
	"forwarded",
	"proxy-authorization",
	"x-csrf-token",
	"x-csrftoken",
	"x-xsrf-token",
];

const PAYLOAD_CONTENT_DENY_LIST = [
	"password",
	"secret",
	"passwd",
	"api_key",
	"apikey",
	"auth",
	"credentials",
	"mysql_pwd",
	"privatekey",
	"private_key",
	"token",
];

// substrings that mark a header as credential-bearing - catches custom names
// (e.g. x-gist-encoded-user-token) that aren't in the exact deny list above
const HEADER_DENY_SUBSTRINGS = [
	"auth",
	"token",
	"secret",
	"session",
	"api-key",
	"apikey",
	"api_key",
	"credential",
	"password",
	"passwd",
	"cookie",
	"csrf",
	"xsrf",
];

const isDeniedHeader = (header: string): boolean => {
	const lower = header.toLowerCase();
	return HEADER_DENY_LIST.includes(lower) || HEADER_DENY_SUBSTRINGS.some((s) => lower.includes(s));
};

const redactDeniedHeaders = (headers: CapturedNetworkRequest["requestHeaders"]): void => {
	if (headers !== null && headers !== undefined) {
		for (const header of Object.keys(headers)) {
			if (isDeniedHeader(header)) {
				headers[header] = REDACTED;
			}
		}
	}
};

// we always remove headers on the deny list because we never want to capture this sensitive data.
// applies to both request and response headers (e.g. set-cookie is a response header)
const removeAuthorizationHeader = (data: CapturedNetworkRequest): CapturedNetworkRequest => {
	redactDeniedHeaders(data.requestHeaders);
	redactDeniedHeaders(data.responseHeaders);
	return data;
};

// want to ignore the client's own requests when capturing requests, or we can get trapped in a loop
// because calls to Plovent would be reported using a call to Plovent which would be reported....
const ignoreOwnRequests = (
	data: CapturedNetworkRequest,
	isIngestionEndpoint?: (url: string) => boolean,
): CapturedNetworkRequest | undefined => (isIngestionEndpoint?.(data.name) ? undefined : data);

function estimateBytes(payload: string): number {
	return new Blob([payload]).size;
}

function enforcePayloadSizeLimit(
	payload: string | null | undefined,
	headers: Record<string, string> | undefined,
	limit: number,
	description: string,
): string | null | undefined {
	if (payload === null || payload === undefined) {
		return payload;
	}

	let requestContentLength: string | number = headers?.["content-length"] || estimateBytes(payload);
	if (typeof requestContentLength === "string") {
		requestContentLength = parseInt(requestContentLength);
	}

	if (requestContentLength > limit) {
		return `${LOGGER_PREFIX} ${description} body too large to record (${requestContentLength} bytes)`;
	}

	return payload;
}

// people can have arbitrarily large payloads on their site, but we don't want to ingest them
const limitPayloadSize = (
	options: Pick<NetworkRecordOptions, "payloadSizeLimitBytes">,
): ((data: CapturedNetworkRequest | undefined) => CapturedNetworkRequest | undefined) => {
	const limit = effectivePayloadLimitBytes(options);

	return (data) => {
		if (data?.requestBody) {
			data.requestBody = enforcePayloadSizeLimit(
				data.requestBody,
				data.requestHeaders,
				limit,
				"Request",
			);
		}

		if (data?.responseBody) {
			data.responseBody = enforcePayloadSizeLimit(
				data.responseBody,
				data.responseHeaders,
				limit,
				"Response",
			);
		}

		return data;
	};
};

// Define the core pattern for matching credit card numbers
const coreCCPattern = `(4[0-9]{12}(?:[0-9]{3})?)|(5[1-5][0-9]{14})|(6(?:011|5[0-9]{2})[0-9]{12})|(3[47][0-9]{13})|(3(?:0[0-5]|[68][0-9])[0-9]{11})|((?:2131|1800|35[0-9]{3})[0-9]{11})`;
const anchoredCCRegex = new RegExp(`^(?:${coreCCPattern})$`);
// Network bodies are free-form strings, so only inspect complete, delimited number-like runs.
const networkCCCandidateRegex = /(^|[^0-9A-Za-z_])([0-9][0-9 -]*[0-9])(?=$|[^0-9A-Za-z_])/g;
const networkCCLengths = [16, 15, 14, 13];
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

/** posthog-js's `shouldCaptureValue(value, false)`: whether a body holds no card or social security number. */
export function shouldCaptureNetworkValue(value: string): boolean {
	const trimmed = value.trim();
	return !containsCreditCardNumber(trimmed) && !containsSSN(trimmed);
}

function scrubPayload(
	payload: string | null | undefined,
	label: "Request" | "Response",
): string | null | undefined {
	if (payload === null || payload === undefined) {
		return payload;
	}
	let scrubbed = payload;

	if (!shouldCaptureNetworkValue(scrubbed)) {
		scrubbed = `${LOGGER_PREFIX} ${label} body ${REDACTED}`;
	}
	for (const text of PAYLOAD_CONTENT_DENY_LIST) {
		if (scrubbed?.length && scrubbed?.indexOf(text) !== -1) {
			scrubbed = `${LOGGER_PREFIX} ${label} body ${REDACTED} as might contain: ${text}`;
		}
	}

	return scrubbed;
}

function scrubPayloads(
	capturedRequest: CapturedNetworkRequest | undefined,
): CapturedNetworkRequest | undefined {
	if (capturedRequest === undefined) {
		return undefined;
	}

	capturedRequest.requestBody = scrubPayload(capturedRequest.requestBody, "Request");
	capturedRequest.responseBody = scrubPayload(capturedRequest.responseBody, "Response");

	return capturedRequest;
}

const initialMaskFallbackRequests = new WeakSet<CapturedNetworkRequest>();

export const isInitialMaskFallback = (request: CapturedNetworkRequest | undefined): boolean =>
	!!request && initialMaskFallbackRequests.has(request);

/** What the integrator says of network capture, as `sessionReplay()`'s options. */
export interface NetworkCaptureOptions {
	/** posthog-js's `session_recording.recordHeaders`: on where remote config says, `false` never. */
	recordHeaders?: boolean;
	/** posthog-js's `session_recording.recordBody`: on where remote config says, `false` never. */
	recordBody?: boolean;
	/** posthog-js's `capture_performance`: network timing on, or `false` never. */
	capturePerformance?: boolean | { network_timing?: boolean | undefined };
	/** posthog-js's `session_recording.maskCapturedNetworkRequestFn`. */
	maskCapturedNetworkRequestFn?: (
		data: CapturedNetworkRequest,
	) => CapturedNetworkRequest | null | undefined;
	/** posthog-js's `session_recording.streamNetworkBody`. */
	streamNetworkBody?: boolean;
}

/**
 *  whether a maskRequestFn is provided or not,
 *  we ensure that we remove the denied header from requests
 *  we _never_ want to record that header by accident
 *  if someone complains then we'll add an opt-in to let them override it
 */
export const buildNetworkRequestOptions = (
	options: NetworkCaptureOptions,
	remoteNetworkOptions: Pick<
		NetworkRecordOptions,
		"recordHeaders" | "recordBody" | "recordPerformance" | "payloadHostDenyList"
	>,
	isIngestionEndpoint?: (url: string) => boolean,
): Required<NetworkRecordOptions> => {
	const config = {
		payloadSizeLimitBytes: defaultNetworkOptions.payloadSizeLimitBytes,
		performanceEntryTypeToObserve: [...defaultNetworkOptions.performanceEntryTypeToObserve],
		payloadHostDenyList: [
			...(remoteNetworkOptions.payloadHostDenyList || []),
			...defaultNetworkOptions.payloadHostDenyList,
		],
	};
	// client can always disable despite remote options
	const canRecordHeaders =
		options.recordHeaders === false ? false : remoteNetworkOptions.recordHeaders;
	const canRecordBody = options.recordBody === false ? false : remoteNetworkOptions.recordBody;
	const canRecordPerformance =
		options.capturePerformance === false ? false : remoteNetworkOptions.recordPerformance;

	const payloadLimiter = limitPayloadSize(config);

	const enforcedCleaningFn = (d: CapturedNetworkRequest): CapturedNetworkRequest | undefined =>
		payloadLimiter(ignoreOwnRequests(removeAuthorizationHeader(d), isIngestionEndpoint));

	const maskCapturedNetworkRequestFn = options.maskCapturedNetworkRequestFn;
	const maskRequestFn: Required<NetworkRecordOptions>["maskRequestFn"] =
		typeof maskCapturedNetworkRequestFn === "function"
			? (data) => {
					const cleanedRequest = enforcedCleaningFn(data);
					if (!cleanedRequest) {
						return undefined;
					}

					// Initial entries are required performance metadata, but their URL is still customer data.
					// Keep only required, non-content fields before invoking the callback because callbacks may
					// mutate their argument. In particular, do not copy customer-controlled server timing data.
					const requiredInitialMetadata: CapturedNetworkRequest | undefined =
						cleanedRequest.isInitial
							? ({
									name: "",
									entryType: cleanedRequest.entryType,
									startTime: cleanedRequest.startTime,
									duration: cleanedRequest.duration,
									endTime: cleanedRequest.endTime,
									timeOrigin: cleanedRequest.timeOrigin,
									timestamp: cleanedRequest.timestamp,
									isInitial: true,
								} as CapturedNetworkRequest)
							: undefined;
					const maskedRequest = maskCapturedNetworkRequestFn(cleanedRequest);

					// A nullish result normally drops the request. Initial timing metadata must remain for replay,
					// so retain it without the URL or any network content rather than exposing deliberately filtered data.
					if ((maskedRequest === null || maskedRequest === undefined) && requiredInitialMetadata) {
						initialMaskFallbackRequests.add(requiredInitialMetadata);
						return requiredInitialMetadata;
					}
					return maskedRequest ?? undefined;
				}
			: (data) => scrubPayloads(enforcedCleaningFn(data));

	return {
		...defaultNetworkOptions,
		...config,
		maskRequestFn,
		recordHeaders: canRecordHeaders ?? false,
		recordBody: canRecordBody ?? false,
		recordPerformance: canRecordPerformance ?? false,
		recordInitialRequests: canRecordPerformance ?? false,
		streamNetworkBody: options.streamNetworkBody === true,
	};
};
