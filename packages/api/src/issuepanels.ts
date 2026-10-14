/**
 * One issue's panels on PostHog's issue page (API.md §5.22): its
 * occurrences broken down by event properties, `error_issue_breakdowns`
 * (`ErrorTrackingBreakdownsQuery`), and by app release over time,
 * `error_issue_releases` (`ErrorTrackingReleasesQuery`); and the issues
 * going with sessions that do not do an event, `error_issue_correlation`
 * (`ErrorTrackingIssueCorrelationQuery`), as
 * `products/error_tracking/backend/hogql_queries/` answers them at
 * `6e7cc9f`. The events are counted in SQL (`issues.ts` in
 * `@plovent/query`); the releases are folded here, as PostHog's runner
 * folds its query's rows, and the correlations joined to their issues.
 */

import {
	errorIssueBreakdownsQuery,
	errorIssueCorrelationQuery,
	errorIssueReleasesQuery,
	type IssueReleaseRow,
	MAX_LIMIT,
	MAX_QUERY_RELEASES,
	type OneIssueScope,
	quantizeWindow,
	readIssueBreakdowns,
	readIssueCorrelations,
	readIssueReleaseRows,
	readTime,
	type TimeWindow,
	type Zone,
} from "@plovent/query";
import { issueStateOf, issueWindowOf, uuidField } from "./errorissues.ts";
import { askable } from "./filters.ts";
import { type Answering, answerAll, outcomeMeta, settingOf } from "./question.ts";
import type {
	ErrorIssueBreakdownsQuestion,
	ErrorIssueCorrelationQuestion,
	ErrorIssueReleasesQuestion,
} from "./schema.ts";
import { iso } from "./time.ts";

/** PostHog's values listed for each property unless asked. */
const DEFAULT_VALUES_PER_PROPERTY = 3;

export async function askErrorIssueBreakdowns(
	question: ErrorIssueBreakdownsQuestion,
	answering: Answering,
) {
	const state = issueStateOf(answering);
	const setting = settingOf(question, answering);
	const window = issueWindowOf(question.window, setting.clock);
	const issue = uuidField(question.issue, "issue");
	// A property named twice is broken down once: PostHog's would count each occurrence twice.
	const properties = [...new Set(question.breakdown_properties)];
	for (const [i, key] of properties.entries()) {
		askable({ type: "event", key }, `breakdown_properties[${i}]`);
	}
	const limit = question.max_values_per_property ?? DEFAULT_VALUES_PER_PROPERTY;
	const scope: OneIssueScope = {
		window,
		...(setting.filters ? { filters: setting.filters } : {}),
		issue,
		moved: state.moved,
	};
	const [outcome] = await answerAll(
		[{ build: (given) => errorIssueBreakdownsQuery(scope, properties, limit, given), window }],
		question,
		setting,
		answering,
	);
	if (!outcome) throw new Error("an issue's breakdowns' plan answered nothing");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "error_issue_breakdowns", results: null, meta };
	return {
		kind: "error_issue_breakdowns",
		results: readIssueBreakdowns(outcome.answered.result.rows, properties),
		meta,
	};
}

// ---------------------------------------------------------------------------
// Releases.

/** PostHog's bins unless asked, and the most. */
export const DEFAULT_RESOLUTION = 40;
export const MAX_RESOLUTION = 1000;
/** PostHog's releases listed on their own unless asked, and the most. */
export const DEFAULT_MAX_RELEASES = 5;
export const MAX_RELEASES = 1000;
/** The narrowest bin, in seconds. */
export const MIN_BUCKET_SECONDS = 60;

/** The window's bins: each start, in epoch seconds, a multiple of the width. */
export interface ReleaseGrid {
	seconds: number;
	starts: number[];
}

/**
 * The bins, as PostHog's runner lays them: `⌈T / resolution⌉` seconds wide,
 * a minute at least, from the window's start rounded down to a multiple of
 * the width, one for each start before its end.
 */
export function releaseGrid(window: TimeWindow, resolution = DEFAULT_RESOLUTION): ReleaseGrid {
	const bins = Math.min(MAX_RESOLUTION, Math.max(1, Math.floor(resolution)));
	const from = window.from.getTime();
	const to = window.to.getTime();
	const span = Math.max(1, Math.floor((to - from) / 1000));
	const seconds = Math.max(MIN_BUCKET_SECONDS, Math.ceil(span / bins));
	const aligned = Math.floor(Math.floor(from / 1000) / seconds) * seconds;
	const end = Math.floor(to / 1000);
	const starts: number[] = [];
	for (let start = aligned; start < end; start += seconds) starts.push(start);
	return { seconds, starts: starts.length > 0 ? starts : [aligned] };
}

/**
 * The most releases the query hands back: PostHog's 5,000, or fewer where
 * their bins would be more rows than one answer holds (`MAX_LIMIT`).
 */
export function releaseCap(grid: ReleaseGrid): number {
	return Math.min(MAX_QUERY_RELEASES, Math.floor(MAX_LIMIT / (grid.starts.length + 1)));
}

