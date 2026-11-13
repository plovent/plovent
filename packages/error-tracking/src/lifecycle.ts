/**
 * What error tracking says as exceptions arrive: an issue made, a resolved
 * issue reopened, an issue spiking. PostHog's cymbal finds these in its
 * pipeline and sends them on as internal events, which destinations hear
 * (PostHog `5593f28637`: `rust/cymbal/src/modes/processing/issue_resolution.rs`,
 * `stages/alerting/spike_detection.rs`, `rules/spike.rs`,
 * `modes/notifications/rate_limit.rs` and `token_bucket.rs`; and
 * `products/error_tracking/backend/temporal/lifecycle/side_effects.py`,
 * `produce_issue_lifecycle_internal_event`).
 *
 * Here the issue's shard finds them in the same call that links a batch's
 * fingerprints, so nothing waits for the batched tables and no request is
 * made unless one fires: an issue's exceptions are counted in five-minute
 * buckets beside its fingerprints, as cymbal counts them in Redis, and a
 * spike is judged against the hour before. The project's part, its
 * baseline and its issue-created budget, is asked of the project's
 * object and the other shards only where it decides something
 * (`sharded.ts`).
 *
 * And Plovent's own, for alerts an agent may act on (API.md §5.22): an issue
 * that reached a number of occurrences from a number of visitors within a
 * window, the counterpart of Cloudflare Workers Issues' occurrence-threshold
 * automation; and on every event, whether the exception is the site's own
 * code (`first_party`), with what an agent needs to start on it.
 */

import { visible } from "@plovent/schema";
import { isRest } from "./overlimit.ts";
import type { StoredIssue } from "./store.ts";

/** An issue made: PostHog's `$error_tracking_issue_created`. */
export const ISSUE_CREATED = "$error_tracking_issue_created";
/** A resolved issue that an exception made active again: `$error_tracking_issue_reopened`. */
export const ISSUE_REOPENED = "$error_tracking_issue_reopened";
/** An issue whose exceptions spiked: `$error_tracking_issue_spiking`. */
export const ISSUE_SPIKING = "$error_tracking_issue_spiking";
/**
 * An issue that reached its threshold, occurrences from distinct visitors
 * within a window, once a window: Plovent's own, where PostHog has none.
 */
export const ISSUE_THRESHOLD = "$error_tracking_issue_threshold";

export type LifecycleEvent =
	| typeof ISSUE_CREATED
	| typeof ISSUE_REOPENED
	| typeof ISSUE_SPIKING
	| typeof ISSUE_THRESHOLD;

/**
 * One of the Worker's own occurrences, recorded by the project's Cloudflare
 * connection (API.md §5.22), in the session or of the person an exception
 * came from: what an event carries of the server's side.
 */
export interface ServerOccurrence {
	id: string;
	issue_id: string;
	/** ISO 8601. */
	at: string;
	title: string;
	error: string | null;
	worker: string | null;
	version: string | null;
	status: number | null;
	url: string | null;
	ray_id: string | null;
	trace_id: string | null;
	/** The Cloudflare issue's page in the dashboard. */
	issue_url: string;
	/** What it was joined by: the session, else the person. */
	matched_by: "session" | "person";
}

/** What one item's link set off. */
export interface LifecycleNotice {
	event: LifecycleEvent;
	/** The notification's id, and the internal event's: a UUIDv7. */
	id: string;
	/** The issue as the transition left it. */
	issue: StoredIssue;
	fingerprint: string;
	/** A spike's: the hour's baseline, and the current bucket's count. */
	computed_baseline?: number;
	current_bucket_value?: number;
	/** A spike's: when it was seen, epoch ms. */
	detected_at?: number;
	/** A threshold's: the window's occurrences and distinct visitors when it fired, and its length. */
	occurrences?: number;
	visitors?: number;
	window_minutes?: number;
	/** Where the exception it was said of came from: its session, sender, Ray ID and trace id. */
	occurrence?: Occurrence;
	/** The Worker's occurrences in that session or of that person, the day before, newest first. */
	server_occurrences?: ServerOccurrence[];
	/** When it was made, epoch ms. */
	at: number;
}

// ---------------------------------------------------------------------------
// Spikes, as cymbal judges them.

/** `ISSUE_BUCKET_INTERVAL_MINUTES`: each bucket's span. */
export const BUCKET_MINUTES = 5;
/** `NUM_BUCKETS`: the current bucket and the eleven before it, an hour. */
export const NUM_BUCKETS = 12;
/** `MIN_HISTORICAL_BUCKETS_FOR_ISSUE_BASELINE`: an issue's own history needs one bucket. */
const MIN_HISTORICAL_BUCKETS = 1;

const BUCKET_MS = BUCKET_MINUTES * 60_000;

/** A project's spike detection: PostHog's `ErrorTrackingSpikeDetectionConfig`. */
export interface SpikeDetectionConfig {
	/** How many times its baseline a bucket must be to spike. */
	multiplier: number;
	/** The fewest exceptions in a bucket that may spike. */
	threshold: number;
	/** How long after a spike an issue says nothing of another. */
	snooze_duration_minutes: number;
}

/** PostHog's defaults (`rules/spike.rs`, migration `0008_spike_detection_config`). */
export const DEFAULT_SPIKE_DETECTION_CONFIG: SpikeDetectionConfig = {
	multiplier: 10,
	threshold: 500,
	snooze_duration_minutes: 10,
};

/**
 * The start of the bucket a time is in, epoch ms: `round_datetime_to_minutes`,
 * floored to the bucket's minutes since the epoch.
 */
export function bucketStart(at: number, minutes = BUCKET_MINUTES): number {
	if (minutes <= 0) throw new Error("minutes must be > 0");
	const span = minutes * 60_000;
	const seconds = Math.floor(at / 1000) * 1000;
	return seconds - (((seconds % span) + span) % span);
}

/** `get_rounded_to_minutes`: a bucket's start as RFC 3339 to the second. */
export function bucketKey(at: number, minutes = BUCKET_MINUTES): string {
	return `${new Date(bucketStart(at, minutes)).toISOString().slice(0, 19)}Z`;
}

/** The starts of the hour's buckets, the current first: `get_bucket_timestamps`. */
export function bucketStarts(now: number): number[] {
	const current = bucketStart(now);
	return Array.from({ length: NUM_BUCKETS }, (_, i) => current - i * BUCKET_MS);
}

/**
 * The project's baseline from the buckets before the current one: the mean,
 * over buckets with exceptions and issues, of exceptions per issue
 * (`compute_team_baseline`, its callers skipping the current bucket).
 */
export function teamBaseline(
	exceptions: ReadonlyArray<number | null>,
	issues: readonly number[],
): number {
	const rates: number[] = [];
	for (const [i, count] of exceptions.entries()) {
		const issueCount = issues[i] ?? 0;
		if (count === null || issueCount <= 0) continue;
		rates.push(count / issueCount);
	}
	return rates.length > 0 ? rates.reduce((sum, rate) => sum + rate, 0) / rates.length : 0;
}

/**
 * An issue's baseline: the mean of its buckets before the current one that
 * had exceptions, or the project's where it has none (`compute_issue_baseline`).
 */
export function issueBaseline(
	historical: ReadonlyArray<number | null>,
	projectBaseline: number,
): number {
	const counted = historical.filter((value): value is number => value !== null);
	if (counted.length < MIN_HISTORICAL_BUCKETS) return projectBaseline;
	return counted.reduce((sum, value) => sum + value, 0) / counted.length;
}

/** `is_spiking`: at least the threshold, and more than its baseline times the multiplier. */
export function isSpiking(
	current: number,
	baseline: number,
	config: SpikeDetectionConfig,
): boolean {
	if (current < config.threshold) return false;
	return current > baseline * config.multiplier;
}

/** One issue's buckets, the current first, null where it had none. */
export interface IssueBuckets {
	issueId: string;
	values: ReadonlyArray<number | null>;
}

/** The project's buckets, the current first: its exceptions, and how many issues had any. */
export interface ProjectBuckets {
	exceptions: ReadonlyArray<number | null>;
	issues: readonly number[];
}

/** An issue found spiking: `SpikingIssue`'s numbers. */
export interface Spike {
	issueId: string;
	computed_baseline: number;
	current_bucket_value: number;
}

/**
 * The issues spiking: `get_spiking_issues`, each issue's current bucket
 * against its baseline, its own or the project's.
 */
export function spikingIssues(
	issues: readonly IssueBuckets[],
	project: ProjectBuckets,
	config: SpikeDetectionConfig,
): Spike[] {
	const projectBaseline = teamBaseline(
		project.exceptions.length > 1 ? project.exceptions.slice(1) : project.exceptions,
		project.issues.length > 1 ? project.issues.slice(1) : project.issues,
	);
	const spiking: Spike[] = [];
	for (const bucket of issues) {
		const current = bucket.values[0] ?? 0;
		const baseline = issueBaseline(bucket.values.slice(1), projectBaseline);
		if (isSpiking(current, baseline, config)) {
			spiking.push({
				issueId: bucket.issueId,
				computed_baseline: baseline,
				current_bucket_value: current,
			});
		}
	}
	return spiking;
}

// ---------------------------------------------------------------------------
// The budget of issue-created notices.

/**
 * PostHog's `ERROR_TRACKING_NOTIFICATIONS_RATE_LIMIT_PER_HOUR` default: a
 * project's bucket of issue-created notices, and the tokens it earns back an
 * hour. Only issue-created is charged: a reopen needs someone to have
 * resolved the issue, and a spike has its own cooldown.
 */
export const CREATED_NOTICES_PER_HOUR = 1000;

/**
 * Plovent's own, as the threshold is: a project's bucket of threshold
 * notices, and the tokens it earns back an hour. A threshold is said once an
 * issue a window, so a storm of issues, each reaching it, said as many: as
 * many as issue-created notices now, in a bucket of its own, so that neither
 * kind spends the other's.
 */
export const THRESHOLD_NOTICES_PER_HOUR = 1000;

