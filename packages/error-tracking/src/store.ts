/**
 * A project's issues, where they are kept: each issue, the fingerprints
 * that are in it and what is counted of it in one of the project's shards,
 * Durable Objects with SQLite (`shards.ts`), and the project's error
 * tracking rules in its own object (PostHog's `posthog_errortrackingissue`,
 * `…issuefingerprintv2` and `…rule` tables at `6e7cc9f`).
 *
 * - **Ingest links** each new exception's fingerprint to its issue in one
 *   call per batch and shard: a new fingerprint makes an issue, a resolved
 *   issue is reopened, and a suppressed one drops the event. A fingerprint
 *   is linked in one shard, one writer, so two events of a new fingerprint
 *   make one issue.
 * - **A merge or a split moves fingerprints**, each move counted in the
 *   fingerprint's `version`. An event keeps the issue it was linked to;
 *   questions read the moved fingerprints' issues from here (`overrides`).
 *
 * The operations are written once, over the tables (`IssueTables`), which
 * SQLite keeps in the objects and maps keep in memory for tests: one set
 * of tables a project (`tableStore`, `memoryIssueStore`), or a shard's
 * (`shardStore`) and the project's object's (`projectStore`), which
 * `sharded.ts` makes one store of.
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { objectSql } from "@plovent/schema";
import {
	CLOUDFLARE_SCHEMA,
	ensureCloudflareRays,
	type CloudflareConnection,
	type CloudflareOccurrenceQuery,
	type CloudflareOccurrenceRow,
	type CloudflareStore,
	cloudflareStore,
	type CloudflareTables,
	MapCloudflareTables,
	SqlCloudflareTables,
} from "./cloudflare.ts";
import {
	type Diagnosis,
	type DiagnosisAsk,
	type DiagnosisConfig,
	DIAGNOSIS_KEPT_MS,
	DIAGNOSIS_SCHEMA,
	type DiagnosisStore,
	type DiagnosisTables,
	diagnosisStore,
	MapDiagnosisTables,
	SqlDiagnosisTables,
} from "./diagnosis.ts";
import { type Severity, SEVERITIES, uuidV7 } from "./exceptions.ts";
import {
	admitCreated,
	admitThresholds,
	type ForgottenVisitors,
	DRIFT_KEPT_MS,
	type Drift,
	hourStart,
	type Incident,
	type IssueActivity,
	issueBudget,
	judgeSpikes,
	LIFECYCLE_SCHEMA,
	type LifecycleInternalEvent,
	type LifecycleNotice,
	type LifecycleTables,
	lifecycleOf,
	type Linked,
	type LiveCounts,
	liveCounts,
	MapLifecycleTables,
	MAX_INCIDENTS,
	NEW_ISSUES_PER_HOUR,
	type Occurrence,
	type ProjectRows,
	type ServerOccurrence,
	bucketStart,
	CREATED_NOTICES_PER_HOUR,
	type SpikeDetectionConfig,
	spikeConfigOf,
	type SpikeEvent,
	SqlLifecycleTables,
	THRESHOLD_NOTICES_PER_HOUR,
	type ThresholdConfig,
	thresholdConfigOf,
	updateSpikeConfig,
	updateThresholdConfig,
} from "./lifecycle.ts";
import {
	drainOutbox,
	ensureOutbox,
	type HeldNotice,
	ISSUE_NOTICE_MESSAGE,
	type IssueNoticeMessage,
	NOTICE_GRACE_MS,
	NOTICE_LATE_MS,
	type OutboxTables,
	type OutboxState,
	retryAt,
	SqlOutboxTables,
} from "./outbox.ts";
import type { LinkItem, LinkOutcome } from "./process.ts";
import { type RuleKind, ruleOrder, type StoredRule } from "./rules.ts";
import {
	isKind,
	isPastLimit,
	isRest,
	OVER_KIND_SEEN,
	OVER_SEEN,
	pastLimit,
	wasOver,
} from "./overlimit.ts";
import { issueIdIn, type ShardPlace, shardOf, slotOfFingerprint } from "./shards.ts";
import {
	checkUploads,
	createRelease,
	deleteRelease,
	deleteSymbolSet,
	downloadTarget,
	finishUploads,
	framesFor,
	lookupSymbolSets,
	MapSymbolTables,
	mintDownload,
	releasesFor,
	ReleaseHashInUse,
	saveFetchedSymbolSet,
	saveFrames,
	saveSymbolSetFailure,
	SqlSymbolTables,
	type StartedUpload,
	startUploads,
	sweepSymbolSets,
	type StoredFrame,
	type StoredRelease,
	type StoredSymbolSet,
	SYMBOL_SCHEMA,
	type SymbolSetUpload,
	type SymbolTables,
	updateRelease,
	type UploadRefusal,
	uploadTarget,
} from "./symbolstore.ts";

/** What clients may set an issue to: PostHog's writable statuses. */
export const ISSUE_STATUSES = ["active", "resolved", "suppressed"] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export interface StoredIssue {
	/** A UUIDv7, so ids order as issues were made. */
	id: string;
	status: IssueStatus;
	severity: Severity | null;
	name: string;
	description: string;
	created_at: number;
}

export interface StoredFingerprint {
	fingerprint: string;
	issue_id: string;
	/** How many times a merge or a split moved it: 0 for one never moved. */
	version: number;
	/** The first event's time, epoch ms. */
	first_seen: number;
	created_at: number;
}

/** An issue as it is answered: its first sighting its earliest fingerprint's. */
export interface IssueView extends StoredIssue {
	first_seen: number;
}

export interface IssueChange {
	status?: IssueStatus;
	severity?: Severity | null;
	name?: string;
	description?: string;
}

export interface RuleFields {
	filters: unknown;
	tree: StoredRule["tree"];
	order_key?: number;
	sampling_rate?: number;
	severity?: Severity;
	description?: string;
}

export type RuleChange = Partial<Omit<RuleFields, "order_key">>;

/**
 * A merge's outcome. `past_limit` where one of the issues to merge away is a
 * kind's or the rest's (overlimit.ts): its exceptions are stored under their
 * own fingerprints, which a merge would not move, so they would be left
 * naming an issue that is gone. Nothing is moved then.
 */
export type MergeResult = "merged" | "no_source_issues" | "past_limit";

/** Whether any of these fingerprints is a kind's or the rest's: what no merge or split may move. */
export const holdsPastLimit = (fingerprints: readonly string[]): boolean =>
	fingerprints.some(isPastLimit);

/** The tables the operations read and write. */
export interface IssueTables {
	issue(id: string): StoredIssue | null;
	putIssue(issue: StoredIssue): void;
	deleteIssue(id: string): void;
	issues(): StoredIssue[];
	fingerprint(value: string): StoredFingerprint | null;
	putFingerprint(row: StoredFingerprint): void;
	fingerprintsOf(issueId: string): StoredFingerprint[];
	fingerprints(): StoredFingerprint[];
	/** A fingerprint let go of, where it is still in that issue. */
	deleteFingerprint(value: string, issueId: string): void;
	/** The shard a fingerprint that is not here now lives in, kept by its own shard; null for none. */
	route(value: string): number | null;
	putRoute(value: string, slot: number): void;
	deleteRoute(value: string): void;
	/** The issue an event was linked to since `since`; null for one not seen. */
	seenEvent(eventId: string, since: number): string | null;
	/**
	 * Events linked, each to its issue, at `at`; those before `before`
	 * forgotten, and past `SEEN_EVENTS_KEPT` the oldest. An event's first link
	 * is kept, but for one it was only answered as past the limit of
	 * (overlimit.ts' marks), which the issue it is then linked to here replaces.
	 */
	seeEvents(
		events: ReadonlyArray<{ eventId: string; issueId: string }>,
		at: number,
		before: number,
	): void;
	rule(id: string): StoredRule | null;
	putRule(rule: StoredRule): void;
	deleteRule(id: string): void;
	rules(): StoredRule[];
}

// ---------------------------------------------------------------------------
// The operations, over the tables.

/**
 * Each fingerprint's issue, in order: found and reopened where resolved,
 * or made, its fingerprint first seen at its event (`IssueLinker`).
 */
export function linkFingerprints(
	tables: IssueTables,
	items: readonly LinkItem[],
	now: number,
): LinkOutcome[] {
	return linkTracked(tables, items, now).map(({ outcome }) => outcome);
}

/**
 * Each item's outcome, with the issue as its link left it: `linkFingerprints`'s
 * work. A fingerprint's first item in the call reads its issue; the rest take
 * it as that left it, active or suppressed, so a storm of one exception costs
 * its issue's tables a read a call, not one an event.
 */
function linkTracked(
	tables: IssueTables,
	items: readonly LinkItem[],
	now: number,
): Array<{ outcome: LinkOutcome; issue: StoredIssue }> {
	const settled = new Map<string, StoredIssue>();
	return items.map((item) => {
		const kept = settled.get(item.fingerprint);
		if (kept)
			return {
				outcome: { issueId: kept.id, suppressed: kept.status === "suppressed" },
				issue: kept,
			};
		const linked = linkOne(tables, item, now);
		settled.set(item.fingerprint, linked.issue);
		return linked;
	});
}

function linkOne(
	tables: IssueTables,
	item: LinkItem,
	now: number,
): { outcome: LinkOutcome; issue: StoredIssue } {
	const known = tables.fingerprint(item.fingerprint);
	if (known) {
		const issue = tables.issue(known.issue_id);
		if (issue) {
			if (issue.status === "suppressed") {
				return { outcome: { issueId: issue.id, suppressed: true }, issue };
			}
			// `maybe_reopen`: any status but active and suppressed is made active.
			if (issue.status !== "active") {
				const reopened: StoredIssue = { ...issue, status: "active" };
				tables.putIssue(reopened);
				return {
					outcome: { issueId: issue.id, suppressed: false, reopened: true },
					issue: reopened,
				};
			}
			return { outcome: { issueId: issue.id, suppressed: false }, issue };
		}
	}
	const issue: StoredIssue = {
		id: item.newIssueId,
		status: "active",
		severity: item.severity ?? null,
		name: item.name,
		description: item.description,
		created_at: now,
	};
	tables.putIssue(issue);
	tables.putFingerprint({
		fingerprint: item.fingerprint,
		issue_id: issue.id,
		version: 0,
		first_seen: item.firstSeen,
		created_at: now,
	});
	return { outcome: { issueId: issue.id, suppressed: false, created: true }, issue };
}

/** How the store makes issues and notices: the project's budgets an hour. */
export interface LifecycleStoreOptions {
	/** Issue-created notices a project may send an hour (PostHog's 1,000); none counted at 0 or less. */
	createdPerHour?: number;
	/** Threshold notices a project may send an hour (1,000), a bucket of its own; none counted at 0 or less. */
	thresholdPerHour?: number;
	/** New issues a project may make an hour (1,000; a shard, its share of them); none counted at 0 or less. */
	issuesPerHour?: number;
}

/**
 * `items` as one object holding a project links them within its hour of new
 * issues (`NEW_ISSUES_PER_HOUR`): one whose fingerprint would make an issue
 * past it takes its kind's, and past the kinds' own bucket the rest's
 * (overlimit.ts). A fingerprint's first item in the batch is asked for; the
 * rest of its items go where it went.
 */
function withinLimit(
	tables: IssueTables,
	lifecycle: LifecycleTables,
	items: readonly LinkItem[],
	now: number,
	perHour: number,
): readonly LinkItem[] {
	if (perHour <= 0) return items;
	const budget = issueBudget(lifecycle, perHour, now);
	// Each fingerprint asked once: whether it is linked as it is (known, or made within the hour).
	const stands = new Map<string, boolean>();
	const out = items.map((item) => {
		let next = item;
		for (;;) {
			let stood = stands.get(next.fingerprint);
			if (stood === undefined) {
				stood =
					isRest(next.fingerprint) ||
					tables.fingerprint(next.fingerprint) !== null ||
					budget.admit(isKind(next.fingerprint));
				stands.set(next.fingerprint, stood);
			}
			if (stood) return next;
			next = pastLimit(next);
		}
	});
	budget.keep();
	return out;
}

