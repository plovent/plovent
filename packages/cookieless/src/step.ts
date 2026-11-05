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
} from "@plovent/schema";
import {
	COOKIELESS_SENTINEL,
	correctTimestamp,
	extractDistinctId,
	isCookieless,
	type WireEvent,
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
import { type HashScheme, inputsForHash, type VisitorNetwork } from "./identity.ts";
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
	/** 16 random bytes. */
	salt: Uint8Array;
	scheme: HashScheme;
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
}

/** One cookieless event, read and hashed, waiting for its id and session. */
interface Hashed {
	index: number;
	wire: WireEvent;
	uuid: string;
	timestamp: number;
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
	const salts = new Map<string, Promise<DaySalt | null>>();
	const saltOf = (day: string) => {
		let salt = salts.get(day);
		if (!salt) {
			salt = isCalendarDateValid(day, context.now)
				? store.salt(day, context.now)
				: Promise.resolve(null);
			salts.set(day, salt);
		}
		return salt;
	};

	// PostHog's first pass: what each event is hashed from, and its base hash.
	const hashed: Hashed[] = [];
	for (const [index, wire] of events.entries()) {
		if (!isCookieless(wire)) continue;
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
		const userAgent = text(properties.$raw_user_agent) ?? text(context.userAgent);
		const ip = text(context.ip);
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
		// Read by the scheme of the day's salt, so that the day is hashed one way throughout.
		const { ip: address, userAgent: agent } = inputsForHash(
			daySalt.scheme,
			ip,
			userAgent,
			context.network,
		);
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
				event: rewritten(event, hashToDistinctId(event.base), session),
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
			event: rewritten(event, hashToDistinctId(hash), session),
		};
	}
	return outcomes;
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
 * without consent: `$ip`, `$raw_user_agent` and `$cookieless_extra`, the
 * user agent its `$set` and `$set_once` carry, wherever the SDK put them,
 * and the event's `ip`. A copy.
 */
export function stripPIIProperties(wire: WireEvent): WireEvent {
	const {
		$ip: _ip,
		$raw_user_agent: _agent,
		[COOKIELESS_EXTRA_PROPERTY]: _extra,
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
	/** The project's time zone. */
	timezone(project: string): string;
	/** The request: its `cf-connecting-ip`, `User-Agent` and network (`CookielessContext.network`). */
	request: {
		ip: string | null;
		userAgent: string | null;
		network?: VisitorNetwork | null | undefined;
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
			try {
				mode = await options.mode(project);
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