/**
 * Plovent's own: the new issues a project makes an hour, held by buckets as
 * the notices are. PostHog makes one for every fingerprint, however many
 * (`issue_resolution.rs` at `de5c050`). An exception past it is stored all
 * the same, and linked to its kind's issue or the rest's (overlimit.ts).
 *
 * It bounds the rate and nothing else: buckets alone, which make an issue
 * of each token as it is earned. So while new fingerprints keep coming
 * faster than this, a project makes this many new issues an hour for as
 * long as they do, and the rest's issue takes what is past them.
 *
 * One object holding a project holds the hour whole. Across shards
 * (`shards.ts`) each holds its share, the hour divided by them and rounded
 * down, one at least: a new issue is made in its fingerprint's shard, which
 * would otherwise have to ask the project's object before each, a call more
 * on the way of an exception no one has seen. So 31 an hour a shard of 32,
 * 992 a project, and a shard whose fingerprints came a little faster than
 * the others' is past its share before the project is. A setting under 32
 * is one a shard all the same, 32 an hour.
 */
export const NEW_ISSUES_PER_HOUR = 1000;

/**
 * The part of the hour's new issues that is kinds' (overlimit.ts), an
 * eighth, a bucket of their own; the rest of it, seven eighths, is the
 * bucket fingerprints' own issues are made from. Neither spends the
 * other's: a storm of fingerprints leaves the kinds theirs, to group it by,
 * and kinds made of every refused fingerprint leave the next fingerprint its
 * issue. An eighth, so that a shard of a thousand an hour over 32 earns 27
 * an hour for fingerprints' own issues, 868 a project: new errors that come
 * steadily at 700 an hour are refused none, which at a quarter three in a
 * thousand were.
 */
export const KIND_ISSUES_SHARE = 0.125;

/** A token bucket's state: tokens left, and when it was last charged, epoch ms. */
export interface Budget {
	tokens: number;
	at: number;
}

/**
 * One token spent where there is one (`CHARGE_SCRIPT`): the bucket refilled
 * at `perHour` an hour up to an hour's worth, one at least, so that a bucket
 * that earns less than one an hour still pays once it has; never from a time
 * before the last charge. Whether it paid, and the bucket after.
 */
export function charge(
	budget: Budget | null,
	perHour: number,
	now: number,
): { admitted: boolean; budget: Budget } {
	const most = Math.max(1, perHour);
	let tokens: number;
	let at: number;
	if (!budget) {
		tokens = most;
		at = now;
	} else {
		const elapsed = Math.max(0, now - budget.at) / 1000;
		tokens = Math.min(most, budget.tokens + elapsed * (perHour / 3600));
		at = Math.max(now, budget.at);
	}
	const admitted = tokens >= 1;
	return { admitted, budget: { tokens: admitted ? tokens - 1 : tokens, at } };
}

// ---------------------------------------------------------------------------
// Thresholds, Plovent's own.

/**
 * When an issue says it reached its threshold: once a window, when its
 * occurrences in the window reach `occurrences` and they came from at least
 * `visitors` distinct visitors. A window starts at an issue's first
 * occurrence after the last one ended, and lasts `window_minutes`.
 */
export interface ThresholdConfig {
	enabled: boolean;
	/** The occurrences a window must reach. */
	occurrences: number;
	/** The distinct visitors they must come from: distinct ids, else sessions. */
	visitors: number;
	window_minutes: number;
}

/**
 * Five occurrences from three visitors within an hour: enough that one
 * visitor's broken browser, or one flaky request, says nothing.
 */
export const DEFAULT_THRESHOLD_CONFIG: ThresholdConfig = {
	enabled: true,
	occurrences: 5,
	visitors: 3,
	window_minutes: 60,
};

/** The most visitors a threshold may ask for: what a window keeps of them is bounded by it. */
export const MAX_THRESHOLD_VISITORS = 100;
/** The longest window: a week. */
export const MAX_THRESHOLD_WINDOW_MINUTES = 7 * 24 * 60;
/** The most occurrences a threshold may ask for. */
export const MAX_THRESHOLD_OCCURRENCES = 1_000_000;

/** One issue's current window: what a threshold is judged by, a row per issue seen within one. */
export interface ThresholdState {
	issue_id: string;
	/** When the window began, epoch ms. */
	window_start: number;
	/** Its occurrences so far. */
	count: number;
	/** The distinct visitors seen in it, at most as many as the threshold asks for. */
	visitors: string[];
	/** Whether it has said so: once a window. */
	fired: boolean;
}

/** Whom an occurrence came from, for a threshold: its distinct id, else its session; none where it named neither. */
export function visitorOf(occurrence: Occurrence | undefined): string | undefined {
	return occurrence?.distinct_id ?? occurrence?.session_id;
}

// ---------------------------------------------------------------------------
// What the issues object keeps for them.

/** A spike seen, kept as PostHog keeps `ErrorTrackingSpikeEvent`. */
export interface SpikeEvent {
	id: string;
	issue_id: string;
	detected_at: number;
	computed_baseline: number;
	current_bucket_value: number;
}

/** How long spike events are kept: Plovent's, as PostHog states none. */
export const SPIKE_EVENT_DAYS = 90;

/**
 * An issue's latest occurrence as the issues object saw it arrive: for
 * counts the batched tables do not have yet, and the identifiers that find
 * its request in Cloudflare's logs and traces.
 */
export interface IssueActivity {
	issue_id: string;
	/** When its last exception was processed, epoch ms. */
	last_seen: number;
	/** That exception's own time, epoch ms. */
	last_occurred_at: number;
	session_id: string | null;
	distinct_id: string | null;
	/**
	 * The visitor's anonymous id, where the browser library named it
	 * (`$anonymous_id`): what `@plovent/worker` puts on Cloudflare's spans as
	 * `user.id`, never the distinct id. Absent from rows before it was kept.
	 */
	anonymous_id?: string | null;
	ray_id: string | null;
	trace_id: string | null;
}

/** What an exception says of where it came from, for its issue's activity. */
export interface Occurrence {
	session_id?: string;
	distinct_id?: string;
	/** The visitor's anonymous id (`$anonymous_id`), which Cloudflare's spans know them by. */
	anonymous_id?: string;
	ray_id?: string;
	trace_id?: string;
}

/** What forgetting a person's ids changed: issues whose latest occurrence was theirs, and threshold windows and incidents that counted them. */
export interface ForgottenVisitors {
	activity: number;
	thresholds: number;
	incidents: number;
}

/**
 * An issue's run of exceptions, from the first after a quiet half hour
 * (the urgent errors path's step 9): bounded, a shard keeping its newest
 * `MAX_INCIDENTS` by when last seen, and each what a person or an agent
 * looking into it starts from. Open while its exceptions come, quiet five
 * minutes on, closed half an hour on; the next exception then opens another.
 */
export interface Incident {
	id: string;
	issue_id: string;
	opened_at: number;
	last_seen: number;
	/** Its exceptions. */
	count: number;
	/** Whom they hit, as thresholds count visitors: at most `INCIDENT_VISITORS`. */
	visitors: string[];
	/** The releases they came from, the first `INCIDENT_RELEASES`. */
	releases: string[];
	/** Ray IDs of the requests they came from, the first `INCIDENT_RAYS`, for Cloudflare's logs. */
	ray_ids: string[];
	/** Some of their events' ids, the first `INCIDENT_SAMPLES`. */
	event_ids: string[];
}

/** How long after its last exception an incident is quiet, and closed. */
export const INCIDENT_QUIET_MS = 5 * 60_000;
export const INCIDENT_CLOSED_MS = 30 * 60_000;
/** The most a shard keeps, its newest by when last seen. */
export const MAX_INCIDENTS = 200;
export const INCIDENT_VISITORS = 100;
export const INCIDENT_RELEASES = 10;
export const INCIDENT_RAYS = 10;
export const INCIDENT_SAMPLES = 20;

export type IncidentState = "open" | "quiet" | "closed";

export function incidentState(incident: Pick<Incident, "last_seen">, now: number): IncidentState {
	const since = now - incident.last_seen;
	return since < INCIDENT_QUIET_MS ? "open" : since < INCIDENT_CLOSED_MS ? "quiet" : "closed";
}

/** Values added to a list in order, each once, up to `max`. */
const upTo = (list: readonly string[], values: Iterable<string | undefined>, max: number) => {
	const out = [...list];
	for (const value of values) {
		if (out.length >= max) break;
		if (value !== undefined && value !== "" && !out.includes(value)) out.push(value);
	}
	return out;
};

/** The tables the lifecycle reads and writes, beside the issues'. */
export interface LifecycleTables {
	/** Each issue's buckets from `from` on: its exceptions in each. */
	issueBuckets(issueIds: readonly string[], from: number): Map<string, Map<number, number>>;
	/** Adds to an issue's bucket; true where the bucket was new for it. */
	addToIssueBucket(issueId: string, bucket: number, count: number): boolean;
	projectBuckets(from: number): Map<number, { exceptions: number; issues: number }>;
	addToProjectBucket(bucket: number, exceptions: number, newIssues: number): void;
	/** Buckets before `before` dropped. */
	pruneBuckets(before: number): void;
	cooldownUntil(issueId: string): number | null;
	setCooldown(issueId: string, until: number): void;
	putSpikeEvent(event: SpikeEvent): void;
	spikeEvents(): SpikeEvent[];
	pruneSpikeEvents(before: number): void;
	activity(issueIds: readonly string[]): Map<string, IssueActivity>;
	putActivity(row: IssueActivity): void;
	/** The sessions of the issues' latest occurrences that were these distinct or anonymous ids'. */
	activitySessions(ids: readonly string[]): string[];
	/**
	 * Forgets these ids and sessions (an erasure): each issue's latest
	 * occurrence that was theirs keeps its counts and times, and loses whom
	 * and which request it was (its session, distinct and anonymous ids, Ray
	 * ID and trace id); and threshold windows stop counting them as visitors.
	 */
	forgetVisitors(ids: readonly string[], sessions: readonly string[]): ForgottenVisitors;
	/** Each issue's current threshold window, where it has one. */
	thresholds(issueIds: readonly string[]): Map<string, ThresholdState>;
	putThreshold(row: ThresholdState): void;
	/** Windows that began before `before` dropped. */
	pruneThresholds(before: number): void;
	setting<T>(key: string): T | null;
	putSetting(key: string, value: unknown): void;
	/** Each issue's newest incident, where it has one. */
	latestIncidents(issueIds: readonly string[]): Map<string, Incident>;
	putIncident(row: Incident): void;
	/** All but the newest `keep` incidents by when last seen dropped. */
	trimIncidents(keep: number): void;
	/** The newest incidents by when last seen, an issue's alone where named. */
	incidents(limit: number, issueId?: string): Incident[];
	/** Adds to an issue's count of the exceptions linked in an hour (its start, epoch ms). */
	addToIssueHour(issueId: string, hour: number, count: number): void;
	/** Each issue's exceptions linked in that hour. */
	issueHour(hour: number): Map<string, number>;
	/** Each issue's exceptions in the hours from `from` on, summed. */
	issueHoursFrom(issueIds: readonly string[], from: number): Map<string, number>;
	/** Hours before `before` dropped. */
	pruneIssueHours(before: number): void;
	/** An hour's drift kept, replacing what was kept of that hour. */
	putDrift(hour: number, rows: readonly Drift[]): void;
	/** The drift kept, the newest hour first. */
	drift(limit: number): Drift[];
	pruneDrift(before: number): void;
}

