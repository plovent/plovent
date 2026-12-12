/**
 * The responses PostHog SDKs expect.
 *
 * Status codes carry meaning here that is easy to get wrong, and the cost of
 * getting it wrong is silent data loss:
 *
 * - **2xx** stops the retry queue. Return it for anything accepted, *including*
 *   a project that is over quota — PostHog deliberately 200s billing limits to
 *   stop clients retrying forever.
 * - **4xx** makes posthog-js drop the event permanently. There is no dead-letter
 *   queue. Only use it for something that will never become acceptable.
 * - **5xx** is retried with a bounded budget. Anything transient belongs here.
 * - **413** makes posthog-node halve its batch and retry. A 400 for the same
 *   condition loses the whole batch — and so does a 413 to posthog-python,
 *   which splits nothing, so its batches must fit.
 */

const JSON_HEADERS = { "content-type": "application/json" } as const;

/**
 * CORS for the ingest endpoints.
 *
 * The origin is echoed rather than `*`, because the SDKs send credentials and
 * a wildcard is invalid with `Allow-Credentials: true`. `Retry-After` is
 * exposed so the browser SDK can actually read it — PostHog's own capture does
 * not do this, which is why their client wraps the read in a try/catch and
 * quietly gives up.
 */
export function corsHeaders(request: Request): Record<string, string> {
	const origin = request.headers.get("origin");
	const requested = request.headers.get("access-control-request-headers");
	return {
		"access-control-allow-origin": origin ?? "*",
		...(origin ? { "access-control-allow-credentials": "true", vary: "Origin" } : {}),
		"access-control-allow-methods": "GET, POST, OPTIONS",
		"access-control-allow-headers": requested ?? "content-type",
		"access-control-expose-headers": "Retry-After",
		"access-control-max-age": "86400",
	};
}

export function preflight(request: Request): Response {
	return new Response(null, { status: 204, headers: corsHeaders(request) });
}

/**
 * `?beacon=1` wants an empty 204; everything else wants `{"status": "Ok"}`,
 * as PostHog's capture serializes its status (`rust/capture/src/api.rs`: the
 * enum's name, not the `1` PostHog's old Django capture sent). No SDK reads
 * the status; posthog-js reads only `quota_limited`.
 */
export function captureOk(request: Request): Response {
	const beacon = new URL(request.url).searchParams.get("beacon");
	if (beacon === "1") {
		return new Response(null, { status: 204, headers: corsHeaders(request) });
	}
	return new Response(JSON.stringify({ status: "Ok" }), {
		status: 200,
		headers: { ...JSON_HEADERS, ...corsHeaders(request) },
	});
}

/**
 * Over quota. Still a 200: the `quota_limited` array is how the SDK is told to
 * back off, and it pauses that batch key for 60 seconds. A 4xx here would make
 * it discard the events instead.
 */
export function quotaLimited(request: Request, kinds: string[]): Response {
	return new Response(JSON.stringify({ status: "Ok", quota_limited: kinds }), {
		status: 200,
		headers: { ...JSON_HEADERS, ...corsHeaders(request) },
	});
}

/**
 * A project over its daily quota, as PostHog's capture answers its first
 * protocol over a billing limit (`v0_endpoint.rs` at 7010e51660): 200, its
 * events taken and dropped, and nothing said — "to avoid clients retrying
 * over and over" — even to a beacon, which is otherwise answered 204.
 */
export function billingLimited(request: Request): Response {
	return new Response(JSON.stringify({ status: "Ok" }), {
		status: 200,
		headers: { ...JSON_HEADERS, ...corsHeaders(request) },
	});
}

/**
 * A request over its rate limit (API.md §3.10), as PostHog's capture answers
 * one (`CaptureError::RateLimited`, rust/capture/src/api.rs at 7010e51660):
 * 429, with how long until the window it was counted in has passed.
 * posthog-js and the server SDKs drop the batch rather than retry a 4xx.
 */