/** A version's leading numbers, PostHog's `NUMERIC_VERSION`: runs of up to 18 digits, so a hash still ranks. */
const NUMERIC_VERSION = /^\d{1,18}(\.\d{1,18})*/;

/** PostHog's `version_tuple`: a version's leading numbers, none where it starts with none. */
export function versionTuple(value: string | null): bigint[] {
	const match = NUMERIC_VERSION.exec(value ?? "");
	return match ? match[0].split(".").map((part) => BigInt(part)) : [];
}

/** Tuples as Python compares them: element by element, a prefix first. */
function compareTuples(a: readonly bigint[], b: readonly bigint[]): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		const x = a[i] as bigint;
		const y = b[i] as bigint;
		if (x !== y) return x < y ? -1 : 1;
	}
	return a.length - b.length;
}

type ReleaseKey = readonly [string | null, string | null, string | null];

/** A release's, or a sum's, occurrences while the rows are folded: PostHog's `_Accumulator`. */
class Accumulator {
	readonly counts = new Map<number, number>();
	total = 0;
	first = -1;
	last = -1;
	readonly key: ReleaseKey;
	/** Its versions' leading numbers, for `latest`. */
	readonly ranks: readonly [bigint[], bigint[]];

	constructor(key: ReleaseKey) {
		this.key = key;
		this.ranks = [versionTuple(key[1]), versionTuple(key[2])];
	}

	add(index: number, count: number): void {
		this.counts.set(index, (this.counts.get(index) ?? 0) + count);
		this.total += count;
		if (this.first === -1 || index < this.first) this.first = index;
		if (index > this.last) this.last = index;
	}
}

/** Text in a release's key, ascending, none last: how releases PostHog leaves tied are ordered here. */
function compareKeys(a: ReleaseKey, b: ReleaseKey): number {
	for (let i = 0; i < 3; i++) {
		const x = a[i] ?? null;
		const y = b[i] ?? null;
		if (x === y) continue;
		if (x === null) return 1;
		if (y === null) return -1;
		return x < y ? -1 : 1;
	}
	return 0;
}

/**
 * PostHog's orders, each descending: `occurrences` by total, then the
 * first bin; `latest` versioned releases first, then by first bin, then
 * the version's leading numbers, the build's, and the total.
 */
function releaseOrder(orderBy: "latest" | "occurrences") {
	if (orderBy === "occurrences") {
		return (a: Accumulator, b: Accumulator) =>
			b.total - a.total || b.first - a.first || compareKeys(a.key, b.key);
	}
	return (a: Accumulator, b: Accumulator) =>
		Number(b.key[1] !== null) - Number(a.key[1] !== null) ||
		b.first - a.first ||
		compareTuples(b.ranks[0], a.ranks[0]) ||
		compareTuples(b.ranks[1], a.ranks[1]) ||
		b.total - a.total ||
		compareKeys(a.key, b.key);
}

export interface FoldOptions {
	app_namespace?: string | undefined;
	max_releases?: number | undefined;
	order_by?: "latest" | "occurrences" | undefined;
	/** The most releases the query handed back: where it handed back as many, it was capped. */
	cap: number;
	zone: Zone;
}

/**
 * The query's rows as the answer has them, PostHog's `fold`: each release's
 * occurrences in each bin; those with neither an app namespace nor a
 * version `unattributed`; the namespace asked for alone, after every
 * namespace is listed; the releases past `max_releases` summed as `other`.
 */