/**
 * A kind's issue and the rest's drop nothing, whatever their status: an
 * exception past the limit is stored, and one of a kind is no more that
 * issue's than any other of its words. Suppressed, such an issue says
 * nothing more (`Linked.silent`), and what is linked to it is counted.
 */
const neverDropped = (item: LinkItem, outcome: LinkOutcome): LinkOutcome =>
	isPastLimit(item.fingerprint) && outcome.suppressed ? { ...outcome, suppressed: false } : outcome;

/** How long before a notice the Worker's occurrences joined to it go back: a day. */
export const SERVER_JOIN_MS = 24 * 60 * 60 * 1000;
/** The most of the Worker's occurrences a notice carries. */
export const SERVER_JOIN_LIMIT = 5;

/**
 * The Worker's occurrences the project's Cloudflare connection recorded in
 * an occurrence's session or of its person, the day before, newest first:
 * read from the same object, so joining them makes no request.
 */
export function serverOccurrencesFor(
	cloudflare: CloudflareTables,
	occurrence: Occurrence | undefined,
	now: number,
): ServerOccurrence[] {
	const session = occurrence?.session_id;
	// Cloudflare's spans know the visitor by their anonymous id (`user.id`), which
	// `@plovent/worker` sets, never their distinct id; an anonymous visitor's is both.
	const people = [
		...new Set(
			[occurrence?.anonymous_id, occurrence?.distinct_id].filter(
				(id): id is string => typeof id === "string" && id !== "",
			),
		),
	];
	if (!session && people.length === 0) return [];
	const rows = cloudflare.occurrences({
		...(session ? { session_ids: [session] } : {}),
		...(people.length > 0 ? { distinct_ids: people } : {}),
		since: now - SERVER_JOIN_MS,
		limit: SERVER_JOIN_LIMIT,
	});
	return rows.map((row) => serverOccurrenceOf(row, session));
}

const clip = (value: string | null, chars = 500) =>
	value === null ? null : value.length > chars ? value.slice(0, chars) : value;

function serverOccurrenceOf(
	row: CloudflareOccurrenceRow,
	session: string | undefined,
): ServerOccurrence {
	return {
		id: row.id,
		issue_id: row.issue_id,
		at: new Date(row.at).toISOString(),
		title: clip(row.title) ?? "",
		error: clip(row.error),
		worker: clip(row.worker),
		version: clip(row.version),
		status: row.status,
		url: clip(row.url),
		ray_id: row.ray_id,
		trace_id: row.trace_id,
		issue_url: clip(row.issue_url) ?? "",
		matched_by: session !== undefined && row.session_id === session ? "session" : "person",
	};
}

/**
 * A batch linked, and what it set off: each outcome with its notices
 * (`lifecycle.ts`), counted and judged in the same write; each notice with
 * the Worker's occurrences joined to it where `joinServer` reads them.
 */
export function linkWithLifecycle(
	tables: IssueTables,
	lifecycle: LifecycleTables,
	items: readonly LinkItem[],
	now: number,
	options: LifecycleStoreOptions = {},
	joinServer?: (occurrence: Occurrence | undefined, now: number) => ServerOccurrence[],
): LinkOutcome[] {
	const held = withinLimit(
		tables,
		lifecycle,
		items,
		now,
		options.issuesPerHour ?? NEW_ISSUES_PER_HOUR,
	);
	const tracked = linkTracked(tables, held, now);
	const notices = lifecycleOf(lifecycle, linkedOf(tracked, held), now, {
		...(options.createdPerHour === undefined ? {} : { createdPerHour: options.createdPerHour }),
		...(options.thresholdPerHour === undefined
			? {}
			: { thresholdPerHour: options.thresholdPerHour }),
		uuid: (at) => uuidV7(at),
	});
	return tracked.map(({ outcome: linked }, index) => {
		const outcome = neverDropped(held[index] as LinkItem, linked);
		const said = notices[index] ?? [];
		if (said.length === 0) return outcome;
		// Joined once an item, and only where it set something off.
		const joined = joinServer?.(said[0]?.occurrence, now) ?? [];
		const withServer: LifecycleNotice[] =
			joined.length > 0 ? said.map((notice) => ({ ...notice, server_occurrences: joined })) : said;
		return { ...outcome, notices: withServer };
	});
}

/** Where the project's object keeps the first hour reconciliation holds to the table. */
const RECONCILE_FROM = "reconcile_from";

/** What the lifecycle needs of each item's link. */
function linkedOf(
	tracked: ReadonlyArray<{ outcome: LinkOutcome; issue: StoredIssue }>,
	items: readonly LinkItem[],
): Linked[] {
	return tracked.map(({ outcome, issue }, index) => {
		const item = items[index] as LinkItem;
		// Past the limit, a suppressed issue's are stored all the same: counted, and nothing said.
		const silent = outcome.suppressed && isPastLimit(item.fingerprint);
		return {
			issue,
			fingerprint: item.fingerprint,
			created: outcome.created === true,
			reopened: outcome.reopened === true,
			suppressed: outcome.suppressed && !silent,
			...(silent ? { silent } : {}),
			occurredAt: item.firstSeen,
			...(item.occurrence ? { occurrence: item.occurrence } : {}),
			...(item.eventId === undefined ? {} : { eventId: item.eventId }),
			...(item.release === undefined ? {} : { release: item.release }),
		};
	});
}

// ---------------------------------------------------------------------------
// A shard's operations (`shards.ts`), over its tables.

/**
 * What a shard answers an item: its outcome; the shard its fingerprint lives
 * in now; or that its fingerprint is new and the shard's share of the hour's
 * new issues is spent, so no issue was made and nothing counted of it
 * (`over`, where the caller asked to be held to it).
 */
export type ShardOutcome = LinkOutcome | { moved: number } | { over: true };

/** A shard's link of the items it was given. */
export interface ShardLinked {
	outcomes: ShardOutcome[];
	/** Issues whose spike waits on the project's buckets, with their first item's place in the call. */
	deferred: Array<{ issueId: string; index: number }>;
}

/** One of the project's buckets, as a shard counted it or the shards together. */
export interface ProjectRow {
	bucket: number;
	exceptions: number;
	issues: number;
}

/**
 * Where a fingerprint is linked, asked of one shard: here, where it is in
 * one of this shard's issues; where its own shard says a merge moved it;
 * else its own shard, which makes its issue when it is new.
 */
function linkedIn(tables: IssueTables, fingerprint: string, place: Slot): number {
	if (tables.fingerprint(fingerprint)) return place.slot;
	return tables.route(fingerprint) ?? slotOfFingerprint(fingerprint, place.shards);
}

/** How long a shard keeps the events it linked, so a retry's are counted once: past any queue's retries. */
export const SEEN_EVENTS_MS = 2 * 3_600_000;
/** The most it keeps: past them, in a storm, the oldest are forgotten first. */
export const SEEN_EVENTS_KEPT = 50_000;

/** Which shard this is, of how many. */
export type Slot = Pick<ShardPlace, "slot" | "shards">;

/** A notice's id, made in a shard: a UUIDv7 naming it, as an issue's does. */
const noticeIdIn = (place: Slot) => (at: number) =>
	issueIdIn(uuidV7(at), place.slot, place.shards, () => uuidV7(at));

/**
 * A batch's items linked in one shard, as `linkWithLifecycle` links them in
 * one object, but for what is the project's: no issue-created notice is
 * charged to its budget and no Worker's occurrence joined here, as both are
 * kept in the project's object (`settleNotices`); and an issue that may spike
 * on the project's baseline waits for its buckets (`deferred`) where
 * `project` is null. An item whose fingerprint lives in another shard is
 * answered with that shard. An issue made here takes an id that names it.
 * An event it linked before, a retry's, is answered with its issue and
 * counted nowhere again: not in its buckets, its threshold or its notices.
 * A notice's id names the shard too, so the Worker's word of it finds its
 * outbox. With `issuesPerHour`, the shard's share of the hour's new issues
 * (`NEW_ISSUES_PER_HOUR`), an item whose fingerprint would make an issue
 * past it is answered `over`: nothing is made or counted of it here, and a
 * retry of its event is answered the same.
 */
export function linkInShard(
	tables: IssueTables,
	lifecycle: LifecycleTables,
	items: readonly LinkItem[],
	now: number,
	place: Slot,
	project: ProjectRows | null,
	issuesPerHour = 0,
): ShardLinked {
	const outcomes: ShardOutcome[] = Array.from({ length: items.length });
	const where = new Map<string, number>();
	// The fingerprints in one of this shard's issues, and which: what is asked of the hour's share,
	// or of a retry, reads none again.
	const known = new Map<string, string>();
	const here: number[] = [];
	for (const [index, item] of items.entries()) {
		let slot = where.get(item.fingerprint);
		if (slot === undefined) {
			// `linkedIn`, remembering which it found here.
			const found = tables.fingerprint(item.fingerprint);
			if (found) {
				slot = place.slot;
				known.set(item.fingerprint, found.issue_id);
			} else {
				slot = tables.route(item.fingerprint) ?? slotOfFingerprint(item.fingerprint, place.shards);
			}
			where.set(item.fingerprint, slot);
		}
		if (slot === place.slot) here.push(index);
		else outcomes[index] = { moved: slot };
	}
	// An event linked here before, a retry's: its issue as it is, and nothing counted again.
	const fresh: number[] = [];
	for (const index of here) {
		const item = items[index] as LinkItem;
		const seen = item.eventId ? tables.seenEvent(item.eventId, now - SEEN_EVENTS_MS) : null;
		if (issuesPerHour > 0 && wasOver(seen, item.fingerprint)) {
			outcomes[index] = { over: true };
			continue;
		}
		const issue = seen ? tables.issue(seen) : null;
		if (issue) {
			// Linked a step coarser the first time, to its kind's issue or the rest's, where that lives
			// in this shard too: the retry comes under its own fingerprint, and is dropped no more
			// than the first was.
			const coarser =
				issue.status === "suppressed" &&
				known.get(item.fingerprint) !== issue.id &&
				holdsPastLimit(tables.fingerprintsOf(issue.id).map((row) => row.fingerprint));
			outcomes[index] = neverDropped(item, {
				issueId: issue.id,
				suppressed: issue.status === "suppressed" && !coarser,
			});
		} else fresh.push(index);
	}
	here.splice(0, here.length, ...fresh);
	if (issuesPerHour > 0) {
		// Each fingerprint asked once: one that is new is made only within the shard's share.
		const budget = issueBudget(lifecycle, issuesPerHour, now);
		const stands = new Map<string, boolean>();
		const within: number[] = [];
		const over: Array<{ eventId: string; issueId: string }> = [];
		for (const index of here) {
			const item = items[index] as LinkItem;
			let stood = stands.get(item.fingerprint);
			if (stood === undefined) {
				stood =
					isRest(item.fingerprint) ||
					known.has(item.fingerprint) ||
					budget.admit(isKind(item.fingerprint));
				stands.set(item.fingerprint, stood);
			}
			if (stood) {
				within.push(index);
				continue;
			}
			outcomes[index] = { over: true };
			if (item.eventId) {
				over.push({
					eventId: item.eventId,
					issueId: isKind(item.fingerprint) ? OVER_KIND_SEEN : OVER_SEEN,
				});
			}
		}
		budget.keep();
		if (over.length > 0) tables.seeEvents(over, now, now - SEEN_EVENTS_MS);
		here.splice(0, here.length, ...within);
	}
	const local = here.map((index) => {
		const item = items[index] as LinkItem;
		return {
			...item,
			newIssueId: issueIdIn(item.newIssueId, place.slot, place.shards, () => uuidV7(now)),
		};
	});
	const tracked = linkTracked(tables, local, now);
	tables.seeEvents(
		local.flatMap((item, k) => {
			const issueId = tracked[k]?.outcome.issueId;
			return item.eventId && issueId ? [{ eventId: item.eventId, issueId }] : [];
		}),
		now,
		now - SEEN_EVENTS_MS,
	);
	const deferred: ShardLinked["deferred"] = [];
	const notices = lifecycleOf(lifecycle, linkedOf(tracked, local), now, {
		createdPerHour: 0,
		thresholdPerHour: 0,
		uuid: noticeIdIn(place),
		project,
		deferred: (issueId, k) => deferred.push({ issueId, index: here[k] as number }),
	});
	for (const [k, { outcome: linked }] of tracked.entries()) {
		const outcome = neverDropped(local[k] as LinkItem, linked);
		const said = notices[k] ?? [];
		outcomes[here[k] as number] = said.length > 0 ? { ...outcome, notices: said } : outcome;
	}
	return { outcomes, deferred };
}

