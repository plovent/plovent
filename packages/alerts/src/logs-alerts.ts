/**
 * A logs alert's pure rules, as PostHog keeps them (`products/logs/backend`
 * and `products/alerts_platform/backend/facade/scheduling.py` at
 * `019dfc5109`): when an alert is due, and when next — on its cadence's grid,
 * in its project's slot, past its quiet hours; what its windows' counts
 * breach, and what a check decides through the shared machine
 * (`lifecycle.ts`); what a check whose notification no queue took commits,
 * and when a check leaves an event row; its last day of states; and its
 * rules replayed over past counts. Its notifications are
 * `logs-notifications.ts`'.
 *
 * Times are epoch ms. A project's id stands where PostHog has a team's.
 * `uuid5`, which PostHog takes from Python, is written out as CPython does it.
 */

import {
	evaluateLogsAlertCheck,
	type LifecycleOutcome,
	type LifecycleState,
	type LogsAlertEventKind,
	type LogsAlertSnapshot,
	type LogsCheckResult,
} from "./lifecycle.ts";
import { pythonIsoformat } from "./python.ts";
import { parseBlockedWindows, type ScheduleRestriction, scanNextUnblocked } from "./schedule.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const floorTo = (at: number, unit: number) => at - (((at % unit) + unit) % unit);

/** The windows an alert may count over, in minutes (`ALLOWED_WINDOW_MINUTES`). */
export const LOGS_ALERT_WINDOW_MINUTES: readonly number[] = Object.freeze([5, 10, 15, 30, 60]);
/** How often an alert is checked: the server's to set (`DEFAULT_CHECK_INTERVAL_MINUTES`). */
export const LOGS_ALERT_CHECK_INTERVAL_MINUTES = 5;
/** M's ceiling, and so N's (`MAX_EVALUATION_PERIODS`). */
export const MAX_LOGS_ALERT_EVALUATION_PERIODS = 10;
/** The alerts a project may have (`MAX_ALERTS_PER_TEAM`). */
export const MAX_LOGS_ALERTS = 20;
/** How long an event row is kept (`LogsAlertEvent.EVENT_RETENTION_DAYS`). */
export const LOGS_ALERT_EVENT_RETENTION_DAYS = 90;
/** The state timeline's span (`STATE_TIMELINE_LOOKBACK_HOURS`). */
export const LOGS_ALERT_TIMELINE_HOURS = 24;
/** How far back a simulation may start (`MAX_SIMULATE_LOOKBACK_DAYS`). */
export const MAX_LOGS_SIMULATE_LOOKBACK_DAYS = 30;
/** The buckets a simulation may replay (`MAX_SIMULATE_BUCKETS`). */
export const MAX_LOGS_SIMULATE_BUCKETS = 15_000;
/** The functions one destination delete may name, unless a group is larger (`MAX_DESTINATION_IDS_PER_DELETE_REQUEST`). */
export const MAX_DESTINATION_IDS_PER_DELETE = 100;

export const LOGS_ALERT_FIRING = "$logs_alert_firing";
export const LOGS_ALERT_RESOLVED = "$logs_alert_resolved";
export const LOGS_ALERT_ERRORED = "$logs_alert_errored";
export const LOGS_ALERT_AUTO_DISABLED = "$logs_alert_auto_disabled";
/** The internal events a logs alert announces with, for its destinations to take. */
export const LOGS_ALERT_EVENTS: readonly string[] = Object.freeze([
	LOGS_ALERT_FIRING,
	LOGS_ALERT_RESOLVED,
	LOGS_ALERT_ERRORED,
	LOGS_ALERT_AUTO_DISABLED,
]);

/**
 * What these rules read of a logs alert (`LogsAlertConfiguration`): its scope
 * as a logs question has it (§5.23), its threshold, its cadence, its state.
 */
