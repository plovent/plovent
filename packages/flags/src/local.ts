/**
 * The local flags feed, `GET /v0/flags/local` (API.md §5.46): what a site's
 * own server keeps, per isolate, to answer a page's flags as `/flags` would
 * answer the same request, without asking per page: as PostHog's server
 * libraries evaluate locally, posthog-node polling its definitions every 30
 * seconds (`featureFlagsPollingInterval`, posthog-node's
 * `FeatureFlagsPoller`). Plovent's own; PostHog's feed for its SDKs is
 * `/flags/definitions` (`feed.ts`), held to the contract's schema.
 * - **The flags, as `/flags` evaluates them**, seeds and all, with the
 *   running experiments' treatment of cookieless visitors.
 * - **What their evaluation reads of the project:** its time zone and the
 *   day its weeks start.
 * - **The project's carry key** (`carryKeyFor`), where cookieless mode
 *   runs, so the site's server opens a carried visit as `/flags` does.
 * - **The project's preview key** (`previewKeyFor`), so the site's server
 *   checks a preview link's token itself (`preview.ts`).
 * - **Its consent rule** (`consentRuleOf`), and whether it has active flags.
 * - **Its IndexNow key**, where the project turned IndexNow on (API.md
 *   §5.72): the site's server answers `/<key>.txt` with it, as IndexNow's
 *   search engines check a site's posts by.
 *
 * No cohorts, tallies or people. A flag that names a cohort, or reads a
 * person property the page's request does not send, needs the stored
 * person (`needsStoredPerson`), and so does every flag that depends on one:
 * as posthog-node's evaluator answers it "inconclusive", so the site's
 * server leaves it out of the page (`answerLocally`), and the browser asks
 * `/flags` for it. Never a call per page.
 */

import type { WeekStart } from "@plovent/query";
import type { Definitions } from "./definitions.ts";
import type { Evaluation } from "./evaluate.ts";
import { dependenciesOf } from "./config.ts";
import { INDEXNOW_KEY } from "./indexnow.ts";
import type { Runtime } from "./runtime.ts";
import { answerFrom, type FlagsAsk } from "./serve.ts";
import type { StoredFlag } from "./store.ts";
import type { BanditScheduleOf } from "./bandit.ts";
import type { CookielessTreatmentOf, FlagResult, GlobalHoldoutOf } from "./types.ts";

export const LOCAL_FEED_VERSION = 1;

export interface LocalFeed {
	version: typeof LOCAL_FEED_VERSION;
	/** The project's id: what its carried visits are sealed for. */
	project: string;
	flags: StoredFlag[];
	/** The project's group types, by index: `{"0": "company"}`. */
	groupTypes: Record<string, string>;
	/** The running experiments' treatment of cookieless visitors, by the id their rule carries. */
	cookielessExperiments: Record<string, CookielessTreatmentOf>;
	/**
	 * The variants still cut of each experiment ended unshipped, by the id
	 * its rule carries (`endedCuts`, API.md §5.45); absent where there are none.
	 */
	endedCuts?: Record<string, string[]>;
	/**
	 * The project's global holdout while it runs (API.md §5.55): its round's
	 * salt and size, so the site's server holds out whom `/flags` would.
	 * Absent while it is off.
	 */
	globalHoldout?: GlobalHoldoutOf;
	/**
	 * The bandits' weights versions, by the id their rule carries (API.md
	 * §5.59): each visitor split by the version current when their id was
	 * made, as `/flags` splits them. Absent where there are none.
	 */
	bandits?: Record<string, BanditScheduleOf>;
	/** The project's IANA time zone. */
	timezone: string;
	weekStart: WeekStart;
	/** The project's carry key, base64url (`encodeCarryKey`); absent where cookieless mode is off. */
	carryKey?: string;
	/**
	 * The project's preview key, base64url (`encodePreviewKey`): what checks a
	 * preview link's token (`readPreview`). Absent where the deployment keeps
	 * no key to derive it from.
	 */
	previewKey?: string;
	/** The project's consent rule, as remote config's `consent.rule` (`consentRuleOf`). */
	consent: { required: boolean | string[]; unknown_country: boolean; visit?: string[] };
	/** Whether some flag is active: remote config's `hasFeatureFlags`. */
	hasFeatureFlags: boolean;
	/**
	 * The project's IndexNow key, 32 lowercase hex characters, where it set
	 * `indexnow` (API.md §5.72): the site's server answers `/<key>.txt` with
	 * it. Absent while IndexNow is off, and from a deployment before it.
	 */
	indexnow?: { key: string };
}

/** The feed's IndexNow key, where it carries one the deployment would make; null otherwise. */
export function indexNowKeyOf(feed: Pick<LocalFeed, "indexnow"> | undefined): string | null {
	const key = (feed?.indexnow as { key?: unknown } | undefined)?.key;
	return typeof key === "string" && INDEXNOW_KEY.test(key) ? key : null;
}