/**
 * A merge's fingerprints taken into its target, in the target's shard:
 * each in it now, its move counted on the version it had; false, and
 * nothing taken, where the target is not here.
 */
export function adoptFingerprints(
	tables: IssueTables,
	targetId: string,
	rows: readonly StoredFingerprint[],
): boolean {
	if (!tables.issue(targetId)) return false;
	for (const row of rows) {
		tables.putFingerprint({ ...row, issue_id: targetId, version: row.version + 1 });
		tables.deleteRoute(row.fingerprint);
	}
	return true;
}

/** A merged issue let go of in its shard: it, and those of its fingerprints still in it. */
export function dropIssue(
	tables: IssueTables,
	issueId: string,
	fingerprints: readonly string[],
): void {
	for (const fingerprint of fingerprints) tables.deleteFingerprint(fingerprint, issueId);
	tables.deleteIssue(issueId);
}

/** Where fingerprints went, kept by their own shard: none kept for those that came home. */
export function routeFingerprints(
	tables: IssueTables,
	fingerprints: readonly string[],
	slot: number,
	place: Slot,
): void {
	for (const fingerprint of fingerprints) {
		if (slot === place.slot) tables.deleteRoute(fingerprint);
		else tables.putRoute(fingerprint, slot);
	}
}

/** Where a fingerprint's issue is, asked of a shard: here, its id; elsewhere, that shard; null for none. */
export function fingerprintIn(
	tables: IssueTables,
	fingerprint: string,
	place: Slot,
): string | { moved: number } | null {
	const known = tables.fingerprint(fingerprint);
	if (known) return known.issue_id;
	const slot = linkedIn(tables, fingerprint, place);
	return slot === place.slot ? null : { moved: slot };
}

// ---------------------------------------------------------------------------
// The project's object's own: what the shards leave to it.

/** What a batch's notices ask of the project's object, an item a time. */
export interface NoticeAsk {
	/** Whether it said its issue was made, which the budget is charged for. */
	created: boolean;
	/** Whether it said its issue reached its threshold, which a budget of its own is charged for. */
	threshold?: boolean;
	/** Whether it said anything else, charged to no budget: a reopening, a spike, or what the rest's issue said. */
	others: boolean;
	occurrence?: Occurrence;
}

/** What the project's object answers a batch's notices. */
export interface NoticesSettled {
	/** How many of the asks that said an issue was made may say so: the first ones. */
	created: number;
	/** How many of those that said a threshold was reached may say so: the first ones. */
	threshold?: number;
	/** The Worker's occurrences joined to each ask that still says something. */
	server: ServerOccurrence[][];
	/** Where the budget refused one, when it earns its next token, epoch ms. */
	next_at: number | null;
	/** The same of the thresholds' budget. */
	threshold_next_at?: number | null;
}

/**
 * A batch's notices settled in the project's object: its issue-created
 * notices charged to their budget in order, its threshold notices to
 * theirs, and the Worker's occurrences joined to each item that still says
 * something, as `linkWithLifecycle` does in one object.
 */
export function settleNotices(
	lifecycle: LifecycleTables,
	cloudflare: CloudflareTables,
	asks: readonly NoticeAsk[],
	now: number,
	perHour: number,
	thresholdPerHour: number = THRESHOLD_NOTICES_PER_HOUR,
): NoticesSettled {
	const { admitted, next_at } = admitCreated(
		lifecycle,
		asks.filter((ask) => ask.created).length,
		perHour,
		now,
	);
	const reached = admitThresholds(
		lifecycle,
		asks.filter((ask) => ask.threshold).length,
		thresholdPerHour,
		now,
	);
	let left = admitted;
	let thresholds = reached.admitted;
	const server = asks.map((ask) => {
		const made = ask.created && left-- > 0;
		const said = ask.threshold === true && thresholds-- > 0;
		return made || said || ask.others ? serverOccurrencesFor(cloudflare, ask.occurrence, now) : [];
	});
	return {
		created: admitted,
		threshold: reached.admitted,
		server,
		next_at,
		threshold_next_at: reached.next_at,
	};
}

export function issueView(tables: IssueTables, issue: StoredIssue): IssueView {
	const firsts = tables.fingerprintsOf(issue.id).map((row) => row.first_seen);
	return { ...issue, first_seen: firsts.length > 0 ? Math.min(...firsts) : issue.created_at };
}

/** Newest first: ids are UUIDv7s, as PostHog's list orders by id descending. */
const newestFirst = (a: StoredIssue, b: StoredIssue) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

export function listIssues(tables: IssueTables): IssueView[] {
	return tables
		.issues()
		.sort(newestFirst)
		.map((issue) => issueView(tables, issue));
}

export function updateIssue(
	tables: IssueTables,
	id: string,
	change: IssueChange,
): IssueView | null {
	const issue = tables.issue(id);
	if (!issue) return null;
	const next: StoredIssue = { ...issue };
	if (change.status !== undefined) next.status = change.status;
	if (change.severity !== undefined) next.severity = change.severity;
	if (change.name !== undefined) next.name = change.name;
	if (change.description !== undefined) next.description = change.description;
	tables.putIssue(next);
	return issueView(tables, next);
}

/** Every fingerprint of the issues moved into the target, each move counted. */
function move(tables: IssueTables, rows: readonly StoredFingerprint[], issueId: string): void {
	for (const row of rows)
		tables.putFingerprint({ ...row, issue_id: issueId, version: row.version + 1 });
}

/**
 * Issues merged into one (`ErrorTrackingIssue.merge`): their fingerprints
 * moved into it and the issues deleted. Null when there is no such target.
 */
export function mergeIssues(
	tables: IssueTables,
	targetId: string,
	sourceIds: readonly string[],
): MergeResult | null {
	const target = tables.issue(targetId);
	if (!target) return null;
	const sources = [...new Set(sourceIds)]
		.filter((id) => id !== targetId)
		.map((id) => tables.issue(id))
		.filter((issue): issue is StoredIssue => issue !== null);
	if (sources.length === 0) return "no_source_issues";
	const moved = sources.map((source) => tables.fingerprintsOf(source.id));
	if (moved.some((rows) => holdsPastLimit(rows.map((row) => row.fingerprint)))) return "past_limit";
	for (const [k, source] of sources.entries()) {
		move(tables, moved[k] ?? [], target.id);
		tables.deleteIssue(source.id);
	}
	return "merged";
}

export interface SplitFingerprint {
	fingerprint: string;
	name?: string;
	description?: string;
}

/**
 * Fingerprints split out of an issue (`ErrorTrackingIssue.split`): each the
 * issue has gets an issue of its own, `Untitled issue` unless named. The new
 * issues' ids; null when there is no such issue; `past_limit`, and nothing
 * split, where one of them is a kind's or the rest's (`MergeResult`).
 */
export function splitIssue(
	tables: IssueTables,
	id: string,
	fingerprints: readonly SplitFingerprint[],
	now: number,
	newId: (now: number) => string = uuidV7,
): string[] | null | "past_limit" {
	const issue = tables.issue(id);
	if (!issue) return null;
	const owned = new Map(tables.fingerprintsOf(id).map((row) => [row.fingerprint, row]));
	if (
		holdsPastLimit(
			fingerprints.map((one) => one.fingerprint).filter((fingerprint) => owned.has(fingerprint)),
		)
	) {
		return "past_limit";
	}
	const made: string[] = [];
	for (const requested of fingerprints) {
		const row = owned.get(requested.fingerprint);
		if (!row) continue;
		owned.delete(requested.fingerprint);
		const split: StoredIssue = {
			id: newId(now),
			status: "active",
			severity: null,
			name: requested.name ?? "Untitled issue",
			description: requested.description ?? "",
			created_at: now,
		};
		tables.putIssue(split);
		move(tables, [row], split.id);
		made.push(split.id);
	}
	return made;
}

/** Issues set to a status, those already at it left alone; ids of none ignored. The ids it changed. */
export function setStatus(
	tables: IssueTables,
	ids: readonly string[],
	status: IssueStatus,
): string[] {
	const changed: string[] = [];
	for (const id of new Set(ids)) {
		const issue = tables.issue(id);
		if (issue && issue.status !== status) {
			tables.putIssue({ ...issue, status });
			changed.push(id);
		}
	}
	return changed;
}

/** The fingerprints a merge or a split moved, and the issue each is in now. */
export function overrides(tables: IssueTables): Array<{ fingerprint: string; issue_id: string }> {
	return tables
		.fingerprints()
		.filter((row) => row.version > 0)
		.map((row) => ({ fingerprint: row.fingerprint, issue_id: row.issue_id }))
		.sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0));
}

export function createRule(
	tables: IssueTables,
	kind: RuleKind,
	fields: RuleFields,
	now: number,
): StoredRule {
	const rule: StoredRule = {
		id: crypto.randomUUID(),
		kind,
		filters: fields.filters,
		tree: fields.tree,
		order_key: fields.order_key ?? 0,
		...(kind === "suppression" ? { sampling_rate: fields.sampling_rate ?? 1 } : {}),
		...(kind === "severity" && fields.severity ? { severity: fields.severity } : {}),
		...(kind === "grouping" && fields.description !== undefined
			? { description: fields.description }
			: {}),
		created_at: now,
		updated_at: now,
	};
	tables.putRule(rule);
	return rule;
}

export function updateRule(
	tables: IssueTables,
	kind: RuleKind,
	id: string,
	change: RuleChange,
	now: number,
): StoredRule | null {
	const rule = tables.rule(id);
	if (!rule || rule.kind !== kind) return null;
	const next: StoredRule = { ...rule, updated_at: now };
	if (change.filters !== undefined && change.tree !== undefined) {
		next.filters = change.filters;
		next.tree = change.tree;
	}
	if (kind === "suppression" && change.sampling_rate !== undefined) {
		next.sampling_rate = change.sampling_rate;
	}
	if (kind === "severity" && change.severity !== undefined) next.severity = change.severity;
	if (kind === "grouping" && change.description !== undefined)
		next.description = change.description;
	tables.putRule(next);
	return next;
}

export function deleteRule(tables: IssueTables, kind: RuleKind, id: string): boolean {
	const rule = tables.rule(id);
	if (!rule || rule.kind !== kind) return false;
	tables.deleteRule(id);
	return true;
}

/** Rules given their order: those named set, the rest kept (`reorder`). */
export function reorderRules(
	tables: IssueTables,
	kind: RuleKind,
	orders: Readonly<Record<string, number>>,
	now: number,
): void {
	for (const [id, orderKey] of Object.entries(orders)) {
		const rule = tables.rule(id);
		if (rule && rule.kind === kind)
			tables.putRule({ ...rule, order_key: orderKey, updated_at: now });
	}
}

// ---------------------------------------------------------------------------
// The store, as the API and ingest ask it.

