/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-common/src/client.ts.
 *
 * Changed for Plovent: a property producer is told which event it is
 * building (`EventPropertyContext`). PostHog's producers take no argument, so
 * every one of them still works here. An extension can count activity that is
 * not an event, such as a recording's input, towards the session
 * (`touchSession`), send a body it has gzipped itself (`gzippedBody`), tell
 * the client's own requests from the page's (`isIngestionEndpoint`), hear
 * when consent to capture changes (`onConsentChange`), and know whether the
 * client keeps anything across pages (`persistent`) and whether it captures
 * cookieless (`cookieless`).
 */

import type { Compression } from "./compression.ts";
import type { Disposable } from "./disposable.ts";
import type { Extension } from "./extension.ts";
import type { KeyValueStore } from "./persistence.ts";
import type { Listener } from "./pubsub.ts";
import type { RemoteConfigResult } from "./remote-config.ts";
import type { ExtensionToken } from "./token.ts";

/** Event properties: @posthog/types' `Properties`. */
export type Properties = Record<string, any>;

/** The logger an extension is given: @posthog/core's `Logger`. */
export type Logger = {
	debug: (...args: any[]) => void;
	info: (...args: any[]) => void;
	warn: (...args: any[]) => void;
	error: (...args: any[]) => void;
	critical: (...args: any[]) => void;
	createLogger: (prefix: string) => Logger;
};

/** Recursively marks object properties as readonly while preserving callable values. */
export type DeepReadonly<T> = T extends (...args: never[]) => unknown
	? T
	: T extends object
		? { readonly [K in keyof T]: DeepReadonly<T[K]> }
		: T;

/** The current session, stamped on events to tie them to a session and a browser tab. */
export interface SessionContext {
	/** The stable session identifier attached to events captured during this session. */
	readonly sessionId: string;
	/** The logical browser tab/window identifier attached alongside the session id. */
	readonly windowId: string;
	/** When the session started, as a Unix timestamp in milliseconds. */
	readonly sessionStartTimestamp: number;
}

/**
 * The event a property producer is building properties for. Plovent's
 * addition: posthog-js decides some properties by event — a `$pageview`'s
 * title, its `$prev_pageview_*` — and those need to know which one this is.
 */
export interface EventPropertyContext {
	/** The event name. */
	readonly event: string;
	/** The event's uuid. */
	readonly uuid: string;
	/** The event's timestamp. */
	readonly timestamp: Date;
	/** The session the event belongs to. */
	readonly sessionId: string;
	/** The window the event belongs to. */
	readonly windowId: string;
	/** Why the session is new, when this event starts one: idle timeout, maximum length, or reset. */
	readonly newSessionReason?: "idleTimeout" | "maxLength" | "reset";
}

/** A captured event, as observed by `onEvent`. */
export interface CapturedEventInfo {
	/** The finalized captured event name. */
	readonly event: string;
	/** The final event properties after client defaults and dynamic properties are applied. */
	readonly properties: DeepReadonly<Record<string, unknown>>;
}

/** Per-call capture overrides, mirroring the client's public capture options. */
export interface CaptureOptions {
	/** Override the event timestamp sent to PostHog. UTC is preferred; non-UTC input is converted to UTC. */
	timestamp?: Date;
	/** Override the event UUID used for de-duplication. */
	uuid?: string;
	/** Person properties to set, emitted as `$set`. */
	set?: Record<string, unknown>;
	/** Person properties to set if unset, emitted as `$set_once`. */
	setOnce?: Record<string, unknown>;
}

/** A minimal response from {@link Client.sendRequest}. */
export interface ApiResponse {
	/** The HTTP status code returned by the transport, or a client-defined best-effort status for sendBeacon sends. */
	statusCode: number;
	/** The response body parsed as JSON when available. */
	json?: unknown;
	/** The response body as text when available. */
	text?: string;
	/** The transport error when the request failed before receiving an HTTP response. */
	error?: unknown;
}

/** Configured host used to resolve a relative request path. */
export type RequestTarget = "api" | "flags" | "assets";

/** Browser transport requested for a send. */
export type RequestTransport = "XHR" | "fetch" | "sendBeacon";

