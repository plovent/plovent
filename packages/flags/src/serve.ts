/**
 * `POST /flags` without the HTTP: what a request asks, and the work of
 * answering it (FLAGS.md §3). The body's fields and their aliases are PostHog's
 * (`rust/feature-flags/src/flags/flag_request.rs`); so is the order:
 * - the definitions;
 * - the request's person properties, with `distinct_id` and the location
 *   added;
 * - the request's own properties, `$request.*` (`request.ts`), apart from
 *   them: those it sends, over what the deployment read of the visitor's
 *   request, over its page's;
 * - the stored person, only if a flag reads a property the request did not
 *   send, or names a cohort: the person's object holds the static cohorts
 *   they were added to and the tallies of their events, so the one read
 *   brings all three;
 * - each group a flag's group properties read, stored, only if one reads a
 *   property the request did not send for it;
 * - then evaluation. Rules v2 assigns by the distinct id alone: no device id,
 *   hash key override or experience continuity, so neither `$anon_distinct_id`
 *   nor posthog-js's cookieless sentinel is ever a hash key. A cookieless
 *   visitor's sentinel distinct id is replaced before any of this, by the id
 *   ingest gives them that day (`@plovent/cookieless`, API.md §5.46). The one
 *   exception is Plovent's own: a visitor carried from a cookieless visit
 *   when they said yes is hashed as that visit was (`hashKey`), and held in
 *   the control of the experiments that held them out (`held`), so that
 *   saying yes moves nothing.
 */

import type { WeekStart } from "@plovent/query";
import type { TallyState } from "@plovent/schema";
import { currentTallies } from "./behaviour.ts";
import type { Definitions } from "./definitions.ts";
import {
	type Evaluation,
	evaluateFlags,
	flagsFor,
	groupKeyOf,
	groupReads,
	needsStoredPerson,
	readLinkToken,
} from "./evaluate.ts";
import { mergePersonProperties } from "./person.ts";
import { isRequestKey, type PageFacts, readPage, requestPropertiesFor } from "./request.ts";
import type { Runtime } from "./runtime.ts";
import type {
	EvaluationError,
	FlagDefinition,
	GroupProperties,
	SubjectVisit,
	VisitKept,
} from "./types.ts";