export function foldReleases(
	rows: readonly IssueReleaseRow[],
	window: TimeWindow,
	grid: ReleaseGrid,
	options: FoldOptions,
) {
	const count = grid.starts.length;
	const aligned = grid.starts[0] as number;
	const selected = options.app_namespace || null;
	const releases = new Map<string, Accumulator>();
	let unattributed: Accumulator | null = null;
	const namespaces = new Set<string>();
	const handed = new Set<string>();
	for (const row of rows) {
		const key: ReleaseKey = [row.namespace, row.version, row.build];
		const id = JSON.stringify(key);
		handed.add(id);
		if (row.namespace) namespaces.add(row.namespace);
		if (selected !== null && row.namespace !== selected) continue;
		// An occurrence in a bin starting at the window's end, or before its start, is the nearest bin's.
		const index = Math.max(
			0,
			Math.min(Math.floor((row.bucket - aligned) / grid.seconds), count - 1),
		);
		let target: Accumulator;
		if (!row.namespace && !row.version) {
			unattributed ??= new Accumulator([null, null, null]);
			target = unattributed;
		} else {
			target = releases.get(id) ?? new Accumulator(key);
			releases.set(id, target);
		}
		target.add(index, row.occurrences);
	}
	const ordered = [...releases.values()].sort(releaseOrder(options.order_by ?? "latest"));
	const most = Math.min(MAX_RELEASES, Math.max(0, options.max_releases ?? DEFAULT_MAX_RELEASES));
	const visible = ordered.slice(0, most);
	const hidden = ordered.slice(most);
	let other: Accumulator | null = null;
	if (hidden.length > 0) {
		other = new Accumulator([null, null, null]);
		for (const release of hidden) {
			for (const [index, n] of release.counts) other.add(index, n);
		}
	}
	const at = (index: number) => iso((grid.starts[index] as number) * 1000, options.zone);
	const series = (one: Accumulator) => ({
		counts: Array.from({ length: count }, (_, i) => one.counts.get(i) ?? 0),
		total: one.total,
		first_seen: one.first >= 0 ? at(one.first) : null,
		last_seen: one.last >= 0 ? at(one.last) : null,
	});
	return {
		releases: visible.map((one) => ({
			namespace: one.key[0],
			version: one.key[1],
			build: one.key[2],
			...series(one),
		})),
		date_from: iso(window.from.getTime(), options.zone),
		date_to: iso(window.to.getTime(), options.zone),
		buckets: grid.starts.map((_, i) => at(i)),
		bucket_seconds: grid.seconds,
		other: other ? series(other) : null,
		other_release_count: hidden.length,
		unattributed: unattributed ? series(unattributed) : null,
		release_count: ordered.length,
		release_count_truncated: handed.size >= options.cap,
		namespaces: [...namespaces].sort(),
		total: ordered.reduce((sum, one) => sum + one.total, 0) + (unattributed?.total ?? 0),
	};
}

export async function askErrorIssueReleases(
	question: ErrorIssueReleasesQuestion,
	answering: Answering,
) {
	const state = issueStateOf(answering);
	const setting = settingOf(question, answering);
	const window = issueWindowOf(question.window, setting.clock);
	const issue = uuidField(question.issue, "issue");
	const grid = releaseGrid(window, question.resolution);
	const cap = releaseCap(grid);
	const scope: OneIssueScope = {
		window,
		...(setting.filters ? { filters: setting.filters } : {}),
		issue,
		moved: state.moved,
	};
	const [outcome] = await answerAll(
		[
			{
				build: (given) =>
					errorIssueReleasesQuery(scope, { seconds: grid.seconds, releases: cap }, given),
				window,
			},
		],
		question,
		setting,
		answering,
	);
	if (!outcome) throw new Error("an issue's releases' plan answered nothing");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "error_issue_releases", results: null, meta };
	return {
		kind: "error_issue_releases",
		results: foldReleases(readIssueReleaseRows(outcome.answered.result.rows), window, grid, {
			app_namespace: question.app_namespace,
			max_releases: question.max_releases,
			order_by: question.order_by,
			cap,
			zone: setting.zone,
		}),
		meta,
	};
}

// ---------------------------------------------------------------------------
// Correlation.

/** PostHog's window for correlations: the 6 hours before now. */
export const CORRELATION_MS = 6 * 3_600_000;

export async function askErrorIssueCorrelation(
	question: ErrorIssueCorrelationQuestion,
	answering: Answering,
) {
	const state = issueStateOf(answering);
	const setting = settingOf(question, answering);
	const now = setting.clock.now;
	const window = quantizeWindow({ from: new Date(now - CORRELATION_MS), to: new Date(now) });
	// An event named twice is held against once, as PostHog keys each issue's by event.
	const events = [...new Set(question.events)];
	const [outcome] = await answerAll(
		[
			{
				build: (given) => errorIssueCorrelationQuery({ window, moved: state.moved }, events, given),
				window,
			},
		],
		question,
		setting,
		answering,
	);
	if (!outcome) throw new Error("a correlation's plan answered nothing");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "error_issue_correlation", results: null, meta };
	const byId = new Map(state.issues.map((one) => [one.id, one]));
	const results = readIssueCorrelations(outcome.answered.result.rows, events).flatMap((row) => {
		const issue = byId.get(row.issue_id);
		// PostHog's lists active issues only.
		if (!issue || issue.status !== "active") return [];
		return row.populations.flatMap((population, k) => {
			const { both, success_only, exception_only, neither } = population;
			if (!(both > 0 && success_only > 0 && exception_only > 0 && neither > 0)) return [];
			return [
				{
					id: issue.id,
					status: issue.status,
					name: issue.name,
					description: issue.description,
					first_seen: iso(issue.first_seen, setting.zone),
					last_seen: iso(readTime(row.last_seen) ?? 0, setting.zone),
					library: row.library,
					event: events[k] as string,
					odds_ratio: (both * neither) / (success_only * exception_only),
					population,
				},
			];
		});
	});
	// The highest first; PostHog leaves ties as its issues came, here by issue and the order asked.
	const order = new Map(events.map((event, k) => [event, k]));
	results.sort(
		(a, b) =>
			b.odds_ratio - a.odds_ratio ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0) ||
			(order.get(a.event) ?? 0) - (order.get(b.event) ?? 0),
	);
	return { kind: "error_issue_correlation", results, meta };
}
