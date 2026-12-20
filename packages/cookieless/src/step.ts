/**
 * PostHog's cookieless mode at ingest: each event posthog-js sent with
 * `$cookieless_mode`, its sentinel distinct id replaced by a daily hash of
 * who sent it, given a device and a session, and stripped of what it was
 * hashed from before anything stores it (API.md §5.46).
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), `CookielessManager.doBatch`
 * in nodejs/src/ingestion/common/cookieless/cookieless-manager.ts and its
 * step, nodejs/src/ingestion/common/steps/event-preprocessing/
 * apply-cookieless-processing.ts, at d89edf9d5652f76d0145c9362afcd4e9e8a8502a.
 * What differs is where things come from and go:
 *
 * - **The address is the request's**, `cf-connecting-ip`, never the event's
 *   `$ip`; the user agent is the event's `$raw_user_agent`, else the
 *   request's `User-Agent`; the host `$host`, else `$current_url`'s.
 * - **The address and user agent are hashed as the day's salt says**
 *   (`identity.ts`'s `HashScheme`): under a salt made by this code, the
 *   user agent without its browser's and app's versions, a relay network's
 *   address as its block and any other IPv6 address as its /64; under one
 *   kept from before schemes were, both exact, as PostHog hashes them. The
 *   request's network, which says what is a relay, is the caller's to give.
 * - **The hash is keyed with the project's salt** from scheme 4 on, derived
 *   from the day's (`project-salt.ts`), not the day's itself, which PostHog
 *   keys every team's with; the wire and the id's form are unchanged.
 * - **The time is the event's as stored**, its skew corrected, which
 *   PostHog's capture has already done to the timestamp its step reads.
 * - **Salts and state are a Durable Object's** (`object.ts`), not Redis's,
 *   and stateful mode's state is one call per visitor-day's object.
 * - **Both modes.** PostHog has retired stateless mode and processes every
 *   project as stateful; here stateless is kept, PostHog's own as it was:
 *   one session a visitor a day, nothing kept but the salt, and `$identify`
 *   dropped, as it could not be joined.
 * - **What PostHog sends to its dead letter queue is unsent**: a salt or
 *   state that could not be read or written fails every cookieless event of
 *   the batch, as PostHog's does, and the client sends them again.
 */

import type { CookielessOutcome, CookielessProcessor } from "@plovent/ingest";
import {
	type IngestionWarning,
	IngestionWarningLimiter,
	type IngestionWarningType,
	ingestionWarning,
	UNLINKED_PREFIX,
} from "@plovent/schema";
import {
	COOKIELESS_SENTINEL,
	correctTimestamp,
	cutUserAgent,
	extractDistinctId,
	isCookieless,
	parseWireTime,
	type WireEvent,
	withBrowserNamed,
} from "@plovent/wire-posthog";
import {
	baseHashToDeviceId,
	COOKIELESS_EXTRA_PROPERTY,
	createStatelessSessionId,
	doHash,
	extractRootDomain,
	hashExtraOf,
	hashToDistinctId,
	isCalendarDateValid,
	toYYYYMMDDInTimezoneSafe,
	unpadded,
} from "./hash.ts";
import {
	COUNT_ID_PROPERTY,
	type CookielessPolicy,
	cookielessTreatment,
	DEFAULT_COOKIELESS_POLICY,
	isCountId,
	type StrictCounting,
	truncatedAddress,
} from "./consent.ts";
import { type HashScheme, inputsForHash, type VisitorNetwork } from "./identity.ts";
import { saltForHash } from "./project-salt.ts";
import type { Track, Tracked } from "./state.ts";

/**
 * A project's cookieless mode, PostHog's `cookieless_server_hash_mode`:
 * 0 drops cookieless events, 1 is stateless, 2 stateful.
 */
export type CookielessMode = 0 | 1 | 2;

/** The mode a project has until it says: stateful, so that consent is handled from the start. */
export const DEFAULT_COOKIELESS_MODE: CookielessMode = 2;

