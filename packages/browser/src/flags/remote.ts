/*
 * The half of the feature flags that asks `/flags` and keeps the answer
 * current: the request, its retry, the status-0 circuit breaker, the reloads
 * waiting on it, and the periodic refresh. `@plovent/browser/flags` bundles
 * it, so a page that must ask as it loads asks at once; with
 * `@plovent/browser/on-demand`'s `flags`, `FeatureFlagsCore`
 * (`feature-flags.ts`) imports it only once the page must ask, so a page
 * whose server evaluated its flags, which may never ask, loads none of it.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/browser-common/src/feature-flags.ts (`PostHogFeatureFlags`),
 * changed for Plovent as `feature-flags.ts` says.
 */

import type { ApiResponse } from "../common/index.ts";
import { carriedLinks, carryLinks, forgetLinks } from "./links.ts";
import { forgetVisit, keepVisit, keptVisit } from "./visit.ts";
import {
	FeatureFlagError,
	type FlagsHost,
	isRecordObject,
	PERSISTENCE_FEATURE_FLAG_ERRORS,
	STORED_GROUP_PROPERTIES_KEY,
	STORED_PERSON_PROPERTIES_KEY,
} from "./stored.ts";
import {
	isStatusZeroFailureCircuitBreakerTripped,
	updateStatusZeroFailureCount,
} from "./request-reachability.ts";
import type { FeatureFlagsReloadResult, FlagsResponse } from "./types.ts";

// Mirrors the event retry queue's status-0 budget: repeated requests that die
// before any HTTP response while the browser reports itself online are usually
// deterministically blocked (ad blocker, CORS, extension). Stop periodic /flags
// refreshes after this many consecutive failures until connectivity changes.
const MAX_CONSECUTIVE_FLAGS_STATUS_ZERO_FAILURES = 3;

// Gateway statuses worth a second attempt. A status-0 response here is usually
// an ad blocker, an extension or CORS, which is precisely why
// MAX_CONSECUTIVE_FLAGS_STATUS_ZERO_FAILURES exists. Retrying those would just add a
// second doomed request for the users who are already worst served.
//
// The exception is a timeout, which the browser can tell apart by its AbortError and
// which is genuinely transient, so that one case is retried alongside 502/504.
const RETRYABLE_FLAGS_HTTP_STATUSES = [502, 504];
// `/flags` gates what the page renders, so the budget here is a user waiting on
// UI rather than a server batching a flush. With the default single retry the
// worst case stays bounded at timeout + this + timeout.
const FLAGS_RETRY_DELAY_MS = 500;

const isFlagsTimeout = (response: ApiResponse): boolean =>
	response.statusCode === 0 &&
	response.error instanceof Error &&
	response.error.name === "AbortError";

const isRetryableFlagsResponse = (response: ApiResponse): boolean =>
	RETRYABLE_FLAGS_HTTP_STATUSES.includes(response.statusCode) || isFlagsTimeout(response);

/** Longest interval the automatic refresh backs off to while the page has no user interaction. */
const MAX_IDLE_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
// Input-origin events only: a `scroll` event also fires for scrollTo/scrollTop/scrollIntoView,
// so an auto-scrolling carousel on a signage page would keep cancelling the idle backoff.
const USER_INTERACTION_EVENTS = ["click", "keydown", "wheel", "touchstart", "pointerdown"];
const DOM_EVENT_VISIBILITYCHANGE = "visibilitychange";

const getTimezone = (): string | undefined => {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone;
	} catch {
		return undefined;
	}
};

/**
 * The page the flags are for, from which the deployment works out its
 * `$request.*` properties (FLAGS.md §3): its URL without its fragment, each
 * query value but a UTM tag's, `gad_source`'s and a `plv_` one's sent as `1`,
 * so a click id goes by its name alone and nothing else of the query leaves;
 * and its referrer's scheme and host, no more of it. Undefined off a page.
 * Sent with whether the visitor was here before (`Client.returning`), where
 * known.
 */