/**
 * Where an hour's exceptions linked by an issue's shards and those the
 * events table holds differ, once the hour has settled (the urgent errors
 * path's step 11): more linked than stored, events lost after linking, or
 * too big; more stored than linked, a link that failed and stored them as
 * sent.
 */
export interface Drift {
	/** The hour's start, epoch ms. */
	hour: number;
	issue_id: string;
	linked: number;
	stored: number;
}

/** How long drift is kept. */
export const DRIFT_KEPT_MS = 7 * 24 * 3_600_000;

/** How long a shard keeps its hourly counts, for reconciliation to hold the table to. */
export const ISSUE_HOURS_KEPT_MS = 48 * 3_600_000;

/** An hour's start, epoch ms. */
export const hourStart = (at: number) => at - (((at % 3_600_000) + 3_600_000) % 3_600_000);

const SPIKE_CONFIG = "spike_detection_config";
const THRESHOLD_CONFIG = "threshold_config";
const CREATED_BUDGET = "issue_created_budget";
const THRESHOLD_BUDGET = "issue_threshold_budget";
const NEW_ISSUES_BUDGET = "new_issues_budget";
const NEW_KINDS_BUDGET = "new_kinds_budget";

/**
 * Notices charged to one of the project's budgets together, in order, a
 * token each (`charge`): how many of the first `count` it admits, and, where
 * it refused one, when it earns the next token, epoch ms. Every one is
 * admitted where `perHour` is 0 or less.
 */
function admit(
	tables: LifecycleTables,
	key: string,
	count: number,
	perHour: number,
	now: number,
): { admitted: number; next_at: number | null } {
	if (perHour <= 0 || count <= 0) return { admitted: Math.max(0, count), next_at: null };
	let budget = tables.setting<Budget>(key);
	let admitted = 0;
	while (admitted < count) {
		const paid = charge(budget, perHour, now);
		budget = paid.budget;
		if (!paid.admitted) break;
		admitted++;
	}
	if (budget) tables.putSetting(key, budget);
	const next_at =
		admitted < count && budget
			? budget.at + Math.ceil(((1 - budget.tokens) * 3_600_000) / perHour)
			: null;
	return { admitted, next_at };
}

/** Issue-created notices charged to the project's budget of them (`admit`). */
export const admitCreated = (
	tables: LifecycleTables,
	count: number,
	perHour: number,
	now: number,
) => admit(tables, CREATED_BUDGET, count, perHour, now);

/** Threshold notices charged to the project's budget of them, a bucket of its own (`admit`). */
export const admitThresholds = (
	tables: LifecycleTables,
	count: number,
	perHour: number,
	now: number,
) => admit(tables, THRESHOLD_BUDGET, count, perHour, now);

/**
 * The hour's new issues, as these tables hold them: one object's whole hour,
 * or a shard's share of it (`NEW_ISSUES_PER_HOUR`), in two buckets, kinds'
 * (`KIND_ISSUES_SHARE`) and that of fingerprints' own issues. Asked a
 * fingerprint a time, and kept once the batch is through. Every one is
 * admitted where `perHour` is 0 or less.
 */
export function issueBudget(
	tables: LifecycleTables,
	perHour: number,
	now: number,
): {
	/** Whether an issue may be made for a fingerprint: a kind's of the kinds' bucket, any other of its own. */
	admit(kind: boolean): boolean;
	keep(): void;
} {
	// Each read where it is first asked for: a batch of fingerprints all known reads neither.
	const asked = new Map<string, Budget>();
	return {
		admit(kind) {
			if (perHour <= 0) return true;
			const key = kind ? NEW_KINDS_BUDGET : NEW_ISSUES_BUDGET;
			const share = perHour * (kind ? KIND_ISSUES_SHARE : 1 - KIND_ISSUES_SHARE);
			const paid = charge(asked.get(key) ?? tables.setting<Budget>(key), share, now);
			asked.set(key, paid.budget);
			return paid.admitted;
		},
		keep() {
			for (const [key, budget] of asked) tables.putSetting(key, budget);
		},
	};
}

export function spikeConfigOf(tables: LifecycleTables): SpikeDetectionConfig {
	return {
		...DEFAULT_SPIKE_DETECTION_CONFIG,
		...tables.setting<SpikeDetectionConfig>(SPIKE_CONFIG),
	};
}

/** The config changed, as `update_spike_detection_config` takes it: a part of it. */
export function updateSpikeConfig(
	tables: LifecycleTables,
	change: Partial<SpikeDetectionConfig>,
): SpikeDetectionConfig {
	const next = { ...spikeConfigOf(tables), ...change };
	tables.putSetting(SPIKE_CONFIG, next);
	return next;
}

export function thresholdConfigOf(tables: LifecycleTables): ThresholdConfig {
	return {
		...DEFAULT_THRESHOLD_CONFIG,
		...tables.setting<ThresholdConfig>(THRESHOLD_CONFIG),
	};
}

/** The threshold changed: a part of it, the rest kept. */
export function updateThresholdConfig(
	tables: LifecycleTables,
	change: Partial<ThresholdConfig>,
): ThresholdConfig {
	const next = { ...thresholdConfigOf(tables), ...change };
	tables.putSetting(THRESHOLD_CONFIG, next);
	return next;
}

/** What a batch's link knew of each item: the issue it went to, and whether it made or reopened it. */
export interface Linked {
	issue: StoredIssue;
	fingerprint: string;
	created: boolean;
	reopened: boolean;
	suppressed: boolean;
	/**
	 * Its issue is suppressed and it is stored all the same, being past the
	 * limit of new issues (overlimit.ts): counted as any, and nothing said.
	 */
	silent?: boolean;
	occurrence?: Occurrence;
	/** The exception's own time, epoch ms. */
	occurredAt: number;
	/** Its event's id, and its release, where said: for its incident's samples. */
	eventId?: string;
	release?: string;
}

/** The project's buckets by their start: its exceptions in each, and how many issues had any. */
export type ProjectRows = Map<number, { exceptions: number; issues: number }>;

export interface LifecycleOptions {
	/** Issue-created notices a project may send an hour; none counted at 0 or less. */
	createdPerHour?: number;
	/** Threshold notices a project may send an hour; none counted at 0 or less. */
	thresholdPerHour?: number;
	/** A new notice's id. */
	uuid: (now: number) => string;
	/**
	 * The project's buckets, where the tables hold only part of it (a shard,
	 * `shards.ts`): null where they are not to hand. Unset, the tables' own
	 * are the project's, as one object holding the project has them.
	 */
	project?: ProjectRows | null;
	/**
	 * Told of each issue whose spike waits on the project's buckets, with
	 * its first item's place, where `project` is null: an issue that may
	 * spike with no hour of its own, judged by the project's baseline.
	 */
	deferred?: (issueId: string, index: number) => void;
}

/** Where an item's exception came from, for its notices: only where it said. */
const withOccurrence = (item: Pick<Linked, "occurrence">) =>
	item.occurrence && Object.keys(item.occurrence).length > 0
		? { occurrence: { ...item.occurrence } }
		: {};

/**
 * A batch's linked items counted and judged: each item's notices, by its
 * place in the batch. An issue made or reopened is said of the item that did
 * it (made, as the budget allows); a spike, of the issue's first item in the
 * batch, as cymbal keeps one sample an issue; a threshold, of the item that
 * reached it.
 */
