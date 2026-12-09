/**
 * A project's issues across its shards (`shards.ts`), as one `IssueStore`:
 * what ingest and the API ask, made of each shard's calls and the project's
 * object's (`IssuesDO`). Nothing here holds anything between calls but what
 * an isolate learned (`ShardMemory`), so it runs in the Worker, and no
 * object ever calls another.
 *
 * - **A link** goes to each shard a batch's fingerprints are in, one call a
 *   shard, at once. A fingerprint a merge moved is sent where the isolate
 *   last found it, else to its own shard, which says where it went; the
 *   next call goes there. Each shard links its items as one object linked
 *   them all, its issues' counts and judgments its own.
 * - **What is the project's** is asked of its object after: issue-created
 *   notices charged to its budget, in the batch's order, and the Worker's
 *   occurrences joined, only for a batch that set something off. And, at
 *   most once a bucket a shard, the project's buckets summed across shards,
 *   for an issue that may spike with no hour of its own, which is judged
 *   by the project's baseline.
 * - **A merge** moves the sources' fingerprints into the target's shard: the
 *   target takes them, their own shards say where they went, then the
 *   sources let them go, so at every step a link finds each one an issue.
 *   Merges, splits and settings are changed one at a time, held by the
 *   project's object.
 * - **Lists** ask every shard and put the answers together: issues newest
 *   first, spike events in the order asked, then the page.
 */

import {
	type CloudflareConnection,
	type CloudflareOccurrenceRow,
	MapCloudflareTables,
} from "./cloudflare.ts";
import {
	type Diagnosis,
	type DiagnosisClaim,
	type DiagnosisConfig,
	type DiagnosisDay,
	MapDiagnosisTables,
} from "./diagnosis.ts";
import {
	type Drift,
	bucketStarts,
	ISSUE_CREATED,
	ISSUE_THRESHOLD,
	type LifecycleNotice,
	MapLifecycleTables,
	type SpikeDetectionConfig,
	type ThresholdConfig,
} from "./lifecycle.ts";
import { MapOutboxTables } from "./outbox.ts";
import { isRest, pastLimit } from "./overlimit.ts";
import { repeating } from "./repeat.ts";
import type { LinkItem, LinkOutcome } from "./process.ts";
import type { StoredRule } from "./rules.ts";
import {
	ISSUE_SHARDS,
	projectObjectName,
	shardName,
	slotOfFingerprint,
	slotOfIssue,
} from "./shards.ts";
import {
	type HashInUse,
	holdsPastLimit,
	type IssueLive,
	type IssuesDO,
	type IssueStore,
	type LifecycleStoreOptions,
	MapIssueTables,
	type NoticesSettled,
	type Prefetched,
	type ProjectCalls,
	type ProjectRow,
	projectStore,
	type ShardCalls,
	shardStore,
	spikeEventsOf,
	type StoredFingerprint,
	tableStore,
} from "./store.ts";
import {
	MapSymbolTables,
	type StartedUpload,
	type StoredFrame,
	type StoredRelease,
	type StoredSymbolSet,
	type UploadRefusal,
} from "./symbolstore.ts";

/** What a store across shards asks of the shards, not of the project's object. */
type AcrossShards =
	| "link"
	| "noticesDone"
	| "noticesUnsent"
	| "noticesHeld"
	| "eraseVisitors"
	| "spikeEvents"
	| "incidents"
	| "issueHour"
	| "live"
	| "listIssues"
	| "getIssue"
	| "issueOfFingerprint"
	| "updateIssue"
	| "mergeIssues"
	| "splitIssue"
	| "setStatus"
	| "fingerprints"
	| "overrides";

/** The project's object: its rules, settings, symbols and Cloudflare connection, and its own calls. */
export type ProjectObject = Omit<IssueStore, AcrossShards> & ProjectCalls;

