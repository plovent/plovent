/**
 * Live alerts' matching (API.md §5.29, "Live alerts"): each stored batch's
 * events run against the project's live alerts' filters, compiled as a
 * destination's and run by the same `filterFunction`, so an alert matches
 * what a destination with its filters would hear; and what matched handed
 * to the project's library object in one call, which counts and judges it,
 * and whose notices are sent as they come back.
 *
 * What a match carries is no more than the alert needs: the event's uuid,
 * when it was stored, its visitor as a hash where the alert counts
 * visitors (never an id; none for an event with no person, which counts as
 * an event and never a visitor), and the property's value where it counts
 * first-seen values.
 */

import { type Event, NO_PERSON_ID } from "@plovent/schema";
import { filterFunction } from "./filtering.ts";
import { filterGlobals, invocationGlobals } from "./globals.ts";
import type { DestinationDispatcher } from "./dispatch.ts";
import type { InternalEvent } from "./internal.ts";
import type { HogFunctionFilters } from "./types.ts";

/** A live alert as the edge matches to it: the library object's published definition. */
export interface LiveMatchDefinition {
	id: string;
	event: string;
	/** A destination's filters, compiled. */
	filters: Record<string, unknown>;
	/** Whether a match carries its visitor. */
	visitors: boolean;
	/** The property whose value a match carries, where it counts first-seen values. */
	property: { name: string; type: "event" | "person" } | null;
}

/** One alert's matches in a batch, as the library object counts them. */
export interface LiveMatchedEvents {
	alert_id: string;
	events: Array<{ uuid: string; at: number; visitor: string | null; value: string | null }>;
	/** Matched past `MAX_LIVE_EVENTS_A_BATCH`: counted, without their uuids. */
	more: number;
}

/** The most events of one batch an alert is handed with their uuids; the rest are counted. */
export const MAX_LIVE_EVENTS_A_BATCH = 1_000;

/** The longest a first-seen value is kept: past it, the value is cut. */
const MAX_VALUE_LENGTH = 400;

/** A property's value as a first-seen alert keeps it: text, a number or a boolean; else none. */
function valueOf(value: unknown): string | null {
	if (typeof value === "string") return value === "" ? null : value.slice(0, MAX_VALUE_LENGTH);
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value === "boolean") return String(value);
	return null;
}

const hex = (bytes: ArrayBuffer) =>
	[...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** A visitor as a live alert keeps one: a hash of the project and the person, 16 hex digits. */
async function visitorHash(project: string, person: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(`${project}:${person}`),
	);
	return hex(digest).slice(0, 16);
}

/**
 * A batch's stored events matched to the project's live alerts: for each
 * alert that matched any, its matches, the first `MAX_LIVE_EVENTS_A_BATCH`
 * with their uuids and the rest counted. An alert whose filters fail on an
 * event does not match it.
 */
export async function matchLive(
	project: string,
	events: readonly Event[],
	alerts: readonly LiveMatchDefinition[],
	context: { name: string; siteUrl: string; now: number },
): Promise<LiveMatchedEvents[]> {
	const byAlert = new Map<string, LiveMatchedEvents>();
	const names = new Set(alerts.map((alert) => alert.event));
	const hashes = new Map<string, Promise<string>>();
	for (const event of events) {
		// Most events name no alert's event: those are passed over before their globals are made.
		if (!names.has(event.event)) continue;
		const globals = invocationGlobals(event, {
			project: { id: project, name: context.name },
			siteUrl: context.siteUrl,
		});
		const forFilters = filterGlobals(globals);
		for (const alert of alerts) {
			if (alert.event !== event.event) continue;
			const result = filterFunction(
				alert.filters as HogFunctionFilters,
				forFilters,
				() => context.now,
			);
			if (!result.match) continue;
			const matched = byAlert.get(alert.id) ?? { alert_id: alert.id, events: [], more: 0 };
			byAlert.set(alert.id, matched);
			if (matched.events.length >= MAX_LIVE_EVENTS_A_BATCH) {
				matched.more++;
				continue;
			}
			let visitor: string | null = null;
			const person = event.person_id;
			if (alert.visitors && person && person !== NO_PERSON_ID) {
				let hashed = hashes.get(person);
				if (!hashed) {
					hashed = visitorHash(project, person);
					hashes.set(person, hashed);
				}
				visitor = await hashed;
			}
			let value: string | null = null;
			if (alert.property) {
				const from =
					alert.property.type === "person"
						? (globals.person?.properties ?? {})
						: (globals.event.properties ?? {});
				value = valueOf((from as Record<string, unknown>)[alert.property.name]);
			}
			matched.events.push({ uuid: event.event_id, at: event.ingested_at, visitor, value });
		}
	}
	return [...byAlert.values()];
}