export function lifecycleOf(
	tables: LifecycleTables,
	linked: readonly Linked[],
	now: number,
	options: LifecycleOptions,
): LifecycleNotice[][] {
	const notices: LifecycleNotice[][] = linked.map(() => []);
	const perHour = options.createdPerHour ?? CREATED_NOTICES_PER_HOUR;
	let budget = tables.setting<Budget>(CREATED_BUDGET);
	let charged = false;
	for (const [index, item] of linked.entries()) {
		if (item.suppressed) continue;
		if (item.created) {
			let admitted = true;
			// The rest's issue (overlimit.ts) says what it is whatever the budget: never charged.
			if (perHour > 0 && !isRest(item.fingerprint)) {
				const paid = charge(budget, perHour, now);
				budget = paid.budget;
				charged = true;
				admitted = paid.admitted;
			}
			if (admitted) {
				notices[index]?.push({
					event: ISSUE_CREATED,
					id: options.uuid(now),
					issue: item.issue,
					fingerprint: item.fingerprint,
					...withOccurrence(item),
					at: now,
				});
			}
		}
		if (item.reopened) {
			notices[index]?.push({
				event: ISSUE_REOPENED,
				id: options.uuid(now),
				issue: item.issue,
				fingerprint: item.fingerprint,
				...withOccurrence(item),
				at: now,
			});
		}
	}
	if (charged && budget) tables.putSetting(CREATED_BUDGET, budget);

	// Each issue's exceptions counted into the current bucket, and its first item kept.
	const counts = new Map<string, number>();
	const firsts = new Map<string, number>();
	const latest = new Map<string, Linked>();
	for (const [index, item] of linked.entries()) {
		if (item.suppressed) continue;
		counts.set(item.issue.id, (counts.get(item.issue.id) ?? 0) + 1);
		if (!firsts.has(item.issue.id)) firsts.set(item.issue.id, index);
		latest.set(item.issue.id, item);
	}
	if (counts.size === 0) return notices;
	const current = bucketStart(now);
	const starts = bucketStarts(now);
	const oldest = starts[starts.length - 1] as number;
	const threshold = thresholdConfigOf(tables);
	// A new bucket: the hour before the oldest one kept goes, and the windows that ended.
	if (tables.projectBuckets(current).size === 0) {
		tables.pruneBuckets(oldest);
		tables.pruneThresholds(now - threshold.window_minutes * 60_000);
		tables.pruneIssueHours(hourStart(now) - ISSUE_HOURS_KEPT_MS);
	}
	let newIssues = 0;
	let exceptions = 0;
	const hour = hourStart(now);
	for (const [issueId, count] of counts) {
		if (tables.addToIssueBucket(issueId, current, count)) newIssues++;
		tables.addToIssueHour(issueId, hour, count);
		exceptions += count;
	}
	tables.addToProjectBucket(current, exceptions, newIssues);

	// What the issues object saw of each issue last.
	const known = tables.activity([...latest.keys()]);
	for (const [issueId, item] of latest) {
		const before = known.get(issueId);
		const occurrence = item.occurrence ?? {};
		tables.putActivity({
			issue_id: issueId,
			last_seen: now,
			last_occurred_at: Math.max(item.occurredAt, before?.last_occurred_at ?? 0),
			session_id: occurrence.session_id ?? null,
			distinct_id: occurrence.distinct_id ?? null,
			anonymous_id: occurrence.anonymous_id ?? null,
			ray_id: occurrence.ray_id ?? null,
			trace_id: occurrence.trace_id ?? null,
		});
	}

	// Each issue's incident: its exceptions counted into the open one, or a new one after a quiet half hour.
	const incidents = tables.latestIncidents([...counts.keys()]);
	for (const [issueId, count] of counts) {
		const items = linked.filter((item) => !item.suppressed && item.issue.id === issueId);
		const before = incidents.get(issueId);
		const open = before && incidentState(before, now) !== "closed" ? before : undefined;
		const base: Incident = open ?? {
			id: options.uuid(now),
			issue_id: issueId,
			opened_at: now,
			last_seen: now,
			count: 0,
			visitors: [],
			releases: [],
			ray_ids: [],
			event_ids: [],
		};
		tables.putIncident({
			...base,
			last_seen: now,
			count: base.count + count,
			visitors: upTo(
				base.visitors,
				items.map((item) => visitorOf(item.occurrence)),
				INCIDENT_VISITORS,
			),
			releases: upTo(
				base.releases,
				items.map((item) => item.release),
				INCIDENT_RELEASES,
			),
			ray_ids: upTo(
				base.ray_ids,
				items.map((item) => item.occurrence?.ray_id),
				INCIDENT_RAYS,
			),
			event_ids: upTo(
				base.event_ids,
				items.map((item) => item.eventId),
				INCIDENT_SAMPLES,
			),
		});
	}
	tables.trimIncidents(MAX_INCIDENTS);

	// The spikes: each counted issue's hour against its baseline, then its cooldown, said of its first item.
	// None of an issue that says nothing (`Linked.silent`).
	const firstItems = [...counts.keys()]
		.map((issueId) => linked[firsts.get(issueId) as number] as Linked)
		.filter((item) => !item.silent);
	let project = options.project === undefined ? tables.projectBuckets(oldest) : options.project;
	let judging = firstItems;
	if (project === null) {
		// Without the project's buckets, an issue that may spike on its baseline waits for them.
		const waiting = new Set(waitingOnProject(tables, firstItems, spikeConfigOf(tables), now));
		for (const issueId of waiting) options.deferred?.(issueId, firsts.get(issueId) as number);
		judging = firstItems.filter((item) => !waiting.has(item.issue.id));
		// None judged now reads them: each has an hour of its own, or is under the threshold.
		project = new Map();
	}
	for (const [k, notice] of spikesOf(tables, judging, project, now, options.uuid).entries()) {
		const item = judging[k] as Linked;
		if (notice) notices[firsts.get(item.issue.id) as number]?.push(notice);
	}

	if (threshold.enabled) {
		thresholdsOf(
			tables,
			linked,
			notices,
			threshold,
			now,
			options.uuid,
			options.thresholdPerHour ?? THRESHOLD_NOTICES_PER_HOUR,
		);
	}
	return notices;
}

/** What an issue's spike is judged of: the issue, and the item said of. */
export type SpikeCandidate = Pick<Linked, "issue" | "fingerprint" | "occurrence">;

/** The candidates that may spike with no hour of their own: those judged by the project's baseline. */
function waitingOnProject(
	tables: LifecycleTables,
	candidates: readonly SpikeCandidate[],
	config: SpikeDetectionConfig,
	now: number,
): string[] {
	const starts = bucketStarts(now);
	const rows = tables.issueBuckets(
		candidates.map((one) => one.issue.id),
		starts[starts.length - 1] as number,
	);
	return candidates.flatMap(({ issue }) => {
		const values = starts.map((start) => rows.get(issue.id)?.get(start));
		const quiet = values.slice(1).every((value) => value === undefined);
		return quiet && (values[0] ?? 0) >= config.threshold ? [issue.id] : [];
	});
}

/**
 * Each candidate's spike, or null: its hour against its baseline, its own
 * or the project's from `project`, then its cooldown; a spike seen kept.
 */
function spikesOf(
	tables: LifecycleTables,
	candidates: readonly SpikeCandidate[],
	project: ProjectRows,
	now: number,
	uuid: (now: number) => string,
): Array<LifecycleNotice | null> {
	if (candidates.length === 0) return [];
	const starts = bucketStarts(now);
	const config = spikeConfigOf(tables);
	const issueRows = tables.issueBuckets(
		candidates.map((one) => one.issue.id),
		starts[starts.length - 1] as number,
	);
	const spikes = new Map(
		spikingIssues(
			candidates.map(({ issue }) => ({
				issueId: issue.id,
				values: starts.map((start) => issueRows.get(issue.id)?.get(start) ?? null),
			})),
			{
				exceptions: starts.map((start) => project.get(start)?.exceptions ?? null),
				issues: starts.map((start) => project.get(start)?.issues ?? 0),
			},
			config,
		).map((spike) => [spike.issueId, spike]),
	);
	const snooze = config.snooze_duration_minutes * 60_000;
	let saved = false;
	const out = candidates.map((item): LifecycleNotice | null => {
		const spike = spikes.get(item.issue.id);
		if (!spike) return null;
		const until = tables.cooldownUntil(spike.issueId);
		if (until !== null && until > now) return null;
		tables.setCooldown(spike.issueId, now + snooze);
		const id = uuid(now);
		tables.putSpikeEvent({
			id,
			issue_id: spike.issueId,
			detected_at: now,
			computed_baseline: spike.computed_baseline,
			current_bucket_value: spike.current_bucket_value,
		});
		saved = true;
		return {
			event: ISSUE_SPIKING,
			id,
			issue: item.issue,
			fingerprint: item.fingerprint,
			computed_baseline: spike.computed_baseline,
			current_bucket_value: spike.current_bucket_value,
			detected_at: now,
			...withOccurrence(item),
			at: now,
		};
	});
	if (saved) tables.pruneSpikeEvents(now - SPIKE_EVENT_DAYS * 86_400_000);
	return out;
}

/**
 * The spikes `lifecycleOf` left waiting on the project's buckets, judged
 * once they are to hand: each candidate's notice, or null. Its counts are
 * as they are now, which a call between may have added to.
 */
export function judgeSpikes(
	tables: LifecycleTables,
	candidates: readonly SpikeCandidate[],
	project: ProjectRows,
	now: number,
	uuid: (now: number) => string,
): Array<LifecycleNotice | null> {
	return spikesOf(tables, candidates, project, now, uuid);
}

/**
 * Each counted issue's window, item by item in the batch's order: a window
 * past its length starts again at this batch, its occurrences counted and
 * its visitors kept up to as many as the threshold asks for, and the item
 * that takes a window to both said of, once a window. Occurrences are
 * counted when they arrive, as spikes' buckets are. One that named no
 * visitor counts as an occurrence and adds no visitor. Said as the budget
 * allows (`perHour`, none counted at 0 or less): a window the budget refuses
 * is not said, nor tried again, as an issue-created notice it refuses is not.
 */
function thresholdsOf(
	tables: LifecycleTables,
	linked: readonly Linked[],
	notices: LifecycleNotice[][],
	threshold: ThresholdConfig,
	now: number,
	uuid: (now: number) => string,
	perHour: number,
): void {
	// Read where the first threshold is reached: a batch that reaches none reads nothing.
	let budget: Budget | null = null;
	let charged = false;
	const span = threshold.window_minutes * 60_000;
	const judged = (item: Linked) => !item.suppressed && !item.silent;
	const ids = [...new Set(linked.filter(judged).map((item) => item.issue.id))];
	const kept = tables.thresholds(ids);
	const touched = new Map<string, ThresholdState>();
	for (const [index, item] of linked.entries()) {
		if (!judged(item)) continue;
		const id = item.issue.id;
		let state = touched.get(id) ?? kept.get(id);
		if (!state || now - state.window_start >= span) {
			state = { issue_id: id, window_start: now, count: 0, visitors: [], fired: false };
		} else {
			state = { ...state, visitors: [...state.visitors] };
		}
		state.count += 1;
		const visitor = visitorOf(item.occurrence);
		if (
			visitor !== undefined &&
			state.visitors.length < threshold.visitors &&
			!state.visitors.includes(visitor)
		) {
			state.visitors.push(visitor);
		}
		if (
			!state.fired &&
			state.count >= threshold.occurrences &&
			state.visitors.length >= threshold.visitors
		) {
			state.fired = true;
			let admitted = true;
			// The rest's issue (overlimit.ts) is never charged: its notices are how a project hears.
			if (perHour > 0 && !isRest(item.fingerprint)) {
				if (!charged) budget = tables.setting<Budget>(THRESHOLD_BUDGET);
				const paid = charge(budget, perHour, now);
				budget = paid.budget;
				charged = true;
				admitted = paid.admitted;
			}
			if (admitted) {
				notices[index]?.push({
					event: ISSUE_THRESHOLD,
					id: uuid(now),
					issue: item.issue,
					fingerprint: item.fingerprint,
					occurrences: state.count,
					visitors: state.visitors.length,
					window_minutes: threshold.window_minutes,
					...withOccurrence(item),
					at: now,
				});
			}
		}
		touched.set(id, state);
	}
	for (const state of touched.values()) tables.putThreshold(state);
	if (charged && budget) tables.putSetting(THRESHOLD_BUDGET, budget);
}