/** A release's fields as sent to make or change one. */
export interface ReleaseFields {
	version?: string | null;
	project?: string | null;
	hash_id?: string | null;
	metadata?: unknown;
}

/** What a batch's releases are looked up by. */
export interface ReleaseLookup {
	ids: string[];
	hashes: string[];
	refs: string[];
}

export interface Prefetched {
	frames: Record<string, StoredFrame[]>;
	releases: ReturnType<typeof releasesFor>;
}

/** A hash another release has: PostHog's `release_hash_in_use`. */
export interface HashInUse {
	hash_in_use: string;
}

/** Symbol sets, releases and resolved frames (`symbolstore.ts`). */
export interface SymbolStore {
	lookupSymbolSets(refs: readonly string[], now: number): Promise<Record<string, StoredSymbolSet>>;
	saveFetchedSymbolSet(
		ref: string,
		storageKey: string,
		contentHash: string,
		now: number,
	): Promise<{ saved: boolean; id?: string }>;
	saveSymbolSetFailure(ref: string, reason: string, now: number): Promise<void>;
	/** A set deleted: its storage key, null for none, undefined if there was no set. */
	deleteSymbolSet(id: string): Promise<string | null | undefined>;
	framesFor(rawIds: readonly string[]): Promise<Record<string, StoredFrame[]>>;
	/** A batch's kept frames, and the releases its events may report, in one call. */
	prefetch(rawIds: readonly string[], releases: ReleaseLookup): Promise<Prefetched>;
	saveFrames(rows: readonly StoredFrame[]): Promise<void>;
	checkUploads(
		uploads: readonly SymbolSetUpload[],
		force: boolean,
		skipOnConflict: boolean,
		now: number,
	): Promise<{ chunk_ids_to_upload: string[] } | UploadRefusal>;
	/** Uploads started, each taking the next of `minted`'s keys and secrets. */
	startUploads(
		uploads: readonly SymbolSetUpload[],
		force: boolean,
		skipOnConflict: boolean,
		now: number,
		minted: ReadonlyArray<{ storageKey: string; tokenHash: string }>,
	): Promise<Record<string, StartedUpload> | UploadRefusal>;
	uploadTarget(
		id: string,
		tokenHash: string,
		now: number,
	): Promise<{ storage_key: string; content_length: number | null } | null>;
	finishUploads(
		hashes: Readonly<Record<string, string>>,
		sizes: Readonly<Record<string, number | null>>,
	): Promise<{ deleted?: string | null } | (UploadRefusal & { deleted?: string | null })>;
	symbolSets(): Promise<StoredSymbolSet[]>;
	symbolSet(id: string): Promise<StoredSymbolSet | null>;
	mintDownload(id: string, tokenHash: string, now: number): Promise<string | null | undefined>;
	downloadTarget(id: string, tokenHash: string, now: number): Promise<string | null>;
	releases(): Promise<StoredRelease[]>;
	release(id: string): Promise<StoredRelease | null>;
	releaseByHash(hashId: string): Promise<StoredRelease | null>;
	createRelease(fields: ReleaseFields, now: number): Promise<StoredRelease | HashInUse>;
	updateRelease(id: string, fields: ReleaseFields): Promise<StoredRelease | null | HashInUse>;
	/** A release deleted, its sets with it: their storage keys, or null if there was none. */
	deleteRelease(id: string): Promise<string[] | null>;
	/** Symbol sets unused for 30 days deleted, at most `limit`: their storage keys. */
	sweepSymbolSets(now: number, limit: number): Promise<string[]>;
	/** Frames by `hash/part`, or by set, or the newest `limit`. */
	batchGetFrames(
		rawIds: readonly string[] | undefined,
		symbolSetId: string | undefined,
		limit: number,
	): Promise<StoredFrame[]>;
}

/** Spike events as PostHog's spike events list asks them. */
export interface SpikeEventsQuery {
	issueIds?: readonly string[];
	/** Epoch ms, inclusive. */
	from?: number;
	to?: number;
	/** A field, a hyphen before it for descending: `detected_at` by default, newest first. */
	orderBy?: string;
	limit: number;
	offset: number;
}

/** A spike, with its issue's name and description now, as PostHog's list answers its issue. */
export interface NamedSpikeEvent extends SpikeEvent {
	issue_name: string | null;
	issue_description: string | null;
}

/** What the issues object knows of an issue now, before the batched tables do. */
export interface IssueLive extends LiveCounts {
	activity: IssueActivity | null;
}

/** What forgetting a person's ids in the issues object removed: an erasure's part here. */
export interface ErasedVisitors {
	/** The Worker's occurrences kept for joins under their ids, or in their sessions, deleted. */
	cloudflare_occurrences: number;
	/** Issues whose latest occurrence was theirs, which keep their counts and lose whose it was. */
	activity: number;
	/** Threshold windows that counted them as visitors, which no longer do. */
	thresholds: number;
	/** Incidents that counted them, which lose them, and their Ray IDs and sample events. */
	incidents: number;
	/** AI diagnoses written from what was known of them, deleted. */
	diagnoses: number;
}

export interface IssueStore extends SymbolStore, CloudflareStore, DiagnosisStore {
	link(items: readonly LinkItem[], now: number): Promise<LinkOutcome[]>;
	/**
	 * The notices a link set off, by id, sent or let go, so their shards'
	 * outboxes (`outbox.ts`) do not send them again. Nothing where no outbox
	 * keeps them.
	 */
	noticesDone(ids: readonly string[]): Promise<void>;
	/** The events a link's notices were made into, not sent: kept by their shards to be sent again. */
	noticesUnsent(events: readonly LifecycleInternalEvent[], now: number): Promise<void>;
	/**
	 * The events a link's notices were made into, held for their exceptions,
	 * which the sink did not take: each exception's retry is answered with
	 * them again (`LinkOutcome.held`), and its shard sends them a minute on
	 * should none come.
	 */
	noticesHeld(held: readonly HeldNotice[], now: number): Promise<void>;
	/**
	 * Forgets a person, by every distinct id of theirs, anonymous ids among
	 * them (an erasure, research/dpa-erasure.md): the Worker's occurrences kept
	 * under those ids, or in the sessions the object knew as theirs, deleted,
	 * and never kept or recorded again from a later read of Cloudflare, which
	 * still has them for days; each issue's latest occurrence that was theirs
	 * left with its counts and none of their ids, session, Ray ID or trace id;
	 * and threshold windows counting them no more. After it, nothing the
	 * object holds maps those ids or sessions to anyone.
	 */
	eraseVisitors(distinctIds: readonly string[]): Promise<ErasedVisitors>;
	spikeConfig(): Promise<SpikeDetectionConfig>;
	updateSpikeConfig(change: Partial<SpikeDetectionConfig>): Promise<SpikeDetectionConfig>;
	/** The threshold an issue says it reached, Plovent's own (`ISSUE_THRESHOLD`). */
	thresholdConfig(): Promise<ThresholdConfig>;
	updateThresholdConfig(change: Partial<ThresholdConfig>): Promise<ThresholdConfig>;
	spikeEvents(query: SpikeEventsQuery): Promise<{ results: NamedSpikeEvent[]; count: number }>;
	/**
	 * Each issue's counts and latest occurrence as the object saw them
	 * arrive; with `since`, its exceptions after it too (`LiveCounts.since`).
	 */
	live(
		issueIds: readonly string[],
		now: number,
		since?: number,
	): Promise<Record<string, IssueLive>>;
	/**
	 * The project's newest incidents by when last seen, at most `limit`, an
	 * issue's alone where named (`Incident`): each shard's, put together.
	 */
	incidents(limit: number, issueId?: string): Promise<Incident[]>;
	/** Each issue's exceptions its shards linked in an hour (its start, epoch ms), kept two days. */
	issueHour(hour: number): Promise<Record<string, number>>;
	/** An hour's drift kept, replacing what was kept of it; drift older than a week let go. */
	recordDrift(hour: number, rows: readonly Drift[], now: number): Promise<void>;
	/** The drift kept, the newest hour first. */
	drift(limit: number): Promise<Drift[]>;
	/**
	 * The first hour reconciliation may hold to the table, epoch ms: the hour
	 * after it was first asked, as shards counted no hour before they were
	 * made to, and an hour they half counted would drift falsely.
	 */
	reconcileFrom(now: number): Promise<number>;
	listIssues(): Promise<IssueView[]>;
	getIssue(id: string): Promise<IssueView | null>;
	/** The issue a fingerprint is in now; null when no issue has it. */
	issueOfFingerprint(fingerprint: string): Promise<string | null>;
	updateIssue(id: string, change: IssueChange): Promise<IssueView | null>;
	mergeIssues(targetId: string, sourceIds: readonly string[]): Promise<MergeResult | null>;
	/** The new issues' ids; null for no such issue; `past_limit` where a fingerprint named is a kind's or the rest's. */
	splitIssue(
		id: string,
		fingerprints: readonly SplitFingerprint[],
		now: number,
	): Promise<string[] | null | "past_limit">;
	/** The ids whose status it changed. */
	setStatus(ids: readonly string[], status: IssueStatus): Promise<string[]>;
	/** An issue's fingerprints, or every one. */
	fingerprints(issueId?: string): Promise<StoredFingerprint[]>;
	overrides(): Promise<Array<{ fingerprint: string; issue_id: string }>>;
	rules(): Promise<StoredRule[]>;
	createRule(kind: RuleKind, fields: RuleFields, now: number): Promise<StoredRule>;
	updateRule(
		kind: RuleKind,
		id: string,
		change: RuleChange,
		now: number,
	): Promise<StoredRule | null>;
	deleteRule(kind: RuleKind, id: string): Promise<boolean>;
	reorderRules(
		kind: RuleKind,
		orders: Readonly<Record<string, number>>,
		now: number,
	): Promise<void>;
}

const hashInUse = <T>(make: () => T): T | HashInUse => {
	try {
		return make();
	} catch (error) {
		if (error instanceof ReleaseHashInUse) return { hash_in_use: error.hashId };
		throw error;
	}
};

/** `hash/part` split as `split_stack_frame_raw_id`: anything else is the whole string, part 0. */
function splitRawId(raw: string): [string, number] {
	const parts = raw.split("/");
	if (parts.length !== 2) return [raw, 0];
	const part = Number(parts[1]);
	return /^[+-]?\d+$/u.test(parts[1] as string) && Number.isSafeInteger(part)
		? [parts[0] as string, part]
		: [raw, 0];
}