export function rateLimited(request: Request, retryAfter: number): Response {
	return new Response("rate limited", {
		status: 429,
		headers: {
			"content-type": "text/plain",
			"retry-after": String(retryAfter),
			...corsHeaders(request),
		},
	});
}

/**
 * `/flags` over its rate limit, as PostHog's flags service answers one
 * (`ClientFacingError::RateLimited`, rust/feature-flags/src/api/errors.rs at
 * 7010e51660): 429 and its error body.
 */
export function flagsRateLimited(request: Request, retryAfter: number): Response {
	return new Response(
		JSON.stringify({
			type: "validation_error",
			code: "rate_limit_exceeded",
			detail: "Rate limit exceeded",
			attr: null,
		}),
		{
			status: 429,
			headers: { ...JSON_HEADERS, "retry-after": String(retryAfter), ...corsHeaders(request) },
		},
	);
}

export function errorResponse(request: Request, status: number, message: string): Response {
	return new Response(message, {
		status,
		headers: { "content-type": "text/plain", ...corsHeaders(request) },
	});
}

export interface FlagsResponseOptions {
	requestId: string;
	now: number;
	/** v3 records, or the legacy v2 ones: the envelope is the same. */
	flags?: Record<string, FeatureFlagRecord> | Record<string, FeatureFlagDetail>;
	/** Some flag could not be evaluated: the SDK then merges rather than replaces. */
	errors?: boolean;
	/**
	 * Remote config folded in, when a request asks with `config=true`.
	 * posthog-js 1.434 does not ask; it reads `/array/<token>/config`.
	 */
	config?: RemoteConfigOptions;
	/**
	 * Plovent's: the cookieless visit carried over at a yes, sealed, for the
	 * client to send back as `cookieless_carry` (API.md §5.46). PostHog's
	 * SDKs ignore it.
	 */
	cookielessCarry?: string;
	/**
	 * Plovent's: what the visit keeps of its experiments, for the client to
	 * keep in its session cookie, by the id each rule carries (API.md §5.46,
	 * `visits`). PostHog's SDKs ignore it.
	 */
	visit?: Readonly<Record<string, string>>;
	/**
	 * Plovent's: the routes a visit carries in the site's own links, by each
	 * router's id, `route.token`, for the client to carry on its links'
	 * `plv_rt` (API.md §5.62, `cookieless: "links"`). PostHog's SDKs ignore it.
	 */
	links?: Readonly<Record<string, string>>;
}

/**
 * A flag as the legacy v2 response carries it: PostHog's `FlagDetails`
 * (`rust/feature-flags/src/api/types.rs`). Only for SDKs that ask for `v=2`,
 * which today is all of PostHog's; it goes when they ask for v3.
 */
export interface FeatureFlagDetail {
	key: string;
	enabled: boolean;
	variant: string | null;
	/** Only when true: the flag could not be evaluated. */
	failed?: true;
	reason: { code: string; condition_index: number | null; description?: string };
	metadata: {
		id: number;
		version: number;
		/** Always null in PostHog's service. */
		description: null;
		/** JSON: a Rules v1 flag's payload, or a number or object flag's value. */
		payload: string | null;
		has_experiment: boolean;
	};
}

/**
 * A flag as `/flags` carries it: the v3 record, one typed `value` in place of
 * `enabled` and `variant`, and the rule that decided it. The producer schema is the
 * Rules v2 contract's `flags_response_v3.schema.json`; which of the rule's
 * fields a reason carries is its `rules/response_presence.json`.
 */