/** Options for sending a request through {@link Client.sendRequest}. */
export interface SendRequestInit {
	/** Configured host to send through; defaults to the regular API host. */
	target?: RequestTarget;
	/** HTTP method to use; the host transport's default applies when omitted. */
	method?: "GET" | "POST";
	/** JSON-serialized by the client. */
	body?: unknown;
	/** Query string parameters appended to the request URL. */
	query?: Record<string, string>;
	/** Additional headers merged with the host SDK's configured request headers. */
	headers?: Record<string, string>;
	/**
	 * Browser transport to prefer. Fetch is the normal runtime transport. Use `sendBeacon` only for an eligible
	 * best-effort teardown POST. Its response confirms browser handoff, not delivery.
	 */
	transport?: RequestTransport;
	/** Abort the request if it does not complete within this many milliseconds. */
	timeoutMs?: number;
	/** Compression used by the browser transport. */
	compression?: Compression | "best-available";
	/**
	 * A body the caller has already gzipped, sent as it is in place of `body`,
	 * as posthog-js's `gzip-js` is. Plovent's addition: a page going away
	 * gzips synchronously what its beacon must fit into the browser's budget.
	 */
	gzippedBody?: Uint8Array;
	/** Where POST requests add `sent_at`. For GET, `query` adds the cache-busting `_` parameter and `body` has no effect. */
	sentAt?: "body" | "query";
}

/** A change of consent, as `onConsentChange` tells it. */
export interface ConsentChange {
	/** Whether the host now permits capture. */
	readonly canCapture: boolean;
	/** Whether it now captures cookieless (`Client.cookieless`). Plovent's addition. */
	readonly cookieless?: boolean;
	/**
	 * The visitor said no, or consent was found required after all: what was
	 * kept on the device goes, an extension's own included. Plovent's addition.
	 */
	readonly forget?: boolean;
	/**
	 * The visitor said yes on a cookieless visit, and a new identity was made
	 * for them: what an extension kept in memory meanwhile was carried over
	 * to it, and their flags keep the visit's buckets (`cookielessCarry`).
	 * Plovent's addition (API.md §5.46).
	 */
	readonly carried?: boolean;
}

/**
 * A cookieless visit carried over at a yes (API.md §5.46): asked for, until
 * the deployment answers the next `/flags` request with it sealed. Plovent's.
 */
export interface CookielessCarry {
	/** Asked for, not yet sealed: the next `/flags` request asks with `cookieless_carry: true`. */
	readonly pending: boolean;
	/** Sealed by the deployment: every `/flags` request sends it, as does the identity cookie. */
	readonly token: string | undefined;
	/**
	 * Whether the visit's own requests named nothing of the device
	 * (`cookielessStrict`): the request that asks for it then names no time
	 * zone either, so the deployment works out the visit's day as it did
	 * while the visit lasted, and finds the same visit.
	 */
	readonly strict?: boolean;
}

/**
 * The host SDK surface handed to an extension in `setup`. A conforming host
 * provides it as an adapter over its own analytics, transport, persistence,
 * event, and remote-config internals.
 */
export interface Client {
	/** The id events are currently attributed to. */
	readonly distinctId: string;
	/** The anonymous device id carried across identify calls. */
	readonly anonymousId: string;
	/** The actual persisted device id, absent in cookieless contexts. */
	readonly deviceId: string | undefined;
	/** Live host SDK metadata. */
	readonly library: { readonly name: string; readonly version: string };
	/** Initial person properties used for feature evaluation. */
	readonly initialPersonProperties: DeepReadonly<Record<string, unknown>>;
	/** Active group memberships attached to events as `$groups`. */
	readonly groups: DeepReadonly<Record<string, string>>;
	/** The current session, created on first read if needed. */
	readonly session: SessionContext;
	/**
	 * Counts activity at `timestamp` (now by default) towards the session, as
	 * an event would: it keeps the session alive, or starts a new one where it
	 * expired or none has started, and is the session's afterwards. Plovent's
	 * addition, for activity that is not an event, such as a recording's input.
	 */
	readonly touchSession?: (timestamp?: number) => SessionContext;
	/** Whether the host currently permits data capture. */
	readonly canCapture: boolean;

	/**
	 * Whether the host keeps state across pages: false where it was told to
	 * keep nothing (`storage: false`), or keeps nothing for a client it
	 * blocked. Plovent's addition, so that an extension that would keep
	 * something of its own, such as the identity cookie, keeps nothing either.
	 */
	readonly persistent?: boolean;

	/**
	 * Whether the host captures cookieless now, posthog-js's cookieless mode:
	 * nothing is kept on the device, and events carry nothing that identifies
	 * the visitor. True too while it waits to hear whether consent is
	 * required. An extension keeps nothing of its own on the device then,
	 * reads nothing back, and leaves out what would identify the visitor.
	 * Plovent's addition.
	 */
	readonly cookieless?: boolean;

	/**
	 * Whether what the host sends of a cookieless visitor now names nothing
	 * the page reads of the device, its time zone among it: where the visitor
	 * is asked for consent, or may be. An extension that asks the deployment
	 * for such a visitor, as flags do, leaves the same out, so the deployment
	 * hashes their day for it as for their events. Plovent's addition.
	 */
	readonly cookielessStrict?: boolean;