/** The most calls finding a fingerprint takes: where it was, its own shard, where it went, once more. */
const FIND_CALLS = 4;
/** The most moved fingerprints an isolate keeps the shard of, a project: past it, it starts again. */
const ROUTES_KEPT = 10_000;
/** How long a move waits for another to finish: tries a tenth of a second apart. */
const MOVE_TRIES = 50;
const MOVE_WAIT_MS = 100;
/**
 * The most issue-created notices an isolate leaves to their shards' outboxes
 * an hour where the project's budget could not be asked: a tenth of the
 * budget (`CREATED_NOTICES_PER_HOUR`), so a storm of new issues met while the
 * project's object does not answer is still held.
 */
export const UNSETTLED_CREATED_AN_HOUR = 100;
/** The same of threshold notices, a tenth of theirs (`THRESHOLD_NOTICES_PER_HOUR`), counted apart. */
export const UNSETTLED_THRESHOLD_AN_HOUR = 100;

/**
 * What an isolate learned of a project's issues between calls: the shard of
 * each fingerprint a merge moved, found when its own shard sent a link on,
 * so the next goes straight there; and when the project's issue-created
 * budget, found spent, earns its next token, so a storm of new issues does
 * not ask the project's object again before then, and the same of its
 * threshold budget. Neither need be right: a shard that no longer has a
 * fingerprint sends the link on, and a budget is asked again whenever a
 * batch says more than what it is known to refuse.
 */
export class ShardMemory {
	readonly routes = new Map<string, number>();
	refillAt = 0;
	/** When the thresholds' budget, found spent, earns its next token. */
	thresholdRefillAt = 0;
	/** Notices left to their outboxes in an hour, their budget not asked: issue-created ones, and thresholds. */
	private unsettled = { hour: 0, created: 0, threshold: 0 };
	/** The hour it last said exceptions went past the project's new issues. */
	private overSaid = -1;

	/**
	 * Whether one more notice may be left unsettled this hour: of issue-created
	 * ones `UNSETTLED_CREATED_AN_HOUR` at most, of thresholds
	 * `UNSETTLED_THRESHOLD_AN_HOUR`.
	 */
	leaveUnsettled(now: number, kind: "created" | "threshold" = "created"): boolean {
		const hour = Math.floor(now / 3_600_000);
		if (this.unsettled.hour !== hour) this.unsettled = { hour, created: 0, threshold: 0 };
		const most = kind === "created" ? UNSETTLED_CREATED_AN_HOUR : UNSETTLED_THRESHOLD_AN_HOUR;
		if (this.unsettled[kind] >= most) return false;
		this.unsettled[kind]++;
		return true;
	}

	/** Whether to say now that exceptions went past the hour's new issues: once an hour. */
	sayOver(now: number): boolean {
		const hour = Math.floor(now / 3_600_000);
		if (this.overSaid === hour) return false;
		this.overSaid = hour;
		return true;
	}

	learn(fingerprint: string, slot: number, own: number): void {
		if (slot === own) {
			this.routes.delete(fingerprint);
			return;
		}
		if (this.routes.size >= ROUTES_KEPT) this.routes.clear();
		this.routes.set(fingerprint, slot);
	}
}

const memories = new WeakMap<object, Map<string, ShardMemory>>();

/** The isolate's memory of a project's issues in a namespace. */
function memoryOf(namespace: object, project: string): ShardMemory {
	let projects = memories.get(namespace);
	if (!projects) {
		projects = new Map();
		memories.set(namespace, projects);
	}
	let memory = projects.get(project);
	if (!memory) {
		memory = new ShardMemory();
		projects.set(project, memory);
	}
	return memory;
}

function groupBy<T>(items: readonly T[], key: (item: T) => number): Map<number, T[]> {
	const out = new Map<number, T[]>();
	for (const item of items) {
		const at = key(item);
		const group = out.get(at);
		if (group) group.push(item);
		else out.set(at, [item]);
	}
	return out;
}

const NO_LIVE: IssueLive = { last_5_minutes: 0, last_hour: 0, last_seen: null, activity: null };

const byFingerprint = (a: { fingerprint: string }, b: { fingerprint: string }) =>
	a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0;

export interface ShardedStoreParts {
	project: ProjectObject;
	shard: (slot: number) => ShardCalls;
	/** How many shards the project has: `ISSUE_SHARDS`. */
	shards?: number;
	memory?: ShardMemory;
	/** The project's id, for what the Worker's log says of it. */
	name?: string;
}