export interface LogsAlertRules {
	id: string;
	name: string;
	enabled: boolean;
	severity_levels: string[];
	service_names: string[];
	/** This API's filters, where PostHog has `filterGroup`. */
	filters: unknown[] | null;
	threshold_count: number;
	threshold_operator: "above" | "below";
	window_minutes: number;
	check_interval_minutes: number;
	state: LifecycleState;
	/** M of N of M. */
	evaluation_periods: number;
	/** N. */
	datapoints_to_alarm: number;
	cooldown_minutes: number;
	snooze_until: number | null;
	schedule_restriction: ScheduleRestriction | null;
	next_check_at: number | null;
	last_notified_at: number | null;
	consecutive_failures: number;
}

// --- uuid5, which no `await` is wanted for. ---

/** SHA-1 of bytes (FIPS 180-4). */
function sha1(bytes: Uint8Array): Uint8Array {
	const blocks = Math.ceil((bytes.length + 9) / 64);
	const padded = new Uint8Array(blocks * 64);
	padded.set(bytes);
	padded[bytes.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(padded.length - 8, Math.floor(bytes.length / 0x2000_0000));
	view.setUint32(padded.length - 4, (bytes.length * 8) >>> 0);
	const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
	const w = Array.from({ length: 80 }, () => 0);
	for (let block = 0; block < padded.length; block += 64) {
		for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4);
		for (let i = 16; i < 80; i++) {
			const x = (w[i - 3] ?? 0) ^ (w[i - 8] ?? 0) ^ (w[i - 14] ?? 0) ^ (w[i - 16] ?? 0);
			w[i] = ((x << 1) | (x >>> 31)) >>> 0;
		}
		let [a = 0, b = 0, c = 0, d = 0, e = 0] = h;
		for (let i = 0; i < 80; i++) {
			let f: number;
			let k: number;
			if (i < 20) [f, k] = [(b & c) | (~b & d), 0x5a827999];
			else if (i < 40) [f, k] = [b ^ c ^ d, 0x6ed9eba1];
			else if (i < 60) [f, k] = [(b & c) | (b & d) | (c & d), 0x8f1bbcdc];
			else [f, k] = [b ^ c ^ d, 0xca62c1d6];
			const t = (((a << 5) | (a >>> 27)) + f + e + k + (w[i] ?? 0)) >>> 0;
			[e, d, c, b, a] = [d, c, ((b << 30) | (b >>> 2)) >>> 0, a, t];
		}
		for (const [i, word] of [a, b, c, d, e].entries()) h[i] = ((h[i] ?? 0) + word) >>> 0;
	}
	const digest = new Uint8Array(20);
	const out = new DataView(digest.buffer);
	for (const [i, word] of h.entries()) out.setUint32(i * 4, word);
	return digest;
}

/** A uuid's 32 hex digits, as Python's `UUID(text)` reads its text. */
function uuidHex(text: string): string {
	const hex = text
		.replaceAll("urn:", "")
		.replaceAll("uuid:", "")
		.replace(/^[{}]+|[{}]+$/g, "")
		.replaceAll("-", "");
	if (!/^[0-9a-f]{32}$/i.test(hex)) throw new RangeError("badly formed hexadecimal UUID string");
	return hex.toLowerCase();
}

