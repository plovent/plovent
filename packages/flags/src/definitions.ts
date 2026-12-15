/**
 * The copies of a project's flags and cohorts that evaluation reads
 * (FLAGS.md §2, decision 4). Asking the project's object on every `/flags` request would
 * put a round trip to wherever it lives in front of every page, so a copy is
 * kept for 30 seconds, counted from when it was read from the object:
 * - in the isolate, which works on any host;
 * - in the location's cache, shared by the isolates there. On a
 *   `*.workers.dev` host that cache keeps nothing.
 *
 * A change made through the API drops both copies where it was made. Other
 * locations see it within the 30 seconds and a read, or, while the object
 * can't be read, `DEFINITIONS_STALE_MS` more.
 */

import { exceptionAutocaptureOf } from "./capture.ts";
import type { StoredTally } from "./behaviour.ts";
import { checkCohortFilters, withActions } from "./cohorts.ts";
import { checkConfig } from "./config.ts";
import type {
	FlagStore,
	StoredCohort,
	StoredFlag,
	StoredHogFunctionDoc,
	StoredLiveAlertDoc,
} from "./store.ts";
import type { ListedEvaluations } from "./evaluations.ts";
import { sdkFeatures } from "./features.ts";
import { INDEXNOW_KEY } from "./indexnow.ts";
import { sdkSurveys, surveyFlagIds } from "./surveys.ts";
import type { BanditScheduleOf } from "./bandit.ts";
import type { CookielessTreatmentOf, GlobalHoldoutOf } from "./types.ts";
import { sdkWebExperiments } from "./webexperiments.ts";

export const DEFINITIONS_TTL_MS = 30_000;

/**
 * How long past `DEFINITIONS_TTL_MS` the isolate's copy is still answered
 * while another caller in it reads the object anew, or where reading it
 * fails: so a copy lapsing never sends every caller in the isolate to the
 * project's one object at once, nor fails them while it is overloaded (the
 * 2026-10-30 scale run).
 */
export const DEFINITIONS_STALE_MS = 5 * 60_000;

/** A read under way longer than this is taken as abandoned, its request ended, and made again. */
const READING_MS = 10_000;

/**
 * The project's settings remote config's `sessionRecording` block reads,
 * PostHog's team's (API.md §5.16).
 */
export const REPLAY_SETTINGS = [
	"session_recording_sample_rate",
	"session_recording_minimum_duration_milliseconds",
	"session_recording_linked_flag",
	"session_recording_network_payload_capture_config",
	"session_recording_masking_config",
	"session_recording_url_trigger_config",
	"session_recording_url_blocklist_config",
	"session_recording_event_trigger_config",
	"session_recording_trigger_match_type_config",
	"session_recording_trigger_groups",
	"session_replay_config",
] as const;

/** Those of `REPLAY_SETTINGS` the project has set. */
function replaySettingsOf(settings: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const set: Record<string, unknown> = {};
	for (const name of REPLAY_SETTINGS) {
		if (settings[name] !== undefined) set[name] = settings[name];
	}
	return set;
}

/**
 * Which agents' calls are recorded and when a failing tool is told (API.md
 * §5.48): the project's `agent_calls`, which the API reads for each REST
 * request by full access and the recorder for each batch holding a failure,
 * from this copy rather than the project's object.
 */
export interface AgentCallsSettings {
	/** Whether REST requests by full-access tokens are recorded too, as limited credentials' are. */
	full_access: boolean;
	/** How many failures of one tool in 30 minutes tell it failing: 1, the first. */
	failures_to_tell: number;
}

export const AGENT_CALLS_DEFAULTS: AgentCallsSettings = { full_access: false, failures_to_tell: 1 };

