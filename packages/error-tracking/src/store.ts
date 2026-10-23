/**
 * A project's issues, where they are kept: one Durable Object per project,
 * its SQLite holding each issue, the fingerprints that are in it, and the
 * project's error tracking rules (PostHog's `posthog_errortrackingissue`,
 * `…issuefingerprintv2` and `…rule` tables at `6e7cc9f`).
 *
 * - **Ingest links** each new exception's fingerprint to its issue in one
 *   call per batch: a new fingerprint makes an issue, a resolved issue is
 *   reopened, and a suppressed one drops the event. One object per project
 *   is one writer, so two events of a new fingerprint make one issue.
 * - **A merge or a split moves fingerprints**, each move counted in the
 *   fingerprint's `version`. An event keeps the issue it was linked to;
 *   questions read the moved fingerprints' issues from here (`overrides`).
 *
 * The operations are written once, over the tables (`IssueTables`), which
 * SQLite keeps in the object and maps keep in memory for tests.
 */

import { DurableObject } from "cloudflare:workers";
import { objectSql } from "@plovent/schema";
import {
	CLOUDFLARE_SCHEMA,
	type CloudflareConnection,
	type CloudflareOccurrenceQuery,
	type CloudflareOccurrenceRow,
	type CloudflareStore,
	cloudflareStore,
	type CloudflareTables,
	MapCloudflareTables,
	SqlCloudflareTables,
} from "./cloudflare.ts";
import { type Severity, SEVERITIES, uuidV7 } from "./exceptions.ts";
import {
	type IssueActivity,
	LIFECYCLE_SCHEMA,
	type LifecycleNotice,
	type LifecycleTables,
	lifecycleOf,
	type Linked,
	type LiveCounts,
	liveCounts,
	MapLifecycleTables,
	type Occurrence,
	type ServerOccurrence,
	type SpikeDetectionConfig,
	spikeConfigOf,
	type SpikeEvent,
	SqlLifecycleTables,
	type ThresholdConfig,
	thresholdConfigOf,
	updateSpikeConfig,
	updateThresholdConfig,
} from "./lifecycle.ts";
import type { LinkItem, LinkOutcome } from "./process.ts";
import { type RuleKind, ruleOrder, type StoredRule } from "./rules.ts";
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

export type MergeResult = "merged" | "no_source_issues";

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

/** Each item's outcome, with the issue as its link left it: `linkFingerprints`'s work. */
function linkTracked(
	tables: IssueTables,
	items: readonly LinkItem[],
	now: number,
): Array<{ outcome: LinkOutcome; issue: StoredIssue }> {
	return items.map((item) => {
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
	});
}