/**
 * A day's salt, and the scheme it was made under, by which every hash of
 * the day reads the address and user agent (`HashScheme`).
 */
export interface DaySalt {
	/** 16 random bytes; or, where `project` is set, that project's salt of the day. */
	salt: Uint8Array;
	scheme: HashScheme;
	/**
	 * Set where `salt` is not the day's but this project's, derived from it
	 * (`project-salt.ts`): what a site's edge is given (`edge.ts`). A store
	 * of the deployment's never sets it.
	 */
	project?: string;
}

/** Where salts and stateful mode's state are kept: the deployment's object (`object.ts`), or memory. */
export interface CookielessStore {
	/**
	 * The day's salt and its scheme, made on first use under the current
	 * scheme; null for a day whose salt may not be used now.
	 */
	salt(day: string, now: number): Promise<DaySalt | null>;
	/** Stateful mode: each event's `n` and session, in order, its visitor-day's state updated. */
	track(project: string, day: string, events: readonly Tracked[]): Promise<Track[]>;
	/** Stateful mode, for `/flags`: how many identifies a visitor's base hash has that day. Writes nothing. */
	identifies(project: string, day: string, base: string): Promise<number>;
	/**
	 * The deployment's carry key, 32 random bytes made once and never
	 * deleted, which seals a cookieless visit carried over at a yes
	 * (`carry.ts`). Absent where none can be kept: then nothing is carried.
	 */
	carryKey?(): Promise<Uint8Array>;
}

/** What one batch is processed with. */
export interface CookielessContext {
	project: string;
	mode: CookielessMode;
	/** The project's time zone: a day is the visitor's where the event names their zone. */
	timezone: string;
	/** The request's address, `cf-connecting-ip`. */
	ip: string | null;
	/** The request's `User-Agent`, for an event without `$raw_user_agent`. */
	userAgent: string | null;
	/**
	 * The network the request came from, `request.cf`'s ASN and organisation,
	 * which says whether its address is grouped (`identity.ts`). Absent or
	 * null, the address is a home's or a phone's. Read only under a day's
	 * salt whose scheme groups addresses.
	 */
	network?: VisitorNetwork | null | undefined;
	/** The batch's `sent_at`, which corrects each event's clock. */
	sentAt: string | number | null;
	now: number;
	/**
	 * Where the visitor must be asked and has not said yes: each event cut to
	 * what counting needs (`minimized`), after it is hashed.
	 */
	minimize?: boolean | undefined;
	/**
	 * Where the visitor is counted page by page or not at all
	 * (`countingFor`): `pages`, each event kept with no visitor or session;
	 * `none`, none kept.
	 */
	unlinked?: StrictCounting | null | undefined;
	/**
	 * Where the visitor is counted by their count cookie (`countingFor`'s
	 * `cookie`): each event under the id it carries (`$count_id`), hashed
	 * with the day's salt in place of the address and user agent; one
	 * without as `pages` keeps it.
	 */
	cookie?: boolean | undefined;
	/**
	 * Where the visitor must be asked and is counted by the hash: the
	 * address hashed without its last octet, an IPv6 one as its /64
	 * (`truncatedAddress`).
	 */
	truncate?: boolean | undefined;
	/**
	 * Where the visitor must be asked, their browser sends its privacy
	 * signal, and the project takes it as a no (`consent_privacy_signal`):
	 * none kept.
	 */
	refused?: boolean | undefined;
}

/** One cookieless event, read and hashed, waiting for its id and session. */
interface Hashed {
	index: number;
	wire: WireEvent;
	uuid: string;
	timestamp: number;
	/** Its time as the device sent it, uncorrected (`Tracked.clock`). */
	clock: number | null;
	zone: string | undefined;
	day: string;
	salt: Uint8Array;
	/** The address as hashed, read by the day's scheme (`inputsForHash`). */
	ip: string;
	rootDomain: string;
	/** The user agent as hashed, read by the day's scheme. */
	userAgent: string;
	extra: string;
	base: Uint8Array;
	kind: Tracked["kind"];
}