/** The project's `agent_calls` as kept, each one not kept, or not one, its default. */
export function agentCallsSettingsOf(stored: unknown): AgentCallsSettings {
	const kept =
		stored !== null && typeof stored === "object" && !Array.isArray(stored)
			? (stored as Record<string, unknown>)
			: {};
	const failures = kept.failures_to_tell;
	return {
		full_access:
			typeof kept.full_access === "boolean" ? kept.full_access : AGENT_CALLS_DEFAULTS.full_access,
		failures_to_tell:
			typeof failures === "number" && Number.isInteger(failures) && failures >= 1 && failures <= 100
				? failures
				: AGENT_CALLS_DEFAULTS.failures_to_tell,
	};
}

export interface Definitions {
	flags: StoredFlag[];
	cohorts: StoredCohort[];
	/** The project's group types, by index: `{"0": "company"}`. */
	groupTypes: Record<string, string>;
	/** The tallies the flags' behavioural cohorts read, which ingest counts (`behaviour.ts`). */
	tallies: StoredTally[];
	/** The zone behavioural conditions are answered in: the one those tallies count days in. */
	tallyZone: string;
	/** What posthog-js reads from `/api/surveys`: the running surveys, as PostHog serves them. */
	surveys: Record<string, unknown>[];
	/** Whether remote config turns surveys on: the project's `surveys_opt_in`. */
	surveysOptIn: boolean;
	/**
	 * Whether remote config turns exception autocapture on: the project's
	 * `autocapture_exceptions_opt_in`, on unless set false (`exceptionAutocaptureOf`).
	 */
	autocaptureExceptions?: boolean;
	/** Whether remote config turns click autocapture off: the project's `autocapture_opt_out`. */
	autocaptureOptOut?: boolean;
	/**
	 * The hosts error tracking fetches scripts' source maps from, the
	 * project's `source_map_hosts` (API.md §5.22), beside the hosts its site
	 * is served on; absent, or empty, where it lists none.
	 */
	sourceMapHosts?: string[];
	/**
	 * The project's replay settings, under PostHog's names (`REPLAY_SETTINGS`),
	 * which remote config's `sessionRecording` block is built from: those set.
	 */
	sessionReplay?: Record<string, unknown>;
	/** Whether remote config turns network timing in recordings on: the project's `capture_performance_opt_in`. */
	capturePerformance?: boolean;
	/**
	 * The project's `cookieless_server_hash_mode`, as set, which ingest and
	 * `/flags` read (API.md §5.46); absent until it is, for stateful.
	 */
	cookielessMode?: 0 | 1 | 2;
	/** The project's `consent_required`, which remote config's `consent` reads; null for the default. */
	consentRequired?: boolean | string[] | null;
	/** The project's `consent_required_unknown_country`; absent for true. */
	consentRequiredUnknownCountry?: boolean;
	/**
	 * The project's `consent_before_answer` (API.md §5.46); absent for the
	 * default, `hash`: a visitor not yet asked counted as PostHog's cookieless
	 * mode counts them, in every country.
	 */
	consentBeforeAnswer?: "by_country";
	/**
	 * The project's `consent_strict_countries`, as set; absent for the
	 * default, Germany. Read only where the project counts by country
	 * (`consentBeforeAnswer`): `@plovent/cookieless`' `actingStrictCountries`.
	 */
	consentStrictCountries?: string[];
	/** The project's `consent_strict_counting`; absent for `pages`. */
	consentStrictCounting?: "pages" | "none";
	/**
	 * The project's `consent_visit_countries`, as set: where a cookieless
	 * visit's experiment variants are kept for it (API.md §5.46, `visits`);
	 * absent for the default, `VISIT_COUNTRIES`.
	 */
	consentVisitCountries?: string[];
	/**
	 * The project's `consent_hash_countries`, as set: where a visitor not yet
	 * asked is counted by the daily hash, the address cut (API.md §5.46);
	 * absent for the default, `HASH_COUNTRIES`.
	 */
	consentHashCountries?: string[];
	/**
	 * The project's `consent_cookie_countries`, as set: where a visitor not
	 * yet asked is counted by the count cookie (API.md §5.46); absent for the
	 * default, `COOKIE_COUNTRIES`.
	 */
	consentCookieCountries?: string[];
	/** The project's `consent_privacy_signal`; absent for `count`. */
	consentPrivacySignal?: "count" | "refuse";
	/**
	 * The running experiments' treatment of cookieless visitors, by the id
	 * their rule carries, which `/flags` reads (API.md §5.46); absent in a copy
	 * from before, which holds no one out for 30 seconds.
	 */
	cookielessExperiments?: Record<string, CookielessTreatmentOf>;
	/**
	 * The variants still cut of each experiment ended unshipped, by the id
	 * its rule carries (`endedCuts`, API.md §5.45); absent in a copy from
	 * before, which shows them for 30 seconds.
	 */
	endedCuts?: Record<string, string[]>;
	/**
	 * The project's global holdout while it runs (`globalHoldoutFor`, API.md
	 * §5.55); absent while it is off, and in a copy from before, which holds
	 * no one out for 30 seconds.
	 */
	globalHoldout?: GlobalHoldoutOf;
	/**
	 * The bandits' weights versions, by the id their rule carries
	 * (`banditSchedules`, API.md §5.59); absent where there are none, and in a
	 * copy from before, which splits by the rule's newest weights for 30
	 * seconds.
	 */
	bandits?: Record<string, BanditScheduleOf>;
	/** The flags surveys own, by id, which servers' local evaluation leaves out, as PostHog's does. */
	surveyFlags?: number[];
	/** What posthog-js lists from `/api/early_access_features`, every stage: the endpoint keeps those asked. */
	earlyAccessFeatures?: Record<string, unknown>[];
	/** What posthog-js reads from `/api/web_experiments`: the drafts and running ones. */
	webExperiments?: Record<string, unknown>[];
	/** The hog functions that run, which ingest matches events to (`@plovent/destinations`). */
	destinations?: StoredHogFunctionDoc[];
	/**
	 * The project's live alerts, which ingest matches stored events to
	 * (API.md §5.29), as their library object published them; absent where
	 * it has none, and in a copy from before.
	 */
	liveAlerts?: StoredLiveAlertDoc[];
	/**
	 * The running AI evaluations, which ingest samples generations for, and
	 * the provider keys, sealed, and active key the queue's consumer judges
	 * with (`@plovent/evaluations`).
	 */
	evaluations?: ListedEvaluations;
	/** The project's `agent_calls`; absent in a copy from before, for the defaults. */
	agentCalls?: AgentCallsSettings;
	/**
	 * The project's IndexNow key while it sets `indexnow` (API.md §5.72),
	 * which the local flags feed carries to the site's server; absent while
	 * it is off.
	 */
	indexNowKey?: string;
	revision: number;
	/** When they were read from the object, epoch ms. */
	read_at: number;
}

