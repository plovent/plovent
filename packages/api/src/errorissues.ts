/**
 * `error_issues` (API.md §5.22): error tracking's issue list, as PostHog's
 * `ErrorTrackingQuery` answers it (`products/error_tracking/backend/
 * hogql_queries/error_tracking_query_runner.py` at `6e7cc9f`). The events
 * are counted in SQL (`issues.ts` in `@plovent/query`); each issue's state
 * is the issues object's, joined here, and the issues filtered by it,
 * ordered and paged.
 */

import type { IssueLive, IssueView } from "@plovent/error-tracking";
import {
	type BuildOptions,
	errorIssuesQuery,
	errorIssueVolumeQuery,
	type ErrorIssuesScope,
	type FilterNode,
	type IssueCounts,
	quantizeWindow,
	readErrorIssues,
	readIssueVolumes,
	readTime,
	type TimeWindow,
} from "@plovent/query";
import { invalid, notConfigured } from "./errors.ts";
import { readFilters } from "./filters.ts";
import { type Answering, answerAll, outcomeMeta, settingOf } from "./question.ts";
import type { ErrorIssuesQuestion } from "./schema.ts";
import { uuidOf } from "./surveys.ts";
import { type Clock, instantOf, iso, type WindowInput, windowOf } from "./time.ts";

/** What an issue list reads besides its events: the issues object's state. */
export interface IssueState {
	issues: readonly IssueView[];
	moved: ReadonlyArray<{ fingerprint: string; issue_id: string }>;
	/**
	 * Issues' counts as their shards saw exceptions arrive, those after
	 * `since` among them (`IssueStore.live`): what a list says of the events
	 * the table has yet to take. Absent, it says nothing of them.
	 */
	live?: (ids: readonly string[], since: number) => Promise<Record<string, IssueLive>>;
}

/** The most search tokens: PostHog's. */
const MAX_TOKENS = 100;

/**
 * A search's words, PostHog's `search_tokenizer`: split on whitespace, a
 * quoted run kept whole, quotes stripped from each end.
 */