export interface FlagsAsk {
	token: string | null;
	distinctId: string;
	personProperties: Record<string, unknown>;
	groups: Record<string, unknown>;
	groupProperties: Record<string, Record<string, unknown>>;
	keys?: string[];
	contexts?: string[];
	/** `evaluation_runtime`, as sent. */
	runtime?: string;
	/** From the query: `only_evaluate_survey_feature_flags`. */
	surveysOnly?: boolean;
	disableFlags: boolean;
	geoipDisable: boolean;
	/** The visitor's time zone, as posthog-js sends it: a cookieless visitor's day is theirs. */
	timezone?: string;
	/** posthog-js's `cookieless_hash_extra`, its `$cookieless_extra`. */
	cookielessHashExtra?: string;
	/** The body's `sent_at`, epoch ms: when a cookieless visitor asked. */
	sentAt?: number;
	/**
	 * The body's `cookieless_carry`, Plovent's (API.md §5.46): `true` asks to
	 * carry the cookieless visit the visitor just said yes on; text is a visit
	 * carried before, sealed by the deployment. `$anon_distinct_id` is never
	 * read: PostHog's experience continuity, which Plovent's flags do not
	 * keep, and posthog-js's sentinel there no request to carry.
	 */
	cookielessCarry?: string | true;
	/** Asked for posthog-js's cookieless sentinel: a cookieless visitor (API.md §5.46). */
	cookieless?: boolean;
	/** What the person's rules hash in place of their distinct id: the carried visit's daily hash. */
	hashKey?: string;
	/** The experiments holding the carried person in their control, by id. */
	held?: readonly number[];
	/**
	 * The body's `visit`, Plovent's (API.md §5.46, `visits`): what the
	 * visitor's client keeps of their visit's experiments, by the id each
	 * rule carries; sent, even empty, only by a client that may keep a visit,
	 * one cookieless and not refused. Read as `visit` only where the
	 * deployment, or the site's server, says the visit may be kept.
	 */
	visitKept?: VisitKept;
	/**
	 * The body's `count_id`, Plovent's (API.md §5.46): the random id the
	 * visitor's count cookie holds, sent by a client that keeps one, where
	 * the visitor is counted by it before they answer. Read by the
	 * deployment, in place of the daily hash's inputs, only where it counts
	 * them so.
	 */
	countId?: string;
	/** The visit kept for this request, as the deployment or the site's server decided it (`Subject.visit`). */
	visit?: SubjectVisit;
	/**
	 * The body's `links`, Plovent's (API.md §5.62, a router's `cookieless:
	 * "links"`): the routes the visitor's page address carries (`plv_rt`), by
	 * each router's id, `route.token`; sent, even empty, only by a client
	 * that carries them, one cookieless before any answer. Read as `links`
	 * only where the deployment, or the site's server, says so.
	 */
	linksKept?: VisitKept;
	/** The routes carried for this request, as the deployment or the site's server decided them (`Subject.links`). */
	links?: SubjectVisit;
	/**
	 * Asked by a bot, as the deployment read the request, never the body
	 * (API.md §5.46): every experiment gives it its control.
	 */
	bot?: boolean;
	/**
	 * The body's `page`, Plovent's: the page the flags are for, its URL,
	 * referrer and whether the visitor is returning, from which the page's
	 * `$request.*` properties are worked out (`request.ts`). Read from any
	 * caller: it is what the caller says of its own page.
	 */
	page?: PageFacts;
	/**
	 * The `$request.*` properties the deployment, or the site's server, read
	 * of the visitor's own request (`requestPropertiesOf`), never the body:
	 * absent for a request that is not the visitor's, a server's SDK's.
	 * Those the body sends in `person_properties` go over them.
	 */
	request?: Record<string, unknown>;
}

export class FlagsRequestError extends Error {}

const record = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

const strings = (value: unknown): string[] | undefined =>
	Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined;

/** A distinct id as PostHog takes it: text or a number, cut to 200 characters. */
function distinctIdOf(value: unknown): string | null {
	if (typeof value === "number") return String(value);
	if (typeof value !== "string") return null;
	return value.length <= 200 ? value : Array.from(value).slice(0, 200).join("");
}