/** A project's issues across its shards, as one `IssueStore`. */
export function shardedIssueStore(parts: ShardedStoreParts): IssueStore {
	const { project, shard } = parts;
	const shards = parts.shards ?? ISSUE_SHARDS;
	const memory = parts.memory ?? new ShardMemory();
	const own = (fingerprint: string) => slotOfFingerprint(fingerprint, shards);
	const whereIs = (fingerprint: string) => memory.routes.get(fingerprint) ?? own(fingerprint);
	const every = <T>(ask: (calls: ShardCalls) => Promise<T>) =>
		Promise.all(Array.from({ length: shards }, (_, slot) => ask(shard(slot))));
	const bySlot = (ids: readonly string[]) =>
		groupBy(
			ids.filter((id) => slotOfIssue(id, shards) !== null),
			(id) => slotOfIssue(id, shards) as number,
		);

	/** A merge's, a split's or a setting's calls, holding the project's moves for them. */
	async function moving<T>(move: () => Promise<T>): Promise<T> {
		let token = await project.holdMoves();
		for (let tries = 1; token === null; tries++) {
			if (tries >= MOVE_TRIES) {
				throw new Error("another merge or split of the project's issues is under way");
			}
			await new Promise((resolve) => setTimeout(resolve, MOVE_WAIT_MS));
			token = await project.holdMoves();
		}
		try {
			return await move();
		} finally {
			await project.endMoves(token);
		}
	}

	async function link(sent: readonly LinkItem[], now: number): Promise<LinkOutcome[]> {
		// Each item as it is linked: its own, or past the hour's new issues its kind's or the rest's.
		const items = [...sent];
		const outcomes: Array<LinkOutcome | undefined> = Array.from({ length: items.length });
		const waiting: Array<{ slot: number; issueId: string; index: number }> = [];
		let over = 0;
		let pending = items.map((item, index) => ({
			index,
			slot: whereIs(item.fingerprint),
			calls: 0,
		}));
		while (pending.length > 0) {
			if (pending.some((one) => one.calls === FIND_CALLS)) {
				throw new Error("a fingerprint's issue was not found in its shards: a move did not finish");
			}
			const next: typeof pending = [];
			await Promise.all(
				[...groupBy(pending, (one) => one.slot)].map(async ([slot, group]) => {
					const asked = group.map((one) => items[one.index] as LinkItem);
					// No retry of our own: link is marked retryable(), so the runtime already tries it
					// again (four times in 10 s) where a call may have landed, and one here would start
					// those over. Past them the batch's exceptions are stored unprocessed; a shard counts
					// an event it linked once, and what a landed call set off its outbox sends late.
					const answer = await shard(slot).link(asked, now, true);
					if (answer.outcomes.length !== group.length) {
						throw new Error("a shard answered fewer items than it was asked");
					}
					for (const [k, outcome] of answer.outcomes.entries()) {
						const { index, calls } = group[k] as (typeof group)[number];
						const item = items[index] as LinkItem;
						const { fingerprint } = item;
						if ("moved" in outcome) {
							memory.learn(fingerprint, outcome.moved, own(fingerprint));
							next.push({ index, slot: outcome.moved, calls: calls + 1 });
						} else if ("over" in outcome) {
							if (isRest(fingerprint)) {
								throw new Error("a shard refused the rest's issue, which is held to no limit");
							}
							// Its shard's share of the hour's new issues is spent: linked a step coarser.
							const coarser = pastLimit(item);
							items[index] = coarser;
							over++;
							next.push({ index, slot: whereIs(coarser.fingerprint), calls: 0 });
						} else {
							memory.learn(fingerprint, slot, own(fingerprint));
							outcomes[index] = outcome;
						}
					}
					for (const wait of answer.deferred) {
						const one = group[wait.index];
						if (one) waiting.push({ slot, issueId: wait.issueId, index: one.index });
					}
				}),
			);
			// The batch's order, so a fingerprint's first event in it still makes its issue.
			pending = next.sort((a, b) => a.index - b.index);
		}
		if (over > 0 && memory.sayOver(now)) {
			// Once an hour an isolate: the issues themselves, and their notices, say it to the project.
			console.warn(
				"error tracking: exceptions past a project's new issues an hour were linked to their kinds' issues, or the rest's",
				over,
				...(parts.name === undefined ? [] : [parts.name]),
			);
		}
		if (waiting.length > 0) await judgeWaiting(items, outcomes, waiting, now);
		await settle(items, outcomes, now);
		return outcomes as LinkOutcome[];
	}

	/** Each shard's part of `ids`, by the shard a notice's id names, asked at once. */
	async function toShards<T>(
		ids: readonly T[],
		idOf: (one: T) => string,
		ask: (calls: ShardCalls, group: T[]) => Promise<void>,
	): Promise<void> {
		const groups = groupBy(
			ids.filter((one) => slotOfIssue(idOf(one), shards) !== null),
			(one) => slotOfIssue(idOf(one), shards) as number,
		);
		await Promise.all([...groups].map(([slot, group]) => ask(shard(slot), group)));
	}

	/** The spikes the shards left waiting, judged with the project's buckets summed across them. */
	async function judgeWaiting(
		items: readonly LinkItem[],
		outcomes: Array<LinkOutcome | undefined>,
		waiting: ReadonlyArray<{ slot: number; issueId: string; index: number }>,
		now: number,
	): Promise<void> {
		const starts = bucketStarts(now);
		const current = starts[0] as number;
		const oldest = starts[starts.length - 1] as number;
		const sums = new Map<number, ProjectRow>();
		for (const rows of await every((calls) => calls.projectBuckets(oldest))) {
			for (const row of rows) {
				if (row.bucket >= current) continue;
				const sum = sums.get(row.bucket) ?? { bucket: row.bucket, exceptions: 0, issues: 0 };
				sum.exceptions += row.exceptions;
				sum.issues += row.issues;
				sums.set(row.bucket, sum);
			}
		}
		const rows = [...sums.values()];
		await Promise.all(
			[...groupBy(waiting, (one) => one.slot)].map(async ([slot, group]) => {
				const said = await shard(slot).judgeSpikes(
					group.map(({ issueId, index }) => {
						const item = items[index] as LinkItem;
						return {
							issueId,
							fingerprint: item.fingerprint,
							...(item.occurrence ? { occurrence: item.occurrence } : {}),
						};
					}),
					rows,
					now,
				);
				for (const [k, notice] of said.entries()) {
					const index = group[k]?.index;
					const outcome = index === undefined ? undefined : outcomes[index];
					if (!notice || index === undefined || !outcome) continue;
					// Where one object says it: after an issue made or reopened, before a threshold.
					const notices = [...(outcome.notices ?? [])];
					const threshold = notices.findIndex((one) => one.event === ISSUE_THRESHOLD);
					notices.splice(threshold === -1 ? notices.length : threshold, 0, notice);
					outcomes[index] = { ...outcome, notices };
				}
			}),
		);
	}

	/**
	 * The batch's notices settled with the project's object: issue-created
	 * ones its budget refuses taken off, threshold ones theirs refuses, the
	 * Worker's occurrences joined to the rest. Where it cannot be asked, the
	 * rest go unjoined (the links are made, and stand), and what a budget
	 * holds is said within an allowance an isolate keeps in its place:
	 * - an issue-created notice is not said now, as a budget not charged
	 *   admits none, and not lost: left in its shard's outbox, which says it
	 *   a minute on (`outbox.ts`), up to `UNSETTLED_CREATED_AN_HOUR`;
	 * - a threshold notice is said now, as it was before it had a budget, up
	 *   to `UNSETTLED_THRESHOLD_AN_HOUR`: said late by its shard it would go
	 *   without its exception, not the site's own code to anyone, and it is
	 *   what may start a coding agent.
	 * Past its allowance either is let go, as ones a budget refuses are. What
	 * the rest's issue says (overlimit.ts) is charged to neither.
	 */
	async function settle(
		items: readonly LinkItem[],
		outcomes: Array<LinkOutcome | undefined>,
		now: number,
	): Promise<void> {
		const noticed = outcomes.flatMap((outcome, index) =>
			(outcome?.notices?.length ?? 0) > 0 ? [index] : [],
		);
		if (noticed.length === 0) return;
		const asks = noticed.map((index) => {
			const said = outcomes[index]?.notices ?? [];
			const item = items[index] as LinkItem;
			const charged = !isRest(item.fingerprint);
			const budgeted = (notice: LifecycleNotice) =>
				charged && (notice.event === ISSUE_CREATED || notice.event === ISSUE_THRESHOLD);
			return {
				created: charged && said.some((notice) => notice.event === ISSUE_CREATED),
				threshold: charged && said.some((notice) => notice.event === ISSUE_THRESHOLD),
				others: said.some((notice) => !budgeted(notice)),
				...(item.occurrence ? { occurrence: item.occurrence } : {}),
			};
		});
		let settled: NoticesSettled | null = null;
		// The budgets not asked, which is not the budgets spent.
		let unasked = false;
		// Nothing to ask where every notice is of a budget known spent.
		const spent = asks.every(
			(ask) =>
				!ask.others &&
				(!ask.created || memory.refillAt > now) &&
				(!ask.threshold || memory.thresholdRefillAt > now),
		);
		if (!spent) {
			try {
				settled = await project.settleNotices(asks, now);
				memory.refillAt = settled.next_at ?? 0;
				memory.thresholdRefillAt = settled.threshold_next_at ?? 0;
			} catch (error) {
				unasked = true;
				console.error(
					"a batch's issue notices were not settled; issue-created ones are said late by their shards",
					error,
				);
			}
		}
		let admitted = settled?.created ?? 0;
		// A project's object that answers no count of thresholds holds none to a budget: all said.
		let reached = settled ? (settled.threshold ?? asks.filter((ask) => ask.threshold).length) : 0;
		const refused: string[] = [];
		/** `said` without its notices of `event`: each let go, or where `late`, left to its outbox within the allowance. */
		const without = (said: LifecycleNotice[], event: string, late = false) => {
			for (const notice of said) {
				if (notice.event !== event) continue;
				// Unasked, it stays in its shard's outbox, to be said late; refused, it is let go.
				if (late && memory.leaveUnsettled(now, "created")) continue;
				refused.push(notice.id);
			}
			return said.filter((notice) => notice.event !== event);
		};
		for (const [k, index] of noticed.entries()) {
			const outcome = outcomes[index] as LinkOutcome;
			let said: LifecycleNotice[] = outcome.notices ?? [];
			if (asks[k]?.created) {
				if (admitted > 0) admitted--;
				else said = without(said, ISSUE_CREATED, unasked);
			}
			if (asks[k]?.threshold) {
				if (reached > 0) reached--;
				else if (unasked) {
					// Said at once, within the isolate's allowance: only past it is it let go.
					said = said.filter((notice) => {
						if (notice.event !== ISSUE_THRESHOLD) return true;
						if (memory.leaveUnsettled(now, "threshold")) return true;
						refused.push(notice.id);
						return false;
					});
				} else said = without(said, ISSUE_THRESHOLD);
			}
			const joined = settled?.server[k] ?? [];
			if (joined.length > 0) {
				said = said.map((notice) => ({ ...notice, server_occurrences: joined }));
			}
			const { notices: _said, ...bare } = outcome;
			outcomes[index] = said.length > 0 ? { ...bare, notices: said } : bare;
		}
		// Let go, so their outboxes do not send them: should that fail, they are sent late.
		if (refused.length > 0) {
			await noticesDone(refused).catch((error: unknown) =>
				console.error("refused issue notices not let go; sent late", error),
			);
		}
	}

	const noticesDone = (ids: readonly string[]) =>
		toShards(
			ids,
			(id) => id,
			(calls, group) => calls.noticesDone(group),
		);

	/** Each shard's first page's worth of spike events, put together and paged. */
	async function spikeEvents(query: Parameters<IssueStore["spikeEvents"]>[0]) {
		const named = query.issueIds && query.issueIds.length > 0 ? query.issueIds : null;
		const slots = named
			? [...bySlot(named).keys()]
			: Array.from({ length: shards }, (_, slot) => slot);
		const pages = await Promise.all(
			slots.map((slot) =>
				shard(slot).spikeEvents({
					...query,
					...(query.issueIds ? { issueIds: [...query.issueIds] } : {}),
					offset: 0,
					limit: query.offset + query.limit,
				}),
			),
		);
		const { results } = spikeEventsOf(
			pages.flatMap((page) => page.results),
			query,
		);
		return { results, count: pages.reduce((sum, page) => sum + page.count, 0) };
	}

	return {
		...project,
		link,
		noticesDone,
		noticesUnsent: (events, now) =>
			toShards(
				events,
				(event) => event.uuid,
				(calls, group) => calls.noticesUnsent(structuredClone(group), now),
			),
		noticesHeld: (held, now) =>
			toShards(
				held,
				(one) => one.event.uuid,
				(calls, group) => calls.noticesHeld(structuredClone(group), now),
			),
		eraseVisitors: async (distinctIds) => {
			const ids = [...distinctIds];
			const [kept, ...seen] = await Promise.all([
				project.occurrenceSessions(ids),
				...Array.from({ length: shards }, (_, slot) => shard(slot).activitySessions(ids)),
			]);
			const sessions = [...new Set([...kept, ...seen.flat()])];
			const [cloudflare_occurrences, forgotten, diagnoses] = await Promise.all([
				project.eraseOccurrences(ids, sessions),
				every((calls) => calls.forgetActivity(ids, sessions)),
				project.eraseDiagnoses([...ids, ...sessions]),
			]);
			return {
				cloudflare_occurrences,
				activity: forgotten.reduce((sum, one) => sum + one.activity, 0),
				thresholds: forgotten.reduce((sum, one) => sum + one.thresholds, 0),
				incidents: forgotten.reduce((sum, one) => sum + (one.incidents ?? 0), 0),
				diagnoses,
			};
		},
		// Each shard judges by its copy, so a change is made in every one before it is answered.
		updateSpikeConfig: (change) =>
			moving(async () => {
				const next = await project.updateSpikeConfig(change);
				await every((calls) => calls.useSettings({ spike: next }));
				return next;
			}),
		updateThresholdConfig: (change) =>
			moving(async () => {
				const next = await project.updateThresholdConfig(change);
				await every((calls) => calls.useSettings({ threshold: next }));
				return next;
			}),
		spikeEvents,
		incidents: async (limit, issueId) => {
			const slots =
				issueId === undefined
					? Array.from({ length: shards }, (_, slot) => slot)
					: [...bySlot([issueId]).keys()];
			const found = await Promise.all(slots.map((slot) => shard(slot).incidents(limit, issueId)));
			return found
				.flat()
				.sort((a, b) => b.last_seen - a.last_seen || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
				.slice(0, limit);
		},
		issueHour: async (hour) => {
			const found = await every((calls) => calls.issueHour(hour));
			return Object.assign({}, ...found) as Record<string, number>;
		},
		live: async (issueIds, now, since) => {
			const answers = await Promise.all(
				[...bySlot(issueIds)].map(([slot, ids]) => shard(slot).live([...new Set(ids)], now, since)),
			);
			const found = Object.assign({}, ...answers) as Record<string, IssueLive>;
			return Object.fromEntries(issueIds.map((id) => [id, found[id] ?? { ...NO_LIVE }]));
		},
		listIssues: async () =>
			(await every((calls) => calls.listIssues()))
				.flat()
				.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)),
		getIssue: async (id) => {
			const slot = slotOfIssue(id, shards);
			return slot === null ? null : shard(slot).getIssue(id);
		},
		issueOfFingerprint: async (fingerprint) => {
			let slot = whereIs(fingerprint);
			for (let calls = 0; calls < FIND_CALLS; calls++) {
				const found = await shard(slot).issueOfFingerprint(fingerprint);
				if (found === null || typeof found === "string") {
					if (found !== null) memory.learn(fingerprint, slot, own(fingerprint));
					return found;
				}
				slot = found.moved;
			}
			throw new Error("a fingerprint's issue was not found in its shards: a move did not finish");
		},
		updateIssue: async (id, change) => {
			const slot = slotOfIssue(id, shards);
			return slot === null ? null : shard(slot).updateIssue(id, { ...change });
		},
		setStatus: async (ids, status) => {
			const unique = [...new Set(ids)];
			const changed = new Set(
				(
					await Promise.all(
						[...bySlot(unique)].map(([slot, group]) => shard(slot).setStatus(group, status)),
					)
				).flat(),
			);
			return unique.filter((id) => changed.has(id));
		},
		fingerprints: async (issueId) => {
			if (issueId !== undefined) {
				const slot = slotOfIssue(issueId, shards);
				return slot === null ? [] : shard(slot).fingerprints(issueId);
			}
			return (await every((calls) => calls.fingerprints()))
				.flat()
				.sort((a, b) => a.first_seen - b.first_seen || byFingerprint(a, b));
		},
		overrides: async () => (await every((calls) => calls.overrides())).flat().sort(byFingerprint),
		splitIssue: (id, fingerprints, now) =>
			moving(async () => {
				const slot = slotOfIssue(id, shards);
				return slot === null
					? null
					: shard(slot).splitIssue(id, structuredClone([...fingerprints]), now);
			}),
		mergeIssues: (targetId, sourceIds) =>
			moving(async () => {
				const into = slotOfIssue(targetId, shards);
				if (into === null || !(await shard(into).getIssue(targetId))) return null;
				const named = [...new Set(sourceIds)].filter((id) => id !== targetId);
				const sources = (
					await Promise.all(
						named.map(async (id) => {
							const slot = slotOfIssue(id, shards);
							if (slot === null) return [];
							const [issue, rows] = await Promise.all([
								shard(slot).getIssue(id),
								shard(slot).fingerprints(id),
							]);
							return issue ? [{ id, slot, rows }] : [];
						}),
					)
				).flat();
				if (sources.length === 0) return "no_source_issues";
				const rows: StoredFingerprint[] = sources.flatMap((source) => source.rows);
				// A kind's issue or the rest's is not merged away: its exceptions would not follow it.
				if (holdsPastLimit(rows.map((row) => row.fingerprint))) return "past_limit";
				// The target takes them first, then their own shards say where they went, then the
				// sources let them go: a link finds each one an issue at every step between.
				if (!(await shard(into).adoptFingerprints(targetId, rows))) return null;
				const homes = groupBy(
					rows.map((row) => row.fingerprint).filter((value) => own(value) !== into),
					own,
				);
				await Promise.all(
					[...homes].map(([slot, values]) => shard(slot).routeFingerprints(values, into)),
				);
				await Promise.all(
					sources.map((source) =>
						shard(source.slot).dropIssue(
							source.id,
							source.rows.map((row) => row.fingerprint),
						),
					),
				);
				for (const row of rows) memory.learn(row.fingerprint, into, own(row.fingerprint));
				return "merged";
			}),
	};
}

