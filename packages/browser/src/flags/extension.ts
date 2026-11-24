/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-next/src/flags.ts, flags-options.ts and
 * flags-token.ts.
 *
 * Changed for Plovent: flags are `/flags` v3's (`feature-flags.ts`); the
 * extension's reads are typed values, with `getFeatureFlagValue`,
 * `isFeatureEnabled` and `getFeatureFlagPayload` beside browser-next's
 * `getFeatureFlag`; a server-rendered page's bootstrap is a `FlagsBootstrap`;
 * and `fetchFlags` lets that server evaluate them (`fetch.ts`). While the
 * client captures cookieless, flags are asked for posthog-js's sentinel
 * visitor, whom the deployment evaluates as the day's hash, and kept in
 * memory only; when capture turns cookieless or back, the visitor is someone
 * else, and their flags are asked for again.
 */

import type { BrowserClient } from "../browser-client.ts";
import type { Disposable, Extension, ExtensionToken } from "../common/index.ts";
import { type FeatureFlagsConfig, FeatureFlagsCore } from "./feature-flags.ts";
import { forgetLinks, releaseLinks } from "./links.ts";
import { forgetVisit } from "./visit.ts";
import type {
	FeatureFlagResult,
	FeatureFlagsReloadResult,
	FlagReadOptions,
	FlagRecord,
	FlagsBootstrap,
	FlagsCallback,
	FlagValue,
	IsEnabledOptions,
	JsonType,
} from "./types.ts";

export { BOOTSTRAP_GLOBAL, bootstrapScript, fetchFlags, type FetchFlagsOptions } from "./fetch.ts";
export { FEED_VERSION_PROPERTY, FeatureFlagError, reportFlagCall } from "./feature-flags.ts";
export type {
	FeatureFlagResult,
	FeatureFlagsReloadResult,
	FlagMetadata,
	FlagReadOptions,
	FlagReason,
	FlagRecord,
	FlagsBootstrap,
	FlagsCallback,
	FlagsResponse,
	FlagValue,
	IsEnabledOptions,
	JsonType,
} from "./types.ts";

export interface FlagsOptions {
	/** Evaluate flags remotely. Defaults to true; false keeps bootstrapped and injected values only. */
	featureFlagEvaluation?: boolean;
	/** What a server that rendered the page evaluated for it. */
	bootstrap?: FlagsBootstrap | null | undefined;
	/** Only flags sharing one of these tags (FLAGS.md §3). */
	evaluationContexts?: readonly string[];
	/** Only these flags, and what they depend on. */
	flagKeys?: readonly string[];
	/** Request timeout in milliseconds. Defaults to 3000. */
	requestTimeoutMs?: number;
	/** How long an evaluation stays good; past it, a read answers nothing until `/flags` answers again. */
	cacheTtlMs?: number;
	/** Refresh interval in milliseconds. Defaults to five minutes with idle backoff; 0 disables it. */
	refreshIntervalMs?: number;
	/** Report each flag's exposure once per session rather than once per visitor and value. */
	deduplicateCallsPerSession?: boolean;
}

