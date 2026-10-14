/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-common/src/types/remote-config.ts.
 *
 * Only the field this client reads is typed. PostHog's full remote config
 * (replay, surveys, toolbar and the rest) is still accepted: every other key
 * passes through untouched for extensions that want it.
 */

import type { Compression } from "./compression.ts";

/**
 * Remote configuration for a browser client, as served at
 * `/array/<project token>/config`. Configuration set directly on the client
 * takes precedence over values from the server.
 */
export interface RemoteConfig {
	/** Supported compression algorithms. */
	supportedCompression: Compression[];
	[key: string]: unknown;
}

/** The latest outcome of loading remote configuration. */
export type RemoteConfigResult = { ok: true; config: RemoteConfig } | { ok: false };