export interface FeatureFlagRecord {
	key: string;
	/** Null for a failed flag, and for a default the SDK caller decides. */
	value: boolean | string | number | Record<string, unknown> | null;
	/** Only when true: the flag could not be evaluated. */
	failed?: true;
	reason: { code: string; condition_index: number | null; description?: string };
	metadata: {
		id: number;
		version: number;
		config_version: 2;
		description: null;
		/** Values replace payloads in config version 2. */
		payload: null;
		has_experiment: boolean;
		rule_type?: "targeted_release" | "percentage_rollout" | "experiment";
		rule_id?: string;
		experiment_id?: number;
		variant_key?: string;
		holdout_id?: number;
		/**
		 * Plovent's (API.md §5.59): a bandit's weights version the person was
		 * split by, which the exposure reports and the results read as their
		 * version before their id's time.
		 */
		weights_version?: number;
		/**
		 * Plovent's (API.md §5.59's contextual): how a bandit's contextual policy
		 * decided it — its version (0 for the plain split), allocation, logged
		 * propensity and context's code — which the exposure reports.
		 */
		policy?: { version: number; allocation: string; propensity: number | null; context: string };
	};
}

/**
 * The `/flags` response, with v3 records, or the legacy v2 ones for `v=2`.
 *
 * `errorsWhileComputingFlags` must be `false` for a complete evaluation.
 * When it is `true` the SDK switches from replacing its flag map to merging
 * into it, and any flag that was ever returned then never clears.
 */
export function flagsResponse(request: Request, options: FlagsResponseOptions): Response {
	const body = {
		flags: options.flags ?? {},
		errorsWhileComputingFlags: options.errors ?? false,
		requestId: options.requestId,
		evaluatedAt: options.now,
		...(options.cookielessCarry ? { cookielessCarry: options.cookielessCarry } : {}),
		...(options.visit ? { visit: options.visit } : {}),
		...(options.links ? { links: options.links } : {}),
		...(options.config ? { ...REMOTE_CONFIG, ...options.config } : {}),
	};
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { ...JSON_HEADERS, ...corsHeaders(request) },
	});
}

/**
 * The remote config block, served at `/array/<token>/config` and folded into
 * the flags response when a request asks with `config=true`. It follows the
 * body PostHog's Django builds (`posthog/models/remote_config.py`,
 * `build_config`) for a project with every product off, less what only old
 * SDKs read: `defaultIdentifiedOnly` (posthog-js 1.207.1 and older),
 * `isAuthenticated`, `toolbarParams` and `config`.
 *
 * What decides how an SDK behaves against us:
 *
 * - `supportedCompression`: **omitting it turns compression off for the rest
 *   of the page load.** Uncompressed JSON also triggers a CORS preflight on
 *   every request, so the cost of forgetting this is two round trips per batch.
 * - `hasFeatureFlags`: false stops the SDK calling `/flags/` at all, which
 *   saves every page a request. It is true once the project has an active
 *   flag (FLAGS.md §5); the default here is for a deployment without flags.
 * - `autocapture_opt_out`: without it, posthog-js keeps autocapture off for
 *   new visitors.
 * - `push.appIds`, always present: iOS and Android read a missing key as
 *   "register this device", and would post to an endpoint not served here.
 */
export const REMOTE_CONFIG = {
	supportedCompression: ["gzip", "gzip-js"],
	hasFeatureFlags: false,
	captureDeadClicks: false,
	capturePerformance: false,
	autocapture_opt_out: false,
	autocaptureExceptions: false,
	analytics: { endpoint: "/i/v0/e/" },
	elementsChainAsString: true,
	errorTracking: { autocaptureExceptions: false, suppressionRules: [] },
	push: { appIds: [] },
	logs: { captureConsoleLogs: false },
	sessionRecording: false,
	heatmaps: false,
	conversations: false,
	surveys: false,
	productTours: false,
	siteApps: [],
} as const;

/** A URL a recording is triggered or paused by, as PostHog's team keeps one. */
export interface UrlTriggerConfig {
	url: string;
	matching: "regex";
}

/**
 * A project's replay settings, under the names PostHog's team keeps them
 * (`posthog/models/team/team.py`): each unset where it is missing.
 */