const text = (value: unknown): string | undefined =>
	typeof value === "string" && value !== "" ? value : undefined;

const recordOf = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

/** `$current_url`'s host, for an event with no `$host`. */
function hostOf(url: unknown): string | undefined {
	const given = text(url);
	if (!given) return undefined;
	try {
		return text(new URL(given).host);
	} catch {
		return undefined;
	}
}

function dropped(
	reason: string,
	warning?: { type: IngestionWarningType; details: Record<string, unknown> },
): CookielessOutcome {
	return { kind: "dropped", reason, ...(warning ? { warning } : {}) };
}

/**
 * Each event of a batch as cookieless mode leaves it, in order: one not
 * sent cookieless as it was; one that was under its hash, or dropped, or
 * unsent, as the module's header says.
 */
export async function applyCookieless(
	events: readonly WireEvent[],
	context: CookielessContext,
	store: CookielessStore,
): Promise<CookielessOutcome[]> {
	const outcomes: CookielessOutcome[] = events.map((event) => ({ kind: "kept", event }));
	if (!events.some(isCookieless)) return outcomes;
	try {
		return await processBatch(events, context, store, outcomes);
	} catch (error) {
		// PostHog's fail-close: every cookieless event of the batch, none of the rest.
		console.error(
			"cookieless events unsent",
			error instanceof Error ? `${error.name}: ${error.message}` : "error",
		);
		return events.map((event) =>
			isCookieless(event)
				? { kind: "unsent", reason: "cookieless_fail_close" }
				: { kind: "kept", event },
		);
	}
}