/**
 * A project's issues in its objects, the project's own and its shards', as
 * one `IssueStore`; the isolate's memory of them kept with the namespace.
 */
export function objectIssueStore(
	namespace: DurableObjectNamespace<IssuesDO>,
	project: string,
): IssueStore {
	// Each call's stub, its repeatable calls tried again on a transient fault (`repeat.ts`).
	const stub = () => repeating(() => namespace.getByName(projectObjectName(project)));
	const projectCalls: ProjectObject = {
		settleNotices: async (asks, now) =>
			(await stub().settleNotices(structuredClone([...asks]), now)) as NoticesSettled,
		holdMoves: async () => await stub().holdMoves(),
		endMoves: async (token) => await stub().endMoves(token),
		occurrenceSessions: async (distinctIds) =>
			(await stub().occurrenceSessions([...distinctIds])) as string[],
		eraseOccurrences: async (distinctIds, sessions) =>
			await stub().eraseOccurrences([...distinctIds], [...sessions]),
		recordDrift: async (hour, rows, now) =>
			await stub().recordDrift(hour, structuredClone([...rows]), now),
		drift: async (limit) => (await stub().drift(limit)) as Drift[],
		reconcileFrom: async (now) => await stub().reconcileFrom(now),
		spikeConfig: async () => (await stub().spikeConfig()) as SpikeDetectionConfig,
		updateSpikeConfig: async (change) =>
			(await stub().updateSpikeConfig({ ...change })) as SpikeDetectionConfig,
		thresholdConfig: async () => (await stub().thresholdConfig()) as ThresholdConfig,
		updateThresholdConfig: async (change) =>
			(await stub().updateThresholdConfig({ ...change })) as ThresholdConfig,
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
		diagnosisConfig: async () => (await stub().diagnosisConfig()) as DiagnosisConfig,
		updateDiagnosisConfig: async (change) =>
			(await stub().updateDiagnosisConfig({ ...change })) as DiagnosisConfig,
		claimDiagnosis: async (ask, now) =>
			(await stub().claimDiagnosis({ ...ask }, now)) as DiagnosisClaim,
		finishDiagnosis: async (diagnosis) => await stub().finishDiagnosis(structuredClone(diagnosis)),
		diagnosis: async (issueId) => (await stub().diagnosis(issueId)) as Diagnosis | null,
		diagnosisDay: async (now) => (await stub().diagnosisDay(now)) as DiagnosisDay,
		eraseDiagnoses: async (ids) => await stub().eraseDiagnoses([...ids]),
		keepAlertExceptions: async (alerts, now) =>
			await stub().keepAlertExceptions(structuredClone([...alerts]), now),
		alertException: async (issueId) =>
			(await stub().alertException(issueId)) as Record<string, unknown> | null,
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
	return shardedIssueStore({
		project: projectCalls,
		shard: (slot) =>
			repeating(() =>
				namespace.getByName(shardName(project, slot, ISSUE_SHARDS)),
			) as unknown as ShardCalls,
		shards: ISSUE_SHARDS,
		memory: memoryOf(namespace, project),
		name: project,
	});
}

/** One shard's tables in memory, open to tests. */
export interface MemoryShard {
	issues: MapIssueTables;
	lifecycle: MapLifecycleTables;
	outbox: MapOutboxTables;
}

/**
 * A project's issues across `shards` shards in memory, each shard and the
 * project's object with tables of their own, open to tests: the store
 * `objectIssueStore` makes of Durable Objects, without workerd.
 */
export function memoryShardedIssueStore(
	options: LifecycleStoreOptions = {},
	shards = 4,
	/** Each shard's calls as the store makes them: a test's, to fail one. */
	reach: (calls: ShardCalls, slot: number) => ShardCalls = (calls) => calls,
	/** The project's object's calls as the store makes them: a test's, to fail one. */
	reachProject: (calls: ProjectObject) => ProjectObject = (calls) => calls,
): IssueStore & {
	shards: MemoryShard[];
	project: { lifecycle: MapLifecycleTables; cloudflare: MapCloudflareTables };
	/** Another isolate's store over the same objects: one that has learned nothing. */
	another: () => IssueStore;
} {
	const write = <T>(change: () => T) => change();
	const tables = new MapIssueTables();
	const lifecycle = new MapLifecycleTables();
	const cloudflare = new MapCloudflareTables();
	const symbols = new MapSymbolTables();
	const diagnoses = new MapDiagnosisTables();
	const own: ProjectObject = {
		...tableStore(
			() => tables,
			write,
			() => symbols,
			() => lifecycle,
			options,
			() => cloudflare,
			() => diagnoses,
		),
		...projectStore(
			() => lifecycle,
			() => cloudflare,
			write,
			options,
		),
	};
	const kept: MemoryShard[] = Array.from({ length: shards }, () => ({
		issues: new MapIssueTables(),
		lifecycle: new MapLifecycleTables(),
		outbox: new MapOutboxTables(),
	}));
	const calls = kept.map((one, slot) =>
		reach(
			shardStore(
				() => one.issues,
				() => one.lifecycle,
				write,
				{ slot, shards },
				() => one.outbox,
				options,
			),
			slot,
		),
	);
	const another = () =>
		shardedIssueStore({
			project: reachProject(own),
			shard: (slot) => calls[slot] as ShardCalls,
			shards,
		});
	return { ...another(), shards: kept, project: { lifecycle, cloudflare }, another };
}