const kept = new Map<string, Definitions>();

/**
 * The isolate's copy of a project's definitions, read from nowhere: fresh,
 * or within `DEFINITIONS_STALE_MS` past `DEFINITIONS_TTL_MS`; undefined
 * where the isolate holds none so recent. For what must not wait on a read,
 * as capture's choice of queue (API.md §5.29): its caller reads them anew
 * with `definitionsOf`, off its own path, where this is undefined or not
 * fresh.
 */
export function keptDefinitionsOf(project: string, now: number): Definitions | undefined {
	const inIsolate = kept.get(project);
	return inIsolate !== undefined &&
		now - inIsolate.read_at < DEFINITIONS_TTL_MS + DEFINITIONS_STALE_MS
		? inIsolate
		: undefined;
}

const cacheKey = (project: string) =>
	new Request(`https://flags.plovent.invalid/${encodeURIComponent(project)}`);

export async function definitionsOf(
	store: FlagStore,
	project: string,
	now: number,
	cache?: Cache,
): Promise<Definitions> {
	const inIsolate = kept.get(project);
	if (inIsolate !== undefined && now - inIsolate.read_at < DEFINITIONS_TTL_MS) return inIsolate;
	const stale =
		inIsolate !== undefined && now - inIsolate.read_at < DEFINITIONS_TTL_MS + DEFINITIONS_STALE_MS
			? inIsolate
			: undefined;
	// One caller in the isolate reads; the others answer the copy meanwhile.
	// Marked, not shared as a promise: a request may not settle another's.
	const under = reading.get(project);
	if (stale && under !== undefined && now - under.at < READING_MS) return stale;
	const mine = { at: now };
	reading.set(project, mine);
	try {
		return await readDefinitions(store, project, now, cache);
	} catch (error) {
		if (stale) return stale;
		throw error;
	} finally {
		if (reading.get(project) === mine) reading.delete(project);
	}
}