async function processBatch(
	events: readonly WireEvent[],
	context: CookielessContext,
	store: CookielessStore,
	outcomes: CookielessOutcome[],
): Promise<CookielessOutcome[]> {
	const hashes = new Map<string, Uint8Array>();
	// Each day's scheme and what the project's hash is keyed with that day (`saltForHash`).
	const salts = new Map<string, Promise<{ scheme: HashScheme; salt: Uint8Array } | null>>();
	const saltOf = (day: string) => {
		let salt = salts.get(day);
		if (!salt) {
			salt = isCalendarDateValid(day, context.now)
				? store
						.salt(day, context.now)
						.then(async (kept) =>
							kept ? { scheme: kept.scheme, salt: await saltForHash(kept, context.project) } : null,
						)
				: Promise.resolve(null);
			salts.set(day, salt);
		}
		return salt;
	};

	// PostHog's first pass: what each event is hashed from, and its base hash.
	const hashed: Hashed[] = [];
	for (const [index, sent] of events.entries()) {
		if (!isCookieless(sent)) continue;
		const wire = namedFromRequest(sent, context.userAgent);
		const properties = recordOf(wire.properties);
		const name = wire.event;
		if (name === "$create_alias" || name === "$merge_dangerously") {
			outcomes[index] = dropped("cookieless_unsupported_event");
			continue;
		}
		const details = {
			eventUuid: wire.uuid ?? null,
			event: name ?? null,
			distinctId: extractDistinctId(wire),
		};
		if (context.mode === 0) {
			outcomes[index] = dropped("cookieless_team_disabled", {
				type: "cookieless_team_disabled",
				details,
			});
			continue;
		}
		if (context.mode === 1 && name === "$identify") {
			outcomes[index] = dropped("cookieless_stateless_identify");
			continue;
		}
		// A browser's privacy signal the project takes as a no, where the visitor must be asked.
		if (context.refused) {
			outcomes[index] = dropped("cookieless_privacy_signal");
			continue;
		}
		// A strict country: not counted, or each event on its own, hashed from nothing.
		if (context.unlinked === "none") {
			outcomes[index] = dropped("cookieless_strict_country");
			continue;
		}
		if (context.unlinked === "pages") {
			outcomes[index] =
				name === "$identify"
					? dropped("cookieless_unlinked_identify")
					: { kind: "kept", event: finished(unlinkedEvent(wire), context) };
			continue;
		}
		// The count cookie's id, where it counts the visitor: in place of what the device sends.
		const counted = context.cookie ? properties[COUNT_ID_PROPERTY] : undefined;
		if (context.cookie && !isCountId(counted)) {
			outcomes[index] =
				name === "$identify"
					? dropped("cookieless_unlinked_identify")
					: { kind: "kept", event: finished(unlinkedEvent(wire), context) };
			continue;
		}
		const userAgent = isCountId(counted)
			? `count:${counted}`
			: (text(properties.$raw_user_agent) ?? text(context.userAgent));
		const given = isCountId(counted) ? "count" : text(context.ip);
		const ip = given && context.truncate && !isCountId(counted) ? truncatedAddress(given) : given;
		const host = text(properties.$host) ?? hostOf(properties.$current_url);
		if (!userAgent || !ip || !host) {
			const [reason, type, missingProperty] = !userAgent
				? (["cookieless_missing_ua", "cookieless_missing_user_agent", "$raw_user_agent"] as const)
				: !ip
					? (["cookieless_missing_ip", "cookieless_missing_ip", "$ip"] as const)
					: (["cookieless_missing_host", "cookieless_missing_host", "$host"] as const);
			outcomes[index] = dropped(reason, { type, details: { ...details, missingProperty } });
			continue;
		}
		const timestamp = correctTimestamp({
			timestamp: wire.timestamp,
			sent_at: context.sentAt,
			now: context.now,
			ignore_sent_at: properties.$ignore_sent_at === true,
		});
		const zone = text(properties.$timezone);
		const day = toYYYYMMDDInTimezoneSafe(timestamp, zone, context.timezone);
		const daySalt = await saltOf(day);
		if (!daySalt) {
			outcomes[index] = dropped("cookieless_timestamp_out_of_range", {
				type: "cookieless_timestamp_out_of_range",
				details,
			});
			continue;
		}
		const rootDomain = extractRootDomain(host);
		const extra = hashExtraOf(properties[COOKIELESS_EXTRA_PROPERTY]);
		// Read by the scheme of the day's salt, so that the day is hashed one way throughout; a
		// count cookie's id as it is, as nothing of it is the device's.
		const { ip: address, userAgent: agent } = isCountId(counted)
			? { ip, userAgent }
			: inputsForHash(daySalt.scheme, ip, userAgent, context.network);
		// The project's salt of the day from scheme 4 on, the day's before (`saltForHash`).
		const salt = daySalt.salt;
		const base = doHash(salt, context.project, address, rootDomain, agent, 0, extra, {
			day,
			hashes,
		});
		hashed.push({
			index,
			wire,
			// An identify is counted once by its uuid, so one sent again must keep it.
			uuid: text(wire.uuid) ?? crypto.randomUUID(),
			timestamp,
			clock: parseWireTime(wire.timestamp),
			zone,
			day,
			salt,
			ip: address,
			rootDomain,
			userAgent: agent,
			extra,
			base,
			kind:
				name === "$identify"
					? "identify"
					: extractDistinctId(wire) === COOKIELESS_SENTINEL
						? "anonymous"
						: "identified",
		});
	}
	if (hashed.length === 0) return outcomes;

	// Stateless: the base hash is the visitor, and their day is their session.
	if (context.mode === 1) {
		for (const event of hashed) {
			const session = createStatelessSessionId(
				event.timestamp,
				event.zone,
				context.timezone,
				event.base,
			);
			outcomes[event.index] = {
				kind: "kept",
				event: finished(rewritten(event, hashToDistinctId(event.base), session), context),
			};
		}
		return outcomes;
	}

	// Stateful: PostHog's passes 2 to 4, in one call to each visitor-day's state.
	const days = new Map<string, Hashed[]>();
	for (const event of hashed) {
		const same = days.get(event.day);
		if (same) same.push(event);
		else days.set(event.day, [event]);
	}
	const tracks = new Map<Hashed, Track>();
	await Promise.all(
		[...days].map(async ([day, same]) => {
			const tracked = await store.track(
				context.project,
				day,
				same.map((event) => ({
					base: unpadded(event.base),
					kind: event.kind,
					uuid: event.uuid,
					timestamp: event.timestamp,
					clock: event.clock,
				})),
			);
			if (tracked.length !== same.length) {
				throw new Error(`cookieless state answered ${tracked.length} of ${same.length} events`);
			}
			for (const [k, event] of same.entries()) tracks.set(event, tracked[k] as Track);
		}),
	);
	for (const event of hashed) {
		const { n, session } = tracks.get(event) as Track;
		const hash =
			n === 0
				? event.base
				: doHash(
						event.salt,
						context.project,
						event.ip,
						event.rootDomain,
						event.userAgent,
						n,
						event.extra,
						{ day: event.day, hashes },
					);
		outcomes[event.index] = {
			kind: "kept",
			event: finished(rewritten(event, hashToDistinctId(hash), session), context),
		};
	}
	return outcomes;
}