/** The symbol store over its tables, each write done whole. */
function symbolStore(
	tables: () => SymbolTables,
	atomically: <T>(write: () => T) => T,
): SymbolStore {
	return {
		lookupSymbolSets: async (refs, now) => atomically(() => lookupSymbolSets(tables(), refs, now)),
		saveFetchedSymbolSet: async (ref, storageKey, contentHash, now) =>
			atomically(() => saveFetchedSymbolSet(tables(), ref, storageKey, contentHash, now)),
		saveSymbolSetFailure: async (ref, reason, now) =>
			atomically(() => saveSymbolSetFailure(tables(), ref, reason, now)),
		deleteSymbolSet: async (id) => atomically(() => deleteSymbolSet(tables(), id)),
		framesFor: async (rawIds) => framesFor(tables(), rawIds),
		prefetch: async (rawIds, releases) => {
			const kept = tables();
			return { frames: framesFor(kept, rawIds), releases: releasesFor(kept, releases) };
		},
		saveFrames: async (rows) => atomically(() => saveFrames(tables(), rows)),
		checkUploads: async (uploads, force, skip, now) =>
			atomically(() => checkUploads(tables(), uploads, force, skip, now)),
		startUploads: async (uploads, force, skip, now, minted) =>
			atomically(() => {
				let next = 0;
				const started = startUploads(tables(), uploads, force, skip, now, () => {
					const one = minted[next++];
					if (!one) throw new Error("fewer upload keys minted than uploads");
					return one;
				});
				if ("code" in started) return started as UploadRefusal;
				return Object.fromEntries(
					Object.entries(started).map(([chunk, { token_hash: _hash, ...entry }]) => [chunk, entry]),
				);
			}),
		uploadTarget: async (id, tokenHash, now) => uploadTarget(tables(), id, tokenHash, now),
		finishUploads: async (hashes, sizes) =>
			atomically(() => finishUploads(tables(), hashes, sizes)),
		symbolSets: async () => tables().sets(),
		symbolSet: async (id) => tables().set(id),
		mintDownload: async (id, tokenHash, now) =>
			atomically(() => mintDownload(tables(), id, tokenHash, now)),
		downloadTarget: async (id, tokenHash, now) => downloadTarget(tables(), id, tokenHash, now),
		releases: async () => tables().releases(),
		release: async (id) => tables().release(id),
		releaseByHash: async (hashId) => tables().releaseByHash(hashId),
		createRelease: async (fields, now) =>
			atomically(() =>
				hashInUse(() =>
					createRelease(
						tables(),
						{
							version: String(fields.version),
							project: String(fields.project),
							...(fields.hash_id === undefined ? {} : { hash_id: fields.hash_id }),
							metadata: fields.metadata,
						},
						now,
					),
				),
			),
		updateRelease: async (id, fields) =>
			atomically(() => hashInUse(() => updateRelease(tables(), id, fields))),
		deleteRelease: async (id) => atomically(() => deleteRelease(tables(), id)),
		sweepSymbolSets: async (now, limit) => atomically(() => sweepSymbolSets(tables(), now, limit)),
		batchGetFrames: async (rawIds, symbolSetId, limit) => {
			const kept = tables();
			let rows: StoredFrame[];
			if (rawIds && rawIds.length > 0) {
				rows = rawIds.flatMap((raw) => {
					const [hash, part] = splitRawId(raw);
					return kept.frames(hash).filter((row) => row.part === part);
				});
			} else if (symbolSetId) rows = kept.framesOfSet(symbolSetId);
			else rows = kept.allFrames(limit);
			if (symbolSetId) rows = rows.filter((row) => row.symbol_set_id === symbolSetId);
			return rows.slice(0, limit);
		},
	};
}

/** PostHog's `list_spike_events`: filtered by issue and time, ordered, then a page. */
export function spikeEventsOf<T extends SpikeEvent>(
	all: readonly T[],
	query: SpikeEventsQuery,
): { results: T[]; count: number } {
	const issues = query.issueIds && query.issueIds.length > 0 ? new Set(query.issueIds) : null;
	const kept = all.filter(
		(event) =>
			(issues === null || issues.has(event.issue_id)) &&
			(query.from === undefined || event.detected_at >= query.from) &&
			(query.to === undefined || event.detected_at <= query.to),
	);
	const order = query.orderBy ?? "-detected_at";
	const descending = order.startsWith("-");
	const field = (descending ? order.slice(1) : order) as keyof SpikeEvent;
	kept.sort((a, b) => {
		const x = a[field];
		const y = b[field];
		const by = x < y ? -1 : x > y ? 1 : 0;
		return (descending ? -by : by) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
	});
	return { results: kept.slice(query.offset, query.offset + query.limit), count: kept.length };
}

/** One set of tables, the same each time asked. */
const keptTables =
	<T>(tables: T) =>
	() =>
		tables;

/** The store over a set of tables, each write done whole. */
export function tableStore(
	tables: () => IssueTables,
	atomically: <T>(write: () => T) => T,
	symbols: () => SymbolTables = () => new MapSymbolTables(),
	lifecycle: () => LifecycleTables = () => new MapLifecycleTables(),
	options: LifecycleStoreOptions = {},
	cloudflare: () => CloudflareTables = () => new MapCloudflareTables(),
	diagnoses: () => DiagnosisTables = keptTables(new MapDiagnosisTables()),
): IssueStore {
	return {
		...symbolStore(symbols, atomically),
		...cloudflareStore(cloudflare, atomically),
		...diagnosisStore(diagnoses, lifecycle, atomically),
		// One object's notices are kept by no outbox: only a shard's are.
		noticesDone: async () => {},
		noticesUnsent: async () => {},
		noticesHeld: async () => {},
		link: async (items, now) =>
			atomically(() =>
				linkWithLifecycle(tables(), lifecycle(), items, now, options, (occurrence, at) =>
					serverOccurrencesFor(cloudflare(), occurrence, at),
				),
			),
		eraseVisitors: async (distinctIds) =>
			atomically(() => {
				const kept = cloudflare();
				const seen = lifecycle();
				// Their sessions, as this object knew them: from their own occurrences, at the
				// Worker and in the browser. A session it never saw them in maps to no one here.
				const sessions = [
					...new Set([
						...kept.occurrenceSessions(distinctIds),
						...seen.activitySessions(distinctIds),
					]),
				];
				const cloudflare_occurrences = kept.eraseOccurrences(distinctIds, sessions);
				const forgotten = seen.forgetVisitors(distinctIds, sessions);
				const erased = diagnoses().eraseVisitors([...distinctIds, ...sessions]);
				return { cloudflare_occurrences, ...forgotten, diagnoses: erased };
			}),
		spikeConfig: async () => spikeConfigOf(lifecycle()),
		updateSpikeConfig: async (change) => atomically(() => updateSpikeConfig(lifecycle(), change)),
		thresholdConfig: async () => thresholdConfigOf(lifecycle()),
		updateThresholdConfig: async (change) =>
			atomically(() => updateThresholdConfig(lifecycle(), change)),
		incidents: async (limit, issueId) =>
			lifecycle().incidents(Math.min(limit, MAX_INCIDENTS), issueId),
		issueHour: async (hour) => Object.fromEntries(lifecycle().issueHour(hour)),
		recordDrift: async (hour, rows, now) =>
			atomically(() => {
				const kept = lifecycle();
				kept.pruneDrift(now - DRIFT_KEPT_MS);
				kept.putDrift(hour, rows);
				// The hour's housekeeping beside it: diagnoses past their days, asked or not since.
				diagnoses().expire(now - DIAGNOSIS_KEPT_MS);
			}),
		drift: async (limit) => lifecycle().drift(limit),
		reconcileFrom: async (now) =>
			atomically(() => {
				const kept = lifecycle();
				const from = kept.setting<number>(RECONCILE_FROM);
				if (from !== null) return from;
				const first = hourStart(now) + 3_600_000;
				kept.putSetting(RECONCILE_FROM, first);
				return first;
			}),
		spikeEvents: async (query) => {
			const page = spikeEventsOf(lifecycle().spikeEvents(), query);
			const kept = tables();
			return {
				count: page.count,
				results: page.results.map((event) => {
					const issue = kept.issue(event.issue_id);
					return {
						...event,
						issue_name: issue?.name ?? null,
						issue_description: issue?.description ?? null,
					};
				}),
			};
		},
		live: async (issueIds, now, since) => {
			const kept = lifecycle();
			const counts = liveCounts(kept, issueIds, now, since);
			const activity = kept.activity(issueIds);
			return Object.fromEntries(
				issueIds.map((id) => [
					id,
					{
						...(counts.get(id) ?? { last_5_minutes: 0, last_hour: 0, last_seen: null }),
						activity: activity.get(id) ?? null,
					},
				]),
			);
		},
		listIssues: async () => listIssues(tables()),
		getIssue: async (id) => {
			const kept = tables();
			const issue = kept.issue(id);
			return issue ? issueView(kept, issue) : null;
		},
		issueOfFingerprint: async (fingerprint) => tables().fingerprint(fingerprint)?.issue_id ?? null,
		updateIssue: async (id, change) => atomically(() => updateIssue(tables(), id, change)),
		mergeIssues: async (targetId, sourceIds) =>
			atomically(() => mergeIssues(tables(), targetId, sourceIds)),
		splitIssue: async (id, fingerprints, now) =>
			atomically(() => splitIssue(tables(), id, fingerprints, now)),
		setStatus: async (ids, status) => atomically(() => setStatus(tables(), ids, status)),
		fingerprints: async (issueId) => {
			const kept = tables();
			return issueId === undefined ? kept.fingerprints() : kept.fingerprintsOf(issueId);
		},
		overrides: async () => overrides(tables()),
		rules: async () => tables().rules().sort(ruleOrder),
		createRule: async (kind, fields, now) =>
			atomically(() => createRule(tables(), kind, fields, now)),
		updateRule: async (kind, id, change, now) =>
			atomically(() => updateRule(tables(), kind, id, change, now)),
		deleteRule: async (kind, id) => atomically(() => deleteRule(tables(), kind, id)),
		reorderRules: async (kind, orders, now) =>
			atomically(() => reorderRules(tables(), kind, orders, now)),
	};
}

// ---------------------------------------------------------------------------
// The calls the store across shards makes (`sharded.ts`): a shard's, and the
// project's object's own.

/** A spike `link` left waiting: the issue, and its first item in the call. */
export interface SpikeAsk {
	issueId: string;
	fingerprint: string;
	occurrence?: Occurrence;
}

/** The project's settings a shard judges by, the project's object's copied to it. */
export interface ShardSettings {
	spike?: SpikeDetectionConfig;
	threshold?: ThresholdConfig;
}

/** What a shard is asked: the issues it keeps, and its part of a move or an erasure. */
export interface ShardCalls {
	/**
	 * Its notices kept in its outbox, where it has one, in the transaction
	 * that judged them. With `limits`, held to its share of the hour's new
	 * issues, an item past it answered `over`: asked by a caller that links
	 * such an item to its kind's issue or the rest's (`sharded.ts`).
	 */
	link(items: LinkItem[], now: number, limits?: boolean): Promise<ShardLinked>;
	/** Its outbox's notices sent or let go: forgotten. */
	noticesDone(ids: string[]): Promise<void>;
	/** Its outbox's notices not sent: kept with the events made of them, tried again soon. */
	noticesUnsent(events: LifecycleInternalEvent[], now: number): Promise<void>;
	/** Its outbox's notices held for their exceptions' retries, which are answered with them. */
	noticesHeld(held: HeldNotice[], now: number): Promise<void>;
	/** The spikes its link left waiting, judged with the project's buckets before the current one. */
	judgeSpikes(
		asks: SpikeAsk[],
		project: ProjectRow[],
		now: number,
	): Promise<Array<LifecycleNotice | null>>;
	/** Its own part of the project's buckets from `from` on. */
	projectBuckets(from: number): Promise<ProjectRow[]>;
	issueOfFingerprint(fingerprint: string): Promise<string | { moved: number } | null>;
	getIssue(id: string): Promise<IssueView | null>;
	updateIssue(id: string, change: IssueChange): Promise<IssueView | null>;
	setStatus(ids: string[], status: IssueStatus): Promise<string[]>;
	listIssues(): Promise<IssueView[]>;
	fingerprints(issueId?: string): Promise<StoredFingerprint[]>;
	overrides(): Promise<Array<{ fingerprint: string; issue_id: string }>>;
	live(issueIds: string[], now: number, since?: number): Promise<Record<string, IssueLive>>;
	spikeEvents(query: SpikeEventsQuery): Promise<{ results: NamedSpikeEvent[]; count: number }>;
	/** The shard's newest incidents by when last seen, an issue's alone where named. */
	incidents(limit: number, issueId?: string): Promise<Incident[]>;
	issueHour(hour: number): Promise<Record<string, number>>;
	splitIssue(
		id: string,
		fingerprints: SplitFingerprint[],
		now: number,
	): Promise<string[] | null | "past_limit">;
	adoptFingerprints(targetId: string, rows: StoredFingerprint[]): Promise<boolean>;
	dropIssue(issueId: string, fingerprints: string[]): Promise<void>;
	routeFingerprints(fingerprints: string[], slot: number): Promise<void>;
	useSettings(settings: ShardSettings): Promise<void>;
	activitySessions(distinctIds: string[]): Promise<string[]>;
	forgetActivity(distinctIds: string[], sessions: string[]): Promise<ForgottenVisitors>;
}