/** Reads under way in the isolate, by project: when each began. */
const reading = new Map<string, { at: number }>();

/** The location's copy where fresh, else the project's object's, kept in both. */
async function readDefinitions(
	store: FlagStore,
	project: string,
	now: number,
	cache?: Cache,
): Promise<Definitions> {
	const fresh = (d: Definitions | undefined) =>
		d !== undefined && now - d.read_at < DEFINITIONS_TTL_MS;
	if (cache) {
		const hit = await cache.match(cacheKey(project)).catch(() => undefined);
		const cached = hit
			? ((await hit.json().catch(() => undefined)) as Definitions | undefined)
			: undefined;
		// A copy from before cohorts, group types, tallies and surveys were kept is as stale as an old one.
		if (
			fresh(cached) &&
			Array.isArray(cached?.cohorts) &&
			cached?.groupTypes &&
			Array.isArray(cached?.tallies) &&
			typeof cached?.tallyZone === "string" &&
			Array.isArray(cached?.surveys) &&
			Array.isArray(cached?.destinations)
		) {
			kept.set(project, cached as Definitions);
			return cached as Definitions;
		}
	}
	const listed = await store.list();
	// What was written was checked; a document this server cannot read is left
	// out, as PostHog's builders do. A flag naming a cohort left out fails.
	const flags = listed.flags.filter((flag) => checkConfig(flag.filters).config !== null);
	// Each with the actions it names filled in, as evaluation reads it.
	const actions = new Map(listed.actions.map((action) => [action.id, action]));
	const cohorts = listed.cohorts
		.filter((cohort) => cohort.is_static || checkCohortFilters(cohort.filters, false).length === 0)
		.map((cohort) => withActions(cohort, actions));
	const definitions: Definitions = {
		flags,
		cohorts,
		groupTypes: listed.groupTypes,
		tallies: listed.tallies,
		tallyZone: listed.tallyZone,
		surveys: sdkSurveys(listed.surveys, listed.flags, listed.actions),
		surveysOptIn: listed.settings.surveys_opt_in === true,
		autocaptureExceptions: exceptionAutocaptureOf(listed.settings),
		autocaptureOptOut: listed.settings.autocapture_opt_out === true,
		sourceMapHosts: Array.isArray(listed.settings.source_map_hosts)
			? listed.settings.source_map_hosts.filter((host): host is string => typeof host === "string")
			: [],
		sessionReplay: replaySettingsOf(listed.settings),
		capturePerformance: listed.settings.capture_performance_opt_in === true,
		...consentDefinitionsOf(listed.settings),
		agentCalls: agentCallsSettingsOf(listed.settings.agent_calls),
		...(listed.settings.indexnow === true &&
		typeof listed.settings.indexnow_key === "string" &&
		INDEXNOW_KEY.test(listed.settings.indexnow_key)
			? { indexNowKey: listed.settings.indexnow_key }
			: {}),
		surveyFlags: listed.surveys.flatMap(surveyFlagIds),
		earlyAccessFeatures: sdkFeatures(listed.features, listed.flags),
		webExperiments: sdkWebExperiments(listed.webExperiments, listed.flags),
		destinations: listed.hogFunctions,
		...(listed.liveAlerts && listed.liveAlerts.length > 0 ? { liveAlerts: listed.liveAlerts } : {}),
		...(listed.evaluations ? { evaluations: listed.evaluations } : {}),
		...(listed.cookielessExperiments
			? { cookielessExperiments: listed.cookielessExperiments }
			: {}),
		...(listed.endedCuts ? { endedCuts: listed.endedCuts } : {}),
		...(listed.globalHoldout ? { globalHoldout: listed.globalHoldout } : {}),
		...(listed.bandits && Object.keys(listed.bandits).length > 0
			? { bandits: listed.bandits }
			: {}),
		revision: listed.revision,
		read_at: now,
	};
	kept.set(project, definitions);
	if (cache) {
		const seconds = Math.ceil(DEFINITIONS_TTL_MS / 1000);
		await cache
			.put(
				cacheKey(project),
				new Response(JSON.stringify(definitions), {
					headers: { "content-type": "application/json", "cache-control": `max-age=${seconds}` },
				}),
			)
			.catch(() => undefined);
	}
	return definitions;
}