/**
 * A cookieless event whose page sent no user agent, as Plovent's browser
 * client sends none before a yes where consent is asked (nothing read of
 * the device): its browser, system and device named from the request's
 * `User-Agent`, as they would have been from the page's, which the event
 * then does not keep (`stripPIIProperties`). One that names its browser,
 * or sent its user agent, as it was.
 */
function namedFromRequest(wire: WireEvent, userAgent: string | null): WireEvent {
	const properties = recordOf(wire.properties);
	if (!userAgent || properties.$browser !== undefined || text(properties.$raw_user_agent)) {
		return wire;
	}
	const named = withBrowserNamed({
		...wire,
		properties: { ...properties, $raw_user_agent: cutUserAgent(userAgent) },
	});
	const { $raw_user_agent: _agent, ...rest } = recordOf(named.properties);
	return { ...named, properties: rest };
}

/** An event as it is kept: cut to what counting needs where the visitor must be asked. */
function finished(wire: WireEvent, context: CookielessContext): WireEvent {
	return context.minimize ? minimized(wire) : wire;
}

/**
 * An event counted on its own, in a strict country: no device, session or
 * window; an anonymous one under an id of its own (`UNLINKED_PREFIX`), which
 * no other event shares, so that no visitor is made of it, and which ingest
 * gives no person (`NO_PERSON_ID`); marked `$cookieless_unlinked`. One under
 * an id the site gave (identified before consent) keeps it. Then stripped of
 * what a hash would have read.
 */
function unlinkedEvent(wire: WireEvent): WireEvent {
	const {
		$distinct_id: _given,
		$device_id: _device,
		$session_id: _session,
		$window_id: _window,
		...rest
	} = recordOf(wire.properties);
	const properties: Record<string, unknown> = {
		...rest,
		$cookieless_unlinked: true,
		$process_person_profile: false,
	};
	const out: WireEvent = { ...wire, uuid: text(wire.uuid) ?? crypto.randomUUID(), properties };
	if (extractDistinctId(wire) === COOKIELESS_SENTINEL) {
		const distinctId = `${UNLINKED_PREFIX}${crypto.randomUUID()}`;
		out.distinct_id = distinctId;
		if (properties.distinct_id !== undefined) properties.distinct_id = distinctId;
	}
	return stripPIIProperties(out);
}

/**
 * The campaign parameters the browser library reads from a page's address
 * (`CAMPAIGN_PARAMS` in @plovent/browser's web context), and a search's
 * keyword (`ph_keyword`).
 */
const CAMPAIGN = new Set([
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_content",
	"utm_term",
	"gad_source",
	"mc_cid",
	"gclid",
	"gclsrc",
	"dclid",
	"gbraid",
	"wbraid",
	"fbclid",
	"msclkid",
	"twclid",
	"li_fat_id",
	"igshid",
	"ttclid",
	"rdt_cid",
	"epik",
	"qclid",
	"sccid",
	"oppref",
	"irclid",
	"_kx",
	"ph_keyword",
]);