export interface FeatureFlags extends Extension {
	setup(client: BrowserClient): void | Promise<void>;
	/** A flag's result, its exposure reported unless `sendEvent` is false. */
	getFeatureFlag(key: string, options?: FlagReadOptions): FeatureFlagResult | undefined;
	/** A flag's value, its exposure reported unless `sendEvent` is false. */
	getFeatureFlagValue(key: string, options?: FlagReadOptions): FlagValue | undefined;
	/** Whether a flag is on, its exposure reported unless `sendEvent` is false. */
	isFeatureEnabled(key: string, options: IsEnabledOptions & { defaultValue: boolean }): boolean;
	isFeatureEnabled(key: string, options?: IsEnabledOptions): boolean | undefined;
	/** A flag's payload, no exposure reported. */
	getFeatureFlagPayload(key: string): JsonType | undefined;
	/**
	 * A flag's variant reported as shown, as the page's server rendered it
	 * from `record` (its snapshot's): `$feature_flag_called` from the record,
	 * with `properties` added, counted with the reads' own reports, once a
	 * visitor, flag, value and feed version a day. Whether it was reported.
	 */
	reportShown(key: string, record: FlagRecord, properties?: Record<string, unknown>): boolean;
	/** Every flag, no exposure reported. */
	getAllFeatureFlags(): FeatureFlagResult[];
	/** Refresh remotely and await its outcome. Calls during an active evaluation wait for a follow-up request. */
	reloadFeatureFlags(): Promise<FeatureFlagsReloadResult>;
	/** Told the flags when they load and whenever they change. */
	onFeatureFlags(callback: FlagsCallback): Disposable;
	/** Set flags without evaluating them: replacing all, or merged with `merge`. */
	updateFlags(flags: Readonly<Record<string, FlagValue>>, options?: { merge?: boolean }): void;
	/** Person properties `/flags` evaluates with before ingestion has them; reloads unless told not to. */
	setPersonPropertiesForFlags(properties: Record<string, unknown>, reload?: boolean): void;
	resetPersonPropertiesForFlags(reload?: boolean): void;
	/** Group properties by group type, as `setPersonPropertiesForFlags`. */
	setGroupPropertiesForFlags(
		properties: Record<string, Record<string, unknown>>,
		reload?: boolean,
	): void;
	resetGroupPropertiesForFlags(groupType?: string): void;
	/** Whether flags have loaded, from `/flags`, a bootstrap or `updateFlags`. */
	readonly hasLoadedFlags: boolean;
}

/** Resolve installed feature flags without importing their implementation. */
export const FeatureFlagsExtension = "featureFlags" as ExtensionToken<FeatureFlags>;

const NO_BOOTSTRAP: FlagsBootstrap = {};