/** What the project's object is asked beside its rules, settings, symbols and Cloudflare connection. */
export interface ProjectCalls {
	settleNotices(asks: NoticeAsk[], now: number): Promise<NoticesSettled>;
	/** The project's merges and splits held for this caller, one at a time: a token, or null while another holds them. */
	holdMoves(): Promise<string | null>;
	endMoves(token: string): Promise<void>;
	/** The sessions of the Worker's occurrences kept under these ids. */
	occurrenceSessions(distinctIds: string[]): Promise<string[]>;
	/** The Worker's occurrences under these ids or in these sessions deleted: how many. */
	eraseOccurrences(distinctIds: string[], sessions: string[]): Promise<number>;
}

/**
 * A shard's calls over its tables. The project's buckets it was last given
 * are kept for the bucket they were given in: closed buckets do not change,
 * so a shard asks for them at most once a bucket, and only when an issue may
 * spike with no hour of its own.
 */
export function shardStore(
	tables: () => IssueTables,
	lifecycle: () => LifecycleTables,
	atomically: <T>(write: () => T) => T,
	place: Slot,
	/** Where its notices are kept until said sent (`outbox.ts`); none kept without it. */
	outbox?: () => OutboxTables,
	options: LifecycleStoreOptions = {},
): ShardCalls {
	const base = tableStore(tables, atomically, undefined, lifecycle);
	// Its share of the hour's new issues: the project's, divided by its shards, one at least.
	const perHour = options.issuesPerHour ?? NEW_ISSUES_PER_HOUR;
	const share = perHour > 0 ? Math.max(1, Math.floor(perHour / place.shards)) : 0;
	let project: { bucket: number; rows: ProjectRows } | null = null;
	const projectAt = (now: number) => (project?.bucket === bucketStart(now) ? project.rows : null);
	const keep = (notices: readonly LifecycleNotice[], now: number) => {
		if (outbox && notices.length > 0) outbox().keep(notices, now + NOTICE_GRACE_MS);
	};
	return {
		link: async (items, now, limits) =>
			atomically(() => {
				const linked = linkInShard(
					tables(),
					lifecycle(),
					items,
					now,
					place,
					projectAt(now),
					limits ? share : 0,
				);
				keep(
					linked.outcomes.flatMap((outcome) =>
						"notices" in outcome ? (outcome.notices ?? []) : [],
					),
					now,
				);
				if (!outbox) return linked;
				// A retry of an exception the sink did not take: what its first link set off, again.
				const held = outbox().heldFor(
					items.flatMap((item) => (item.eventId ? [item.eventId] : [])),
					now + NOTICE_GRACE_MS,
				);
				if (held.size === 0) return linked;
				return {
					...linked,
					outcomes: linked.outcomes.map((outcome, k) => {
						const events = held.get(items[k]?.eventId ?? "");
						return events && !("moved" in outcome) && !("over" in outcome)
							? { ...outcome, held: events }
							: outcome;
					}),
				};
			}),
		noticesDone: async (ids) => {
			if (outbox) atomically(() => outbox().forget(ids));
		},
		noticesUnsent: async (events, now) => {
			if (!outbox) return;
			atomically(() => {
				for (const event of events) outbox().later(event.uuid, 1, retryAt(1, now), event);
			});
		},
		noticesHeld: async (held, now) => {
			if (outbox) atomically(() => outbox().hold(held, now + NOTICE_GRACE_MS));
		},
		judgeSpikes: async (asks, rows, now) => {
			const kept: ProjectRows = new Map(
				rows.map((row) => [row.bucket, { exceptions: row.exceptions, issues: row.issues }]),
			);
			project = { bucket: bucketStart(now), rows: kept };
			return atomically(() => {
				const issues = tables();
				const found = asks.map((ask) => {
					const issue = issues.issue(ask.issueId);
					return issue
						? {
								issue,
								fingerprint: ask.fingerprint,
								...(ask.occurrence ? { occurrence: ask.occurrence } : {}),
							}
						: null;
				});
				const candidates = found.filter((one) => one !== null);
				const judged = judgeSpikes(lifecycle(), candidates, kept, now, noticeIdIn(place));
				keep(
					judged.filter((notice) => notice !== null),
					now,
				);
				let next = 0;
				return found.map((one) => (one === null ? null : (judged[next++] ?? null)));
			});
		},
		projectBuckets: async (from) =>
			[...lifecycle().projectBuckets(from)].map(([bucket, row]) => ({ bucket, ...row })),
		issueOfFingerprint: async (fingerprint) => fingerprintIn(tables(), fingerprint, place),
		getIssue: base.getIssue,
		updateIssue: base.updateIssue,
		setStatus: base.setStatus,
		listIssues: base.listIssues,
		fingerprints: base.fingerprints,
		overrides: base.overrides,
		live: base.live,
		spikeEvents: base.spikeEvents,
		incidents: base.incidents,
		issueHour: base.issueHour,
		splitIssue: async (id, fingerprints, now) =>
			atomically(() =>
				splitIssue(tables(), id, fingerprints, now, (at) =>
					issueIdIn(uuidV7(at), place.slot, place.shards, () => uuidV7(at)),
				),
			),
		adoptFingerprints: async (targetId, rows) =>
			atomically(() => adoptFingerprints(tables(), targetId, rows)),
		dropIssue: async (issueId, fingerprints) =>
			atomically(() => dropIssue(tables(), issueId, fingerprints)),
		routeFingerprints: async (fingerprints, slot) =>
			atomically(() => routeFingerprints(tables(), fingerprints, slot, place)),
		useSettings: async (settings) =>
			atomically(() => {
				if (settings.spike) updateSpikeConfig(lifecycle(), settings.spike);
				if (settings.threshold) updateThresholdConfig(lifecycle(), settings.threshold);
			}),
		activitySessions: async (distinctIds) => lifecycle().activitySessions(distinctIds),
		forgetActivity: async (distinctIds, sessions) =>
			atomically(() => lifecycle().forgetVisitors(distinctIds, sessions)),
	};
}

/** How long a caller holds the project's merges and splits before another may: past any move's calls. */
export const MOVES_HELD_MS = 30_000;

/** The project's object's own calls, over its tables. */
export function projectStore(
	lifecycle: () => LifecycleTables,
	cloudflare: () => CloudflareTables,
	atomically: <T>(write: () => T) => T,
	options: LifecycleStoreOptions = {},
): ProjectCalls {
	let held: { token: string; until: number } | null = null;
	return {
		settleNotices: async (asks, now) =>
			atomically(() =>
				settleNotices(
					lifecycle(),
					cloudflare(),
					asks,
					now,
					options.createdPerHour ?? CREATED_NOTICES_PER_HOUR,
					options.thresholdPerHour ?? THRESHOLD_NOTICES_PER_HOUR,
				),
			),
		holdMoves: async () => {
			const at = Date.now();
			if (held && held.until > at) return null;
			held = { token: crypto.randomUUID(), until: at + MOVES_HELD_MS };
			return held.token;
		},
		endMoves: async (token) => {
			if (held?.token === token) held = null;
		},
		occurrenceSessions: async (distinctIds) => cloudflare().occurrenceSessions(distinctIds),
		eraseOccurrences: async (distinctIds, sessions) =>
			atomically(() => cloudflare().eraseOccurrences(distinctIds, sessions)),
	};
}

// ---------------------------------------------------------------------------
// In SQLite, in the project's object and its shards.

/** The issues' own tables, as `SqlTables` reads and writes them. */
export const ISSUE_SCHEMA = `
CREATE TABLE IF NOT EXISTS issues (
	id TEXT PRIMARY KEY,
	status TEXT NOT NULL,
	severity TEXT,
	name TEXT NOT NULL,
	description TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS fingerprints (
	fingerprint TEXT PRIMARY KEY,
	issue_id TEXT NOT NULL,
	version INTEGER NOT NULL,
	first_seen INTEGER NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fingerprints_issue ON fingerprints (issue_id);
CREATE TABLE IF NOT EXISTS fingerprint_routes (
	fingerprint TEXT PRIMARY KEY,
	slot INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS seen_events (
	event_id TEXT PRIMARY KEY,
	issue_id TEXT NOT NULL,
	at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS seen_events_at ON seen_events (at);
`;

const RULES_SCHEMA = `
CREATE TABLE IF NOT EXISTS rules (
	id TEXT PRIMARY KEY,
	kind TEXT NOT NULL,
	doc TEXT NOT NULL
);
`;

type IssueRow = {
	id: string;
	status: string;
	severity: string | null;
	name: string;
	description: string;
	created_at: number;
};

type FingerprintRow = {
	fingerprint: string;
	issue_id: string;
	version: number;
	first_seen: number;
	created_at: number;
};

const issueOf = (row: IssueRow): StoredIssue => ({
	id: row.id,
	status: row.status as IssueStatus,
	severity: SEVERITIES.includes(row.severity as Severity) ? (row.severity as Severity) : null,
	name: row.name,
	description: row.description,
	created_at: row.created_at,
});

