/*
 * The `/flags` v3 answer, as Plovent serves it (FLAGS.md §3, and the Rules v2
 * contract's `flags_response_v3.schema.json` vendored in
 * `conformance/flag-rules`), and what this client gives back for a flag.
 *
 * posthog-js reads PostHog's legacy `?v=2` record, `variant ?? enabled`
 * with a payload beside it. This client reads v3 alone: one typed value per
 * flag, its reason in the Rules v2 contract's codes, and its metadata.
 */

/** A JSON value, as a flag's object value or payload carries them. */
export type JsonType = string | number | boolean | null | { [key: string]: JsonType } | JsonType[];

/** A flag's value: what its rule served, or its default; null where it failed or names no group. */
export type FlagValue = boolean | string | number | { [key: string]: JsonType } | null;

/** Why a flag has its value, in the Rules v2 contract's codes. */
export interface FlagReason {
	/** `targeting_match`, `experiment_split`, `rollout_miss`, `holdout`, `experiment_paused`, `cookieless_control`, `bot_control`, `arm_cut`, `global_holdout`, `no_rule_match`, `missing_group_key`, `dependency_error` or `error`. */
	readonly code: string;
	/** The deciding rule's index, or null where no rule decided. */
	readonly condition_index: number | null;
	readonly description?: string | undefined;
}

/** What `/flags` v3 says about a flag besides its value. */
export interface FlagMetadata {
	readonly id: number;
	readonly version: number;
	readonly config_version: 1 | 2;
	readonly description?: string | null | undefined;
	/** A Rules v1 flag's payload; always null for a Rules v2 flag, whose value carries it. */
	readonly payload?: JsonType | undefined;
	readonly has_experiment?: boolean | undefined;
	readonly rule_type?: "targeted_release" | "percentage_rollout" | "experiment" | undefined;
	readonly rule_id?: string | undefined;
	readonly experiment_id?: number | undefined;
	/** The experiment variant the person was split into: its key, which may differ from its value. */
	readonly variant_key?: string | undefined;
	readonly holdout_id?: number | undefined;
	/** Plovent's: the bandit's weights version the person was split by, reported with the exposure. */
	readonly weights_version?: number | undefined;
	/**
	 * Plovent's: how a bandit's contextual policy decided it — its version,
	 * allocation, logged propensity and context — reported with the exposure.
	 */
	readonly policy?:
		| {
				readonly version: number;
				readonly allocation: string;
				readonly propensity: number | null;
				readonly context: string;
		  }
		| undefined;
}

/** One flag of a `/flags` v3 answer. */
export interface FlagRecord {
	readonly key: string;
	readonly value: FlagValue;
	/** Present, and true, where the flag could not be evaluated: its value is then null. */
	readonly failed?: true | undefined;
	readonly reason?: FlagReason | undefined;
	readonly metadata?: FlagMetadata | undefined;
}

/** A `/flags` v3 answer. */
export interface FlagsResponse {
	readonly flags: Readonly<Record<string, FlagRecord>>;
	readonly errorsWhileComputingFlags: boolean;
	readonly requestId?: string | undefined;
	/** When the flags were evaluated, in milliseconds since the epoch. */
	readonly evaluatedAt?: number | undefined;
	readonly quotaLimited?: readonly string[] | undefined;
	readonly minimalFlagCalledEvents?: boolean | undefined;
	/** Plovent's: the cookieless visit carried over at a yes, sealed by the deployment (API.md §5.46). */
	readonly cookielessCarry?: string | undefined;
	/**
	 * Plovent's: what the visit keeps of its experiments, for the visit cookie
	 * (API.md §5.46, `visits`), by the id each rule carries.
	 */
	readonly visit?: Readonly<Record<string, string>> | undefined;
	/**
	 * Plovent's: the routes the visit's links carry, by router id,
	 * `route.token`, for the page's own links' `plv_rt` (API.md §5.62).
	 */
	readonly links?: Readonly<Record<string, string>> | undefined;
}

/** A flag as this client gives it back. */
export interface FeatureFlagResult {
	readonly key: string;
	/** The flag's value. */
	readonly value: FlagValue;
	/** Whether the value turns the flag on: any value but `false` and `null`. */
	readonly enabled: boolean;
	/** A string value, as posthog-js names a multivariate flag's variant. */
	readonly variant: string | undefined;
	/** The experiment variant's key, where an experiment split the person. */
	readonly variantKey: string | undefined;
	/**
	 * The flag's payload: a Rules v1 flag's own, else, as `/flags` v2 renders a
	 * Rules v2 flag, its value where that is a number or an object.
	 */
	readonly payload: JsonType | undefined;
	readonly reason: FlagReason | undefined;
	readonly metadata: FlagMetadata | undefined;
}