/** Feature flags from Plovent's `/flags` v3. */
export const flags = (options: FlagsOptions = {}): FeatureFlags => {
	let snapshot: FlagsOptions;
	try {
		snapshot = JSON.parse(JSON.stringify(options ?? {})) as FlagsOptions;
	} catch {
		snapshot = {};
	}
	const config: FeatureFlagsConfig = {
		bootstrap: snapshot.bootstrap ?? NO_BOOTSTRAP,
		featureFlagsDisabled: snapshot.featureFlagEvaluation === false,
		deduplicateCallsPerSession: snapshot.deduplicateCallsPerSession ?? false,
		...(snapshot.cacheTtlMs === undefined ? {} : { cacheTtlMs: snapshot.cacheTtlMs }),
		refreshIntervalMs:
			snapshot.featureFlagEvaluation === false ? 0 : (snapshot.refreshIntervalMs ?? 300_000),
		idleRefreshBackoff: snapshot.refreshIntervalMs === undefined,
		requestTimeoutMs: snapshot.requestTimeoutMs ?? 3000,
		evaluationContexts: snapshot.evaluationContexts ?? [],
		...(snapshot.flagKeys === undefined ? {} : { flagKeys: snapshot.flagKeys }),
	};
	let client: BrowserClient | undefined;
	let disposed = false;
	const subscriptions: Disposable[] = [];
	const shared = new FeatureFlagsCore({ get: () => config });

	const guarded = <T>(what: string, fallback: T, read: () => T): T => {
		if (disposed) return fallback;
		try {
			return read();
		} catch (error) {
			client?.logger.error(`Feature flag ${what} failed`, error);
			return fallback;
		}
	};

	const isFeatureEnabled = ((key: string, readOptions?: IsEnabledOptions) =>
		guarded("read", readOptions?.defaultValue, () =>
			shared.isFeatureEnabled(key, readOptions ?? {}),
		)) as FeatureFlags["isFeatureEnabled"];

	const extension: FeatureFlags = {
		name: FeatureFlagsExtension,
		get hasLoadedFlags() {
			return !disposed && shared.hasLoadedFlags;
		},
		setup: async (value: BrowserClient) => {
			client = value;
			await shared.setup(value);
			if (disposed) {
				shared.dispose();
				return;
			}
			if (value.onIdentify) {
				subscriptions.push(
					value.onIdentify(({ distinctId, previousDistinctId, wasIdentified, set, setOnce }) => {
						if (distinctId !== previousDistinctId) {
							shared.resetFlagCallReported();
							if (!wasIdentified) shared.setAnonymousDistinctId(previousDistinctId);
						}
						if (set || setOnce)
							shared.setPersonPropertiesForFlags(
								{ $set: set ?? {}, $set_once: setOnce ?? {} },
								false,
							);
						shared.reloadFeatureFlags();
					}),
				);
			}
			if (value.onGroup) {
				subscriptions.push(
					value.onGroup(({ type, changed, properties }) => {
						if (changed) shared.resetGroupPropertiesForFlags(type);
						if (properties)
							shared.setGroupPropertiesForFlags(
								{ [type]: properties as Record<string, unknown> },
								false,
							);
						shared.reloadFeatureFlags();
					}),
				);
			}
			if (value.onReset) {
				subscriptions.push(
					value.onReset(() => {
						shared.reset();
						shared.reloadFeatureFlags();
					}),
				);
			}
			if (value.onConsentChange) {
				let cookieless = value.cookieless === true;
				subscriptions.push(
					value.onConsentChange((change) => {
						// A no forgets the visit's kept variants (API.md §5.46, `visits`): capture stopped, the
						// visit no longer theirs to keep, or what the device kept forgotten.
						if (change.forget || (!change.canCapture && value.keepsVisit !== true)) {
							forgetVisit(value.projectToken);
						}
						// And the routes its links carry (API.md §5.62): nothing carried on after a no.
						if (change.forget || !change.canCapture) forgetLinks();
						const now = change.cookieless === true;
						if (now === cookieless) return;
						cookieless = now;
						if (change.carried) {
							// Carried over from the cookieless visit (API.md §5.46): its flags, kept, stand
							// until the deployment answers for the new identity with the same buckets; and
							// each call is reported again, now the new identity's.
							shared.resetFlagCallReported();
							shared.reloadFeatureFlags();
							return;
						}
						// Another visitor now: the sentinel, or the one the device keeps, whose
						// bootstrap may be the page's.
						shared.reset();
						shared.initialize();
						shared.reloadFeatureFlags();
					}),
				);
			}
			shared.setPersonPropertiesForFlags({ ...value.initialPersonProperties }, false);
			shared.ensureFlagsLoaded();
		},
		getFeatureFlag: (key, readOptions) =>
			guarded("read", undefined, () => shared.getFeatureFlagResult(key, readOptions ?? {})),
		getFeatureFlagValue: (key, readOptions) =>
			guarded("read", undefined, () => shared.getFeatureFlagValue(key, readOptions ?? {})),
		isFeatureEnabled,
		getFeatureFlagPayload: (key) =>
			guarded("read", undefined, () => shared.getFeatureFlagPayload(key)),
		reportShown: (key, record, properties) =>
			guarded("report", false, () => shared.reportShown(key, record, properties)),
		getAllFeatureFlags: () => guarded("read", [], () => shared.getAllFeatureFlags()),
		reloadFeatureFlags: async () => {
			if (disposed) return { status: "cancelled" };
			try {
				return await shared.reloadFeatureFlagsAsync();
			} catch (error) {
				client?.logger.error("Feature flags reload failed", error);
				return { status: "error" };
			}
		},
		onFeatureFlags: (callback) => {
			if (!disposed) {
				try {
					const unsubscribe = shared.onFeatureFlags((results, context) =>
						callback(results, !!context?.errorsLoading),
					);
					return { dispose: unsubscribe };
				} catch (error) {
					client?.logger.error("Feature flags subscription failed", error);
				}
			}
			return { dispose() {} };
		},
		updateFlags: (values, updateOptions) => {
			guarded("update", undefined, () => shared.updateFlags(values, updateOptions));
		},
		setPersonPropertiesForFlags: (properties, reload) => {
			guarded("update", undefined, () => shared.setPersonPropertiesForFlags(properties, reload));
		},
		resetPersonPropertiesForFlags: (reload) => {
			guarded("update", undefined, () => shared.resetPersonPropertiesForFlags(reload));
		},
		setGroupPropertiesForFlags: (properties, reload) => {
			guarded("update", undefined, () => shared.setGroupPropertiesForFlags(properties, reload));
		},
		resetGroupPropertiesForFlags: (groupType) => {
			guarded("update", undefined, () => shared.resetGroupPropertiesForFlags(groupType));
		},
		dispose: () => {
			disposed = true;
			subscriptions.splice(0).forEach((subscription) => subscription.dispose());
			shared.dispose();
			// Nothing carried on by a client gone; the page's address is read again by the next.
			releaseLinks();
		},
	};
	return extension;
};