export class SqlTables implements IssueTables {
	private readonly sql: SqlStorage;
	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	issue(id: string) {
		const row = this.sql.exec<IssueRow>("SELECT * FROM issues WHERE id = ?", id).toArray()[0];
		return row ? issueOf(row) : null;
	}
	putIssue(issue: StoredIssue) {
		this.sql.exec(
			`INSERT INTO issues (id, status, severity, name, description, created_at) VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET status = excluded.status, severity = excluded.severity,
			 name = excluded.name, description = excluded.description`,
			issue.id,
			issue.status,
			issue.severity,
			issue.name,
			issue.description,
			issue.created_at,
		);
	}
	deleteIssue(id: string) {
		this.sql.exec("DELETE FROM issues WHERE id = ?", id);
	}
	issues() {
		return this.sql.exec<IssueRow>("SELECT * FROM issues").toArray().map(issueOf);
	}
	fingerprint(value: string) {
		return (
			this.sql
				.exec<FingerprintRow>("SELECT * FROM fingerprints WHERE fingerprint = ?", value)
				.toArray()[0] ?? null
		);
	}
	putFingerprint(row: StoredFingerprint) {
		this.sql.exec(
			`INSERT INTO fingerprints (fingerprint, issue_id, version, first_seen, created_at) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (fingerprint) DO UPDATE SET issue_id = excluded.issue_id, version = excluded.version`,
			row.fingerprint,
			row.issue_id,
			row.version,
			row.first_seen,
			row.created_at,
		);
	}
	fingerprintsOf(issueId: string) {
		return this.sql
			.exec<FingerprintRow>(
				"SELECT * FROM fingerprints WHERE issue_id = ? ORDER BY first_seen, fingerprint",
				issueId,
			)
			.toArray();
	}
	fingerprints() {
		return this.sql
			.exec<FingerprintRow>("SELECT * FROM fingerprints ORDER BY first_seen, fingerprint")
			.toArray();
	}
	deleteFingerprint(value: string, issueId: string) {
		this.sql.exec(
			"DELETE FROM fingerprints WHERE fingerprint = ? AND issue_id = ?",
			value,
			issueId,
		);
	}
	route(value: string) {
		const row = this.sql
			.exec<{ slot: number }>("SELECT slot FROM fingerprint_routes WHERE fingerprint = ?", value)
			.toArray()[0];
		return row ? row.slot : null;
	}
	putRoute(value: string, slot: number) {
		this.sql.exec(
			`INSERT INTO fingerprint_routes (fingerprint, slot) VALUES (?, ?)
			 ON CONFLICT (fingerprint) DO UPDATE SET slot = excluded.slot`,
			value,
			slot,
		);
	}
	deleteRoute(value: string) {
		this.sql.exec("DELETE FROM fingerprint_routes WHERE fingerprint = ?", value);
	}
	seenEvent(eventId: string, since: number) {
		const row = this.sql
			.exec<{ issue_id: string }>(
				"SELECT issue_id FROM seen_events WHERE event_id = ? AND at >= ?",
				eventId,
				since,
			)
			.toArray()[0];
		return row ? row.issue_id : null;
	}
	seeEvents(
		events: ReadonlyArray<{ eventId: string; issueId: string }>,
		at: number,
		before: number,
	) {
		for (const { eventId, issueId } of events) {
			this.sql.exec(
				`INSERT INTO seen_events (event_id, issue_id, at) VALUES (?, ?, ?)
				 ON CONFLICT (event_id) DO UPDATE SET issue_id = excluded.issue_id
				 WHERE seen_events.issue_id IN (?, ?)`,
				eventId,
				issueId,
				at,
				OVER_SEEN,
				OVER_KIND_SEEN,
			);
		}
		// Rows are added in time order, so the lowest rowids are the oldest.
		this.sql.exec(
			`DELETE FROM seen_events WHERE at < ?
			 OR rowid <= (SELECT MAX(rowid) FROM seen_events) - ?`,
			before,
			SEEN_EVENTS_KEPT,
		);
	}
	rule(id: string) {
		const row = this.sql
			.exec<{ doc: string }>("SELECT doc FROM rules WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.doc) as StoredRule) : null;
	}
	putRule(rule: StoredRule) {
		this.sql.exec(
			`INSERT INTO rules (id, kind, doc) VALUES (?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET doc = excluded.doc`,
			rule.id,
			rule.kind,
			JSON.stringify(rule),
		);
	}
	deleteRule(id: string) {
		this.sql.exec("DELETE FROM rules WHERE id = ?", id);
	}
	rules() {
		return this.sql
			.exec<{ doc: string }>("SELECT doc FROM rules")
			.toArray()
			.map((row) => JSON.parse(row.doc) as StoredRule);
	}
}

/**
 * The deployment's budgets a project, each 1,000 an hour unless set, none
 * counted at 0 or less: of issue-created notices,
 * `ERROR_TRACKING_NOTIFICATIONS_PER_HOUR`, PostHog's
 * `ERROR_TRACKING_NOTIFICATIONS_RATE_LIMIT_PER_HOUR`; of threshold notices,
 * `ERROR_TRACKING_THRESHOLD_NOTIFICATIONS_PER_HOUR`; and of new issues,
 * `ERROR_TRACKING_NEW_ISSUES_PER_HOUR`, which a shard takes its share of,
 * one at least (`NEW_ISSUES_PER_HOUR`).
 */
export function lifecycleOptionsOf(env: unknown): LifecycleStoreOptions {
	const vars = (env ?? {}) as Record<string, unknown>;
	const perHour = (name: string) => {
		const raw = vars[name];
		const set = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
		return Number.isFinite(set) ? set : undefined;
	};
	const created = perHour("ERROR_TRACKING_NOTIFICATIONS_PER_HOUR");
	const threshold = perHour("ERROR_TRACKING_THRESHOLD_NOTIFICATIONS_PER_HOUR");
	const issues = perHour("ERROR_TRACKING_NEW_ISSUES_PER_HOUR");
	return {
		...(created === undefined ? {} : { createdPerHour: created }),
		...(threshold === undefined ? {} : { thresholdPerHour: threshold }),
		...(issues === undefined ? {} : { issuesPerHour: issues }),
	};
}

/**
 * A project's issues object, or one of its shards (`shards.ts`), as its name
 * says: `issues:<project>` keeps the project's rules, settings, symbol sets,
 * releases, frames, Cloudflare connection and issue-created budget;
 * `issue-shard:<shards>:<slot>:<project>` keeps the issues that live in it,
 * their fingerprints and what is counted of them. One class, so a shard
 * needed no class of its own. Each is asked only its own calls: one asked
 * another's refuses, as what it wrote would never be read.
 */
export class IssuesDO<Env = Cloudflare.Env>
	extends DurableObject<Env>
	implements ShardCalls, ProjectCalls
{
	private ready = false;
	private held: SqlStorage | null = null;
	/** Which shard this is, by its name; null for the project's object. */
	private readonly place: ShardPlace | null = shardOf(this.ctx.id.name);
	private readonly store = tableStore(
		() => new SqlTables(this.sql()),
		(write) => this.ctx.storage.transactionSync(write),
		() => new SqlSymbolTables(this.sql()),
		() => new SqlLifecycleTables(this.sql()),
		this.lifecycleOptions(),
		() => new SqlCloudflareTables(this.sql()),
		() => new SqlDiagnosisTables(this.sql()),
	);
	private shardCalls: ShardCalls | null = null;
	private projectCalls: (IssueStore & ProjectCalls) | null = null;

	/** Its budgets of notices and of new issues: the deployment's (`lifecycleOptionsOf`). */
	protected lifecycleOptions(): LifecycleStoreOptions {
		return lifecycleOptionsOf(this.env);
	}

	/**
	 * Where a shard's alarm sends the notices no Worker said it sent
	 * (`outbox.ts`): the destinations' queue, where the env binds one. A shard
	 * keeps no outbox without it, as nothing would ever send what it kept.
	 */
	protected noticeQueue(): Queue<IssueNoticeMessage> | null {
		return (
			(this.env as { DESTINATIONS_QUEUE?: Queue<IssueNoticeMessage> } | undefined)
				?.DESTINATIONS_QUEUE ?? null
		);
	}

	/**
	 * Told after each of a shard's alarms what its outbox still keeps, for the
	 * deployment's health to hear of a notice waiting `NOTICE_LATE_MS`. Here,
	 * the Worker's log alone.
	 */
	protected async noticesWaiting(left: OutboxState, now: number): Promise<void> {
		if (left && now - left.oldest_at > NOTICE_LATE_MS) {
			console.error("issue notices undelivered for a day", left.waiting);
		}
	}

	/** The object's SQL, held to Cloudflare's limits where its env sets `SQL_LIMITS_STRICT`. */
	private sql(): SqlStorage {
		const sql = (this.held ??= objectSql(this.ctx.storage.sql, this.env));
		if (!this.ready) {
			if (this.place) {
				sql.exec(ISSUE_SCHEMA);
				sql.exec(LIFECYCLE_SCHEMA);
				ensureOutbox(sql);
			} else {
				sql.exec(RULES_SCHEMA);
				sql.exec(SYMBOL_SCHEMA);
				sql.exec(LIFECYCLE_SCHEMA);
				sql.exec(CLOUDFLARE_SCHEMA);
				ensureCloudflareRays(sql);
				sql.exec(DIAGNOSIS_SCHEMA);
			}
			this.ready = true;
		}
		return sql;
	}

	/** A shard's calls; refused in the project's object. */
	private shard(): ShardCalls {
		const place = this.place;
		if (!place) throw new Error("an issue is kept in a shard, not in the project's object");
		return (this.shardCalls ??= shardStore(
			() => new SqlTables(this.sql()),
			() => new SqlLifecycleTables(this.sql()),
			(write) => this.ctx.storage.transactionSync(write),
			place,
			this.noticeQueue() ? () => new SqlOutboxTables(this.sql()) : undefined,
			this.lifecycleOptions(),
		));
	}

	/** Its alarm set for `at`, where none is set sooner: a shard's outbox's next send. */
	private async wake(at: number): Promise<void> {
		const set = await this.ctx.storage.getAlarm();
		if (set === null || set > at) await this.ctx.storage.setAlarm(at);
	}

	/** Its alarm, set where a notice was kept, there being an outbox. */
	private async kept(notices: number, now: number): Promise<void> {
		if (notices > 0 && this.noticeQueue()) await this.wake(now + NOTICE_GRACE_MS);
	}

	/**
	 * A shard's alarm: the notices its outbox keeps that are due sent to the
	 * destinations' queue, and the alarm set again for the next.
	 */
	override async alarm(): Promise<void> {
		const place = this.place;
		const queue = this.noticeQueue();
		if (!place || !queue) return;
		const now = Date.now();
		const drained = await drainOutbox(
			new SqlOutboxTables(this.sql()),
			async (event) =>
				void (await queue.send({ kind: ISSUE_NOTICE_MESSAGE, project: place.project, event })),
			now,
		);
		if (drained.left) await this.wake(Math.max(drained.left.next_at, now + 1_000));
		await this.noticesWaiting(drained.left, now);
	}

	/** The project's object's calls; refused in a shard. */
	private project(): IssueStore & ProjectCalls {
		if (this.place) throw new Error("a shard keeps issues, not the project's own");
		return (this.projectCalls ??= {
			...this.store,
			...projectStore(
				() => new SqlLifecycleTables(this.sql()),
				() => new SqlCloudflareTables(this.sql()),
				(write) => this.ctx.storage.transactionSync(write),
				this.lifecycleOptions(),
			),
		});
	}

	// A shard's.

	async link(items: LinkItem[], now: number, limits?: boolean) {
		const linked = await this.shard().link(items, now, limits);
		await this.kept(
			linked.outcomes.reduce(
				(sum, outcome) => sum + ("notices" in outcome ? (outcome.notices?.length ?? 0) : 0),
				0,
			),
			now,
		);
		return linked;
	}
	async judgeSpikes(asks: SpikeAsk[], project: ProjectRow[], now: number) {
		const judged = await this.shard().judgeSpikes(asks, project, now);
		await this.kept(judged.filter((notice) => notice !== null).length, now);
		return judged;
	}
	noticesDone(ids: string[]) {
		return this.shard().noticesDone(ids);
	}
	noticesUnsent(events: LifecycleInternalEvent[], now: number) {
		return this.shard().noticesUnsent(events, now);
	}
	async noticesHeld(held: HeldNotice[], now: number) {
		await this.shard().noticesHeld(held, now);
		await this.kept(held.length, now);
	}
	projectBuckets(from: number) {
		return this.shard().projectBuckets(from);
	}
	issueOfFingerprint(fingerprint: string) {
		return this.shard().issueOfFingerprint(fingerprint);
	}
	getIssue(id: string) {
		return this.shard().getIssue(id);
	}
	updateIssue(id: string, change: IssueChange) {
		return this.shard().updateIssue(id, change);
	}
	setStatus(ids: string[], status: IssueStatus) {
		return this.shard().setStatus(ids, status);
	}
	listIssues() {
		return this.shard().listIssues();
	}
	fingerprints(issueId?: string) {
		return this.shard().fingerprints(issueId);
	}
	overrides() {
		return this.shard().overrides();
	}
	live(issueIds: string[], now: number, since?: number) {
		return this.shard().live(issueIds, now, since);
	}
	incidents(limit: number, issueId?: string) {
		return this.shard().incidents(limit, issueId);
	}
	issueHour(hour: number) {
		return this.shard().issueHour(hour);
	}
	recordDrift(hour: number, rows: Drift[], now: number) {
		return this.project().recordDrift(hour, rows, now);
	}
	drift(limit: number) {
		return this.project().drift(limit);
	}
	reconcileFrom(now: number) {
		return this.project().reconcileFrom(now);
	}
	spikeEvents(query: SpikeEventsQuery) {
		return this.shard().spikeEvents(query);
	}
	splitIssue(id: string, fingerprints: SplitFingerprint[], now: number) {
		return this.shard().splitIssue(id, fingerprints, now);
	}
	adoptFingerprints(targetId: string, rows: StoredFingerprint[]) {
		return this.shard().adoptFingerprints(targetId, rows);
	}
	dropIssue(issueId: string, fingerprints: string[]) {
		return this.shard().dropIssue(issueId, fingerprints);
	}
	routeFingerprints(fingerprints: string[], slot: number) {
		return this.shard().routeFingerprints(fingerprints, slot);
	}
	useSettings(settings: ShardSettings) {
		return this.shard().useSettings(settings);
	}
	activitySessions(distinctIds: string[]) {
		return this.shard().activitySessions(distinctIds);
	}
	forgetActivity(distinctIds: string[], sessions: string[]) {
		return this.shard().forgetActivity(distinctIds, sessions);
	}

	// The project's object's.

	settleNotices(asks: NoticeAsk[], now: number) {
		return this.project().settleNotices(asks, now);
	}
	holdMoves() {
		return this.project().holdMoves();
	}
	endMoves(token: string) {
		return this.project().endMoves(token);
	}
	occurrenceSessions(distinctIds: string[]) {
		return this.project().occurrenceSessions(distinctIds);
	}
	eraseOccurrences(distinctIds: string[], sessions: string[]) {
		return this.project().eraseOccurrences(distinctIds, sessions);
	}
	spikeConfig() {
		return this.project().spikeConfig();
	}
	updateSpikeConfig(change: Partial<SpikeDetectionConfig>) {
		return this.project().updateSpikeConfig(change);
	}
	thresholdConfig() {
		return this.project().thresholdConfig();
	}
	updateThresholdConfig(change: Partial<ThresholdConfig>) {
		return this.project().updateThresholdConfig(change);
	}
	rules() {
		return this.project().rules();
	}
	createRule(kind: RuleKind, fields: RuleFields, now: number) {
		return this.project().createRule(kind, fields, now);
	}
	updateRule(kind: RuleKind, id: string, change: RuleChange, now: number) {
		return this.project().updateRule(kind, id, change, now);
	}
	deleteRule(kind: RuleKind, id: string) {
		return this.project().deleteRule(kind, id);
	}
	reorderRules(kind: RuleKind, orders: Record<string, number>, now: number) {
		return this.project().reorderRules(kind, orders, now);
	}
	lookupSymbolSets(refs: string[], now: number) {
		return this.project().lookupSymbolSets(refs, now);
	}
	saveFetchedSymbolSet(ref: string, storageKey: string, contentHash: string, now: number) {
		return this.project().saveFetchedSymbolSet(ref, storageKey, contentHash, now);
	}
	saveSymbolSetFailure(ref: string, reason: string, now: number) {
		return this.project().saveSymbolSetFailure(ref, reason, now);
	}
	deleteSymbolSet(id: string) {
		return this.project().deleteSymbolSet(id);
	}
	framesFor(rawIds: string[]) {
		return this.project().framesFor(rawIds);
	}
	prefetch(rawIds: string[], releases: ReleaseLookup) {
		return this.project().prefetch(rawIds, releases);
	}
	saveFrames(rows: StoredFrame[]) {
		return this.project().saveFrames(rows);
	}
	checkUploads(uploads: SymbolSetUpload[], force: boolean, skip: boolean, now: number) {
		return this.project().checkUploads(uploads, force, skip, now);
	}
	startUploads(
		uploads: SymbolSetUpload[],
		force: boolean,
		skip: boolean,
		now: number,
		minted: Array<{ storageKey: string; tokenHash: string }>,
	) {
		return this.project().startUploads(uploads, force, skip, now, minted);
	}
	uploadTarget(id: string, tokenHash: string, now: number) {
		return this.project().uploadTarget(id, tokenHash, now);
	}
	finishUploads(hashes: Record<string, string>, sizes: Record<string, number | null>) {
		return this.project().finishUploads(hashes, sizes);
	}
	symbolSets() {
		return this.project().symbolSets();
	}
	symbolSet(id: string) {
		return this.project().symbolSet(id);
	}
	mintDownload(id: string, tokenHash: string, now: number) {
		return this.project().mintDownload(id, tokenHash, now);
	}
	downloadTarget(id: string, tokenHash: string, now: number) {
		return this.project().downloadTarget(id, tokenHash, now);
	}
	releases() {
		return this.project().releases();
	}
	release(id: string) {
		return this.project().release(id);
	}
	releaseByHash(hashId: string) {
		return this.project().releaseByHash(hashId);
	}
	createRelease(fields: ReleaseFields, now: number) {
		return this.project().createRelease(fields, now);
	}
	updateRelease(id: string, fields: ReleaseFields) {
		return this.project().updateRelease(id, fields);
	}
	deleteRelease(id: string) {
		return this.project().deleteRelease(id);
	}
	batchGetFrames(rawIds: string[] | undefined, symbolSetId: string | undefined, limit: number) {
		return this.project().batchGetFrames(rawIds, symbolSetId, limit);
	}
	sweepSymbolSets(now: number, limit: number) {
		return this.project().sweepSymbolSets(now, limit);
	}
	cloudflareConnection() {
		return this.project().cloudflareConnection();
	}
	diagnosisConfig() {
		return this.project().diagnosisConfig();
	}
	updateDiagnosisConfig(change: Partial<DiagnosisConfig>) {
		return this.project().updateDiagnosisConfig(change);
	}
	claimDiagnosis(ask: DiagnosisAsk, now: number) {
		return this.project().claimDiagnosis(ask, now);
	}
	finishDiagnosis(diagnosis: Diagnosis) {
		return this.project().finishDiagnosis(diagnosis);
	}
	diagnosis(issueId: string) {
		return this.project().diagnosis(issueId);
	}
	diagnosisDay(now: number) {
		return this.project().diagnosisDay(now);
	}
	eraseDiagnoses(ids: string[]) {
		return this.project().eraseDiagnoses(ids);
	}
	keepAlertExceptions(alerts: Record<string, unknown>[], now: number) {
		return this.project().keepAlertExceptions(alerts, now);
	}
	alertException(issueId: string) {
		return this.project().alertException(issueId);
	}
	putCloudflareConnection(connection: CloudflareConnection) {
		return this.project().putCloudflareConnection(connection);
	}
	deleteCloudflareConnection() {
		return this.project().deleteCloudflareConnection();
	}
	claimCloudflareDelivery(id: string, now: number) {
		return this.project().claimCloudflareDelivery(id, now);
	}
	releaseCloudflareDelivery(id: string) {
		return this.project().releaseCloudflareDelivery(id);
	}
	noteCloudflareRead(error: string | null, now: number) {
		return this.project().noteCloudflareRead(error, now);
	}
	unseenCloudflareOccurrences(ids: string[]) {
		return this.project().unseenCloudflareOccurrences(ids);
	}
	keepCloudflareOccurrences(rows: CloudflareOccurrenceRow[], now: number) {
		return this.project().keepCloudflareOccurrences(rows, now);
	}
	cloudflareOccurrences(query: CloudflareOccurrenceQuery) {
		return this.project().cloudflareOccurrences(query);
	}

	// Safe to run again where the runtime cannot tell a call arrived: `link`,
	// which answers an event it linked before with its issue, counting nothing
	// again, and reads. Not the claims (a diagnosis's, a Cloudflare delivery's),
	// whose second run would find the first's claim and refuse.
	static {
		const p = this.prototype;
		retryable(
			p.link,
			p.projectBuckets,
			p.issueOfFingerprint,
			p.getIssue,
			p.listIssues,
			p.fingerprints,
			p.overrides,
			p.live,
			p.incidents,
			p.issueHour,
			p.drift,
			p.spikeEvents,
			p.activitySessions,
			p.occurrenceSessions,
			p.spikeConfig,
			p.thresholdConfig,
			p.rules,
			p.framesFor,
			p.symbolSets,
			p.symbolSet,
			p.releases,
			p.release,
			p.releaseByHash,
			p.batchGetFrames,
			p.cloudflareConnection,
			p.diagnosisConfig,
			p.diagnosis,
			p.diagnosisDay,
			p.alertException,
			p.cloudflareOccurrences,
		);
	}
}

// ---------------------------------------------------------------------------
// In memory, for tests that do not need workerd.

export class MapIssueTables implements IssueTables {
	readonly issueRows = new Map<string, StoredIssue>();
	readonly fingerprintRows = new Map<string, StoredFingerprint>();
	readonly routeRows = new Map<string, number>();
	/** In the order seen, as SQLite's rowids keep them. */
	readonly seenRows = new Map<string, { issueId: string; at: number }>();
	readonly ruleRows = new Map<string, StoredRule>();