export function searchTokens(search: string): string[] {
	const tokens = search.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
	return tokens.map((token) => token.replace(/^["']+|["']+$/g, ""));
}

type IssueFilter = Extract<
	NonNullable<ErrorIssuesQuestion["issue_filters"]>[number],
	{ type: "error_tracking_issue" }
>;

/** A filter on an issue's state, as PostHog's issue list compares its fields. */
function issueFilterHolds(filter: IssueFilter, issue: IssueView): boolean {
	const field =
		filter.key === "first_seen"
			? issue.first_seen
			: filter.key === "severity"
				? issue.severity
				: filter.key === "status"
					? issue.status
					: filter.key === "name"
						? issue.name
						: issue.description;
	if (filter.operator === "is_set") return field !== null;
	if (filter.operator === "is_not_set") return field === null;
	const values =
		filter.value === undefined
			? []
			: typeof filter.value === "string"
				? [filter.value]
				: filter.value;
	if (values.length === 0) return true;
	if (field === null) return filter.operator.startsWith("not_") || filter.operator === "is_not";
	if (filter.key === "first_seen") {
		const at = field as number;
		const instants = values.map((value) => readTime(value) ?? Date.parse(value));
		switch (filter.operator) {
			case "exact":
				return instants.includes(at);
			case "is_not":
				return !instants.includes(at);
			case "gt":
			case "is_date_after":
				return instants.some((one) => at > one);
			case "gte":
				return instants.some((one) => at >= one);
			case "lt":
			case "is_date_before":
				return instants.some((one) => at < one);
			case "lte":
				return instants.some((one) => at <= one);
			default:
				return false;
		}
	}
	const text = String(field);
	const lower = text.toLowerCase();
	switch (filter.operator) {
		case "exact":
			return values.includes(text);
		case "is_not":
			return !values.includes(text);
		case "icontains":
			return values.some((value) => lower.includes(value.toLowerCase()));
		case "not_icontains":
			return !values.some((value) => lower.includes(value.toLowerCase()));
		case "starts_with":
			return values.some((value) => lower.startsWith(value.toLowerCase()));
		case "not_starts_with":
			return !values.some((value) => lower.startsWith(value.toLowerCase()));
		case "ends_with":
			return values.some((value) => lower.endsWith(value.toLowerCase()));
		case "not_ends_with":
			return !values.some((value) => lower.endsWith(value.toLowerCase()));
		case "gt":
		case "is_date_after":
			return values.some((value) => text > value);
		case "gte":
			return values.some((value) => text >= value);
		case "lt":
		case "is_date_before":
			return values.some((value) => text < value);
		case "lte":
			return values.some((value) => text <= value);
	}
}

function issueFiltersHold(
	filters: ErrorIssuesQuestion["issue_filters"],
	issue: IssueView,
): boolean {
	return (filters ?? []).every((one) =>
		"any" in one
			? one.any.some((child) => issueFilterHolds(child, issue))
			: issueFilterHolds(one, issue),
	);
}

/** An id the question names, as a UUID, or its 400. */
export function uuidField(raw: string, field: string): string;
export function uuidField(raw: string | undefined, field: string): string | undefined;
export function uuidField(raw: string | undefined, field: string): string | undefined {
	if (raw === undefined) return undefined;
	const id = uuidOf(raw);
	if (!id) throw invalid("invalid_value", `${field} must be a valid UUID`, field);
	return id;
}

const WEEK_MS = 7 * 86_400_000;

/**
 * An issue question's window: from 7 days before its end unless said, as
 * PostHog's issue list anchors its default (`parse_relative_date_from`);
 * and as its SQL asks it, both ends floored to five minutes, as every
 * question's are (`quantizeWindow`), so its bins and labels are the SQL's.
 */
export function issueWindowOf(given: WindowInput | undefined, clock: Clock): TimeWindow {
	if (given?.from !== undefined) return quantizeWindow(windowOf(given, "-7d", clock));
	const to = given?.to === undefined ? clock.now : instantOf(given.to, "to", clock, "window.to");
	return quantizeWindow(windowOf({ ...given, from: to - WEEK_MS }, "-7d", clock));
}

/** The issues object's state, or the 501 of a deployment without it. */
export function issueStateOf(answering: Answering): IssueState {
	if (!answering.issueState) {
		throw notConfigured(
			"error tracking needs the ISSUES Durable Object, which this deployment has not bound",
		);
	}
	return answering.issueState;
}

/** The bins' labels: the window's start and each `⌊T_ms / R⌋` milliseconds after. */
function binLabels(window: TimeWindow, buckets: number, zone: Parameters<typeof iso>[1]): string[] {
	const step = Math.floor((window.to.getTime() - window.from.getTime()) / buckets);
	return Array.from({ length: buckets }, (_, i) => iso(window.from.getTime() + i * step, zone));
}

export async function askErrorIssues(question: ErrorIssuesQuestion, answering: Answering) {
	const state = issueStateOf(answering);
	const setting = settingOf(question, answering);
	const window = issueWindowOf(question.window, setting.clock);
	const issue = uuidField(question.issue, "issue");
	const person = uuidField(question.person_id, "person_id");
	const tokens = question.search === undefined ? [] : searchTokens(question.search);
	if (tokens.length > MAX_TOKENS)
		throw invalid("invalid_value", "Too many search tokens", "search");
	const own: FilterNode[] = [];
	if (setting.filters) own.push(setting.filters);
	// PostHog's `personId` and `groupKey`: the event's person, and its key in a group type.
	const scoped = readFilters(
		[
			...(person
				? [{ type: "event_metadata", key: "person_id", operator: "exact", value: person }]
				: []),
			...(question.group
				? [
						{
							type: "event_metadata",
							key: `$group_${question.group.group_type_index}`,
							operator: "exact",
							value: question.group.key,
						},
					]
				: []),
		] as Parameters<typeof readFilters>[0],
		"group",
		setting.clock,
		setting.context,
	);
	if (scoped) own.push(scoped);
	const searchedIssue = question.search === undefined ? undefined : uuidOf(question.search.trim());
	const aggregations = question.aggregations ?? true;
	const buckets = aggregations ? (question.buckets ?? 0) : 0;
	const scope: ErrorIssuesScope = {
		window,
		...(own.length === 0
			? {}
			: { filters: own.length === 1 ? (own[0] as FilterNode) : { all: own } }),
		...(issue ? { issue } : {}),
		...(tokens.length > 0 || searchedIssue
			? { search: { tokens, ...(searchedIssue ? { issue: searchedIssue } : {}) } }
			: {}),
		moved: state.moved,
		firstEvent: question.first_event === true,
		lastEvent: question.last_event === true,
	};
	const outcomes = await answerAll(
		[
			{ build: (given) => errorIssuesQuery(scope, given), window },
			...(buckets > 0
				? [{ build: (given: BuildOptions) => errorIssueVolumeQuery(scope, buckets, given), window }]
				: []),
		],
		question,
		setting,
		answering,
	);
	const [counted, volumed] = outcomes;
	if (!counted) throw new Error("an issue list's plan answered nothing");
	const meta = outcomeMeta(counted, setting.zone);
	if (counted.dry || volumed?.dry) return { kind: "error_issues", results: null, meta };
	const counts = readErrorIssues(counted.answered.result.rows);
	const volumes =
		volumed && !volumed.dry ? readIssueVolumes(volumed.answered.result.rows, buckets) : new Map();
	const byId = new Map(state.issues.map((one) => [one.id, one]));
	const status = question.status ?? "all";
	const labels = binLabels(window, buckets, setting.zone);
	type Listed = {
		/** Its counts in the table; null for an issue the table has none of yet. */
		row: IssueCounts | null;
		issue: IssueView;
		last_seen: number;
		live?: IssueLive;
	};
	const listed: Listed[] = counts.flatMap((row: IssueCounts) => {
		const found = byId.get(row.issue_id);
		if (!found) return [];
		if (status !== "all" && found.status !== status) return [];
		if (!issueFiltersHold(question.issue_filters, found)) return [];
		return [{ row, issue: found, last_seen: readTime(row.last_seen) ?? 0 }];
	});
	// Ahead of the table (G5): what its last commit, as of these counts, leaves out.
	const watermark =
		counted.committed_at === undefined
			? undefined
			: Math.min(counted.committed_at, counted.answered.result.computed_at ?? counted.committed_at);
	const liveOf = state.live;
	const ahead = watermark !== undefined && liveOf !== undefined;
	if (ahead) {
		// An issue first seen after it has no event there: listed from its shards, where the question
		// reads nothing an issue's events alone could say (filters, a person, a group, a search).
		const counted_ = new Set(listed.map((one) => one.issue.id));
		const askedTo = question.window?.to === undefined ? undefined : window.to.getTime();
		// Its host unknown to its shards, it is listed whatever the project's test account filters say.
		const asked = question.filters as unknown;
		const unfiltered =
			(asked === undefined || asked === null || (Array.isArray(asked) && asked.length === 0)) &&
			person === undefined &&
			question.group === undefined &&
			question.search === undefined;
		const newer = unfiltered
			? state.issues.filter(
					(one) =>
						one.first_seen > watermark &&
						one.first_seen >= window.from.getTime() &&
						(askedTo === undefined || one.first_seen < askedTo) &&
						!counted_.has(one.id) &&
						(issue === undefined || one.id === issue) &&
						(status === "all" || one.status === status) &&
						issueFiltersHold(question.issue_filters, one),
				)
			: [];
		if (newer.length > 0) {
			const seen = await liveOf(
				newer.map((one) => one.id),
				watermark,
			).catch((error: unknown) => {
				console.error("error_issues: live counts unread", error);
				return {} as Record<string, IssueLive>;
			});
			for (const one of newer) {
				const live = seen[one.id];
				if (!live || live.last_seen === null) continue;
				listed.push({ row: null, issue: one, last_seen: live.last_seen, live });
			}
		}
	}
	const orderBy = question.order_by ?? "last_seen";
	const ascending = (question.order ?? (orderBy === "first_seen" ? "asc" : "desc")) === "asc";
	const key = (one: Listed) =>
		orderBy === "first_seen"
			? one.issue.first_seen
			: orderBy === "last_seen"
				? one.last_seen
				: one.row
					? one.row[orderBy]
					: orderBy === "occurrences"
						? (one.live?.since ?? 0)
						: 0;
	listed.sort((a, b) => {
		const difference = key(a) - key(b);
		const tie = a.issue.id < b.issue.id ? -1 : a.issue.id > b.issue.id ? 1 : 0;
		return (ascending ? difference : -difference) || tie;
	});
	const limit = question.limit ?? 100;
	const offset = question.offset ?? 0;
	const page = listed.slice(offset, offset + limit);
	// What each listed issue's shards counted after the table's last commit.
	const committedIds = page.filter((one) => one.row !== null).map((one) => one.issue.id);
	const since =
		ahead && committedIds.length > 0
			? await liveOf(committedIds, watermark).catch((error: unknown) => {
					console.error("error_issues: live counts unread", error);
					return {} as Record<string, IssueLive>;
				})
			: {};
	const sinceOf = (one: Listed) =>
		ahead ? ((one.live ?? since[one.issue.id])?.since ?? null) : null;
	// A stack stored while its map was still loading is served translated (§5.22).
	const translate = answering.translatePending;
	const served = async (event: IssueCounts["first_event"]) => {
		if (!event || !translate) return { event, properties: null };
		let properties: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(event.properties);
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				return { event, properties: null };
			}
			properties = parsed as Record<string, unknown>;
		} catch {
			return { event, properties: null };
		}
		const translated = await translate(properties);
		return translated === properties
			? { event, properties: null }
			: { event: { ...event, properties: JSON.stringify(translated) }, properties: translated };
	};
	const events = await Promise.all(
		page.map(async ({ row }) => ({
			first: question.first_event && row ? await served(row.first_event) : null,
			last: question.last_event && row ? await served(row.last_event) : null,
			// Its names only, where the latest event's stack was stored pending.
			pending:
				!question.last_event && row?.pending
					? await served({ uuid: "", distinct_id: "", timestamp: null, properties: row.pending })
					: null,
		})),
	);
	const lastOf = (value: unknown) =>
		Array.isArray(value) && typeof value.at(-1) === "string" ? (value.at(-1) as string) : null;
	const eventJson = (event: IssueCounts["first_event"]) =>
		event
			? {
					uuid: event.uuid,
					distinct_id: event.distinct_id,
					timestamp: iso(readTime(event.timestamp) ?? 0, setting.zone),
					properties: event.properties,
				}
			: null;
	return {
		kind: "error_issues",
		results: {
			issues: page.map((one, i) => {
				const { row, issue: found, last_seen } = one;
				const bins = volumes.get(found.id) ?? Array.from({ length: buckets }, () => 0);
				const { first, last, pending } = events[i] as (typeof events)[number];
				// The latest event's, as the SQL reads them, where that event was translated.
				const latest = last?.properties ?? pending?.properties;
				return {
					id: found.id,
					status: found.status,
					severity: found.severity,
					name: found.name,
					description: found.description,
					first_seen: iso(found.first_seen, setting.zone),
					last_seen: iso(last_seen, setting.zone),
					library: row?.library ?? null,
					function: latest ? lastOf(latest.$exception_functions) : (row?.function ?? null),
					source: latest ? lastOf(latest.$exception_sources) : (row?.source ?? null),
					first_event: first ? eventJson(first.event) : null,
					last_event: last ? eventJson(last.event) : null,
					provisional: row === null,
					since_committed: sinceOf(one),
					aggregations:
						aggregations && row
							? {
									occurrences: row.occurrences,
									sessions: row.sessions,
									users: row.users,
									volume_buckets: labels.map((label, i) => ({ label, value: bins[i] ?? 0 })),
								}
							: null,
				};
			}),
			has_more: listed.length > offset + limit,
		},
		meta,
	};
}