/** RFC 4122's version 5 (Python's `uuid.uuid5`): SHA-1 of the namespace's bytes and the name's UTF-8. */
export function uuid5(namespace: string, name: string): string {
	const space = Uint8Array.from(uuidHex(namespace).match(/../g) ?? [], (pair) =>
		Number.parseInt(pair, 16),
	);
	const encoded = new TextEncoder().encode(name);
	const input = new Uint8Array(16 + encoded.length);
	input.set(space);
	input.set(encoded, 16);
	const bytes = sha1(input).slice(0, 16);
	// The version, 5, in the high nibble of byte 6; RFC 4122's variant in the high bits of byte 8.
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// --- The schedule. ---

/** How often the checks' cron fires, in seconds: a cadence has this many slots (`SCHEDULE_INTERVAL_SECONDS`). */
const SCHEDULE_INTERVAL_SECONDS = 60;
/** What a project's id is hashed under for its slot (`_TEAM_SHARD_NAMESPACE`). */
const PROJECT_SHARD_NAMESPACE = "4f2c9a1e-5b7d-4e8a-9c3f-6d1b2a7e8f90";

/**
 * A stable offset into the cadence, a whole slot of the cron's interval, so
 * the cron's fires take even shares (`compute_shard_offset_seconds`): the
 * uuid's 128 bits modulo the cadence's slots. A cadence of one slot or fewer
 * has none to spread over.
 */
export function computeShardOffsetSeconds(
	uuid: string,
	cadenceMinutes: number,
	scheduleIntervalSeconds = SCHEDULE_INTERVAL_SECONDS,
): number {
	const shardCount = Math.max(1, Math.floor((cadenceMinutes * 60) / scheduleIntervalSeconds));
	return Number(BigInt(`0x${uuidHex(uuid)}`) % BigInt(shardCount)) * scheduleIntervalSeconds;
}

/**
 * A project's slot (`logs/backend/alert_utils.compute_shard_offset_seconds`):
 * by project, not alert, so a project's alerts are due together and share a
 * tick's one query; its id through uuid5 so that sequential ids do not fill
 * the slots in a pattern.
 */
export function logsAlertShardOffsetSeconds(project: string, cadenceMinutes: number): number {
	return computeShardOffsetSeconds(uuid5(PROJECT_SHARD_NAMESPACE, project), cadenceMinutes);
}

/** Floored to the cadence's grid, counted from the UTC day's midnight (`_floor_to_cadence_grid`). */
function floorToCadenceGrid(at: number, cadenceMinutes: number): number {
	const midnight = floorTo(at, DAY_MS);
	const minutes = Math.floor((at - midnight) / MINUTE_MS);
	return midnight + Math.floor(minutes / cadenceMinutes) * cadenceMinutes * MINUTE_MS;
}

/**
 * When a check is next due (`advance_next_check_at`): an interval after the
 * one due, skipping those missed, or after now on a first run; floored to
 * the cadence's grid and moved into the slot, so drift heals; and an
 * interval on where that is not after now.
 */
export function advanceNextCheckAt(
	current: number | null,
	cadenceMinutes: number,
	now: number,
	shardOffsetSeconds = 0,
): number {
	if (!(cadenceMinutes > 0)) {
		throw new RangeError(`check_interval_minutes must be positive, got ${cadenceMinutes}`);
	}
	const interval = cadenceMinutes * MINUTE_MS;
	let next: number;
	if (current === null) next = now + interval;
	else {
		next = current + interval;
		if (next <= now) next += interval * (Math.floor((now - next) / interval) + 1);
	}
	let snapped = floorToCadenceGrid(next, cadenceMinutes) + shardOffsetSeconds * 1000;
	if (snapped <= now) snapped += interval;
	return snapped;
}

/**
 * The first free minute of the quiet hours at or after `candidate`
 * (`next_allowed_check_at`); without quiet hours, the candidate to the
 * second. When the scan finds none, it tries once more from a day later,
 * then gives up on the minute a day later. Malformed quiet hours throw.
 */
export function nextAllowedCheckAt(
	candidate: number,
	timezone: string,
	restriction: ScheduleRestriction | null,
): number {
	const windows = parseBlockedWindows(restriction);
	const allowed = scanNextUnblocked(candidate, timezone, windows);
	if (allowed !== null) return allowed;
	console.warn("quiet hours left a logs alert no free minute to check in", { timezone });
	const retry = candidate + DAY_MS;
	const retried = scanNextUnblocked(retry, timezone, windows);
	if (retried !== null) return retried;
	console.error("quiet hours left a logs alert no free minute a day later either: checking then", {
		timezone,
	});
	return floorTo(retry, MINUTE_MS);
}

/**
 * When an alert just checked is next due, as its save sets it
 * (`_stage_alert_for_save`): on its grid in its project's slot, then past
 * its quiet hours, unless those cannot be read, which leave the grid's time.
 */
export function nextLogsCheckAt(
	alert: Pick<LogsAlertRules, "next_check_at" | "check_interval_minutes" | "schedule_restriction">,
	project: string,
	timezone: string,
	now: number,
): number {
	const cadence = alert.check_interval_minutes;
	const next = advanceNextCheckAt(
		alert.next_check_at,
		cadence,
		now,
		logsAlertShardOffsetSeconds(project, cadence),
	);
	try {
		return nextAllowedCheckAt(next, timezone, alert.schedule_restriction);
	} catch (error) {
		console.warn("ignoring a logs alert's invalid quiet hours while saving it", {
			error: error instanceof Error ? error.message : String(error),
		});
		return next;
	}
}

/**
 * Whether an alert is due a check (`due_alerts_q`): enabled, due or never
 * checked, not broken, and not snoozed with the snooze still running.
 */
export function isLogsAlertDue(
	alert: Pick<LogsAlertRules, "enabled" | "next_check_at" | "state" | "snooze_until">,
	now: number,
): boolean {
	if (!alert.enabled || alert.state === "broken") return false;
	if (alert.next_check_at !== null && alert.next_check_at > now) return false;
	return !(alert.state === "snoozed" && alert.snooze_until !== null && alert.snooze_until > now);
}

// --- A failed check. ---

export type LogsAlertErrorCode =
	| "server_busy"
	| "query_performance"
	| "invalid_query"
	| "cancelled"
	| "unknown";

/** A check's failure as its owner reads it (`ClassifiedAlertError`); a transient one is retried and never counted. */
export interface ClassifiedLogsAlertError {
	code: LogsAlertErrorCode;
	message: string;
	transient: boolean;
}

/** A cluster's trouble, not the alert's: never counted toward broken (`TRANSIENT_ERROR_CODES`). */
const TRANSIENT_CODES: ReadonlySet<LogsAlertErrorCode> = new Set([
	"server_busy",
	"cancelled",
	"unknown",
]);

const ERROR_MESSAGES = {
	server_busy: "Plovent is temporarily busy. The alert check will retry automatically.",
	query_performance: "Query is too expensive. Try narrower filters or a shorter window.",
	cancelled: "Alert check was cancelled. It will retry automatically.",
	unknown: "Alert check failed unexpectedly. It will retry automatically.",
};

const classified = (code: LogsAlertErrorCode, message: string): ClassifiedLogsAlertError => ({
	code,
	message,
	transient: TRANSIENT_CODES.has(code),
});

/** Python's `text[:500]`: by characters, not UTF-16 units. */
const clipped = (text: string) => Array.from(text).slice(0, 500).join("");

/**
 * Why a check failed, in words safe to show (`alert_error_classifier.classify`),
 * read off the API's refusal `{status, body: {code, detail}}`: 429 busy; a
 * 422 `over_budget` too expensive; any other 400 or 422 the query's own
 * fault, in the refusal's words; an abort cancelled; a server's failure, or
 * anything without a status, unknown, its words never shown. A 429 for the
 * day's budget for alert checks (`daily_budget`) keeps its own words: the
 * owner needs the real reason.
 */
export function classifyLogsAlertError(error: unknown): ClassifiedLogsAlertError {
	if (typeof error !== "object" || error === null)
		return classified("unknown", ERROR_MESSAGES.unknown);
	const { name, status, body } = error as { name?: unknown; status?: unknown; body?: unknown };
	if (name === "AbortError") return classified("cancelled", ERROR_MESSAGES.cancelled);
	if (typeof status !== "number" || status >= 500) {
		return classified("unknown", ERROR_MESSAGES.unknown);
	}
	const { code, detail } = (typeof body === "object" && body !== null ? body : {}) as {
		code?: unknown;
		detail?: unknown;
	};
	const words = typeof detail === "string" && detail !== "" ? clipped(detail) : null;
	if (status === 429) {
		return classified(
			"server_busy",
			code === "daily_budget" && words !== null ? words : ERROR_MESSAGES.server_busy,
		);
	}
	if (status === 422 && code === "over_budget") {
		return classified("query_performance", ERROR_MESSAGES.query_performance);
	}
	if (status === 400 || status === 422) {
		return classified("invalid_query", words ?? `The question was refused (${status}).`);
	}
	return classified("unknown", ERROR_MESSAGES.unknown);
}

// --- A check. ---

/**
 * Whether each window breached, newest first (`_derive_breaches`), padded to
 * M as a window with no logs counts: never over a threshold, always under
 * one, so a silent service still breaches `below`.
 */
export function deriveBreaches(
	countsOldestFirst: readonly number[],
	threshold: number,
	operator: "above" | "below",
	periods: number,
): boolean[] {
	const above = operator === "above";
	const actual = countsOldestFirst
		.toReversed()
		.map((count) => (above ? count > threshold : count < threshold));
	const padding = Array.from({ length: Math.max(0, periods - actual.length) }, () => !above);
	return [...actual, ...padding];
}

/** One check, decided (`_AlertEvaluation`'s outcome and check result). */
export interface LogsCheckEvaluation {
	outcome: LifecycleOutcome;
	/** The newest window's count; null where the check failed. */
	result_count: number | null;
	threshold_breached: boolean;
	error_message: string | null;
	is_transient_error: boolean;
}

/**
 * A check from its windows' counts, oldest first, one a window
 * (`_evaluate_single_alert`): the newest is this check and its count, the
 * rest its history, so N of M comes from the data. Or from the error that
 * stood for the counts, classified.
 */
export function evaluateLogsAlert(
	alert: LogsAlertRules,
	counts: readonly number[] | { error: unknown },
	now: number,
): LogsCheckEvaluation {
	let check: LogsCheckResult & { error_message: string | null; is_transient_error: boolean };
	let recent: readonly boolean[] = [];
	if ("error" in counts) {
		const failure = classifyLogsAlertError(counts.error);
		check = {
			result_count: null,
			threshold_breached: false,
			error_message: failure.message,
			is_transient_error: failure.transient,
		};
	} else {
		const breaches = deriveBreaches(
			counts,
			alert.threshold_count,
			alert.threshold_operator,
			alert.evaluation_periods,
		);
		check = {
			result_count: counts.at(-1) ?? 0,
			threshold_breached: breaches[0] ?? false,
			error_message: null,
			is_transient_error: false,
		};
		recent = breaches.slice(1);
	}
	const snapshot: LogsAlertSnapshot = {
		state: alert.state,
		evaluation_periods: alert.evaluation_periods,
		datapoints_to_alarm: alert.datapoints_to_alarm,
		cooldown_minutes: alert.cooldown_minutes,
		last_notified_at: alert.last_notified_at,
		snooze_until: alert.snooze_until,
		consecutive_failures: alert.consecutive_failures,
		recent_events_breached: recent,
	};
	return { outcome: evaluateLogsAlertCheck(snapshot, check, now), ...check };
}

/**
 * What a check commits once its notification was handed over or not
 * (`_DispatchedAlert.committed_outcome`). One no queue took leaves the state
 * as it was, so the next check notifies again, and the failure count the
 * lesser: a recovery's reset stands, an advance that would silence the next
 * error's notification does not. Nor does it move `last_notified_at`
 * (`update_last_notified_at` false), the save's rule. Nothing to send is
 * never a failed send.
 */
export function committedOutcome(
	alert: Pick<LogsAlertRules, "state" | "consecutive_failures">,
	outcome: LifecycleOutcome,
	delivered: boolean,
): LifecycleOutcome {
	if (delivered || outcome.notification === "none") return outcome;
	return Object.freeze({
		...outcome,
		new_state: alert.state,
		consecutive_failures: Math.min(alert.consecutive_failures, outcome.consecutive_failures),
		update_last_notified_at: false,
	});
}

/** Whether a check leaves an event row (`_stage_alert_for_save`): its committed outcome changed the state, or it failed. */
export function writesEventRow(stateBefore: string, outcome: LifecycleOutcome): boolean {
	return stateBefore !== outcome.new_state || outcome.error_message !== null;
}

// --- The last day, and a replay. ---

/** An event row as the timeline reads it (`LogsAlertEvent`). */
export interface LogsAlertEventRow {
	kind: LogsAlertEventKind;
	created_at: number;
	state_before: string;
	state_after: string;
	error_message?: string | null;
}

/**
 * The alert's states over a window, oldest first (`get_state_timeline`),
 * each interval one where state and enabled held, from the window's events
 * oldest first. It starts as the first event found it, or as the alert is;
 * enabled as the last toggle before the window left it, else as the first
 * in it found it, else as the alert is.
 */
export function logsAlertStateTimeline(
	eventsInWindow: readonly LogsAlertEventRow[],
	alert: { state: string; enabled: boolean },
	window: { start: number; end: number },
	preWindowToggle: LogsAlertEventKind | null,
): Array<{ start: number; end: number; state: string; enabled: boolean }> {
	const [first] = eventsInWindow;
	let state = first === undefined ? alert.state : first.state_before;
	let enabled: boolean;
	if (preWindowToggle !== null) enabled = preWindowToggle === "enable";
	else {
		const toggle = eventsInWindow.find(
			(event) => event.kind === "enable" || event.kind === "disable",
		);
		// Before a toggle, enabled was the opposite of what it set.
		enabled = toggle === undefined ? alert.enabled : toggle.kind === "disable";
	}
	const intervals: { start: number; end: number; state: string; enabled: boolean }[] = [];
	let start = window.start;
	for (const event of eventsInWindow) {
		const nextEnabled = event.kind === "enable" ? true : event.kind === "disable" ? false : enabled;
		if (event.state_after === state && nextEnabled === enabled) continue;
		intervals.push({ start, end: event.created_at, state, enabled });
		start = event.created_at;
		state = event.state_after;
		enabled = nextEnabled;
	}
	intervals.push({ start, end: window.end, state, enabled });
	return intervals;
}

/** What a simulation is asked of an alert's rules (`LogsAlertSimulateRequestSerializer`). */
export interface LogsSimulateParams {
	threshold_count: number;
	threshold_operator: "above" | "below";
	window_minutes: number;
	check_interval_minutes: number;
	evaluation_periods: number;
	datapoints_to_alarm: number;
	cooldown_minutes: number;
}

/** A check's reason, as a person reads it (`_build_reason`). */
function simulateReason(
	previous: LifecycleState,
	outcome: LifecycleOutcome,
	count: number,
	params: LogsSimulateParams,
	breached: boolean,
	recent: readonly boolean[],
	cooldownSuppressed: boolean,
): string {
	const above = params.threshold_operator === "above";
	const threshold = params.threshold_count;
	const counted = breached
		? `${count} ${above ? ">" : "<"} ${threshold}`
		: `${count} ${above ? "≤" : "≥"} ${threshold}`;
	const n = params.datapoints_to_alarm;
	const m = params.evaluation_periods;
	const nOfM = !(n === 1 && m === 1);
	const tally = `${recent.filter(Boolean).length} of last ${recent.length} checks breached (need ${n} of ${m})`;
	const held = cooldownSuppressed ? " (notification suppressed by cooldown)" : "";
	if (previous === "not_firing") {
		if (outcome.new_state === "firing")
			return nOfM ? `${counted}, ${tally} — fired` : `${counted} — fired`;
		if (breached && nOfM) return `${counted}, ${tally} — waiting`;
		return `${counted} — OK`;
	}
	if (previous === "firing" || previous === "pending_resolve") {
		if (outcome.new_state === "not_firing") return `${counted} — resolved${held}`;
		if (outcome.new_state === "firing" && breached) return `${counted} — still firing${held}`;
	}
	return counted;
}

/** One check of a simulation (`LogsAlertSimulateBucketSerializer`). */
interface SimulatedCheck {
	timestamp: string;
	/** The window's count: the buckets before this one. */
	count: number;
	threshold_breached: boolean;
	state: string;
	notification: string;
	reason: string;
}

/**
 * The alert's rules replayed over past counts, a bucket a cadence, gaps
 * filled, oldest first (`simulate`): each check counting the `window //
 * cadence` buckets before it — `[T - window, T)`, as a check does — through
 * the machine from not firing, with why.
 */
export function simulateLogsAlert(
	buckets: ReadonlyArray<{ start: number; count: number }>,
	params: LogsSimulateParams,
): {
	buckets: SimulatedCheck[];
	fire_count: number;
	resolve_count: number;
	total_buckets: number;
	threshold_count: number;
	threshold_operator: string;
} {
	const perWindow = Math.floor(params.window_minutes / params.check_interval_minutes);
	const counts = buckets.map((bucket) => bucket.count);
	const above = params.threshold_operator === "above";
	const snapshotOf = (
		state: LifecycleState,
		lastNotifiedAt: number | null,
		failures: number,
		recent: readonly boolean[],
	): LogsAlertSnapshot => ({
		state,
		evaluation_periods: params.evaluation_periods,
		datapoints_to_alarm: params.datapoints_to_alarm,
		cooldown_minutes: params.cooldown_minutes,
		last_notified_at: lastNotifiedAt,
		snooze_until: null,
		consecutive_failures: failures,
		recent_events_breached: recent,
	});
	let snapshot = snapshotOf("not_firing", null, 0, []);
	const replayed: SimulatedCheck[] = [];
	let fires = 0;
	let resolves = 0;
	for (const [i, bucket] of buckets.entries()) {
		const count = counts.slice(Math.max(0, i - perWindow), i).reduce((sum, c) => sum + c, 0);
		const breached = above ? count > params.threshold_count : count < params.threshold_count;
		const previous = snapshot.state;
		const outcome = evaluateLogsAlertCheck(
			snapshot,
			{ result_count: count, threshold_breached: breached },
			bucket.start,
		);
		if (outcome.notification === "fire") fires++;
		else if (outcome.notification === "resolve") resolves++;
		const recent = [breached, ...snapshot.recent_events_breached].slice(
			0,
			params.evaluation_periods,
		);
		// Held back, by PostHog's test: a change of state announced by nothing.
		const cooldownSuppressed =
			outcome.notification === "none" &&
			outcome.new_state !== previous &&
			(outcome.new_state === "firing" || outcome.new_state === "not_firing") &&
			(previous === "firing" || previous === "not_firing" || previous === "pending_resolve") &&
			breached !== (previous === "not_firing");
		replayed.push({
			timestamp: pythonIsoformat(bucket.start),
			count,
			threshold_breached: breached,
			state: outcome.new_state,
			notification: outcome.notification,
			reason: simulateReason(
				previous,
				outcome,
				count,
				params,
				breached,
				recent,
				cooldownSuppressed,
			),
		});
		snapshot = snapshotOf(
			outcome.new_state,
			outcome.update_last_notified_at ? bucket.start : snapshot.last_notified_at,
			outcome.consecutive_failures,
			recent,
		);
	}
	return {
		buckets: replayed,
		fire_count: fires,
		resolve_count: resolves,
		total_buckets: replayed.length,
		threshold_count: params.threshold_count,
		threshold_operator: params.threshold_operator,
	};
}