export function readFlagsRequest(body: unknown): FlagsAsk {
	const b = record(body);
	const pick = (...names: string[]) => names.map((n) => b[n]).find((v) => v !== undefined);
	const token = pick("token", "$token", "api_key");
	const personProperties = { ...record(pick("person_properties", "$properties")) };
	const disableFlags = b.disable_flags === true;
	const distinctId = distinctIdOf(pick("distinct_id", "$distinct_id"));
	if (distinctId === null && !disableFlags) throw new FlagsRequestError("distinct_id is required");
	const groupProperties: Record<string, Record<string, unknown>> = {};
	for (const [type, properties] of Object.entries(
		record(pick("group_properties", "$group_properties")),
	)) {
		groupProperties[type] = { ...record(properties) };
	}
	// Each group the request names has its key as `$group_key`, over what the
	// request sent, as PostHog's service gives it (`get_group_property_overrides`,
	// rust/feature-flags/src/handler/properties.rs at 2c1850a432).
	const groups = { ...record(pick("groups", "$groups")) };
	for (const [type, key] of Object.entries(groups)) {
		groupProperties[type] = { ...groupProperties[type], $group_key: key };
	}
	const keys = strings(pick("flag_keys", "flag_keys_to_evaluate"));
	const contexts = strings(pick("evaluation_contexts", "evaluation_environments"));
	const runtime = typeof b.evaluation_runtime === "string" ? b.evaluation_runtime : undefined;
	// What cookieless mode hashes a visitor by (API.md §5.46), as PostHog's
	// `FlagRequest` takes them: `timezone`, `cookieless_hash_extra` and `sent_at`.
	const timezone = typeof b.timezone === "string" && b.timezone !== "" ? b.timezone : undefined;
	const hashExtra =
		typeof b.cookieless_hash_extra === "string" ? b.cookieless_hash_extra : undefined;
	const sentAt = typeof b.sent_at === "string" ? Date.parse(b.sent_at) : Number.NaN;
	const page = readPage(b.page);
	const carry =
		b.cookieless_carry === true
			? true
			: typeof b.cookieless_carry === "string" &&
				  b.cookieless_carry !== "" &&
				  b.cookieless_carry.length <= 4000
				? b.cookieless_carry
				: undefined;
	const visitKept = readVisitKept(b.visit);
	const linksKept = readLinksKept(b.links);
	const countId =
		typeof b.count_id === "string" && /^[A-Za-z0-9_-]{16,64}$/u.test(b.count_id)
			? b.count_id
			: undefined;
	return {
		token: typeof token === "string" && token !== "" ? token : null,
		distinctId: distinctId ?? "",
		personProperties,
		groups,
		groupProperties,
		...(keys === undefined ? {} : { keys }),
		...(contexts === undefined ? {} : { contexts }),
		...(runtime === undefined ? {} : { runtime }),
		disableFlags,
		geoipDisable: b.geoip_disable === true,
		...(timezone === undefined ? {} : { timezone }),
		...(hashExtra === undefined ? {} : { cookielessHashExtra: hashExtra }),
		...(Number.isFinite(sentAt) ? { sentAt } : {}),
		...(carry === undefined ? {} : { cookielessCarry: carry }),
		...(visitKept === undefined ? {} : { visitKept }),
		...(linksKept === undefined ? {} : { linksKept }),
		...(countId === undefined ? {} : { countId }),
		...(page === undefined ? {} : { page }),
	};
}

/** The most experiments a visit keeps: more are left out, and drawn again. */
const MOST_KEPT = 64;

/**
 * What a client keeps of its visit's experiments (API.md §5.46, `visits`),
 * as its `/flags` body's `visit` or the site's cookie sends it: each
 * experiment's id, its rule's, and a variant key of at most 200 characters,
 * `~h` or `~m`. Undefined for anything but an object; an entry that is not
 * one is left out.
 */
export function readVisitKept(value: unknown): VisitKept | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const kept: Record<string, string> = {};
	for (const [id, token] of Object.entries(value)) {
		if (Object.keys(kept).length >= MOST_KEPT) break;
		if (!/^[1-9]\d{0,14}$/u.test(id)) continue;
		if (typeof token !== "string" || token === "" || token.length > 200) continue;
		kept[id] = token;
	}
	return kept;
}

/** The most routers a visit's links carry: more are left out. */
const MOST_CARRIED = 16;

/**
 * The routes a client's page address carries (API.md §5.62, `cookieless:
 * "links"`), as its `/flags` body's `links` or the address's `plv_rt` sends
 * them: each router's id and `route.token`, a route key and a token of at
 * most 200 characters. Undefined for anything but an object; an entry that
 * is not one is left out.
 */
export function readLinksKept(value: unknown): VisitKept | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const kept: Record<string, string> = {};
	for (const [id, carried] of Object.entries(value)) {
		if (Object.keys(kept).length >= MOST_CARRIED) break;
		if (!/^[1-9]\d{0,14}$/u.test(id)) continue;
		if (typeof carried !== "string" || carried.length > 300) continue;
		const read = readLinkToken(carried);
		if (!read || read.token.length > 200) continue;
		kept[id] = carried;
	}
	return kept;
}

/** The page address's parameter a router's routes are carried in (API.md §5.62). */
export const ROUTE_LINKS_PARAM = "plv_rt";

/**
 * The routes a page address carries in `plv_rt` (API.md §5.62): its value,
 * form-encoded `id=route.token` pairs; undefined where it has none.
 */
export function linksOfParam(value: string | null | undefined): VisitKept | undefined {
	if (typeof value !== "string" || value === "" || value.length > 2000) return undefined;
	return readLinksKept(Object.fromEntries(new URLSearchParams(value)));
}