export interface ReplayTeamSettings {
	/** A decimal from `"0.00"` to `"1.00"`: the share of sessions recorded. */
	session_recording_sample_rate?: string | null;
	session_recording_minimum_duration_milliseconds?: number | null;
	session_recording_linked_flag?: { id: number; key: string; variant?: string | null } | null;
	session_recording_network_payload_capture_config?: {
		recordHeaders?: boolean;
		recordBody?: boolean;
	} | null;
	session_recording_masking_config?: {
		maskAllInputs?: boolean;
		maskTextSelector?: string;
		blockSelector?: string;
	} | null;
	session_recording_url_trigger_config?: readonly UrlTriggerConfig[] | null;
	session_recording_url_blocklist_config?: readonly UrlTriggerConfig[] | null;
	session_recording_event_trigger_config?: readonly string[] | null;
	session_recording_trigger_match_type_config?: "all" | "any" | null;
	/** Version 2's trigger groups: `{ version: 2, groups }`. */
	session_recording_trigger_groups?: {
		readonly groups?: readonly Readonly<Record<string, unknown>>[];
	} | null;
	session_replay_config?: { record_canvas?: boolean | null } | null;
}

/**
 * The share of sessions recorded as remote config sends it: PostHog's
 * `str(Decimal.normalize())`, so `"0.50"` is `"0.5"`, and all of them, `"1"`,
 * none.
 */
function sampleRateOf(rate: string | null | undefined): string | null {
	if (rate === null || rate === undefined) return null;
	const share = Number(rate);
	if (!Number.isFinite(share)) return null;
	const normalized = share.toFixed(2).replace(/\.?0+$/, "");
	return normalized === "1" ? null : normalized;
}

/**
 * A trigger group as SDKs read it: each event an object, `"purchase"` as
 * `{ name: "purchase" }`, as PostHog normalizes them; and a flag kept as an
 * object, `{ id, key, variant }`, as version 1's linked flag is sent, its key
 * or `{ flag, variant }`. PostHog sends that object as it is kept, which
 * posthog-js reads as no flag at all (`LinkedFlagMatching` takes the
 * object's `flag`), so the group never records.
 */
function sdkTriggerGroup(group: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const conditions = group.conditions as Record<string, unknown> | undefined;
	if (!conditions) return { ...group };
	const sdk: Record<string, unknown> = { ...conditions };
	if (Array.isArray(conditions.events)) {
		sdk.events = conditions.events.map((event: unknown) =>
			typeof event === "string" ? { name: event } : event,
		);
	}
	const flag = conditions.flag as { key?: unknown; variant?: unknown } | null | undefined;
	if (flag && typeof flag === "object" && typeof flag.key === "string") {
		sdk.flag =
			typeof flag.variant === "string" ? { flag: flag.key, variant: flag.variant } : flag.key;
	}
	return { ...group, conditions: sdk };
}

/**
 * The `sessionRecording` block of a project that records, as PostHog's
 * `remote_config.py` builds it (`_build_session_recording_config`, at
 * `7ed26223`) from the team's replay settings, less `domains`, which its
 * config server strips before an SDK sees it
 * (`rust/hypercache-server/src/sanitize.rs`), and less `scriptConfig`'s
 * recorder script, which no project here names. posthog-js records once this
 * is an object, and sends to `endpoint` (REPLAY.md §6).
 *
 * Version 1 is the sample rate, linked flag and URL and event triggers;
 * version 2, trigger groups, each with its own sample rate and conditions,
 * which a project's `session_recording_trigger_groups` turns on, sent beside
 * version 1's fields for SDKs that read only those.
 */