/** What a page reads of the device, as the web context names it without its `$`. */
const DEVICE = new Set([
	"screen_height",
	"screen_width",
	"viewport_height",
	"viewport_width",
	"timezone",
	"timezone_offset",
]);

/** Addresses of the page, kept without their query; of where the visitor came from, as its site. */
const PAGES = new Set(["current_url", "session_entry_url"]);
const REFERRERS = new Set(["referrer", "session_entry_referrer"]);

/** A page's address without its query or fragment; anything else as it was. */
function pageOnly(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		const url = new URL(value);
		return url.origin === "null" ? value : `${url.origin}${url.pathname}`;
	} catch {
		return value;
	}
}

/** A referrer as the site it came from; `$direct` and anything else as it was. */
function siteOnly(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		const url = new URL(value);
		return url.origin === "null" ? value : url.origin;
	} catch {
		return value;
	}
}

/** Properties cut to what counting needs, `$initial_` ones as theirs; anything but an object as it was. */
function minimizedRecord(value: unknown): unknown {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	const kept: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		const initial = key.startsWith("$initial_");
		const bare = initial
			? key.slice("$initial_".length)
			: key.startsWith("$")
				? key.slice(1)
				: undefined;
		if (CAMPAIGN.has(initial ? (bare as string) : key)) continue;
		if (bare !== undefined && DEVICE.has(bare)) continue;
		kept[key] =
			bare !== undefined && PAGES.has(bare)
				? pageOnly(item)
				: bare !== undefined && REFERRERS.has(bare)
					? siteOnly(item)
					: item;
	}
	return kept;
}

/**
 * An event cut to what counting needs, where the visitor must be asked and
 * has not said yes (CNIL's audience-measurement conditions; ePrivacy Art.
 * 5(3) as the EDPB reads it): the page's address without its query, the
 * referrer as its site, no campaign or search keyword, and nothing read of
 * the device (screen, viewport, time zone), in its properties and in what
 * it sets of a person, `$initial_` ones included. A copy.
 */
export function minimized(wire: WireEvent): WireEvent {
	const properties = minimizedRecord(recordOf(wire.properties)) as Record<string, unknown>;
	if (properties.$set !== undefined) properties.$set = minimizedRecord(properties.$set);
	if (properties.$set_once !== undefined)
		properties.$set_once = minimizedRecord(properties.$set_once);
	const out: WireEvent = { ...wire, properties };
	if (wire.$set !== undefined) out.$set = minimizedRecord(wire.$set) as WireEvent["$set"];
	if (wire.$set_once !== undefined) {
		out.$set_once = minimizedRecord(wire.$set_once) as WireEvent["$set_once"];
	}
	return out;
}

/**
 * The event under its hash: its device and session the server's; an
 * `$identify`'s `$anon_distinct_id` the hash, its own id the person's; and
 * an event under the sentinel moved to the hash. Then stripped.
 */
function rewritten(event: Hashed, distinctId: string, session: string): WireEvent {
	const { wire } = event;
	const { $distinct_id: _given, ...rest } = recordOf(wire.properties);
	const properties: Record<string, unknown> = {
		...rest,
		$device_id: baseHashToDeviceId(event.base),
		$session_id: session,
	};
	const out: WireEvent = { ...wire, uuid: event.uuid, properties };
	if (wire.event === "$identify") {
		properties.$anon_distinct_id = distinctId;
	} else if (event.kind === "anonymous") {
		out.distinct_id = distinctId;
		if (properties.distinct_id !== undefined) properties.distinct_id = distinctId;
	}
	return stripPIIProperties(out);
}

/**
 * The event without what it was hashed from, which may not be stored
 * without consent: `$ip`, `$raw_user_agent`, `$cookieless_extra` and a
 * count cookie's id (`$count_id`), the
 * user agent its `$set` and `$set_once` carry, wherever the SDK put them,
 * and the event's `ip`. A copy.
 */