/** The `plv_rt` value carrying `links`: form-encoded `id=route.token` pairs; empty for none. */
export function linksParamOf(links: VisitKept): string {
	return new URLSearchParams(
		Object.entries(links).slice(0, MOST_CARRIED) as [string, string][],
	).toString();
}

/** What answering needs from the deployment, for the project asked about. */
export interface FlagsPort {
	definitions(now: number): Promise<Definitions>;
	/**
	 * The person's stored properties, the static cohorts they were added to,
	 * and the tallies of their events; null for nobody.
	 */
	person(distinctId: string): Promise<{
		properties: Record<string, unknown>;
		static_cohorts?: number[];
		tallies?: Record<string, TallyState[]>;
	} | null>;
	/**
	 * A group's stored properties; null for a group never identified. Absent
	 * where groups are not kept, and then only what a request sends is known.
	 */
	group?(type: string, key: string): Promise<Record<string, unknown> | null>;
	/** The project's IANA time zone. */
	timezone: string;
	/** The day the project's weeks start on; Sunday when absent. */
	weekStart?: WeekStart;
	/** `$geoip_*` properties for where the request came from. */
	geoip: Record<string, string>;
}

export async function answerFlags(
	ask: FlagsAsk,
	runtime: Runtime | null,
	port: FlagsPort,
	now: number,
): Promise<Evaluation> {
	if (ask.disableFlags) return { flags: new Map(), errors: false };
	return answerFrom(ask, runtime, await port.definitions(now), port, now);
}

/** What answering reads of the definitions. */
export type Evaluable = Pick<
	Definitions,
	| "flags"
	| "cohorts"
	| "groupTypes"
	| "tallies"
	| "tallyZone"
	| "cookielessExperiments"
	| "endedCuts"
	| "globalHoldout"
	| "bandits"
>;

/**
 * The work of `answerFlags`, from definitions already in hand: also what a
 * site's own server runs on the local feed (`local.ts`), so that a page's
 * flags are answered by this same code.
 */