/**
 * What a server that rendered the page evaluated for it, so the page starts
 * with the flags the server used and nothing flickers: what it writes as
 * `window.__PLOVENT_BOOTSTRAP__`. The same object can be given to
 * `createPostHog`'s `bootstrap`, which takes its `distinctId` and
 * `isIdentified` on a first visit.
 */
export interface FlagsBootstrap {
	/**
	 * The visitor the flags were evaluated for. Given, they are used only while
	 * the client is that visitor; a returning visitor the server could not
	 * recognise loads their own.
	 */
	readonly distinctId?: string | undefined;
	/** Whether `distinctId` is an identified person's: for `createPostHog`'s `bootstrap`. */
	readonly isIdentified?: boolean | undefined;
	/** Flag values by key. */
	readonly featureFlags?: Readonly<Record<string, FlagValue>> | undefined;
	/** A `/flags` v3 answer, as `fetchFlags` returns it, used whole: exposures then carry its reasons. */
	readonly response?: FlagsResponse | undefined;
	/**
	 * Plovent's: the flags a preview link shows this page (`@plovent/worker`,
	 * API.md §5.46), by key, each its record as shown, reason `preview`. Laid
	 * over whatever the flags are, `/flags`' later answers too, for as long as
	 * the page lives; never kept, never on an event's `$feature/…`, and never
	 * reported as an exposure.
	 */
	readonly preview?: Readonly<Record<string, FlagRecord>> | undefined;
	/**
	 * Plovent's: the Generative Slots a prerendered page was shown a variant
	 * of by `@plovent/worker`, which swapped the build's fragment for it into
	 * the page (API.md §5.46), by slot: the experiment's flag, the variant and
	 * its value. What the page's slots render with in the browser, so they
	 * hydrate as the page was swapped; read by `@plovent/vite`, not here.
	 */
	readonly slots?:
		| Readonly<
				Record<
					string,
					{ readonly flag: string; readonly variant: string; readonly value: FlagValue }
				>
		  >
		| undefined;
	/**
	 * `response` is not the whole answer: the server that wrote it left out the
	 * flags that need what only `/flags` has (the stored person, a cohort, a
	 * stored group), as `@plovent/worker` does where it decides a page's flags
	 * itself. The client lays it over what it kept of those flags, and asks
	 * `/flags` behind it as the page starts, whose answer replaces both.
	 */
	readonly partial?: boolean | undefined;
	/**
	 * Whether the visitor must be asked for consent, as the server that rendered
	 * the page decided by their country (`@plovent/worker`): the client starts
	 * with it rather than waiting for remote config, which still corrects it.
	 * And `count`, how they are counted before they answer, as remote config's
	 * `consent.count` says it (API.md §5.46), where that server could say:
	 * the client then holds nothing back to hear it.
	 */
	readonly consent?:
		| {
				readonly required: boolean;
				readonly country: string | null;
				readonly count?: "hash" | "cookie" | "pages" | "none" | undefined;
		  }
		| undefined;
	/**
	 * The version of the flags feed the server decided `response` from
	 * (`@plovent/worker`, from the deployment's local feed), which an
	 * exposure of a variant the page was rendered with names
	 * (`$feature_flag_feed_version`), so an experiment's results tell which
	 * feed decided it. Absent where the flags were asked of `/flags`.
	 */
	readonly feedVersion?: string | undefined;
}

/** How a flag is read. */
export interface FlagReadOptions {
	/** Send `$feature_flag_called`, once per flag and value, as experiments count exposures. Default true. */
	readonly sendEvent?: boolean | undefined;
	/**
	 * posthog-js's spelling of `sendEvent` (its `FeatureFlagOptions`), taken
	 * the same: code written for posthog-js reads flags here as it did there.
	 * Where both are given, `sendEvent` holds.
	 */
	readonly send_event?: boolean | undefined;
	/** Only a value `/flags` answered this page, never one kept from before or bootstrapped. */
	readonly fresh?: boolean | undefined;
}

export interface IsEnabledOptions extends FlagReadOptions {
	/** What to answer where the flag has no value. */
	readonly defaultValue?: boolean | undefined;
}

/** The outcome of a reload. */
export interface FeatureFlagsReloadResult {
	/** loaded: evaluated; error: the request or evaluation failed; skipped: nothing to ask; cancelled: reset or disposed. */
	readonly status: "loaded" | "error" | "skipped" | "cancelled";
}

/** Told the flags whenever they load or change, and whether loading them failed. */
export type FlagsCallback = (flags: FeatureFlagResult[], errorsLoading: boolean) => void;