/** An issue's counts as the issues object has them, before the batched tables do. */
export interface LiveCounts {
	/** Exceptions in the current five-minute bucket. */
	last_5_minutes: number;
	/** Exceptions in the hour's twelve buckets. */
	last_hour: number;
	/** When its last exception was processed. */
	last_seen: number | null;
	/**
	 * Exceptions after `since`, a table's last commit, where asked: in the
	 * five-minute buckets from the one it is in, give or take that bucket's
	 * earlier minutes, where the hour's buckets reach back to it; else in the
	 * hours from the one it is in, give or take that hour's earlier minutes,
	 * where the two days of hours do (a table idle for hours commits nothing,
	 * so its last commit can be long past). None past both.
	 */
	since?: number;
}

export function liveCounts(
	tables: LifecycleTables,
	issueIds: readonly string[],
	now: number,
	since?: number,
): Map<string, LiveCounts> {
	const starts = bucketStarts(now);
	const from = since === undefined ? undefined : bucketStart(since);
	const reaches = from !== undefined && from >= (starts[starts.length - 1] as number);
	const rows = tables.issueBuckets(issueIds, starts[starts.length - 1] as number);
	const activity = tables.activity(issueIds);
	// Past the hour's buckets: the hours, kept two days.
	const fromHour = since === undefined || reaches ? undefined : hourStart(since);
	const byHours =
		fromHour !== undefined && fromHour >= hourStart(now) - ISSUE_HOURS_KEPT_MS
			? tables.issueHoursFrom(issueIds, fromHour)
			: undefined;
	const out = new Map<string, LiveCounts>();
	for (const issueId of issueIds) {
		const buckets = rows.get(issueId);
		let hour = 0;
		for (const start of starts) hour += buckets?.get(start) ?? 0;
		let after = 0;
		if (reaches)
			for (const start of starts) if (start >= (from as number)) after += buckets?.get(start) ?? 0;
		out.set(issueId, {
			last_5_minutes: buckets?.get(starts[0] as number) ?? 0,
			last_hour: hour,
			last_seen: activity.get(issueId)?.last_seen ?? null,
			...(reaches ? { since: after } : byHours ? { since: byHours.get(issueId) ?? 0 } : {}),
		});
	}
	return out;
}

// ---------------------------------------------------------------------------
// The internal events.

/** An internal event, as `@plovent/destinations` takes one. */
export interface LifecycleInternalEvent {
	event: LifecycleEvent;
	uuid: string;
	distinct_id: string;
	timestamp: string;
	properties: Record<string, unknown>;
}

/** `_STATUS_LABELS`: how a reopened issue's status reads. */
const STATUS_LABELS: Readonly<Record<string, string>> = {
	archived: "Archived",
	active: "Active",
	resolved: "Resolved",
	pending_release: "Pending Release",
	suppressed: "Suppressed",
};

/**
 * The most an internal event may hold before the exception's properties are
 * left off it, as PostHog leaves them off a message Kafka refuses: under a
 * Queue message's 128 KB.
 */
export const MAX_LIFECYCLE_EVENT_BYTES = 100_000;

const iso = (at: number) => new Date(at).toISOString();

/** How many of an exception's frames an event names for an agent, the top first. */
export const TOP_FRAMES = 5;
/** How long a frame's or an occurrence's text may run in an event, past which it is cut. */
const FIELD_CHARS = 500;

/**
 * A frame's or a release's text as an agent's report says it: one line,
 * without what no one can see (`visibleText`), and cut. A frame its map did
 * not resolve names whatever the event sent.
 */
const clipped = (value: unknown): string | undefined => {
	if (typeof value !== "string") return undefined;
	const line = visible(value).replace(/[\r\n]+/g, " ");
	return line.length > FIELD_CHARS ? line.slice(0, FIELD_CHARS) : line;
};

