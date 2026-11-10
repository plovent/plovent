/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/types/src/session-recording.ts (`CapturedNetworkRequest`,
 * `InitiatorType`), packages/types/src/request.ts (`Headers`) and
 * packages/browser-common/src/types/network-recording.ts
 * (`NetworkRecordOptions`).
 *
 * What a recording keeps of a network request, `rrweb/network@1`'s events.
 * Types only: the replay entry reads them, the recorder chunk records them.
 */

export type Headers = Record<string, string>;

export type InitiatorType =
	| "audio"
	| "beacon"
	| "body"
	| "css"
	| "early-hint"
	| "embed"
	| "fetch"
	| "frame"
	| "iframe"
	| "icon"
	| "image"
	| "img"
	| "input"
	| "link"
	| "navigation"
	| "object"
	| "ping"
	| "script"
	| "track"
	| "video"
	| "xmlhttprequest";

// we mirror PerformanceEntry since we read into this type from a PerformanceObserver,
// but we don't want to inherit its readonly-iness
type Writable<T> = { -readonly [P in keyof T]: T[P] };

/**
 * A network request as a recording keeps it: its performance entry, and,
 * where headers or bodies are recorded, those.
 */
export type CapturedNetworkRequest = Writable<Omit<PerformanceEntry, "toJSON">> & {
	method?: string | undefined;
	initiatorType?: InitiatorType | undefined;
	status?: number | undefined;
	timeOrigin?: number | undefined;
	timestamp?: number | undefined;
	startTime?: number | undefined;
	endTime?: number | undefined;
	requestHeaders?: Headers | undefined;
	requestBody?: string | null | undefined;
	responseHeaders?: Headers | undefined;
	responseBody?: string | null | undefined;
	/**
	 * The request's W3C trace id: the one its Worker named in `Server-Timing`
	 * (`cf-trace`), Cloudflare's, else the one the tracing headers sent.
	 * Plovent's addition; posthog-js records none.
	 */
	traceId?: string | undefined;
	// was this captured before fetch/xhr could have been wrapped
	isInitial?: boolean | undefined;
};

export type NetworkRecordOptions = {
	initiatorTypes?: InitiatorType[];
	maskRequestFn?: (data: CapturedNetworkRequest) => CapturedNetworkRequest | undefined;
	recordHeaders?: boolean | { request: boolean; response: boolean };
	recordBody?: boolean | string[] | { request: boolean | string[]; response: boolean | string[] };
	recordInitialRequests?: boolean;
	/** whether to record PerformanceEntry events for network requests */
	recordPerformance?: boolean;
	/** the PerformanceObserver will only observe these entry types */
	performanceEntryTypeToObserve: string[];
	/**
	 * the maximum size of the request/response body to record
	 * NB this will be at most 1MB even if set larger
	 */
	payloadSizeLimitBytes: number;
	/**
	 * when true, read bodies through a streaming reader that stops at payloadSizeLimitBytes
	 * instead of buffering the whole body and then enforcing the limit. Reads only a clone of
	 * the body, so it never consumes the stream the page itself reads.
	 */
	streamNetworkBody?: boolean;
	/**
	 * some domains we should never record the payload
	 * for example other companies session replay ingestion payloads aren't super useful but are gigantic
	 * if this is provided - we add the provided list to the default list
	 */
	payloadHostDenyList?: string[];
};