export function sessionRecordingConfig(consoleLogs: boolean, team: ReplayTeamSettings = {}) {
	const recordCanvas = team.session_replay_config?.record_canvas === true;
	const linked = team.session_recording_linked_flag ?? null;
	const v1 = {
		sampleRate: sampleRateOf(team.session_recording_sample_rate),
		linkedFlag: linked
			? linked.variant !== null && linked.variant !== undefined
				? { flag: linked.key, variant: linked.variant }
				: linked.key
			: null,
		urlTriggers: team.session_recording_url_trigger_config ?? [],
		eventTriggers: team.session_recording_event_trigger_config ?? [],
		triggerMatchType: team.session_recording_trigger_match_type_config ?? null,
	};
	const groups = team.session_recording_trigger_groups;
	return {
		endpoint: "/s/",
		consoleLogRecordingEnabled: consoleLogs,
		// Read only by posthog-js 1.115.0 and older, to choose recorder-v2.js.
		recorderVersion: "v2",
		minimumDurationMilliseconds: team.session_recording_minimum_duration_milliseconds || null,
		networkPayloadCapture: team.session_recording_network_payload_capture_config || null,
		masking: team.session_recording_masking_config || null,
		urlBlocklist: team.session_recording_url_blocklist_config ?? [],
		scriptConfig: null,
		recordCanvas,
		canvasFps: recordCanvas ? 3 : null,
		canvasQuality: recordCanvas ? "0.4" : null,
		...(groups
			? { version: 2, triggerGroups: (groups.groups ?? []).map(sdkTriggerGroup), ...v1 }
			: { version: 1, ...v1 }),
	};
}

/**
 * PostHog's `capturePerformance`: network timing in recordings, where the
 * project's `capture_performance_opt_in` is on. Web vitals are not kept here,
 * so they stay off.
 */
export function capturePerformanceConfig(networkTiming: boolean) {
	return networkTiming
		? { network_timing: true, web_vitals: false, web_vitals_allowed_metrics: null }
		: false;
}

/**
 * The `heatmaps` block of a project with heatmaps on (API.md §5.17), as
 * PostHog's `build_heatmaps_config` builds it for a paid organisation: every
 * page, no allowlist to enforce. posthog-js reads only that it is truthy.
 */
export const HEATMAPS_CONFIG = {
	captureMode: "all",
	urlAllowlist: [],
	urlAllowlistEnforced: false,
} as const;

/** What remote config says of a project beyond `REMOTE_CONFIG`. */
export interface RemoteConfigOptions {
	hasFeatureFlags: boolean;
	/** `sessionRecordingConfig`'s block, or false for a project that does not record. */
	sessionRecording?: ReturnType<typeof sessionRecordingConfig> | false;
	/** `capturePerformanceConfig`'s: network timing in recordings, or false. */
	capturePerformance?: ReturnType<typeof capturePerformanceConfig>;
	/** `HEATMAPS_CONFIG`, or false for a project without heatmaps. */
	heatmaps?: typeof HEATMAPS_CONFIG | false;
	/** PostHog's `capture_dead_clicks`: posthog-js's `$dead_click` events. */
	captureDeadClicks?: boolean;
	/**
	 * PostHog's `autocapture_opt_out` (`remote_config.py`, at `88b920df15`):
	 * true turns click autocapture off, where `@plovent/browser/autocapture`
	 * then never loads the part that captures; false, as `REMOTE_CONFIG`
	 * has it, lets it run.
	 */
	autocapture_opt_out?: boolean;
	/**
	 * The running surveys, which turn posthog-js's surveys on, or false: as
	 * PostHog's `build_config` gives them to a project that opted in.
	 */
	surveys?: Record<string, unknown>[] | false;
	/** PostHog's `autocapture_exceptions_opt_in`: posthog-js captures uncaught errors itself. */
	autocaptureExceptions?: boolean;
	/**
	 * PostHog's `errorTracking` block: the same switch, and the suppression
	 * rules posthog-js applies before it sends an exception.
	 */
	errorTracking?: { autocaptureExceptions: boolean; suppressionRules: Record<string, unknown>[] };
	/**
	 * What the project is over its quota for, as PostHog's `build_config`
	 * says it (`posthog/models/remote_config.py` at 7010e51660):
	 * `["recordings"]`, with `sessionRecording` false, so posthog-js records
	 * nothing it could not send. Absent while it is not.
	 */
	quotaLimited?: string[];
	/**
	 * Plovent's own, which PostHog's config has no field of: whether the
	 * visitor must be asked before anything is stored on their device, and
	 * the country that decided it; and the project's whole rule, by which a
	 * site's own server decides for any country (API.md §5.46). And whether
	 * the project sends conversions to ad platforms (`advertising`), and
	 * which, by the names a visitor knows them by (`advertising_partners`):
	 * where it does, Plovent's consent banner asks about advertising too,
	 * ticked where it is an opt-out in the visitor's country
	 * (`advertising_opt_out`, Switzerland). And whether a running experiment keeps this visitor's visit before they
	 * answer (`visit`, `visits`), which the banner's question says. And how
	 * the visitor is counted before they answer (`count`): by the count
	 * cookie, which their client then keeps; by the daily hash; page by
	 * page; or not at all. And which way the project counts before an answer
	 * (`before_answer`, its `consent_before_answer`): `hash`, as PostHog's
	 * cookieless mode counts everyone, their page then sending what PostHog's
	 * does of the device; or `by_country`, where it names nothing of it.
	 */
	consent?: {
		required: boolean;
		country: string | null;
		rule?: {
			required: boolean | string[];
			unknown_country: boolean;
			visit?: string[];
			hash?: string[];
			cookie?: string[];
			before_answer?: "hash" | "by_country";
		};
		visit?: boolean;
		count?: "hash" | "cookie" | "pages" | "none";
		before_answer?: "hash" | "by_country";
		advertising?: boolean;
		advertising_partners?: string[];
		advertising_opt_out?: boolean;
	};
}