const pageOf = (): { url: string; referrer: string } | undefined => {
	try {
		const url = new URL(globalThis.location.href);
		url.hash = "";
		for (const [name, value] of [...url.searchParams]) {
			if (value && !/^(utm_|plv_|gad_source$)/.test(name)) url.searchParams.set(name, "1");
		}
		let referrer = "";
		try {
			const from = new URL(globalThis.document.referrer);
			referrer = `${from.protocol}//${from.host}`;
		} catch {
			// None, or none that is a URL: the page was reached directly.
		}
		return { url: url.href, referrer };
	} catch {
		return undefined;
	}
};

type ReloadCompletion = (result: FeatureFlagsReloadResult) => void;

export class FlagsRemote {
	/** Who the visitor was before identify, sent once so `/flags` evaluates them as one person. */
	private _anonDistinctId: string | undefined;
	private _pendingReloads = new Set<ReloadCompletion>();
	private _activeReloads = new Set<ReloadCompletion>();
	private _requestInFlight: boolean = false;
	/** Whether a request waits for the client to place the visitor (`client.placing`), to be asked then. */
	private _awaitsPlacing: boolean = false;
	private _requestGeneration: number = 0;
	private _additionalReloadRequested: boolean = false;
	private _reloadDebouncer: ReturnType<typeof setTimeout> | undefined;
	private _consecutiveStatusZeroFailures: number = 0;
	private _refreshInterval: ReturnType<typeof setInterval> | undefined;
	private _refreshIntervalMs: number | undefined;
	private _dueRefreshIntervalMs: number | undefined;
	private _hadUserInteraction: boolean = false;
	private _lastRefreshAt: number | undefined;
	private readonly _window: Window | undefined;
	private readonly _document: Document | undefined;
	private readonly _host: FlagsHost;

	constructor(host: FlagsHost) {
		this._host = host;
		try {
			this._window = typeof window === "undefined" ? undefined : window;
			this._document = typeof document === "undefined" ? undefined : document;
		} catch {
			this._window = undefined;
			this._document = undefined;
		}
		this._window?.addEventListener?.("online", this._onOnline, { passive: true });
		this._syncAutomaticRefresh();
	}

	/** Whether a request to `/flags` is out now. */
	get inFlight(): boolean {
		return this._requestInFlight;
	}

	private _onOnline = (): void => {
		const wasTripped = this._hasStatusZeroCircuitBreakerTripped();
		this._consecutiveStatusZeroFailures = 0;
		if (wasTripped) {
			this._host.reloadFeatureFlags();
		}
	};

	/** The first refresh, due `refreshIntervalMs` from `since`, before this half was loaded. */
	refreshSince(since: number): void {
		if (this._refreshIntervalMs !== undefined) {
			this._lastRefreshAt = since;
			this._refreshIfDue();
		}
	}

	private _refreshIfDue = (): void => {
		const refreshIntervalMs = this._refreshIntervalMs;
		const dueIntervalMs = this._dueRefreshIntervalMs ?? refreshIntervalMs;
		if (
			refreshIntervalMs === undefined ||
			dueIntervalMs === undefined ||
			!this._document ||
			this._document.visibilityState === "hidden" ||
			Date.now() - (this._lastRefreshAt ?? 0) < dueIntervalMs
		) {
			return;
		}

		// An idle page (a kiosk or a signage screen) would otherwise poll forever, so back off
		// while nobody interacts with it and return to the configured interval when somebody does.
		this._dueRefreshIntervalMs =
			this._hadUserInteraction || !this._host.config.idleRefreshBackoff
				? refreshIntervalMs
				: Math.min(dueIntervalMs * 2, MAX_IDLE_REFRESH_INTERVAL_MS);
		this._hadUserInteraction = false;
		this._host.reloadFeatureFlags();
		this._scheduleNextRefresh();
	};

	private _onUserInteraction = (): void => {
		if (this._hadUserInteraction && this._dueRefreshIntervalMs === this._refreshIntervalMs) {
			return;
		}
		this._resumeConfiguredInterval();
	};