/** A notice a live alert tells: its id, and the internal event it is. */
export interface LiveNoticeOut {
	id: string;
	event: InternalEvent & { uuid: string };
}

/** What live alerts' matching takes. */
export interface LiveDispatchDeps {
	/** The project's live alerts, from the definitions copy destinations ride in. */
	definitions(project: string, now: number): Promise<{ liveAlerts?: readonly unknown[] }>;
	/** The matches counted and judged by the project's library object: the notices to send now. */
	observe(project: string, matched: LiveMatchedEvents[], now: number): Promise<LiveNoticeOut[]>;
	/** Notices handed on: the library object's alarm leaves them be. */
	sent(project: string, ids: string[], now: number): Promise<void>;
	/** The project's internal destinations, which hear each notice once. */
	emit(project: string, event: InternalEvent, options: { once: true }): Promise<unknown>;
	waitUntil(promise: Promise<unknown>): void;
	/** The project's name and the deployment's public origin, for the globals. */
	project(project: string): { name: string; siteUrl: string };
	now?: () => number;
}

/** When this isolate last logged a failure to observe: once a minute at most. */
let lastFailureLogged = 0;

/**
 * Live alerts' dispatcher for one request: told each settled batch's stored
 * events, it matches them off the response path, has them counted in one
 * call to the library object (tried twice), sends the notices that came
 * back, and says so. Nothing it does fails ingest; a failure is logged once
 * an isolate a minute, and a notice not sent is the alarm's a minute on.
 */
export function liveDispatcher(deps: LiveDispatchDeps): DestinationDispatcher {
	const now = deps.now ?? Date.now;
	return {
		dispatch(projectId, events) {
			deps.waitUntil(
				(async () => {
					const definitions = await deps.definitions(projectId, now());
					const alerts = (definitions.liveAlerts ?? []) as LiveMatchDefinition[];
					if (alerts.length === 0) return;
					const { name, siteUrl } = deps.project(projectId);
					const matched = await matchLive(projectId, events, alerts, {
						name,
						siteUrl,
						now: now(),
					});
					if (matched.length === 0) return;
					let notices: LiveNoticeOut[];
					try {
						notices = await deps.observe(projectId, matched, now());
					} catch {
						notices = await deps.observe(projectId, matched, now());
					}
					if (notices.length === 0) return;
					const sent: string[] = [];
					await Promise.all(
						notices.map(async (notice) => {
							try {
								await deps.emit(projectId, notice.event, { once: true });
								sent.push(notice.id);
							} catch (error) {
								console.error(
									"a live alert's notice not handed on; its library object sends it",
									error instanceof Error ? error.message : "error",
								);
							}
						}),
					);
					if (sent.length > 0) await deps.sent(projectId, sent, now());
				})().catch((error: unknown) => {
					const at = now();
					if (at - lastFailureLogged < 60_000) return;
					lastFailureLogged = at;
					console.error(
						"stored events not counted for live alerts",
						error instanceof Error ? error.message : "error",
					);
				}),
			);
		},
	};
}