	/**
	 * Whether the visitor was kept on the device before this page: true for
	 * one read back from a stored identity, false for a first visit's, made
	 * here or taken from the page's server; undefined where it is not known,
	 * a cookieless visitor's among them. What flags send as the page's
	 * `returning`, `$request.returning`. Plovent's addition.
	 */
	readonly returning?: boolean | undefined;

	/**
	 * Fires when consent to capture changes, opted in or out, in this tab or
	 * another, with whether the host now permits capture. Does not replay.
	 * Plovent's addition, so that an extension that records, such as session
	 * replay, starts the moment it may rather than on the next event.
	 */
	readonly onConsentChange?: Listener<ConsentChange>;

	/**
	 * The cookieless visit this visitor was carried from when they said yes;
	 * undefined for one who was not, and while cookieless. Plovent's addition
	 * (API.md §5.46).
	 */
	readonly cookielessCarry?: CookielessCarry | undefined;

	/**
	 * Whether this visitor's experiment variants may be kept for their visit
	 * in its session cookie, where the deployment says the project keeps
	 * visits (API.md §5.46, `visits`): Plovent's consent handling captures
	 * them cookieless, as one who has not answered; never after a no, theirs
	 * or their browser's privacy signal, nor where the site keeps nothing at
	 * all (`cookielessMode: "always"`).
	 * Plovent's addition.
	 */
	readonly keepsVisit?: boolean;

	/**
	 * Whether this visitor's routes are carried in the page's own links'
	 * `plv_rt`, where a router carries them so (API.md §5.62, `cookieless:
	 * "links"`): captured cookieless and not yet answered, or wherever the
	 * site keeps nothing at all (`cookielessMode: "always"`). Nothing is kept
	 * on the device. Plovent's addition.
	 */
	readonly carriesLinks?: boolean;

	/**
	 * The count cookie's id (API.md §5.46, `consent.count`): while the
	 * visitor is counted by it before they answer, and for the request that
	 * carries the visit it counted at a yes; `/flags` evaluates them by it
	 * as ingest counts their events. Undefined otherwise.
	 * Plovent's addition.
	 */
	readonly countId?: string | undefined;

	/**
	 * While the client waits for the deployment's word on this visitor
	 * (API.md §5.46: whether they must be asked, and how they are counted
	 * before they answer), what settles once it is had or given up on, a few
	 * seconds at most; undefined otherwise. A request that would name the
	 * visitor, `/flags`, waits for it, so that it is asked once, as who they
	 * then are, with the visit, the links and the count id theirs to send.
	 * Plovent's addition.
	 */
	readonly placing?: Promise<void> | undefined;

	/**
	 * Keeps the deployment's sealed visit, the carry no longer pending; or,
	 * undefined, forgets a carry the deployment could not make. Plovent's addition.
	 */
	readonly setCookielessCarry?: (token: string | undefined) => void;

	/**
	 * Fires once the deployment has sealed a carried visit, so that what keeps
	 * it for the site's server, the identity cookie, writes it at once. Does
	 * not replay. Plovent's addition.
	 */
	readonly onCookielessCarry?: Listener<void>;

	/** Synchronously admits an analytics event to the client's normal pipeline. */
	capture(event: string, properties?: Properties | null, options?: CaptureOptions): void;

	/** Registers a synchronous producer of properties merged into every captured event. */
	registerDynamicEventProperties(
		producer: (context: EventPropertyContext) => Record<string, unknown>,
	): Disposable;

	/** Returns the extension registered under a typed stable name, or `undefined` when it is not installed. */
	getExtension<T extends Extension>(token: ExtensionToken<T>): T | undefined;
	/** Returns the extension registered under a stable name, or `undefined` when it is not installed. */
	getExtension<T extends Extension = Extension>(name: string): T | undefined;

	/** Fires for every captured event through a deeply readonly view. */
	readonly onEvent: Listener<CapturedEventInfo>;

	/** Replays the latest available remote-config outcome and fires subsequent outcomes when the host makes them available. */
	readonly onRemoteConfig: Listener<DeepReadonly<RemoteConfigResult>>;

	/** Public project token used to authenticate endpoint-specific requests. */
	readonly projectToken: string;

	/** Sends a request through the host SDK's transport. */
	sendRequest(path: string, init?: SendRequestInit): Promise<ApiResponse>;

	/**
	 * Whether a URL is under one of the host client's configured hosts: a
	 * request to it is the SDK's own, which an extension recording the page's
	 * requests leaves out, as posthog-js's `requestRouter.isIngestionEndpoint`
	 * lets its recorder. Plovent's addition.
	 */
	readonly isIngestionEndpoint?: (url: string) => boolean;

	/** Initializable, synchronously buffered key-value storage backed by the host client's persistence. */
	readonly kv: KeyValueStore;

	/** Logger that follows the host client's debug/noise policy. */
	readonly logger: Logger;
}