/** A frame as an event names it for an agent: where it is in the source, and what it is called. */
export interface TopFrame {
	source: string | null;
	/** 1-based, as an editor counts; null where unknown. */
	line: number | null;
	column: number | null;
	function: string | null;
	/** Whether its map found it: false where it is still minified. */
	resolved: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The first exception's resolved frames, the top first: frames are kept
 * oldest first, as cymbal and the SDKs keep them, so the last is where it
 * was thrown.
 */
function framesTopFirst(properties: Record<string, unknown>): Record<string, unknown>[] {
	const list = properties.$exception_list;
	const first = Array.isArray(list) ? list[0] : undefined;
	const stack = isRecord(first) ? first.stacktrace : undefined;
	if (!isRecord(stack) || stack.type !== "resolved" || !Array.isArray(stack.frames)) return [];
	return stack.frames.filter(isRecord).reverse();
}

/** The exception's top in-app frame: where it was thrown in code the SDK took for the app's. */
export function topInAppFrame(
	properties: Record<string, unknown>,
): Record<string, unknown> | undefined {
	return framesTopFirst(properties).find((frame) => frame.in_app === true);
}

/**
 * The chunk id of a JavaScript frame its source map resolved (`resolveJs`,
 * `resolveNode`): a raw frame that named one, found in its map without a
 * failure. None for a frame that passed through, failed, or named none.
 */
export function mapResolvedChunkId(frame: Record<string, unknown>): string | undefined {
	if (frame.lang !== "javascript" || frame.resolved !== true) return undefined;
	if (frame.resolve_failure !== undefined || typeof frame.line !== "number") return undefined;
	const junk = frame.junk_drawer;
	const raw = isRecord(junk) ? junk.raw_frame : undefined;
	const chunkId = isRecord(raw) ? raw.chunk_id : undefined;
	return typeof chunkId === "string" && chunkId !== "" ? chunkId : undefined;
}

/** Whether a frame's line came from a source map: 0-based then, as symbolic and cymbal give it. */
const lineFromMap = (frame: Record<string, unknown>) =>
	frame.lang === "javascript" &&
	frame.resolved === true &&
	frame.resolve_failure === undefined &&
	isRecord(frame.junk_drawer) &&
	isRecord(frame.junk_drawer.raw_frame);

/** The top in-app frames, at most `TOP_FRAMES`, as an agent reads them: lines 1-based, as an editor counts. */
export function topFrames(properties: Record<string, unknown>): TopFrame[] {
	return framesTopFirst(properties)
		.filter((frame) => frame.in_app === true)
		.slice(0, TOP_FRAMES)
		.map((frame) => ({
			source: clipped(frame.source) ?? null,
			line: typeof frame.line === "number" ? frame.line + (lineFromMap(frame) ? 1 : 0) : null,
			column: typeof frame.column === "number" ? frame.column : null,
			function: clipped(frame.resolved_name) ?? clipped(frame.mangled_name) ?? null,
			resolved: frame.resolved === true && frame.resolve_failure === undefined,
		}));
}

/**
 * Whether an exception is the site's own code: its top in-app frame found
 * in its source map, the map one uploaded to the project under the chunk id
 * the frame named (`uploaded`). Only a project's own build uploads to it, so
 * this is its own release's code.
 *
 * Not first party: an exception with no in-app frame, such as a cross-origin
 * "Script error." with no stack or one thrown in a browser extension (the
 * SDKs mark those frames not in-app); a third-party script, whose frames
 * name no chunk id the project uploaded; and a frame resolved only through a
 * map fetched from its script's public URL. Any script on a page may publish
 * its maps, a third-party widget among them, so a fetched map says who wrote
 * the script, not that the site did. A chunk id alone is not enough either:
 * a third-party bundle built with posthog-cli registers its chunks in the
 * same page-wide registry, under ids uploaded to its own project.
 *
 * Asked only of a stack resolved here, whose frames are the resolver's own
 * work (`processExceptions`): a stack sent already resolved is never first
 * party, as its frames would say of themselves whatever their sender wrote.
 */
export async function firstPartyOf(
	properties: Record<string, unknown>,
	uploaded: ((chunkId: string) => Promise<boolean>) | undefined,
): Promise<boolean> {
	const top = topInAppFrame(properties);
	if (!top || !uploaded) return false;
	const chunkId = mapResolvedChunkId(top);
	if (chunkId === undefined) return false;
	return uploaded(chunkId);
}

/** The release an exception was resolved to, as an agent reads it: none where it had none. */
function releaseOf(properties: Record<string, unknown>): Record<string, unknown> | null {
	const release = properties.$exception_release;
	if (!isRecord(release)) return null;
	const out: Record<string, unknown> = {};
	for (const key of ["id", "version", "project", "hash_id"]) {
		const value = clipped(release[key]);
		if (value !== undefined) out[key] = value;
	}
	return Object.keys(out).length > 0 ? out : null;
}

/**
 * A notice as the internal event destinations hear
 * (`produce_issue_lifecycle_internal_event`): the issue's name, description,
 * first sighting, severity and fingerprint; when the exception happened (a
 * spike: when it was seen); the exception's own properties as
 * `exception_props`; the status, as it is for a new issue and labelled for
 * a reopened one, and none for a spike; and a spike's numbers. Its id is the
 * issue's, as `distinct_id`.
 *
 * And Plovent's, on every one, kept when the exception's properties are left
 * off for size: `first_party`, whether the exception is the site's own code
 * (its top in-app frame resolved through a symbol set uploaded to the
 * project, `firstPartyOf`); `issue_id`; a threshold's numbers; and what an
 * agent starts from: the top in-app frames resolved to source, the release,
 * the occurrence's session, person, Ray ID and trace id, and the Worker's
 * occurrences joined to them.
 */
export function lifecycleInternalEvent(
	notice: LifecycleNotice,
	exception: { properties: Record<string, unknown>; occurredAt: number; firstParty?: boolean },
): LifecycleInternalEvent {
	const at =
		notice.event === ISSUE_SPIKING
			? (notice.detected_at ?? exception.occurredAt)
			: exception.occurredAt;
	const properties: Record<string, unknown> = {
		name: notice.issue.name,
		description: notice.issue.description,
		issue_description: notice.issue.description,
		first_seen: iso(notice.issue.created_at),
		severity: notice.issue.severity,
		fingerprint: notice.fingerprint,
		exception_timestamp: iso(at),
		exception_props: exception.properties,
	};
	if (notice.event === ISSUE_CREATED) properties.status = notice.issue.status;
	if (notice.event === ISSUE_REOPENED) {
		properties.status = STATUS_LABELS[notice.issue.status] ?? notice.issue.status;
	}
	if (notice.event === ISSUE_SPIKING) {
		properties.computed_baseline = notice.computed_baseline;
		properties.current_bucket_value = notice.current_bucket_value;
	}
	if (notice.event === ISSUE_THRESHOLD) {
		properties.occurrences = notice.occurrences;
		properties.visitors = notice.visitors;
		properties.window_minutes = notice.window_minutes;
	}
	properties.issue_id = notice.issue.id;
	properties.first_party = exception.firstParty === true;
	properties.top_frames = topFrames(exception.properties);
	properties.release = releaseOf(exception.properties);
	properties.occurrence = {
		session_id: notice.occurrence?.session_id ?? null,
		distinct_id: notice.occurrence?.distinct_id ?? null,
		ray_id: notice.occurrence?.ray_id ?? null,
		trace_id: notice.occurrence?.trace_id ?? null,
	};
	properties.server_occurrences = notice.server_occurrences ?? [];
	const event: LifecycleInternalEvent = {
		event: notice.event,
		uuid: notice.id,
		distinct_id: notice.issue.id,
		timestamp: iso(notice.at),
		properties,
	};
	if (new TextEncoder().encode(JSON.stringify(event)).length > MAX_LIFECYCLE_EVENT_BYTES) {
		delete properties.exception_props;
		properties.message_was_too_large = true;
	}
	return event;
}

/**
 * A reopen a person made, as PostHog's `prepare_issue_lifecycle_event` makes
 * it for a status set to active: the issue's name, description, first
 * sighting, severity, labelled status and one fingerprint it has, for the
 * links; no exception, so no `exception_timestamp`. And Plovent's
 * `issue_id`, and `first_party` false: there is no exception to judge, and a
 * person's own reopening is not an agent's to act on.
 */
export function manualReopenEvent(
	issue: StoredIssue & { first_seen?: number },
	fingerprint: string | undefined,
	id: string,
	now: number,
): LifecycleInternalEvent {
	return {
		event: ISSUE_REOPENED,
		uuid: id,
		distinct_id: issue.id,
		timestamp: iso(now),
		properties: {
			name: issue.name,
			description: issue.description,
			issue_description: issue.description,
			first_seen: iso(issue.created_at),
			severity: issue.severity,
			status: STATUS_LABELS.active,
			...(fingerprint === undefined ? {} : { fingerprint }),
			issue_id: issue.id,
			first_party: false,
			reopened_by: "person",
		},
	};
}

/** What an exception's properties say of where it came from: its session, and a Ray ID or trace id where it has one. */
export function occurrenceOf(
	properties: Record<string, unknown>,
	distinctId: string | undefined,
): Occurrence {
	const text = (value: unknown) =>
		typeof value === "string" && value !== "" && value.length <= 200 ? value : undefined;
	const session = text(properties.$session_id);
	const ray = text(properties.$cf_ray);
	const trace = text(properties.$trace_id);
	const distinct = text(distinctId);
	const anonymous = text(properties.$anonymous_id);
	return {
		...(session ? { session_id: session } : {}),
		...(distinct ? { distinct_id: distinct } : {}),
		...(anonymous ? { anonymous_id: anonymous } : {}),
		...(ray ? { ray_id: ray } : {}),
		...(trace ? { trace_id: trace } : {}),
	};
}

/** The newest first, by when last seen, then by id. */
const byLastSeen = (a: Incident, b: Incident) =>
	b.last_seen - a.last_seen || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * An incident without the visitors named: where it counted one, its Ray IDs
 * and sample events go too, as none says whose it was. Undefined where it
 * named none of them.
 */
function forgetInIncident(
	row: Incident,
	ids: ReadonlySet<string>,
	sessions: ReadonlySet<string>,
): Incident | undefined {
	const visitors = row.visitors.filter((visitor) => !ids.has(visitor) && !sessions.has(visitor));
	if (visitors.length === row.visitors.length) return undefined;
	return { ...row, visitors, ray_ids: [], event_ids: [] };
}

// ---------------------------------------------------------------------------
// In memory, for tests and the memory store.

export class MapLifecycleTables implements LifecycleTables {
	readonly buckets = new Map<string, Map<number, number>>();
	readonly project = new Map<number, { exceptions: number; issues: number }>();
	readonly cooldowns = new Map<string, number>();
	readonly spikes = new Map<string, SpikeEvent>();
	readonly activities = new Map<string, IssueActivity>();
	readonly windows = new Map<string, ThresholdState>();
	readonly settings = new Map<string, string>();
	readonly incidentRows = new Map<string, Incident>();
	readonly hours = new Map<number, Map<string, number>>();
	readonly drifts = new Map<number, Drift[]>();
	putDrift(hour: number, rows: readonly Drift[]) {
		this.drifts.set(
			hour,
			rows.map((row) => ({ ...row })),
		);
	}
	drift(limit: number) {
		return [...this.drifts.entries()]
			.sort(([a], [b]) => b - a)
			.flatMap(([, rows]) => rows.map((row) => ({ ...row })))
			.slice(0, limit);
	}
	pruneDrift(before: number) {
		for (const hour of this.drifts.keys()) if (hour < before) this.drifts.delete(hour);
	}
	addToIssueHour(issueId: string, hour: number, count: number) {
		const issues = this.hours.get(hour) ?? new Map<string, number>();
		issues.set(issueId, (issues.get(issueId) ?? 0) + count);
		this.hours.set(hour, issues);
	}
	issueHour(hour: number) {
		return new Map(this.hours.get(hour) ?? []);
	}
	issueHoursFrom(issueIds: readonly string[], from: number) {
		const wanted = new Set(issueIds);
		const out = new Map<string, number>();
		for (const [hour, issues] of this.hours) {
			if (hour < from) continue;
			for (const [issueId, count] of issues)
				if (wanted.has(issueId)) out.set(issueId, (out.get(issueId) ?? 0) + count);
		}
		return out;
	}
	pruneIssueHours(before: number) {
		for (const hour of this.hours.keys()) if (hour < before) this.hours.delete(hour);
	}