/** How the store makes notices: the issue-created budget, and new notices' ids. */
export interface LifecycleStoreOptions {
	/** Issue-created notices a project may send an hour (PostHog's 1,000); none counted at 0 or less. */
	createdPerHour?: number;
}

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
	const tracked = linkTracked(tables, items, now);
	const linked: Linked[] = tracked.map(({ outcome, issue }, index) => {
		const item = items[index] as LinkItem;
		return {
			issue,
			fingerprint: item.fingerprint,
			created: outcome.created === true,
			reopened: outcome.reopened === true,
			suppressed: outcome.suppressed,
			occurredAt: item.firstSeen,
			...(item.occurrence ? { occurrence: item.occurrence } : {}),
		};
	});
	const notices = lifecycleOf(lifecycle, linked, now, {
		...(options.createdPerHour === undefined ? {} : { createdPerHour: options.createdPerHour }),
		uuid: (at) => uuidV7(at),
	});
	return tracked.map(({ outcome }, index) => {
		const said = notices[index] ?? [];
		if (said.length === 0) return outcome;
		// Joined once an item, and only where it set something off.
		const joined = joinServer?.(said[0]?.occurrence, now) ?? [];
		const withServer: LifecycleNotice[] =
			joined.length > 0 ? said.map((notice) => ({ ...notice, server_occurrences: joined })) : said;
		return { ...outcome, notices: withServer };
	});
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
	for (const source of sources) {
		move(tables, tables.fingerprintsOf(source.id), target.id);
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
 * issues' ids; null when there is no such issue.
 */
export function splitIssue(
	tables: IssueTables,
	id: string,
	fingerprints: readonly SplitFingerprint[],
	now: number,
): string[] | null {
	const issue = tables.issue(id);
	if (!issue) return null;
	const owned = new Map(tables.fingerprintsOf(id).map((row) => [row.fingerprint, row]));
	const made: string[] = [];
	for (const requested of fingerprints) {
		const row = owned.get(requested.fingerprint);
		if (!row) continue;
		owned.delete(requested.fingerprint);
		const split: StoredIssue = {
			id: uuidV7(now),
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
}

export interface IssueStore extends SymbolStore, CloudflareStore {
	link(items: readonly LinkItem[], now: number): Promise<LinkOutcome[]>;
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
	/** Each issue's counts and latest occurrence as the object saw them arrive. */
	live(issueIds: readonly string[], now: number): Promise<Record<string, IssueLive>>;
	listIssues(): Promise<IssueView[]>;
	getIssue(id: string): Promise<IssueView | null>;
	/** The issue a fingerprint is in now; null when no issue has it. */
	issueOfFingerprint(fingerprint: string): Promise<string | null>;
	updateIssue(id: string, change: IssueChange): Promise<IssueView | null>;
	mergeIssues(targetId: string, sourceIds: readonly string[]): Promise<MergeResult | null>;
	splitIssue(
		id: string,
		fingerprints: readonly SplitFingerprint[],
		now: number,
	): Promise<string[] | null>;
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
export function spikeEventsOf(
	all: readonly SpikeEvent[],
	query: SpikeEventsQuery,
): { results: SpikeEvent[]; count: number } {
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

/** The store over a set of tables, each write done whole. */
export function tableStore(
	tables: () => IssueTables,
	atomically: <T>(write: () => T) => T,
	symbols: () => SymbolTables = () => new MapSymbolTables(),
	lifecycle: () => LifecycleTables = () => new MapLifecycleTables(),
	options: LifecycleStoreOptions = {},
	cloudflare: () => CloudflareTables = () => new MapCloudflareTables(),
): IssueStore {
	return {
		...symbolStore(symbols, atomically),
		...cloudflareStore(cloudflare, atomically),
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
				return { cloudflare_occurrences, ...forgotten };
			}),
		spikeConfig: async () => spikeConfigOf(lifecycle()),
		updateSpikeConfig: async (change) => atomically(() => updateSpikeConfig(lifecycle(), change)),
		thresholdConfig: async () => thresholdConfigOf(lifecycle()),
		updateThresholdConfig: async (change) =>
			atomically(() => updateThresholdConfig(lifecycle(), change)),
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
		live: async (issueIds, now) => {
			const kept = lifecycle();
			const counts = liveCounts(kept, issueIds, now);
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
// In SQLite, in the project's object.

const SCHEMA = `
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

class SqlTables implements IssueTables {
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
 * The deployment's budget of issue-created notices a project:
 * `ERROR_TRACKING_NOTIFICATIONS_PER_HOUR`, PostHog's
 * `ERROR_TRACKING_NOTIFICATIONS_RATE_LIMIT_PER_HOUR`, 1,000 unless set.
 */
function lifecycleOptionsOf(env: unknown): LifecycleStoreOptions {
	const raw = (env as { ERROR_TRACKING_NOTIFICATIONS_PER_HOUR?: unknown } | undefined)
		?.ERROR_TRACKING_NOTIFICATIONS_PER_HOUR;
	const perHour = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
	return Number.isFinite(perHour) ? { createdPerHour: perHour } : {};
}

/** A project's issues object. */
export class IssuesDO<Env = Cloudflare.Env> extends DurableObject<Env> {
	private ready = false;
	private held: SqlStorage | null = null;
	private readonly store = tableStore(
		() => new SqlTables(this.sql()),
		(write) => this.ctx.storage.transactionSync(write),
		() => new SqlSymbolTables(this.sql()),
		() => new SqlLifecycleTables(this.sql()),
		this.lifecycleOptions(),
		() => new SqlCloudflareTables(this.sql()),
	);

	/** Its budget of issue-created notices: the deployment's (`lifecycleOptionsOf`). */
	protected lifecycleOptions(): LifecycleStoreOptions {
		return lifecycleOptionsOf(this.env);
	}

	/** The object's SQL, held to Cloudflare's limits where its env sets `SQL_LIMITS_STRICT`. */
	private sql(): SqlStorage {
		const sql = (this.held ??= objectSql(this.ctx.storage.sql, this.env));
		if (!this.ready) {
			sql.exec(SCHEMA);
			sql.exec(SYMBOL_SCHEMA);
			sql.exec(LIFECYCLE_SCHEMA);
			sql.exec(CLOUDFLARE_SCHEMA);
			this.ready = true;
		}
		return sql;
	}

	link(items: LinkItem[], now: number) {
		return this.store.link(items, now);
	}
	spikeConfig() {
		return this.store.spikeConfig();
	}
	updateSpikeConfig(change: Partial<SpikeDetectionConfig>) {
		return this.store.updateSpikeConfig(change);
	}
	thresholdConfig() {
		return this.store.thresholdConfig();
	}
	updateThresholdConfig(change: Partial<ThresholdConfig>) {
		return this.store.updateThresholdConfig(change);
	}
	spikeEvents(query: SpikeEventsQuery) {
		return this.store.spikeEvents(query);
	}
	live(issueIds: string[], now: number) {
		return this.store.live(issueIds, now);
	}
	listIssues() {
		return this.store.listIssues();
	}
	getIssue(id: string) {
		return this.store.getIssue(id);
	}
	issueOfFingerprint(fingerprint: string) {
		return this.store.issueOfFingerprint(fingerprint);
	}
	updateIssue(id: string, change: IssueChange) {
		return this.store.updateIssue(id, change);
	}
	mergeIssues(targetId: string, sourceIds: string[]) {
		return this.store.mergeIssues(targetId, sourceIds);
	}
	splitIssue(id: string, fingerprints: SplitFingerprint[], now: number) {
		return this.store.splitIssue(id, fingerprints, now);
	}
	setStatus(ids: string[], status: IssueStatus) {
		return this.store.setStatus(ids, status);
	}
	fingerprints(issueId?: string) {
		return this.store.fingerprints(issueId);
	}
	overrides() {
		return this.store.overrides();
	}
	rules() {
		return this.store.rules();
	}
	createRule(kind: RuleKind, fields: RuleFields, now: number) {
		return this.store.createRule(kind, fields, now);
	}
	updateRule(kind: RuleKind, id: string, change: RuleChange, now: number) {
		return this.store.updateRule(kind, id, change, now);
	}
	deleteRule(kind: RuleKind, id: string) {
		return this.store.deleteRule(kind, id);
	}
	reorderRules(kind: RuleKind, orders: Record<string, number>, now: number) {
		return this.store.reorderRules(kind, orders, now);
	}
	lookupSymbolSets(refs: string[], now: number) {
		return this.store.lookupSymbolSets(refs, now);
	}
	saveFetchedSymbolSet(ref: string, storageKey: string, contentHash: string, now: number) {
		return this.store.saveFetchedSymbolSet(ref, storageKey, contentHash, now);
	}
	saveSymbolSetFailure(ref: string, reason: string, now: number) {
		return this.store.saveSymbolSetFailure(ref, reason, now);
	}
	deleteSymbolSet(id: string) {
		return this.store.deleteSymbolSet(id);
	}
	framesFor(rawIds: string[]) {
		return this.store.framesFor(rawIds);
	}
	prefetch(rawIds: string[], releases: ReleaseLookup) {
		return this.store.prefetch(rawIds, releases);
	}
	saveFrames(rows: StoredFrame[]) {
		return this.store.saveFrames(rows);
	}
	checkUploads(uploads: SymbolSetUpload[], force: boolean, skip: boolean, now: number) {
		return this.store.checkUploads(uploads, force, skip, now);
	}
	startUploads(
		uploads: SymbolSetUpload[],
		force: boolean,
		skip: boolean,
		now: number,
		minted: Array<{ storageKey: string; tokenHash: string }>,
	) {
		return this.store.startUploads(uploads, force, skip, now, minted);
	}
	uploadTarget(id: string, tokenHash: string, now: number) {
		return this.store.uploadTarget(id, tokenHash, now);
	}
	finishUploads(hashes: Record<string, string>, sizes: Record<string, number | null>) {
		return this.store.finishUploads(hashes, sizes);
	}
	symbolSets() {
		return this.store.symbolSets();
	}
	symbolSet(id: string) {
		return this.store.symbolSet(id);
	}
	mintDownload(id: string, tokenHash: string, now: number) {
		return this.store.mintDownload(id, tokenHash, now);
	}
	downloadTarget(id: string, tokenHash: string, now: number) {
		return this.store.downloadTarget(id, tokenHash, now);
	}
	releases() {
		return this.store.releases();
	}
	release(id: string) {
		return this.store.release(id);
	}
	releaseByHash(hashId: string) {
		return this.store.releaseByHash(hashId);
	}
	createRelease(fields: ReleaseFields, now: number) {
		return this.store.createRelease(fields, now);
	}
	updateRelease(id: string, fields: ReleaseFields) {
		return this.store.updateRelease(id, fields);
	}
	deleteRelease(id: string) {
		return this.store.deleteRelease(id);
	}
	batchGetFrames(rawIds: string[] | undefined, symbolSetId: string | undefined, limit: number) {
		return this.store.batchGetFrames(rawIds, symbolSetId, limit);
	}
	sweepSymbolSets(now: number, limit: number) {
		return this.store.sweepSymbolSets(now, limit);
	}
	cloudflareConnection() {
		return this.store.cloudflareConnection();
	}
	putCloudflareConnection(connection: CloudflareConnection) {
		return this.store.putCloudflareConnection(connection);
	}
	deleteCloudflareConnection() {
		return this.store.deleteCloudflareConnection();
	}
	claimCloudflareDelivery(id: string, now: number) {
		return this.store.claimCloudflareDelivery(id, now);
	}
	releaseCloudflareDelivery(id: string) {
		return this.store.releaseCloudflareDelivery(id);
	}
	noteCloudflareRead(error: string | null, now: number) {
		return this.store.noteCloudflareRead(error, now);
	}
	unseenCloudflareOccurrences(ids: string[]) {
		return this.store.unseenCloudflareOccurrences(ids);
	}
	keepCloudflareOccurrences(rows: CloudflareOccurrenceRow[], now: number) {
		return this.store.keepCloudflareOccurrences(rows, now);
	}
	eraseVisitors(distinctIds: string[]) {
		return this.store.eraseVisitors(distinctIds);
	}
	cloudflareOccurrences(query: CloudflareOccurrenceQuery) {
		return this.store.cloudflareOccurrences(query);
	}
}

/** A project's issues object, as an `IssueStore`. */
export function objectIssueStore(
	namespace: DurableObjectNamespace<IssuesDO>,
	project: string,
): IssueStore {
	const stub = () => namespace.getByName(`issues:${project}`);
	return {
		link: async (items, now) =>
			(await stub().link(structuredClone([...items]), now)) as LinkOutcome[],
		eraseVisitors: async (distinctIds) =>
			(await stub().eraseVisitors([...distinctIds])) as ErasedVisitors,
		spikeConfig: async () => (await stub().spikeConfig()) as SpikeDetectionConfig,
		updateSpikeConfig: async (change) =>
			(await stub().updateSpikeConfig({ ...change })) as SpikeDetectionConfig,
		thresholdConfig: async () => (await stub().thresholdConfig()) as ThresholdConfig,
		updateThresholdConfig: async (change) =>
			(await stub().updateThresholdConfig({ ...change })) as ThresholdConfig,
		spikeEvents: async (query) =>
			(await stub().spikeEvents(structuredClone(query))) as {
				results: NamedSpikeEvent[];
				count: number;
			},
		live: async (issueIds, now) =>
			(await stub().live([...issueIds], now)) as Record<string, IssueLive>,
		listIssues: async () => (await stub().listIssues()) as IssueView[],
		getIssue: async (id) => (await stub().getIssue(id)) as IssueView | null,
		issueOfFingerprint: async (fingerprint) =>
			(await stub().issueOfFingerprint(fingerprint)) as string | null,
		updateIssue: async (id, change) =>
			(await stub().updateIssue(id, { ...change })) as IssueView | null,
		mergeIssues: async (targetId, sourceIds) =>
			(await stub().mergeIssues(targetId, [...sourceIds])) as MergeResult | null,
		splitIssue: async (id, fingerprints, now) =>
			(await stub().splitIssue(id, structuredClone([...fingerprints]), now)) as string[] | null,
		setStatus: async (ids, status) => (await stub().setStatus([...ids], status)) as string[],
		fingerprints: async (issueId) => (await stub().fingerprints(issueId)) as StoredFingerprint[],
		overrides: async () =>
			(await stub().overrides()) as Array<{ fingerprint: string; issue_id: string }>,
		rules: async () => (await stub().rules()) as StoredRule[],
		createRule: async (kind, fields, now) =>
			(await stub().createRule(kind, structuredClone(fields), now)) as StoredRule,
		updateRule: async (kind, id, change, now) =>
			(await stub().updateRule(kind, id, structuredClone(change), now)) as StoredRule | null,
		deleteRule: async (kind, id) => await stub().deleteRule(kind, id),
		reorderRules: async (kind, orders, now) => await stub().reorderRules(kind, { ...orders }, now),
		lookupSymbolSets: async (refs, now) =>
			(await stub().lookupSymbolSets([...refs], now)) as Record<string, StoredSymbolSet>,
		saveFetchedSymbolSet: async (ref, storageKey, contentHash, now) =>
			(await stub().saveFetchedSymbolSet(ref, storageKey, contentHash, now)) as {
				saved: boolean;
				id?: string;
			},
		saveSymbolSetFailure: async (ref, reason, now) =>
			await stub().saveSymbolSetFailure(ref, reason, now),
		deleteSymbolSet: async (id) => (await stub().deleteSymbolSet(id)) as string | null | undefined,
		framesFor: async (rawIds) =>
			(await stub().framesFor([...rawIds])) as Record<string, StoredFrame[]>,
		prefetch: async (rawIds, releases) =>
			(await stub().prefetch([...rawIds], structuredClone(releases))) as Prefetched,
		saveFrames: async (rows) => await stub().saveFrames(structuredClone([...rows])),
		checkUploads: async (uploads, force, skip, now) =>
			(await stub().checkUploads(structuredClone([...uploads]), force, skip, now)) as
				| { chunk_ids_to_upload: string[] }
				| UploadRefusal,
		startUploads: async (uploads, force, skip, now, minted) =>
			(await stub().startUploads(structuredClone([...uploads]), force, skip, now, [...minted])) as
				| Record<string, StartedUpload>
				| UploadRefusal,
		uploadTarget: async (id, tokenHash, now) =>
			(await stub().uploadTarget(id, tokenHash, now)) as {
				storage_key: string;
				content_length: number | null;
			} | null,
		finishUploads: async (hashes, sizes) =>
			(await stub().finishUploads({ ...hashes }, { ...sizes })) as
				| { deleted?: string | null }
				| (UploadRefusal & { deleted?: string | null }),
		symbolSets: async () => (await stub().symbolSets()) as StoredSymbolSet[],
		symbolSet: async (id) => (await stub().symbolSet(id)) as StoredSymbolSet | null,
		mintDownload: async (id, tokenHash, now) =>
			(await stub().mintDownload(id, tokenHash, now)) as string | null | undefined,
		downloadTarget: async (id, tokenHash, now) =>
			(await stub().downloadTarget(id, tokenHash, now)) as string | null,
		releases: async () => (await stub().releases()) as StoredRelease[],
		release: async (id) => (await stub().release(id)) as StoredRelease | null,
		releaseByHash: async (hashId) => (await stub().releaseByHash(hashId)) as StoredRelease | null,
		createRelease: async (fields, now) =>
			(await stub().createRelease(structuredClone(fields), now)) as StoredRelease | HashInUse,
		updateRelease: async (id, fields) =>
			(await stub().updateRelease(id, structuredClone(fields))) as StoredRelease | null | HashInUse,
		deleteRelease: async (id) => (await stub().deleteRelease(id)) as string[] | null,
		sweepSymbolSets: async (now, limit) => (await stub().sweepSymbolSets(now, limit)) as string[],
		batchGetFrames: async (rawIds, symbolSetId, limit) =>
			(await stub().batchGetFrames(
				rawIds ? [...rawIds] : undefined,
				symbolSetId,
				limit,
			)) as StoredFrame[],
		cloudflareConnection: async () =>
			(await stub().cloudflareConnection()) as CloudflareConnection | null,
		putCloudflareConnection: async (connection) =>
			await stub().putCloudflareConnection(structuredClone(connection)),
		deleteCloudflareConnection: async () => await stub().deleteCloudflareConnection(),
		claimCloudflareDelivery: async (id, now) => await stub().claimCloudflareDelivery(id, now),
		releaseCloudflareDelivery: async (id) => await stub().releaseCloudflareDelivery(id),
		noteCloudflareRead: async (error, now) => await stub().noteCloudflareRead(error, now),
		unseenCloudflareOccurrences: async (ids) =>
			(await stub().unseenCloudflareOccurrences([...ids])) as string[],
		keepCloudflareOccurrences: async (rows, now) =>
			(await stub().keepCloudflareOccurrences(structuredClone([...rows]), now)) as string[],
		cloudflareOccurrences: async (query) =>
			(await stub().cloudflareOccurrences(structuredClone(query))) as CloudflareOccurrenceRow[],
	};
}

// ---------------------------------------------------------------------------
// In memory, for tests that do not need workerd.

class MapTables implements IssueTables {
	readonly issueRows = new Map<string, StoredIssue>();
	readonly fingerprintRows = new Map<string, StoredFingerprint>();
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
	const tables = new MapTables();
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