	private _onVisibilityChange = (): void => {
		if (this._document?.visibilityState === "visible") {
			// Deliberately not through _onUserInteraction: refreshes fall due while the page is
			// hidden, and an interaction from before it was hidden would skip the due check here.
			this._resumeConfiguredInterval();
		}
	};

	private _resumeConfiguredInterval(): void {
		this._hadUserInteraction = true;
		this._dueRefreshIntervalMs = this._refreshIntervalMs;
		this._refreshIfDue();
	}

	private _syncAutomaticRefresh(): void {
		const config = this._host.config;
		const configuredIntervalMs = config.refreshIntervalMs;
		const refreshIntervalMs =
			this._document && configuredIntervalMs !== undefined && configuredIntervalMs > 0
				? configuredIntervalMs
				: undefined;
		if (!config.idleRefreshBackoff) {
			this._dueRefreshIntervalMs = refreshIntervalMs;
		}
		if (refreshIntervalMs === this._refreshIntervalMs) {
			return;
		}

		this._stopAutomaticRefresh();
		if (refreshIntervalMs === undefined) {
			return;
		}

		this._refreshIntervalMs = refreshIntervalMs;
		this._dueRefreshIntervalMs = refreshIntervalMs;
		this._scheduleNextRefresh();
		if (this._document?.addEventListener) {
			this._document.addEventListener(DOM_EVENT_VISIBILITYCHANGE, this._onVisibilityChange, {
				passive: true,
			});
			for (const eventName of USER_INTERACTION_EVENTS) {
				this._document.addEventListener(eventName, this._onUserInteraction, {
					capture: true,
					passive: true,
				});
			}
		}
	}

	private _scheduleNextRefresh(): void {
		if (this._refreshIntervalMs === undefined) {
			return;
		}
		if (this._refreshInterval !== undefined) {
			clearInterval(this._refreshInterval);
		}
		this._lastRefreshAt = Date.now();
		this._refreshInterval = setInterval(this._refreshIfDue, this._refreshIntervalMs);
	}

	private _stopAutomaticRefresh(): void {
		if (this._refreshInterval !== undefined) {
			clearInterval(this._refreshInterval);
			this._refreshInterval = undefined;
			this._document?.removeEventListener?.(DOM_EVENT_VISIBILITYCHANGE, this._onVisibilityChange);
			for (const eventName of USER_INTERACTION_EVENTS) {
				this._document?.removeEventListener?.(eventName, this._onUserInteraction, {
					capture: true,
				});
			}
		}
		this._refreshIntervalMs = undefined;
		this._dueRefreshIntervalMs = undefined;
		this._hadUserInteraction = false;
		this._lastRefreshAt = undefined;
	}

	dispose(): void {
		this._stopAutomaticRefresh();
		this.reset();
		this._window?.removeEventListener?.("online", this._onOnline);
	}

	/** Another visitor, or none: nothing asked for the last one is waited on or kept. */
	reset(): void {
		this._requestGeneration++;
		this._settleReloads(this._pendingReloads, "cancelled");
		this._settleReloads(this._activeReloads, "cancelled");
		this._additionalReloadRequested = false;
		this._anonDistinctId = undefined;
		this._clearDebouncer();
		this._consecutiveStatusZeroFailures = 0;
	}

	private _getValidEvaluationEnvironments(): string[] {
		const envs = this._host.config.evaluationContexts;

		if (!envs?.length) {
			return [];
		}

		return envs.filter((env: string) => {
			const isValid = env && typeof env === "string" && env.trim().length > 0;
			if (!isValid) {
				this._host.logger?.error(
					"Invalid evaluation context found:",
					env,
					"Expected non-empty string",
				);
			}
			return isValid;
		});
	}

	private _getValidFlagKeys(): string[] | undefined {
		const flagKeys = this._host.config.flagKeys;

		if (flagKeys === undefined) {
			return undefined;
		}

		return flagKeys.filter((flagKey: string) => {
			const isValid = flagKey && typeof flagKey === "string" && flagKey.trim().length > 0;
			if (!isValid) {
				this._host.logger?.error("Invalid flag key found:", flagKey, "Expected non-empty string");
			}
			return isValid;
		});
	}