/** The feed for a project, from the definitions `/flags` reads. */
export function localFeed(
	definitions: Pick<
		Definitions,
		| "flags"
		| "groupTypes"
		| "cookielessExperiments"
		| "endedCuts"
		| "globalHoldout"
		| "bandits"
		| "indexNowKey"
	>,
	project: {
		id: string;
		timezone: string;
		weekStart: WeekStart;
		carryKey?: string | undefined;
		previewKey?: string | undefined;
		consent: LocalFeed["consent"];
	},
): LocalFeed {
	const flags = definitions.flags.filter((flag) => !flag.deleted);
	return {
		version: LOCAL_FEED_VERSION,
		project: project.id,
		flags,
		groupTypes: definitions.groupTypes,
		cookielessExperiments: definitions.cookielessExperiments ?? {},
		...(definitions.endedCuts && Object.keys(definitions.endedCuts).length > 0
			? { endedCuts: definitions.endedCuts }
			: {}),
		...(definitions.globalHoldout ? { globalHoldout: definitions.globalHoldout } : {}),
		...(definitions.bandits && Object.keys(definitions.bandits).length > 0
			? { bandits: definitions.bandits }
			: {}),
		timezone: project.timezone,
		weekStart: project.weekStart,
		...(project.carryKey ? { carryKey: project.carryKey } : {}),
		...(project.previewKey ? { previewKey: project.previewKey } : {}),
		consent: project.consent,
		hasFeatureFlags: flags.some((flag) => flag.active),
		...(definitions.indexNowKey && INDEXNOW_KEY.test(definitions.indexNowKey)
			? { indexnow: { key: definitions.indexNowKey } }
			: {}),
	};
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A feed as the wire brings it, checked as far as reading it needs; null for
 * anything else, such as a later version this reader does not know.
 */
export function readLocalFeed(value: unknown): LocalFeed | null {
	if (!isRecord(value) || value.version !== LOCAL_FEED_VERSION) return null;
	if (typeof value.project !== "string" || value.project === "") return null;
	const { flags, groupTypes, cookielessExperiments, timezone, weekStart, consent } = value;
	if (
		!Array.isArray(flags) ||
		!flags.every((flag) => isRecord(flag) && typeof flag.key === "string")
	) {
		return null;
	}
	if (!isRecord(groupTypes) || !isRecord(cookielessExperiments) || !isRecord(consent)) return null;
	if (typeof timezone !== "string" || (weekStart !== "sunday" && weekStart !== "monday")) {
		return null;
	}
	return value as unknown as LocalFeed;
}

/** What a page's flags are, answered locally, and which were left to the browser. */
export interface LocalAnswer extends Evaluation {
	/** The flags that needed what only `/flags` has, and every flag depending on one. */
	unavailable: ReadonlySet<string>;
}

/**
 * The flags `/flags` would answer for `ask`, from the feed: by `/flags`' own
 * code (`answerFrom`), with no stored person or group, whose flags, and
 * every flag depending on one, come back `unavailable`. `geoip` is the
 * visitor's location (`geoipProperties` of their request's `cf`), as their
 * browser's own request to `/flags` is placed; `ask.request` is what the
 * page's own request says for rules on `$request.*`
 * (`requestPropertiesOf({ headers, place: cf, page, bot })`), which never
 * need the stored person.
 */
export async function answerLocally(
	feed: LocalFeed,
	ask: FlagsAsk,
	runtime: Runtime | null,
	geoip: Record<string, string>,
	now: number,
): Promise<LocalAnswer> {
	const evaluation = await answerFrom(
		ask,
		runtime,
		{
			flags: feed.flags,
			cohorts: [],
			groupTypes: feed.groupTypes,
			tallies: [],
			tallyZone: feed.timezone,
			cookielessExperiments: feed.cookielessExperiments,
			...(isRecord(feed.endedCuts) ? { endedCuts: feed.endedCuts } : {}),
			...globalHoldoutOf(feed.globalHoldout),
			...(isRecord(feed.bandits) ? { bandits: feed.bandits } : {}),
		},
		{
			person: () => Promise.reject(new Error("the stored person is /flags' alone")),
			group: () => Promise.reject(new Error("the stored group is /flags' alone")),
			timezone: feed.timezone,
			weekStart: feed.weekStart,
			geoip,
		},
		now,
	);
	const unavailable = new Set<string>();
	for (const [key, result] of evaluation.flags) {
		if (unread(result)) unavailable.add(key);
	}
	// A flag depending on one left out may have read it wrongly: out too, until nothing changes.
	const byRef = new Map<string, string>();
	for (const flag of feed.flags) {
		byRef.set(flag.key, flag.key);
		byRef.set(String(flag.id), flag.key);
	}
	let changed = unavailable.size > 0;
	while (changed) {
		changed = false;
		for (const flag of feed.flags) {
			if (unavailable.has(flag.key) || !evaluation.flags.has(flag.key)) continue;
			const needs = dependenciesOf(flag.filters).map((ref) => byRef.get(ref) ?? ref);
			if (needs.some((key) => unavailable.has(key))) {
				unavailable.add(flag.key);
				changed = true;
			}
		}
	}
	const flags = new Map([...evaluation.flags].filter(([key]) => !unavailable.has(key)));
	const errors = [...flags.values()].some((result) => result.outcome.reason === "error");
	return {
		flags,
		errors,
		unavailable,
		...(evaluation.visit ? { visit: evaluation.visit } : {}),
		...(evaluation.links ? { links: evaluation.links } : {}),
	};
}

/**
 * A feed's global holdout as evaluation reads it, where it is one: a feed
 * from a later deployment may say more, and one this reader cannot read
 * holds no one out rather than failing the page.
 */
function globalHoldoutOf(value: unknown): { globalHoldout: GlobalHoldoutOf } | null {
	if (!isRecord(value)) return null;
	const { round, salt, size } = value;
	if (typeof round !== "number" || typeof salt !== "string" || typeof size !== "number") {
		return null;
	}
	return { globalHoldout: value as unknown as GlobalHoldoutOf };
}

const unread = (result: FlagResult): boolean =>
	result.outcome.reason === "error" &&
	(result.outcome.error === "person_unavailable" || result.outcome.error === "group_unavailable");
