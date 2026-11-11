/*
 * What the feature flags keep and under which names, their configuration,
 * and what the remote half (`remote.ts`) is given of them (`FlagsHost`):
 * shared by `feature-flags.ts`, which a page loads at once, and `remote.ts`,
 * which it loads only once it must ask `/flags`. Ported with
 * `feature-flags.ts` from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/browser-common/src/feature-flags.ts.
 */

import type { Client } from "../common/index.ts";
import type {
	FlagMetadata,
	FlagReason,
	FlagsBootstrap,
	FlagsResponse,
	FlagValue,
} from "./types.ts";

/** How the client is configured; read afresh on each use, as upstream's config source is. */
export interface FeatureFlagsConfig {
	readonly bootstrap: FlagsBootstrap;
	/** Never ask `/flags`: what was bootstrapped, kept or given only. */
	readonly featureFlagsDisabled: boolean;
	readonly deduplicateCallsPerSession: boolean;
	readonly cacheTtlMs?: number | undefined;
	readonly refreshIntervalMs?: number | undefined;
	readonly idleRefreshBackoff: boolean;
	readonly requestTimeoutMs: number;
	readonly requestMaxRetries?: number | undefined;
	readonly evaluationContexts: readonly string[];
	readonly flagKeys?: readonly string[] | undefined;
}

export interface FeatureFlagsConfigSource {
	get(): Readonly<FeatureFlagsConfig>;
}

export const PERSISTENCE_ACTIVE_FEATURE_FLAGS = "$active_feature_flags";
export const PERSISTENCE_FEATURE_FLAG_DETAILS = "$feature_flag_details";
export const PERSISTENCE_FEATURE_FLAG_ERRORS = "$feature_flag_errors";
export const PERSISTENCE_FEATURE_FLAG_EVALUATED_AT = "$feature_flag_evaluated_at";
export const PERSISTENCE_FEATURE_FLAG_REQUEST_ID = "$feature_flag_request_id";
export const PERSISTENCE_MINIMAL_FLAG_CALLED_EVENTS = "$minimal_flag_called_events";
export const ENABLED_FEATURE_FLAGS = "$enabled_feature_flags";
export const STORED_GROUP_PROPERTIES_KEY = "$stored_group_properties";
export const STORED_PERSON_PROPERTIES_KEY = "$stored_person_properties";
export const FLAG_CALL_REPORTED = "$flag_call_reported";
export const FLAG_CALL_REPORTED_SESSION_ID = "$flag_call_reported_session_id";

/** A flag as kept: its v3 record, less its key's repetition. */
export interface StoredFlag {
	readonly key: string;
	readonly value: FlagValue;
	readonly failed?: true | undefined;
	readonly reason?: FlagReason | undefined;
	readonly metadata?: FlagMetadata | undefined;
}

export type Properties = Record<string, unknown>;

export type FeatureFlagsState = {
	[PERSISTENCE_ACTIVE_FEATURE_FLAGS]?: string[];
	[ENABLED_FEATURE_FLAGS]?: Record<string, FlagValue>;
	[PERSISTENCE_FEATURE_FLAG_DETAILS]?: Record<string, StoredFlag>;
	[PERSISTENCE_FEATURE_FLAG_REQUEST_ID]?: string;
	[PERSISTENCE_FEATURE_FLAG_EVALUATED_AT]?: number;
	[PERSISTENCE_MINIMAL_FLAG_CALLED_EVENTS]?: boolean;
	[PERSISTENCE_FEATURE_FLAG_ERRORS]?: string[];
	[FLAG_CALL_REPORTED]?: Record<string, string[]>;
	[FLAG_CALL_REPORTED_SESSION_ID]?: string;
	[STORED_PERSON_PROPERTIES_KEY]?: Properties;
	[STORED_GROUP_PROPERTIES_KEY]?: Record<string, Properties>;
};

/**
 * Error type constants for the $feature_flag_error property.
 *
 * These values are sent in analytics events to track flag evaluation failures.
 * They should not be changed without considering impact on existing dashboards
 * and queries that filter on these values.
 */
export const FeatureFlagError = {
	ERRORS_WHILE_COMPUTING: "errors_while_computing_flags",
	FLAG_MISSING: "flag_missing",
	QUOTA_LIMITED: "quota_limited",
	TIMEOUT: "timeout",
	CONNECTION_ERROR: "connection_error",
	UNKNOWN_ERROR: "unknown_error",
	apiError: (status: number | string) => `api_error_${status}`,
} as const;

export const isRecordObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export type FlagsLogger = Pick<Client["logger"], "warn" | "error" | "info">;

/**
 * What the remote half (`remote.ts`) reads and changes of the flags it asks
 * for: `FeatureFlagsCore` is one.
 */
export interface FlagsHost {
	/** The client set up, until it is disposed. */
	readonly client: Client | undefined;
	readonly config: Readonly<FeatureFlagsConfig>;
	readonly logger: FlagsLogger | undefined;
	readonly hasLoadedFlags: boolean;
	read<Key extends keyof FeatureFlagsState>(key: Key): FeatureFlagsState[Key] | undefined;
	write(properties: FeatureFlagsState): void;
	/** `/flags` answered, or failed with what `response` was: its flags kept where it had any. */
	receivedFeatureFlags(response: Partial<FlagsResponse>, errorsLoading?: boolean): void;
	/** Whether what is held is `/flags`'s answer to this page. */
	fromRemote(loaded: boolean): void;
	/** Asking failed outright: back to the flags kept from before, if any, and the callbacks told. */
	fallBack(): void;
	/** Ask again, as a refresh or a return online does. */
	reloadFeatureFlags(): void;
}