	issueBuckets(issueIds: readonly string[], from: number) {
		const out = new Map<string, Map<number, number>>();
		for (const issueId of issueIds) {
			const rows = this.buckets.get(issueId);
			if (!rows) continue;
			out.set(issueId, new Map([...rows].filter(([start]) => start >= from)));
		}
		return out;
	}
	addToIssueBucket(issueId: string, bucket: number, count: number) {
		const rows = this.buckets.get(issueId) ?? new Map<number, number>();
		this.buckets.set(issueId, rows);
		const fresh = !rows.has(bucket);
		rows.set(bucket, (rows.get(bucket) ?? 0) + count);
		return fresh;
	}
	projectBuckets(from: number) {
		return new Map([...this.project].filter(([start]) => start >= from));
	}
	addToProjectBucket(bucket: number, exceptions: number, newIssues: number) {
		const row = this.project.get(bucket) ?? { exceptions: 0, issues: 0 };
		this.project.set(bucket, {
			exceptions: row.exceptions + exceptions,
			issues: row.issues + newIssues,
		});
	}
	pruneBuckets(before: number) {
		for (const [issueId, rows] of this.buckets) {
			for (const start of rows.keys()) if (start < before) rows.delete(start);
			if (rows.size === 0) this.buckets.delete(issueId);
		}
		for (const start of this.project.keys()) if (start < before) this.project.delete(start);
	}
	cooldownUntil(issueId: string) {
		return this.cooldowns.get(issueId) ?? null;
	}
	setCooldown(issueId: string, until: number) {
		this.cooldowns.set(issueId, until);
	}
	putSpikeEvent(event: SpikeEvent) {
		this.spikes.set(event.id, { ...event });
	}
	spikeEvents() {
		return [...this.spikes.values()].map((event) => ({ ...event }));
	}
	pruneSpikeEvents(before: number) {
		for (const [id, event] of this.spikes) if (event.detected_at < before) this.spikes.delete(id);
	}
	activity(issueIds: readonly string[]) {
		const out = new Map<string, IssueActivity>();
		for (const issueId of issueIds) {
			const row = this.activities.get(issueId);
			if (row) out.set(issueId, { ...row });
		}
		return out;
	}
	putActivity(row: IssueActivity) {
		this.activities.set(row.issue_id, { ...row });
	}
	activitySessions(ids: readonly string[]) {
		const named = new Set(ids);
		const sessions = new Set<string>();
		for (const row of this.activities.values()) {
			const theirs =
				(row.distinct_id !== null && named.has(row.distinct_id)) ||
				(row.anonymous_id != null && named.has(row.anonymous_id));
			if (theirs && row.session_id !== null) sessions.add(row.session_id);
		}
		return [...sessions];
	}
	forgetVisitors(ids: readonly string[], sessions: readonly string[]) {
		const named = new Set(ids);
		const sessionSet = new Set(sessions);
		let activity = 0;
		for (const row of this.activities.values()) {
			if (
				(row.distinct_id !== null && named.has(row.distinct_id)) ||
				(row.anonymous_id != null && named.has(row.anonymous_id)) ||
				(row.session_id !== null && sessionSet.has(row.session_id))
			) {
				this.activities.set(row.issue_id, { ...row, ...FORGOTTEN });
				activity++;
			}
		}
		let thresholds = 0;
		for (const [issueId, row] of this.windows) {
			const visitors = row.visitors.filter(
				(visitor) => !named.has(visitor) && !sessionSet.has(visitor),
			);
			if (visitors.length !== row.visitors.length) {
				this.windows.set(issueId, { ...row, visitors });
				thresholds++;
			}
		}
		let incidents = 0;
		for (const [id, row] of this.incidentRows) {
			const forgotten = forgetInIncident(row, named, sessionSet);
			if (forgotten) {
				this.incidentRows.set(id, forgotten);
				incidents++;
			}
		}
		return { activity, thresholds, incidents };
	}
	thresholds(issueIds: readonly string[]) {
		const out = new Map<string, ThresholdState>();
		for (const issueId of issueIds) {
			const row = this.windows.get(issueId);
			if (row) out.set(issueId, { ...row, visitors: [...row.visitors] });
		}
		return out;
	}
	putThreshold(row: ThresholdState) {
		this.windows.set(row.issue_id, { ...row, visitors: [...row.visitors] });
	}
	pruneThresholds(before: number) {
		for (const [issueId, row] of this.windows)
			if (row.window_start < before) this.windows.delete(issueId);
	}
	latestIncidents(issueIds: readonly string[]) {
		const wanted = new Set(issueIds);
		const out = new Map<string, Incident>();
		for (const row of this.incidentRows.values()) {
			if (!wanted.has(row.issue_id)) continue;
			const kept = out.get(row.issue_id);
			if (!kept || row.opened_at > kept.opened_at) out.set(row.issue_id, structuredClone(row));
		}
		return out;
	}
	putIncident(row: Incident) {
		this.incidentRows.set(row.id, structuredClone(row));
	}
	trimIncidents(keep: number) {
		const newest = [...this.incidentRows.values()].sort(byLastSeen);
		for (const row of newest.slice(keep)) this.incidentRows.delete(row.id);
	}
	incidents(limit: number, issueId?: string) {
		return [...this.incidentRows.values()]
			.filter((row) => issueId === undefined || row.issue_id === issueId)
			.sort(byLastSeen)
			.slice(0, limit)
			.map((row) => structuredClone(row));
	}
	setting<T>(key: string): T | null {
		const raw = this.settings.get(key);
		return raw === undefined ? null : (JSON.parse(raw) as T);
	}
	putSetting(key: string, value: unknown) {
		this.settings.set(key, JSON.stringify(value));
	}
}

// ---------------------------------------------------------------------------
// In SQLite, in the project's object.

export const LIFECYCLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS issue_buckets (
	issue_id TEXT NOT NULL,
	bucket INTEGER NOT NULL,
	count INTEGER NOT NULL,
	PRIMARY KEY (issue_id, bucket)
);
CREATE INDEX IF NOT EXISTS issue_buckets_bucket ON issue_buckets (bucket);
CREATE TABLE IF NOT EXISTS project_buckets (
	bucket INTEGER PRIMARY KEY,
	exceptions INTEGER NOT NULL,
	issues INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS spike_cooldowns (
	issue_id TEXT PRIMARY KEY,
	until INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS spike_events (
	id TEXT PRIMARY KEY,
	issue_id TEXT NOT NULL,
	detected_at INTEGER NOT NULL,
	computed_baseline REAL NOT NULL,
	current_bucket_value INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS spike_events_detected ON spike_events (detected_at);
CREATE TABLE IF NOT EXISTS issue_activity (
	issue_id TEXT PRIMARY KEY,
	last_seen INTEGER NOT NULL,
	last_occurred_at INTEGER NOT NULL,
	session_id TEXT,
	distinct_id TEXT,
	anonymous_id TEXT,
	ray_id TEXT,
	trace_id TEXT
);
CREATE TABLE IF NOT EXISTS lifecycle_settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issue_thresholds (
	issue_id TEXT PRIMARY KEY,
	window_start INTEGER NOT NULL,
	count INTEGER NOT NULL,
	visitors TEXT NOT NULL,
	fired INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS issue_thresholds_start ON issue_thresholds (window_start);
CREATE TABLE IF NOT EXISTS issue_incidents (
	id TEXT PRIMARY KEY,
	issue_id TEXT NOT NULL,
	opened_at INTEGER NOT NULL,
	last_seen INTEGER NOT NULL,
	count INTEGER NOT NULL,
	visitors TEXT NOT NULL,
	releases TEXT NOT NULL,
	ray_ids TEXT NOT NULL,
	event_ids TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS issue_incidents_issue ON issue_incidents (issue_id, opened_at);
CREATE INDEX IF NOT EXISTS issue_incidents_seen ON issue_incidents (last_seen);
CREATE TABLE IF NOT EXISTS issue_drift (
	hour INTEGER NOT NULL,
	issue_id TEXT NOT NULL,
	linked INTEGER NOT NULL,
	stored INTEGER NOT NULL,
	PRIMARY KEY (hour, issue_id)
);
CREATE TABLE IF NOT EXISTS issue_hours (
	hour INTEGER NOT NULL,
	issue_id TEXT NOT NULL,
	count INTEGER NOT NULL,
	PRIMARY KEY (hour, issue_id)
);
`;

/** Ids bound at most this many to a statement: a Durable Object's 100 parameters, with room. */
const IN_CHUNK = 90;

const chunks = <T>(items: readonly T[]) =>
	Array.from({ length: Math.ceil(items.length / IN_CHUNK) }, (_, i) =>
		items.slice(i * IN_CHUNK, (i + 1) * IN_CHUNK),
	);

type IncidentRow = {
	id: string;
	issue_id: string;
	opened_at: number;
	last_seen: number;
	count: number;
	visitors: string;
	releases: string;
	ray_ids: string;
	event_ids: string;
};

const incidentOf = (row: IncidentRow): Incident => ({
	id: row.id,
	issue_id: row.issue_id,
	opened_at: row.opened_at,
	last_seen: row.last_seen,
	count: row.count,
	visitors: JSON.parse(row.visitors) as string[],
	releases: JSON.parse(row.releases) as string[],
	ray_ids: JSON.parse(row.ray_ids) as string[],
	event_ids: JSON.parse(row.event_ids) as string[],
});

type SpikeRow = {
	id: string;
	issue_id: string;
	detected_at: number;
	computed_baseline: number;
	current_bucket_value: number;
};

type ActivityRow = {
	issue_id: string;
	last_seen: number;
	last_occurred_at: number;
	session_id: string | null;
	distinct_id: string | null;
	anonymous_id: string | null;
	ray_id: string | null;
	trace_id: string | null;
};

/** What an issue's latest occurrence keeps once whose it was is forgotten: its counts and times. */
const FORGOTTEN = {
	session_id: null,
	distinct_id: null,
	anonymous_id: null,
	ray_id: null,
	trace_id: null,
} as const;

export class SqlLifecycleTables implements LifecycleTables {
	private readonly sql: SqlStorage;
	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	issueBuckets(issueIds: readonly string[], from: number) {
		const out = new Map<string, Map<number, number>>();
		for (const part of chunks(issueIds)) {
			const rows = this.sql
				.exec<{ issue_id: string; bucket: number; count: number }>(
					`SELECT issue_id, bucket, count FROM issue_buckets WHERE bucket >= ? AND issue_id IN (${part.map(() => "?").join(", ")})`,
					from,
					...part,
				)
				.toArray();
			for (const row of rows) {
				const kept = out.get(row.issue_id) ?? new Map<number, number>();
				kept.set(row.bucket, row.count);
				out.set(row.issue_id, kept);
			}
		}
		return out;
	}
	addToIssueBucket(issueId: string, bucket: number, count: number) {
		const fresh =
			this.sql
				.exec("SELECT 1 FROM issue_buckets WHERE issue_id = ? AND bucket = ?", issueId, bucket)
				.toArray().length === 0;
		this.sql.exec(
			`INSERT INTO issue_buckets (issue_id, bucket, count) VALUES (?, ?, ?)
			 ON CONFLICT (issue_id, bucket) DO UPDATE SET count = count + excluded.count`,
			issueId,
			bucket,
			count,
		);
		return fresh;
	}
	projectBuckets(from: number) {
		return new Map(
			this.sql
				.exec<{ bucket: number; exceptions: number; issues: number }>(
					"SELECT bucket, exceptions, issues FROM project_buckets WHERE bucket >= ?",
					from,
				)
				.toArray()
				.map((row) => [row.bucket, { exceptions: row.exceptions, issues: row.issues }]),
		);
	}
	addToProjectBucket(bucket: number, exceptions: number, newIssues: number) {
		this.sql.exec(
			`INSERT INTO project_buckets (bucket, exceptions, issues) VALUES (?, ?, ?)
			 ON CONFLICT (bucket) DO UPDATE SET exceptions = exceptions + excluded.exceptions,
			 issues = issues + excluded.issues`,
			bucket,
			exceptions,
			newIssues,
		);
	}
	pruneBuckets(before: number) {
		this.sql.exec("DELETE FROM issue_buckets WHERE bucket < ?", before);
		this.sql.exec("DELETE FROM project_buckets WHERE bucket < ?", before);
	}
	cooldownUntil(issueId: string) {
		const row = this.sql
			.exec<{ until: number }>("SELECT until FROM spike_cooldowns WHERE issue_id = ?", issueId)
			.toArray()[0];
		return row ? row.until : null;
	}
	setCooldown(issueId: string, until: number) {
		this.sql.exec(
			`INSERT INTO spike_cooldowns (issue_id, until) VALUES (?, ?)
			 ON CONFLICT (issue_id) DO UPDATE SET until = excluded.until`,
			issueId,
			until,
		);
	}
	putSpikeEvent(event: SpikeEvent) {
		this.sql.exec(
			`INSERT INTO spike_events (id, issue_id, detected_at, computed_baseline, current_bucket_value)
			 VALUES (?, ?, ?, ?, ?)`,
			event.id,
			event.issue_id,
			event.detected_at,
			event.computed_baseline,
			event.current_bucket_value,
		);
	}
	spikeEvents() {
		return this.sql.exec<SpikeRow>("SELECT * FROM spike_events").toArray();
	}
	pruneSpikeEvents(before: number) {
		this.sql.exec("DELETE FROM spike_events WHERE detected_at < ?", before);
		this.sql.exec("DELETE FROM spike_cooldowns WHERE until < ?", before);
	}
	activity(issueIds: readonly string[]) {
		const out = new Map<string, IssueActivity>();
		for (const part of chunks(issueIds)) {
			for (const row of this.sql
				.exec<ActivityRow>(
					`SELECT * FROM issue_activity WHERE issue_id IN (${part.map(() => "?").join(", ")})`,
					...part,
				)
				.toArray()) {
				out.set(row.issue_id, row);
			}
		}
		return out;
	}
	putActivity(row: IssueActivity) {
		this.sql.exec(
			`INSERT INTO issue_activity (issue_id, last_seen, last_occurred_at, session_id, distinct_id, anonymous_id, ray_id, trace_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (issue_id) DO UPDATE SET last_seen = excluded.last_seen,
			 last_occurred_at = excluded.last_occurred_at, session_id = excluded.session_id,
			 distinct_id = excluded.distinct_id, anonymous_id = excluded.anonymous_id,
			 ray_id = excluded.ray_id, trace_id = excluded.trace_id`,
			row.issue_id,
			row.last_seen,
			row.last_occurred_at,
			row.session_id,
			row.distinct_id,
			row.anonymous_id ?? null,
			row.ray_id,
			row.trace_id,
		);
	}
	activitySessions(ids: readonly string[]) {
		const sessions = new Set<string>();
		for (const column of ["distinct_id", "anonymous_id"] as const) {
			for (const part of chunks([...new Set(ids)])) {
				for (const row of this.sql
					.exec<{ session_id: string }>(
						`SELECT session_id FROM issue_activity
						 WHERE ${column} IN (${part.map(() => "?").join(", ")}) AND session_id IS NOT NULL`,
						...part,
					)
					.toArray()) {
					sessions.add(row.session_id);
				}
			}
		}
		return [...sessions];
	}
	forgetVisitors(ids: readonly string[], sessions: readonly string[]) {
		let activity = 0;
		// A column at a time, a statement at most `IN_CHUNK` ids: a row cleared by one no
		// other matches, so none is counted twice. An erasure is rare, and the table a row an
		// issue, so it is scanned rather than indexed for it.
		const clear = (column: "distinct_id" | "anonymous_id" | "session_id", values: string[]) => {
			for (const part of chunks(values)) {
				activity += this.sql
					.exec(
						`UPDATE issue_activity SET session_id = NULL, distinct_id = NULL, anonymous_id = NULL,
						 ray_id = NULL, trace_id = NULL WHERE ${column} IN (${part.map(() => "?").join(", ")})
						 RETURNING issue_id`,
						...part,
					)
					.toArray().length;
			}
		};
		const unique = [...new Set(ids)];
		clear("distinct_id", unique);
		clear("anonymous_id", unique);
		clear("session_id", [...new Set(sessions)]);
		// Windows keep their visitors as JSON: each read, and written again where it named them.
		const forgotten = new Set([...ids, ...sessions]);
		let thresholds = 0;
		for (const row of this.sql
			.exec<{ issue_id: string; visitors: string }>(
				"SELECT issue_id, visitors FROM issue_thresholds",
			)
			.toArray()) {
			const visitors = JSON.parse(row.visitors) as string[];
			const kept = visitors.filter((visitor) => !forgotten.has(visitor));
			if (kept.length !== visitors.length) {
				this.sql.exec(
					"UPDATE issue_thresholds SET visitors = ? WHERE issue_id = ?",
					JSON.stringify(kept),
					row.issue_id,
				);
				thresholds++;
			}
		}
		// Incidents too, at most `MAX_INCIDENTS`: each read, and written again where it named them.
		const named = new Set(ids);
		const sessionSet = new Set(sessions);
		let incidents = 0;
		for (const row of this.incidents(MAX_INCIDENTS)) {
			const forgotten = forgetInIncident(row, named, sessionSet);
			if (forgotten) {
				this.putIncident(forgotten);
				incidents++;
			}
		}
		return { activity, thresholds, incidents };
	}
	thresholds(issueIds: readonly string[]) {
		const out = new Map<string, ThresholdState>();
		for (const part of chunks(issueIds)) {
			for (const row of this.sql
				.exec<{
					issue_id: string;
					window_start: number;
					count: number;
					visitors: string;
					fired: number;
				}>(
					`SELECT issue_id, window_start, count, visitors, fired FROM issue_thresholds
					 WHERE issue_id IN (${part.map(() => "?").join(", ")})`,
					...part,
				)
				.toArray()) {
				out.set(row.issue_id, {
					issue_id: row.issue_id,
					window_start: row.window_start,
					count: row.count,
					visitors: JSON.parse(row.visitors) as string[],
					fired: row.fired === 1,
				});
			}
		}
		return out;
	}
	putThreshold(row: ThresholdState) {
		this.sql.exec(
			`INSERT INTO issue_thresholds (issue_id, window_start, count, visitors, fired)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (issue_id) DO UPDATE SET window_start = excluded.window_start,
			 count = excluded.count, visitors = excluded.visitors, fired = excluded.fired`,
			row.issue_id,
			row.window_start,
			row.count,
			JSON.stringify(row.visitors),
			row.fired ? 1 : 0,
		);
	}
	pruneThresholds(before: number) {
		this.sql.exec("DELETE FROM issue_thresholds WHERE window_start < ?", before);
	}
	latestIncidents(issueIds: readonly string[]) {
		const out = new Map<string, Incident>();
		for (const part of chunks(issueIds)) {
			for (const row of this.sql
				.exec<IncidentRow>(
					`SELECT * FROM issue_incidents i WHERE issue_id IN (${part.map(() => "?").join(", ")})
					 AND opened_at = (SELECT MAX(opened_at) FROM issue_incidents WHERE issue_id = i.issue_id)`,
					...part,
				)
				.toArray())
				out.set(row.issue_id, incidentOf(row));
		}
		return out;
	}
	putIncident(row: Incident) {
		this.sql.exec(
			`INSERT INTO issue_incidents (id, issue_id, opened_at, last_seen, count, visitors, releases, ray_ids, event_ids)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen, count = excluded.count,
			 visitors = excluded.visitors, releases = excluded.releases, ray_ids = excluded.ray_ids,
			 event_ids = excluded.event_ids`,
			row.id,
			row.issue_id,
			row.opened_at,
			row.last_seen,
			row.count,
			JSON.stringify(row.visitors),
			JSON.stringify(row.releases),
			JSON.stringify(row.ray_ids),
			JSON.stringify(row.event_ids),
		);
	}
	trimIncidents(keep: number) {
		this.sql.exec(
			`DELETE FROM issue_incidents WHERE id NOT IN
			 (SELECT id FROM issue_incidents ORDER BY last_seen DESC, id DESC LIMIT ?)`,
			keep,
		);
	}
	incidents(limit: number, issueId?: string) {
		const rows =
			issueId === undefined
				? this.sql.exec<IncidentRow>(
						"SELECT * FROM issue_incidents ORDER BY last_seen DESC, id DESC LIMIT ?",
						limit,
					)
				: this.sql.exec<IncidentRow>(
						"SELECT * FROM issue_incidents WHERE issue_id = ? ORDER BY last_seen DESC, id DESC LIMIT ?",
						issueId,
						limit,
					);
		return rows.toArray().map(incidentOf);
	}
	putDrift(hour: number, rows: readonly Drift[]) {
		this.sql.exec("DELETE FROM issue_drift WHERE hour = ?", hour);
		for (const row of rows) {
			this.sql.exec(
				"INSERT INTO issue_drift (hour, issue_id, linked, stored) VALUES (?, ?, ?, ?)",
				hour,
				row.issue_id,
				row.linked,
				row.stored,
			);
		}
	}
	drift(limit: number) {
		return this.sql
			.exec<{ hour: number; issue_id: string; linked: number; stored: number }>(
				"SELECT hour, issue_id, linked, stored FROM issue_drift ORDER BY hour DESC, issue_id LIMIT ?",
				limit,
			)
			.toArray()
			.map((row) => ({ ...row }));
	}
	pruneDrift(before: number) {
		this.sql.exec("DELETE FROM issue_drift WHERE hour < ?", before);
	}
	addToIssueHour(issueId: string, hour: number, count: number) {
		this.sql.exec(
			`INSERT INTO issue_hours (hour, issue_id, count) VALUES (?, ?, ?)
			 ON CONFLICT (hour, issue_id) DO UPDATE SET count = count + excluded.count`,
			hour,
			issueId,
			count,
		);
	}
	issueHour(hour: number) {
		return new Map(
			this.sql
				.exec<{ issue_id: string; count: number }>(
					"SELECT issue_id, count FROM issue_hours WHERE hour = ?",
					hour,
				)
				.toArray()
				.map((row) => [row.issue_id, row.count] as const),
		);
	}
	issueHoursFrom(issueIds: readonly string[], from: number) {
		const out = new Map<string, number>();
		for (const part of chunks(issueIds)) {
			const rows = this.sql.exec<{ issue_id: string; count: number }>(
				`SELECT issue_id, SUM(count) AS count FROM issue_hours
				 WHERE hour >= ? AND issue_id IN (${part.map(() => "?").join(", ")}) GROUP BY issue_id`,
				from,
				...part,
			);
			for (const row of rows) out.set(row.issue_id, row.count);
		}
		return out;
	}
	pruneIssueHours(before: number) {
		this.sql.exec("DELETE FROM issue_hours WHERE hour < ?", before);
	}
	setting<T>(key: string): T | null {
		const row = this.sql
			.exec<{ value: string }>("SELECT value FROM lifecycle_settings WHERE key = ?", key)
			.toArray()[0];
		return row ? (JSON.parse(row.value) as T) : null;
	}
	putSetting(key: string, value: unknown) {
		this.sql.exec(
			`INSERT INTO lifecycle_settings (key, value) VALUES (?, ?)
			 ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
			key,
			JSON.stringify(value),
		);
	}
}