	issue(id: string) {
		const found = this.issueRows.get(id);
		return found ? structuredClone(found) : null;
	}
	putIssue(issue: StoredIssue) {
		this.issueRows.set(issue.id, structuredClone(issue));
	}
	deleteIssue(id: string) {
		this.issueRows.delete(id);
	}
	issues() {
		return [...this.issueRows.values()].map((issue) => structuredClone(issue));
	}
	fingerprint(value: string) {
		const found = this.fingerprintRows.get(value);
		return found ? { ...found } : null;
	}
	putFingerprint(row: StoredFingerprint) {
		const kept = this.fingerprintRows.get(row.fingerprint);
		// As the SQL's upsert: a fingerprint keeps when it was first seen and made.
		this.fingerprintRows.set(
			row.fingerprint,
			kept ? { ...kept, issue_id: row.issue_id, version: row.version } : { ...row },
		);
	}
	fingerprintsOf(issueId: string) {
		return this.fingerprints().filter((row) => row.issue_id === issueId);
	}
	fingerprints() {
		return [...this.fingerprintRows.values()]
			.map((row) => ({ ...row }))
			.sort(
				(a, b) =>
					a.first_seen - b.first_seen ||
					(a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0),
			);
	}
	deleteFingerprint(value: string, issueId: string) {
		if (this.fingerprintRows.get(value)?.issue_id === issueId) this.fingerprintRows.delete(value);
	}
	route(value: string) {
		return this.routeRows.get(value) ?? null;
	}
	seenEvent(eventId: string, since: number) {
		const row = this.seenRows.get(eventId);
		return row && row.at >= since ? row.issueId : null;
	}
	seeEvents(
		events: ReadonlyArray<{ eventId: string; issueId: string }>,
		at: number,
		before: number,
	) {
		for (const { eventId, issueId } of events) {
			const kept = this.seenRows.get(eventId);
			if (!kept) this.seenRows.set(eventId, { issueId, at });
			else if (kept.issueId === OVER_SEEN || kept.issueId === OVER_KIND_SEEN)
				kept.issueId = issueId;
		}
		let over = this.seenRows.size - SEEN_EVENTS_KEPT;
		for (const [eventId, row] of this.seenRows) {
			if (row.at >= before && over <= 0) break;
			this.seenRows.delete(eventId);
			over--;
		}
	}
	putRoute(value: string, slot: number) {
		this.routeRows.set(value, slot);
	}
	deleteRoute(value: string) {
		this.routeRows.delete(value);
	}
	rule(id: string) {
		const found = this.ruleRows.get(id);
		return found ? structuredClone(found) : null;
	}
	putRule(rule: StoredRule) {
		this.ruleRows.set(rule.id, structuredClone(rule));
	}
	deleteRule(id: string) {
		this.ruleRows.delete(id);
	}
	rules() {
		return [...this.ruleRows.values()].map((rule) => structuredClone(rule));
	}
}

/** An `IssueStore` in memory, its tables open to tests. */
export function memoryIssueStore(options: LifecycleStoreOptions = {}): IssueStore & {
	tables: IssueTables;
	symbols: MapSymbolTables;
	lifecycle: MapLifecycleTables;
	cloudflare: MapCloudflareTables;
} {
	const tables = new MapIssueTables();
	const symbols = new MapSymbolTables();
	const lifecycle = new MapLifecycleTables();
	const cloudflare = new MapCloudflareTables();
	return {
		...tableStore(
			() => tables,
			(write) => write(),
			() => symbols,
			() => lifecycle,
			options,
			() => cloudflare,
		),
		tables,
		symbols,
		lifecycle,
		cloudflare,
	};
}