export async function answerFrom(
	ask: FlagsAsk,
	runtime: Runtime | null,
	definitions: Evaluable,
	port: Omit<FlagsPort, "definitions">,
	now: number,
): Promise<Evaluation> {
	if (ask.disableFlags) return { flags: new Map(), errors: false };
	const {
		flags,
		cohorts,
		groupTypes,
		tallies,
		tallyZone,
		cookielessExperiments,
		endedCuts,
		globalHoldout,
		bandits,
	} = definitions;
	// The request's own properties are read apart from the person's, and never as theirs.
	const overrides: Record<string, unknown> = Object.fromEntries(
		Object.entries(ask.personProperties).filter(([key]) => !isRequestKey(key)),
	);
	const request = requestPropertiesFor(ask.personProperties, ask.request, ask.page);
	if (!Object.hasOwn(overrides, "distinct_id")) overrides.distinct_id = ask.distinctId;
	if (!ask.geoipDisable) {
		for (const [key, value] of Object.entries(port.geoip)) {
			if (overrides[key] === undefined || overrides[key] === null) overrides[key] = value;
		}
	}
	const selection = {
		runtime,
		...(ask.keys ? { keys: ask.keys } : {}),
		...(ask.contexts ? { contexts: ask.contexts } : {}),
		...(ask.surveysOnly ? { surveysOnly: true } : {}),
	};
	const selected = flagsFor(flags, selection);
	const needing = selected.filter((flag) => needsStoredPerson(flag, overrides));
	const groups = await groupPropertiesFor(ask, selected, groupTypes, port);
	let stored: Record<string, unknown> | null = null;
	let staticCohorts: number[] | null = null;
	let personTallies: Record<string, TallyState[]> | null = null;
	let read = false;
	if (needing.length > 0) {
		try {
			const person = await port.person(ask.distinctId);
			stored = person?.properties ?? null;
			// Nobody stored is in no static cohort, and did nothing a tally counts.
			staticCohorts = person?.static_cohorts ?? [];
			personTallies = person?.tallies ?? {};
			read = true;
		} catch {
			// Each flag that needed the person fails, below, as in PostHog.
		}
	}
	const evaluation = await evaluateFlags(
		flags,
		{
			distinctId: ask.distinctId,
			personProperties: mergePersonProperties(stored, overrides),
			// Read, the person has every property they have: a missing one is missing.
			complete: read,
			staticCohorts,
			tallies: personTallies,
			groups: ask.groups,
			groupProperties: groups.properties,
			...(ask.cookieless ? { cookieless: true } : {}),
			...(ask.hashKey === undefined ? {} : { hashKey: ask.hashKey }),
			...(ask.held && ask.held.length > 0 ? { held: ask.held } : {}),
			...(ask.bot ? { bot: true } : {}),
			...(ask.visit ? { visit: ask.visit } : {}),
			...(ask.links ? { links: ask.links } : {}),
			request,
		},
		{
			timezone: port.timezone,
			now,
			explicitExactMatching: true,
			cohorts,
			groupTypes,
			// A copy of the definitions from before tallies has none: its behavioural cohorts fail.
			tallies: currentTallies(tallies ?? []),
			...(tallyZone ? { tallyZone } : {}),
			...(port.weekStart ? { weekStart: port.weekStart } : {}),
			...(cookielessExperiments ? { cookielessExperiments } : {}),
			...(endedCuts ? { endedCuts } : {}),
			...(globalHoldout ? { globalHoldout } : {}),
			...(bandits ? { bandits } : {}),
		},
		selection,
	);
	// Each flag that needed what could not be read fails, as in PostHog.
	const unread: [FlagDefinition, EvaluationError][] = [
		...(read
			? []
			: needing.map((flag) => [flag, "person_unavailable"] as [FlagDefinition, EvaluationError])),
		...groups.unread.map(
			(flag) => [flag, "group_unavailable"] as [FlagDefinition, EvaluationError],
		),
	];
	for (const [flag, error] of unread) {
		const result = evaluation.flags.get(flag.key);
		if (result) evaluation.flags.set(flag.key, { ...result, outcome: { reason: "error", error } });
	}
	return unread.length === 0
		? evaluation
		: {
				flags: evaluation.flags,
				errors: true,
				...(evaluation.visit ? { visit: evaluation.visit } : {}),
				...(evaluation.links ? { links: evaluation.links } : {}),
			};
}

/**
 * The properties of each group the request names that a flag asked reads:
 * the stored group's, where a flag reads one the request did not send, with
 * the request's over them. `unread` are the flags whose group could not be
 * read.
 */
async function groupPropertiesFor(
	ask: FlagsAsk,
	flags: readonly FlagDefinition[],
	groupTypes: Readonly<Record<string, string>> | undefined,
	port: Pick<FlagsPort, "group">,
): Promise<{ properties: Record<string, GroupProperties>; unread: FlagDefinition[] }> {
	const properties: Record<string, GroupProperties> = {};
	const reading = new Map<string, { key: string; flags: Set<FlagDefinition> }>();
	for (const flag of flags) {
		for (const [index, keys] of groupReads(flag)) {
			const type = groupTypes?.[String(index)];
			const key = type === undefined ? null : groupKeyOf(ask.groups, type);
			if (type === undefined || key === null) continue;
			const sent = ask.groupProperties[type] ?? {};
			properties[type] ??= { properties: { ...sent }, complete: false };
			if (port.group && [...keys].some((name) => !Object.hasOwn(sent, name))) {
				const entry = reading.get(type) ?? { key, flags: new Set() };
				entry.flags.add(flag);
				reading.set(type, entry);
			}
		}
	}
	const unread: FlagDefinition[] = [];
	await Promise.all(
		[...reading].map(async ([type, { key, flags: needing }]) => {
			try {
				const stored = (await port.group?.(type, key)) ?? null;
				properties[type] = {
					properties: { ...stored, ...ask.groupProperties[type] },
					complete: true,
				};
			} catch {
				unread.push(...needing);
			}
		}),
	);
	return { properties, unread };
}