export function stripPIIProperties(wire: WireEvent): WireEvent {
	const {
		$ip: _ip,
		$raw_user_agent: _agent,
		[COOKIELESS_EXTRA_PROPERTY]: _extra,
		[COUNT_ID_PROPERTY]: _count,
		...properties
	} = recordOf(wire.properties);
	if (properties.$set !== undefined) properties.$set = without(properties.$set, "$raw_user_agent");
	if (properties.$set_once !== undefined) {
		properties.$set_once = without(properties.$set_once, "$initial_raw_user_agent");
	}
	const { ip: _requestIp, ...rest } = wire;
	const out: WireEvent = { ...rest, properties };
	if (wire.$set !== undefined) out.$set = without(wire.$set, "$raw_user_agent");
	if (wire.$set_once !== undefined) {
		out.$set_once = without(wire.$set_once, "$initial_raw_user_agent");
	}
	return out;
}

/** An object without one key; anything else as it was. */
function without<T>(value: T, key: string): T {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	const { [key]: _gone, ...rest } = value as Record<string, unknown>;
	return rest as T;
}

/** Warnings an isolate has produced, an hour a project and type: PostHog's limiter. */
const limiter = new IngestionWarningLimiter();

export interface CookielessProcessorOptions {
	store: CookielessStore;
	/** The project's `cookieless_server_hash_mode`; throws where it cannot be read, failing closed. */
	mode(project: string): Promise<CookielessMode>;
	/**
	 * The project's consent settings (`CookielessPolicy`): where its visitors
	 * must be asked, and its strict countries. Throws where they cannot be
	 * read, failing closed. Without it, the defaults.
	 */
	policy?(project: string): Promise<CookielessPolicy>;
	/** The project's time zone. */
	timezone(project: string): string;
	/**
	 * The request: its `cf-connecting-ip`, `User-Agent` and network
	 * (`CookielessContext.network`), the visitor's country, by which they
	 * are asked or not and may be in a strict country: unknown, null; and
	 * whether their browser sends its privacy signal (`sendsPrivacySignal`).
	 */
	request: {
		ip: string | null;
		userAgent: string | null;
		network?: VisitorNetwork | null | undefined;
		country?: string | null | undefined;
		signal?: boolean | undefined;
	};
	/** Where the batch's ingestion warnings go, off the response path; none recorded without it. */
	warn?: (project: string, warnings: IngestionWarning[]) => void;
}

/** The ingest core's `cookieless`, over a store and the request. */
export function cookielessProcessor(options: CookielessProcessorOptions): CookielessProcessor {
	return {
		async process(tenant, events, sentAt, now) {
			const project = tenant.project_id;
			let mode: CookielessMode;
			let policy: CookielessPolicy;
			try {
				mode = await options.mode(project);
				policy = options.policy ? await options.policy(project) : DEFAULT_COOKIELESS_POLICY;
			} catch (error) {
				console.error(
					"cookieless mode unread",
					error instanceof Error ? `${error.name}: ${error.message}` : "error",
				);
				return events.map((event) =>
					isCookieless(event)
						? { kind: "unsent", reason: "cookieless_fail_close" }
						: { kind: "kept", event },
				);
			}
			const outcomes = await applyCookieless(
				events,
				{
					project,
					mode,
					timezone: options.timezone(project),
					ip: options.request.ip,
					userAgent: options.request.userAgent,
					network: options.request.network ?? null,
					sentAt,
					now,
					...cookielessTreatment(
						options.request.country ?? null,
						policy,
						options.request.signal === true,
					),
				},
				options.store,
			);
			if (options.warn) {
				const warnings = outcomes.flatMap((outcome) =>
					outcome.kind === "dropped" &&
					outcome.warning &&
					limiter.admit(`${project}\u0000${outcome.warning.type}`, now)
						? [
								ingestionWarning(
									outcome.warning.type as IngestionWarningType,
									outcome.warning.details,
									"cookieless",
									"cookieless",
									now,
								),
							]
						: [],
				);
				if (warnings.length > 0) options.warn(project, warnings);
			}
			return outcomes;
		},
	};
}