	/**
	 * Reloads feature flags asynchronously.
	 *
	 * Constraints:
	 *
	 * 1. Avoid parallel requests
	 * 2. Delay a few milliseconds after each reload call to batch subsequent changes together
	 */
	reload(): void {
		if (this._host.config.featureFlagsDisabled || this._hasStatusZeroCircuitBreakerTripped()) {
			return;
		}

		if (this._requestInFlight) {
			// Record the queued reload before the debounce fires so the in-flight response
			// cannot clear identity state needed by the next request.
			this._additionalReloadRequested = true;
		}

		if (this._reloadDebouncer) {
			// If we're already in a debounce then we don't want to do anything
			return;
		}

		// Debounce multiple calls on the same tick
		this._reloadDebouncer = setTimeout(() => {
			this.ask();
		}, 5);
	}

	/** Await the next requested evaluation, rather than cached or locally injected flag changes. */
	reloadAsync(): Promise<FeatureFlagsReloadResult> {
		if (
			!this._host.client ||
			this._host.config.featureFlagsDisabled ||
			this._hasStatusZeroCircuitBreakerTripped()
		) {
			return Promise.resolve({ status: "skipped" });
		}
		return new Promise((resolve) => {
			this._pendingReloads.add(resolve);
			this.reload();
		});
	}

	ensureLoaded(): void {
		if (
			this._host.hasLoadedFlags ||
			this._requestInFlight ||
			this._awaitsPlacing ||
			this._reloadDebouncer
		) {
			// If we are or have already loaded the flags then we don't want to do anything
			return;
		}

		this.reload();
	}

	setAnonymousDistinctId(anonDistinctId: string | undefined): void {
		this._anonDistinctId = anonDistinctId;
	}

	private _settleReloads(
		completions: Set<ReloadCompletion>,
		status: FeatureFlagsReloadResult["status"],
	): void {
		completions.forEach((complete) => complete({ status }));
		completions.clear();
	}

	private _clearDebouncer(): void {
		clearTimeout(this._reloadDebouncer);
		this._reloadDebouncer = undefined;
	}