/** Cookieless mode's and consent's settings, those the project has set (API.md §5.46). */
function consentDefinitionsOf(
	settings: Readonly<Record<string, unknown>>,
): Pick<
	Definitions,
	| "cookielessMode"
	| "consentRequired"
	| "consentRequiredUnknownCountry"
	| "consentBeforeAnswer"
	| "consentStrictCountries"
	| "consentStrictCounting"
	| "consentPrivacySignal"
	| "consentVisitCountries"
	| "consentHashCountries"
	| "consentCookieCountries"
> {
	const mode = settings.cookieless_server_hash_mode;
	const required = settings.consent_required;
	const byCountry = settings.consent_before_answer === "by_country";
	return {
		...(mode === 0 || mode === 1 || mode === 2 ? { cookielessMode: mode } : {}),
		...(typeof required === "boolean"
			? { consentRequired: required }
			: Array.isArray(required)
				? {
						consentRequired: required.filter((code): code is string => typeof code === "string"),
					}
				: {}),
		...(typeof settings.consent_required_unknown_country === "boolean"
			? { consentRequiredUnknownCountry: settings.consent_required_unknown_country }
			: {}),
		...(byCountry ? { consentBeforeAnswer: "by_country" as const } : {}),
		...(Array.isArray(settings.consent_strict_countries)
			? {
					consentStrictCountries: settings.consent_strict_countries.filter(
						(code): code is string => typeof code === "string",
					),
				}
			: {}),
		...(settings.consent_strict_counting === "none"
			? { consentStrictCounting: "none" as const }
			: {}),
		...(Array.isArray(settings.consent_visit_countries)
			? {
					consentVisitCountries: settings.consent_visit_countries.filter(
						(code): code is string => typeof code === "string",
					),
				}
			: {}),
		...(Array.isArray(settings.consent_hash_countries)
			? {
					consentHashCountries: settings.consent_hash_countries.filter(
						(code): code is string => typeof code === "string",
					),
				}
			: {}),
		...(Array.isArray(settings.consent_cookie_countries)
			? {
					consentCookieCountries: settings.consent_cookie_countries.filter(
						(code): code is string => typeof code === "string",
					),
				}
			: {}),
		...(settings.consent_privacy_signal === "refuse"
			? { consentPrivacySignal: "refuse" as const }
			: {}),
	};
}

/** Drops this isolate's and this location's copies, after a change here. */
export async function forgetDefinitions(project: string, cache?: Cache): Promise<void> {
	kept.delete(project);
	await cache?.delete(cacheKey(project)).catch(() => false);
}
