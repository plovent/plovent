/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-common/src/index.ts.
 *
 * The extension surface this client shares with PostHog's browser SDKs,
 * trimmed to what it uses: no surveys or replay types.
 */

export type {
	ApiResponse,
	CapturedEventInfo,
	CaptureOptions,
	Client,
	ConsentChange,
	DeepReadonly,
	EventPropertyContext,
	Logger,
	Properties,
	RequestTarget,
	RequestTransport,
	SendRequestInit,
	SessionContext,
} from "./client.ts";
export { Compression } from "./compression.ts";
export { createDisposable, type Disposable } from "./disposable.ts";
export type { Extension } from "./extension.ts";
export type { KeyValueStore } from "./persistence.ts";
export type { Listener } from "./pubsub.ts";
export { Publisher } from "./pubsub.ts";
export type { RemoteConfig, RemoteConfigResult } from "./remote-config.ts";
export type { ExtensionToken } from "./token.ts";