/**
 * How long a browser may keep remote config, as PostHog serves it; and, as
 * `consent` is the visitor's country's, by country, which `CF-IPCountry`
 * says wherever Cloudflare stands in front: never by visitor.
 */
const CONFIG_CACHE_HEADERS = {
	"cache-control": "public, max-age=300",
	vary: "Origin, Referer, CF-IPCountry",
} as const;

/**
 * A project token as PostHog's remote config takes it (`hypercache-server`,
 * `token.rs`), or why not: empty is a 401, and more than 200 characters or
 * any but letters, digits, `_` and `-` a 400.
 */
export function configTokenProblem(token: string): { status: 400 | 401; message: string } | null {
	if (token === "") return { status: 401, message: "Token not provided" };
	if (token.length > 200) return { status: 400, message: "Token too long" };
	if (!/^[A-Za-z0-9_-]+$/.test(token)) return { status: 400, message: "Invalid token format" };
	return null;
}

export function remoteConfigResponse(
	request: Request,
	options: RemoteConfigOptions = { hasFeatureFlags: false },
): Response {
	const body = request.method === "HEAD" ? null : JSON.stringify({ ...REMOTE_CONFIG, ...options });
	return new Response(body, {
		status: 200,
		// Last, so its `Vary` keeps `Referer` beside the CORS headers' `Origin`.
		headers: { ...JSON_HEADERS, ...corsHeaders(request), ...CONFIG_CACHE_HEADERS },
	});
}

/**
 * The `.js` variant, loaded by a `<script>` tag rather than fetched: the config
 * inside a function, as PostHog wraps it, with `siteApps` beside it rather
 * than in it. The token is one `configTokenProblem` passed, so it cannot break
 * out of its quotes.
 */
export function remoteConfigScriptResponse(
	request: Request,
	token: string,
	options: RemoteConfigOptions = { hasFeatureFlags: false },
): Response {
	const { siteApps: _, ...config } = { ...REMOTE_CONFIG, ...options };
	const body = `(function() {
  window._POSTHOG_REMOTE_CONFIG = window._POSTHOG_REMOTE_CONFIG || {};
  window._POSTHOG_REMOTE_CONFIG['${token}'] = {
    config: ${JSON.stringify(config)},
    siteApps: []
  }
})();`;
	return new Response(request.method === "HEAD" ? null : body, {
		status: 200,
		headers: {
			"content-type": "application/javascript",
			...corsHeaders(request),
			...CONFIG_CACHE_HEADERS,
		},
	});
}