	/** Ask `/flags` now, or once the request out returns. */
	ask(): void {
		this._clearDebouncer();
		const host = this._host;
		const client = host.client;
		if (!client || host.config.featureFlagsDisabled || this._hasStatusZeroCircuitBreakerTripped()) {
			this._settleReloads(this._pendingReloads, "skipped");
			return;
		}
		if (this._requestInFlight) {
			this._additionalReloadRequested = true;
			return;
		}
		// A visitor the client has not placed yet (API.md §5.46): whether they must be asked, and
		// how they are counted before they answer, is the deployment's to say. The request waits
		// for it, a few seconds at most, so that it is made once, as who the visitor then is, with
		// their visit, their links and their count id; asked before, it named none of them, and a
		// visitor who need not be asked was evaluated a second time as someone else.
		const placing = client.placing;
		if (placing) {
			if (!this._awaitsPlacing) {
				this._awaitsPlacing = true;
				const placed = (): void => {
					this._awaitsPlacing = false;
					this.ask();
				};
				void placing.then(placed, placed);
			}
			return;
		}

		const data: Record<string, unknown> = {
			token: client.projectToken,
			distinct_id: client.distinctId,
			groups: client.groups,
			$anon_distinct_id: this._anonDistinctId,
			person_properties: {
				...client.initialPersonProperties,
				...(host.read(STORED_PERSON_PROPERTIES_KEY) || {}),
				$lib: client.library.name,
				$lib_version: client.library.version,
			},
			group_properties: host.read(STORED_GROUP_PROPERTIES_KEY),
		};
		// A visitor carried from a cookieless visit (API.md §5.46): the visit sealed, or asked for.
		const carry = client.cookielessCarry;
		// A cookieless visitor's events may name nothing the page reads of the device, its time zone
		// among it: neither then does what asks their flags, so the deployment, which hashes the
		// visitor's day by the time zone it is given, hashes it for both by the project's. Nor does
		// the request that asks for such a visit after the yes: the deployment works the visit out
		// from it as it did while cookieless, and a zone named now would be another day's visit for
		// the hours the two days differ, the variant they saw lost at the yes.
		if (!client.cookielessStrict && !(carry?.pending && carry.strict)) {
			data.timezone = getTimezone();
		}
		if (client.deviceId !== undefined) {
			data.$device_id = client.deviceId;
		}
		const page = pageOf();
		if (page) {
			// Whether the visitor was here before, where it is known: never of a cookieless one.
			const returning = client.returning;
			data.page = returning === undefined ? page : { ...page, returning };
		}
		if (carry?.token) {
			data.cookieless_carry = carry.token;
		} else if (carry?.pending) {
			data.cookieless_carry = true;
		}
		// A visit kept (API.md §5.46, `visits`): what its session cookie kept, sent by a client that
		// may keep one, and by the request carrying it at a yes, which seals what it kept with it.
		const keepsVisit = client.keepsVisit === true;
		if (keepsVisit || carry?.pending) {
			data.visit = keptVisit(client.projectToken) ?? {};
		}
		// The routes the visit's links carry (API.md §5.62, `cookieless: "links"`): sent, even none,
		// by a client that carries them, and by the request carrying the visit at a yes, which seals
		// them with it.
		const carriesLinks = client.carriesLinks === true;
		if (carriesLinks || carry?.pending) {
			data.links = carriedLinks();
		}
		// The count cookie's id, where it counts the visitor (API.md §5.46): what the deployment
		// evaluates them by, as it counts their events, and carries their visit by at a yes.
		const countId = client.countId;
		if (countId !== undefined) {
			data.count_id = countId;
		}
		const evaluationContexts = this._getValidEvaluationEnvironments();
		if (evaluationContexts.length) {
			data.evaluation_contexts = evaluationContexts;
		}
		const flagKeys = this._getValidFlagKeys();
		if (flagKeys !== undefined) {
			data.flag_keys = flagKeys;
		}

		const requestGeneration = this._requestGeneration;
		const completions = this._pendingReloads;
		this._pendingReloads = new Set();
		this._activeReloads = completions;
		this._requestInFlight = true;

		const requestAdditionalReload = (): void => {
			if (this._additionalReloadRequested) {
				this._additionalReloadRequested = false;
				this.ask();
			}
		};
		const handleResponse = (response: ApiResponse): void => {
			const json = (response.json ?? {}) as Partial<FlagsResponse>;
			const errorsLoading = response.statusCode !== 200;
			this._requestInFlight = false;
			if (requestGeneration !== this._requestGeneration) {
				requestAdditionalReload();
				return;
			}
			this._trackStatusZeroReachability(response.statusCode);
			if (!errorsLoading && !this._additionalReloadRequested) {
				this._anonDistinctId = undefined;
			}
			// The visit asked for comes back sealed, or not at all where it cannot be carried.
			if (!errorsLoading && data.cookieless_carry === true) {
				const sealed = typeof json.cookielessCarry === "string" ? json.cookielessCarry : undefined;
				host.client?.setCookielessCarry?.(sealed);
				// What the visit kept is sealed with it now: its cookie, and its links, are done with.
				if (sealed) {
					forgetVisit(client.projectToken);
					forgetLinks();
				}
			}
			// What the visit's links carry now, carried on while the visitor is still cookieless.
			if (!errorsLoading && carriesLinks && client.carriesLinks && isRecordObject(json.links)) {
				carryLinks(json.links as Record<string, unknown>);
			}
			// What the visit keeps now, kept while the visitor still may have it kept.
			if (!errorsLoading && keepsVisit && client.keepsVisit && isRecordObject(json.visit)) {
				keepVisit(client.projectToken, json.visit as Record<string, unknown>);
			}
			host.fromRemote(!errorsLoading);

			const flagErrors: string[] = [];
			if (response.error) {
				flagErrors.push(
					response.error instanceof Error && response.error.name === "AbortError"
						? FeatureFlagError.TIMEOUT
						: response.error instanceof Error
							? FeatureFlagError.CONNECTION_ERROR
							: FeatureFlagError.UNKNOWN_ERROR,
				);
			} else if (response.statusCode !== 200) {
				flagErrors.push(FeatureFlagError.apiError(response.statusCode));
			}
			if (json.errorsWhileComputingFlags) {
				flagErrors.push(FeatureFlagError.ERRORS_WHILE_COMPUTING);
			}
			const isQuotaLimited = !!json.quotaLimited?.includes("feature_flags");
			if (isQuotaLimited) {
				flagErrors.push(FeatureFlagError.QUOTA_LIMITED);
			}
			host.write({ [PERSISTENCE_FEATURE_FLAG_ERRORS]: flagErrors });

			if (isQuotaLimited) {
				host.logger?.warn(
					"You have hit your feature flags quota limit, and will not be able to load feature flags until the quota is reset.",
				);
			} else {
				host.receivedFeatureFlags(json, errorsLoading);
			}
			this._settleReloads(
				completions,
				flagErrors.length || !isRecordObject(json.flags) ? "error" : "loaded",
			);
			requestAdditionalReload();
		};
		const handleError = (error: unknown): void => {
			this._requestInFlight = false;
			if (requestGeneration !== this._requestGeneration) {
				requestAdditionalReload();
				return;
			}
			host.write({ [PERSISTENCE_FEATURE_FLAG_ERRORS]: [FeatureFlagError.CONNECTION_ERROR] });
			host.logger?.error("Feature flag request failed", error);
			host.fallBack();
			this._settleReloads(completions, "error");
			requestAdditionalReload();
		};

		// A transport failure resolves with `statusCode: 0` rather than rejecting, so the
		// retry decision lives on the success path; the catch only covers a throw from
		// `sendRequest` itself, which carries no status to classify and stays terminal.
		//
		// Retries are deliberately invisible to the rest of the class: `_requestInFlight`
		// stays true and neither `handleResponse` nor `handleError` runs until the last
		// attempt, so one logical reload still counts once towards the status-zero
		// circuit breaker and fires its callbacks once.
		let attemptsLeft = host.config.requestMaxRetries ?? 1;

		const attempt = (): void => {
			if (
				requestGeneration !== this._requestGeneration ||
				!host.client ||
				host.config.featureFlagsDisabled
			) {
				this._requestInFlight = false;
				this._settleReloads(completions, "skipped");
				requestAdditionalReload();
				return;
			}

			try {
				void client
					.sendRequest("/flags/?v=3", {
						target: "flags",
						method: "POST",
						body: data,
						sentAt: "body",
						timeoutMs: host.config.requestTimeoutMs,
					})
					.then((response) => {
						if (
							isRetryableFlagsResponse(response) &&
							attemptsLeft > 0 &&
							requestGeneration === this._requestGeneration
						) {
							attemptsLeft--;
							setTimeout(attempt, FLAGS_RETRY_DELAY_MS);
							return;
						}
						handleResponse(response);
					})
					.catch(handleError);
			} catch (error) {
				handleError(error);
			}
		};

		attempt();
	}

	private _hasStatusZeroCircuitBreakerTripped(): boolean {
		return isStatusZeroFailureCircuitBreakerTripped(
			this._consecutiveStatusZeroFailures,
			MAX_CONSECUTIVE_FLAGS_STATUS_ZERO_FAILURES,
		);
	}

	private _trackStatusZeroReachability(statusCode: number): void {
		this._consecutiveStatusZeroFailures = updateStatusZeroFailureCount(
			statusCode,
			this._consecutiveStatusZeroFailures,
			MAX_CONSECUTIVE_FLAGS_STATUS_ZERO_FAILURES,
			() =>
				this._host.logger?.warn(
					"Feature flag requests are failing before receiving an HTTP response; this can happen due to network issues, CORS, browser blocking, or ad blockers. Stopped refreshing feature flags; will try again when connectivity changes.",
				),
		);
	}
}
