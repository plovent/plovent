/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-next/src/browser-client.ts.
 */

import type { Client, DeepReadonly, Listener } from "./common/index.ts";

export interface IdentifyInfo {
	readonly distinctId: string;
	readonly previousDistinctId: string;
	readonly wasIdentified: boolean;
	readonly set: DeepReadonly<Record<string, unknown>> | undefined;
	readonly setOnce: DeepReadonly<Record<string, unknown>> | undefined;
}

export interface GroupInfo {
	readonly type: string;
	readonly key: string;
	readonly changed: boolean;
	readonly properties: DeepReadonly<Record<string, unknown>> | undefined;
}

/** Host capabilities supplied to the browser client's extensions during setup. */
export interface BrowserClient extends Client {
	/** Fires after identification or person-property updates, independently of capture consent. Does not replay. */
	readonly onIdentify: Listener<IdentifyInfo>;
	/** Fires after group membership or property updates, independently of capture consent. Does not replay. */
	readonly onGroup: Listener<GroupInfo>;
	/** Fires after local identity and persisted extension state are reset. Does not replay. */
	readonly onReset: Listener<void>;
}
