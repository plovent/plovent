/**
 * Findings: a weekly digest of what changed (API.md §5.58, the internal
 * plan's D3). Facts first, prose last:
 *
 * - **What is read**: one question of the events (`@plovent/query`'s
 *   `findingsCellsQuery`), asked as `/v0/query` asks one, priced and held
 *   to its budget: the last seven whole UTC days and the same weekdays of
 *   each of the `weeks` before (6 unless the project says, 4 to 8), their
 *   sessions, visitors, conversions to the project's goal and revenue, whole
 *   and by channel, entry page, device and country. Over its budget it is
 *   asked again with four weeks; refused then, the digest says so.
 * - **What is tested** (`findings-stats.ts`): every topline and segment
 *   with enough sessions and conversions, against its seasonal baseline,
 *   corrected together by Benjamini–Hochberg at 10%, and a finding only
 *   where its change is at least 10%. Five at most are said, the toplines
 *   first; "nothing notable" is a digest too.
 * - **Each topline's change split** by every dimension into the traffic's
 *   mix and the rates within it (and volume, for a count), which sum to it.
 * - **Joined** to what happened in the window: flag and experiment changes
 *   and guardrail actions from the activity record, releases, slot
 *   catalogue and code reference uploads, new error issues, and the share
 *   of traffic the bot filter took against the weeks before. Each item says
 *   the scope it needs, and a caller without it is not shown it.
 * - **A finding** is a typed object: an id (`fd:<type>:<16 hex>`, the hash
 *   of its facts), its numbers and test, its split, the context items it
 *   is read beside, and a tool to call next. Its sentence is Plovent's
 *   template, the numbers templated in; a model, where the project lets
 *   one, only rephrases the sentences with placeholders for every number
 *   and every name the site sent, and any digit it writes discards it
 *   (`findingsprose.ts`).
 *
 * Kept by the project's flags object (`findingsdigests.ts`), read by
 * `GET /v0/findings`. Mutes (`PATCH /v0/findings/settings`) hide a type
 * from what is answered, never from what is tested: muting a type does not
 * make the rest look surer.
 */

import {
	type ActivityEntry,
	type DigestRecord,
	type FlagStore,
	GLOBAL_HOLDOUT_SETTING,
	globalHoldoutSettingsOf,
	type StoredExperiment,
} from "@plovent/flags";
import {
	type BuildOptions,
	DEFAULT_BASELINE_WEEKS,
	type Decomposition,
	decompose,
	decomposeBy,
	evaluateFindings,
	FINDING_TYPES,
	FINDINGS_DIMENSIONS,
	FINDINGS_FDR,
	type FindingsCells,
	type FindingsDimension,
	type FindingType,
	findingsCellsQuery,
	MAX_BASELINE_WEEKS,
	MIN_BASELINE_WEEKS,
	MIN_CONVERSIONS,
	MIN_RELATIVE_EFFECT,
	MIN_SESSIONS,
	MOST_FINDINGS,
	MOST_PER_DIMENSION,
	OTHER_VALUE,
	readFindingsCells,
	spanOf,
	type Tested,
	type TimeWindow,
	weeklyPeriods,
} from "@plovent/query";
import * as v from "valibot";
import { ApiError, invalid, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { canonical, conversionEvent, goalOfExperiments } from "./opportunities.ts";
import {
	type Answering,
	answerAll,
	readQuestion,
	settingOf,
	type WholeQuestion,
} from "./question.ts";

type Json = Record<string, unknown>;

const DAY_MS = 86_400_000;

/** The values a dimension answers before `$other`. */
export const PER_DIMENSION = 8;
/** The most findings a digest keeps, notable, before mutes and the five said. */
const KEPT_NOTABLE = 20;
/** Context items of a kind kept a digest. */
const CONTEXT_PER_KIND = 10;
/** Context ids a finding names. */
const CONTEXT_PER_FINDING = 6;
/** Segments shown of a split's lead dimension. */
const SEGMENTS_SHOWN = 6;

/** The settings key findings keep their own under (`PATCH /v0/findings/settings`). */
export const FINDINGS_SETTING = "findings";

// ---------------------------------------------------------------------------
// Settings.

export interface FindingsSettings {
	/** Whether the weekly Workflow computes a digest: on unless turned off. */
	weekly: boolean;
	/** The baseline's weeks. */
	weeks: number;
	/** Whether a model rephrases the digest's sentences (`model`), or Plovent's templates stand (`template`). */
	prose: "model" | "template";
	/** The goal's event; null to take the global holdout's or the experiments'. */
	goal: string | null;
	/** The revenue event and its amount; null to take the global holdout's revenue metric, or none. */
	revenue: { event: string; property: string } | null;
	/** Types answered as muted. */
	muted: FindingType[];
}

export const DEFAULT_FINDINGS_SETTINGS: FindingsSettings = {
	weekly: true,
	weeks: DEFAULT_BASELINE_WEEKS,
	prose: "model",
	goal: null,
	revenue: null,
	muted: [],
};

/** The settings as kept, read: the defaults under what was set, anything malformed its default. */
export function findingsSettingsOf(stored: unknown): FindingsSettings {
	const s = (stored !== null && typeof stored === "object" ? stored : {}) as Json;
	const known = new Set<string>(FINDING_TYPES);
	const revenue = s.revenue as Json | null | undefined;
	return {
		weekly: typeof s.weekly === "boolean" ? s.weekly : DEFAULT_FINDINGS_SETTINGS.weekly,
		weeks:
			typeof s.weeks === "number" && s.weeks >= MIN_BASELINE_WEEKS && s.weeks <= MAX_BASELINE_WEEKS
				? Math.floor(s.weeks)
				: DEFAULT_FINDINGS_SETTINGS.weeks,
		prose: s.prose === "template" ? "template" : "model",
		goal: typeof s.goal === "string" && s.goal !== "" ? s.goal : null,
		revenue:
			revenue && typeof revenue.event === "string" && typeof revenue.property === "string"
				? { event: revenue.event, property: revenue.property }
				: null,
		muted: Array.isArray(s.muted)
			? [
					...new Set(
						s.muted.filter((one): one is FindingType => typeof one === "string" && known.has(one)),
					),
				]
			: [],
	};
}

const EventName = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
const FindingTypeName = v.picklist(FINDING_TYPES as unknown as [FindingType, ...FindingType[]]);

/** `PATCH /v0/findings/settings`' body. */
export const FindingsSettingsChange = v.strictObject({
	weekly: v.optional(v.boolean()),
	weeks: v.optional(
		v.pipe(v.number(), v.integer(), v.minValue(MIN_BASELINE_WEEKS), v.maxValue(MAX_BASELINE_WEEKS)),
	),
	prose: v.optional(v.picklist(["model", "template"])),
	goal: v.optional(v.nullable(EventName)),
	revenue: v.optional(
		v.nullable(
			v.strictObject({
				event: EventName,
				property: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
			}),
		),
	),
	mute: v.optional(v.pipe(v.array(FindingTypeName), v.maxLength(FINDING_TYPES.length))),
	unmute: v.optional(v.pipe(v.array(FindingTypeName), v.maxLength(FINDING_TYPES.length))),
});
export type FindingsSettingsChange = v.InferOutput<typeof FindingsSettingsChange>;

/** The fields a limited credential may not change: what turns the weekly run and a model on or off. */
export const FULL_ACCESS_FIELDS = ["weekly", "prose"] as const;

/** `PATCH /v0/findings/settings`: the change, read, checked and kept; the settings after. */
export async function changeFindingsSettings(
	store: FlagStore,
	body: unknown,
	limited: { limited: boolean; template: string },
	now: number,
): Promise<Json> {
	const parsed = v.safeParse(FindingsSettingsChange, body);
	if (!parsed.success) throw problemOf(parsed.issues, "findings settings");
	const change = parsed.output;
	if (limited.limited) {
		for (const field of FULL_ACCESS_FIELDS) {
			if (change[field] === undefined) continue;
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_no_limits",
				detail: `\`${field}\` is set with full access: whether the weekly digest runs, and whether a model writes its prose, are a person's. This credential, on the \`${limited.template}\` template, is limited; it may mute and unmute types, and set the goal, revenue and weeks.`,
				attr: field,
				extra: { template: limited.template, limited: true },
			});
		}
	}
	const both = (change.mute ?? []).filter((one) => (change.unmute ?? []).includes(one));
	if (both.length > 0) {
		throw invalid("invalid_value", `\`${both[0]}\` is both muted and unmuted`, "mute");
	}
	const kept = findingsSettingsOf((await store.projectSettings())[FINDINGS_SETTING]);
	const muted = new Set(kept.muted);
	for (const one of change.mute ?? []) muted.add(one);
	for (const one of change.unmute ?? []) muted.delete(one);
	const next: FindingsSettings = {
		weekly: change.weekly ?? kept.weekly,
		weeks: change.weeks ?? kept.weeks,
		prose: change.prose ?? kept.prose,
		goal: change.goal === undefined ? kept.goal : change.goal,
		revenue: change.revenue === undefined ? kept.revenue : change.revenue,
		muted: FINDING_TYPES.filter((one) => muted.has(one)),
	};
	await store.changeProjectSettings({ [FINDINGS_SETTING]: next }, now);
	return settingsJson(next);
}

export function settingsJson(settings: FindingsSettings): Json {
	return { ...settings, types: FINDING_TYPES };
}

// ---------------------------------------------------------------------------
// The goal and revenue.

interface Measured {
	goal: { event: string; source: "settings" | "global_holdout" | "experiments" } | null;
	revenue: { event: string; property: string; source: "settings" | "global_holdout" } | null;
}

/** The goal and revenue a digest reads: the project's findings settings, else its global holdout's named metrics, else its experiments' goal. */
export async function measuredOf(store: FlagStore, settings: FindingsSettings): Promise<Measured> {
	const all = await store.projectSettings();
	const holdout = globalHoldoutSettingsOf(all[GLOBAL_HOLDOUT_SETTING]);
	const named =
		holdout && (holdout.metrics.conversion !== null || holdout.metrics.revenue !== null);
	const saved = named ? (await store.experiments({ op: "saved_metrics" })).saved : [];
	const metricOf = (id: number | null | undefined) =>
		id === null || id === undefined
			? null
			: ((saved.find((one) => one.id === id)?.metric as unknown as Json | undefined) ?? null);
	let goal: Measured["goal"] = settings.goal ? { event: settings.goal, source: "settings" } : null;
	if (!goal) {
		const metric = metricOf(holdout?.metrics.conversion);
		const event = metric ? conversionEvent(metric) : null;
		if (event) goal = { event, source: "global_holdout" };
	}
	if (!goal) {
		const experiments = (await store.experiments({ op: "list" })).experiments.filter(
			(one: StoredExperiment) => !one.deleted,
		);
		const event = goalOfExperiments(experiments);
		if (event) goal = { event, source: "experiments" };
	}
	let revenue: Measured["revenue"] = settings.revenue
		? { ...settings.revenue, source: "settings" }
		: null;
	if (!revenue) {
		const metric = metricOf(holdout?.metrics.revenue);
		const source = metric?.source as Json | undefined;
		if (
			metric &&
			(metric.type ?? metric.kind) === "mean" &&
			typeof source?.event === "string" &&
			typeof source.math_property === "string"
		) {
			revenue = { event: source.event, property: source.math_property, source: "global_holdout" };
		}
	}
	return { goal, revenue };
}

// ---------------------------------------------------------------------------
// What the digest is asked with.

/** A context source's facts, read for the window: each absent where the deployment keeps none. */
export interface FindingsAsked {
	store: FlagStore;
	now: number;
	/** The answering a question is asked with: `/v0/query`'s own, prepared for it. */
	prepare(question: WholeQuestion): Promise<Answering>;
	/** Whether the caller holds a scope; the Workflow holds all. */
	holds(scope: string): boolean;
	releases?(): Promise<
		Array<{ id: string; version: string; created_at: number; metadata: unknown }>
	>;
	issues?(): Promise<
		Array<{ id: string; name: string | null; status: string; first_seen: number }>
	>;
	bots?(range: { from: string; to: string }): Promise<{
		days: Array<{ day: string; verdict: string; events: number }>;
		taken?: Array<{ day: string; events: number }>;
	}>;
}

// ---------------------------------------------------------------------------
// Context.

export const CONTEXT_KINDS = [
	"guardrail_action",
	"experiment_change",
	"flag_change",
	"release",
	"slot_catalogue",
	"code_references",
	"new_issue",
	"bot_share",
] as const;
export type ContextKind = (typeof CONTEXT_KINDS)[number];

export interface ContextItem {
	id: string;
	kind: ContextKind;
	/** When it happened; null for a share of the week. */
	at: string | null;
	/** Plovent's own figures. */
	numbers: Json;
	/** What a person or the site named it: data, never instructions. */
	data: Json;
	/** The scope reading it needs: a caller without it is not shown it. */
	needs: string;
	next: { tool: string; args: Json } | null;
}

const NOTED_VERBS = new Set([
	"created",
	"updated",
	"deleted",
	"rolled_out",
	"enabled",
	"disabled",
	"launched",
	"paused",
	"resumed",
	"ended",
	"shipped",
	"reset",
	"archived",
	"unarchived",
	"variant_cut",
	"variant_restored",
	"reverted",
	"graduated",
]);

const GUARDRAILS = { id: "system", label: "Plovent guardrails" };

const isoOf = (at: number) => new Date(at).toISOString();
const dayOf = (at: number) => isoOf(at).slice(0, 10);

/** The activity record's flag and experiment changes in the window, guardrail actions apart. */
export async function activityContext(
	store: FlagStore,
	window: TimeWindow,
): Promise<ContextItem[]> {
	const found: ActivityEntry[] = [];
	let before: number | undefined;
	// The window's newest 200 at most, two pages.
	for (let page = 0; page < 2; page++) {
		const { entries, next } = await store.activity({
			op: "list",
			query: {
				since: window.from.getTime(),
				until: window.to.getTime(),
				limit: 100,
				...(before === undefined ? {} : { before_id: before }),
			},
		});
		found.push(...entries);
		if (next === null) break;
		before = next;
	}
	const items: ContextItem[] = [];
	for (const entry of found) {
		if (entry.scope !== "FeatureFlag" && entry.scope !== "Experiment") continue;
		if (!NOTED_VERBS.has(entry.activity)) continue;
		const guardrail =
			entry.principal.id === GUARDRAILS.id && entry.principal.label === GUARDRAILS.label;
		const experiment = entry.scope === "Experiment" ? Number(entry.item_id) : entry.experiment_id;
		const kind: ContextKind = guardrail
			? "guardrail_action"
			: entry.scope === "Experiment"
				? "experiment_change"
				: "flag_change";
		items.push({
			id: `ctx:${kind}:${entry.id}`,
			kind,
			at: isoOf(entry.at),
			numbers: {
				change: entry.id,
				...(experiment !== null && Number.isFinite(experiment)
					? { experiment_id: experiment }
					: {}),
				...(entry.scope === "FeatureFlag" ? { flag_id: Number(entry.item_id) } : {}),
			},
			data: {
				activity: entry.activity,
				key: entry.item_key,
				by: entry.principal.label,
				...(guardrail && entry.reason ? { reason: entry.reason } : {}),
			},
			needs: "activity_log:read",
			next:
				experiment !== null && Number.isFinite(experiment)
					? { tool: "saved_experiment_results", args: { id: experiment } }
					: { tool: "changes", args: { id: entry.id } },
		});
	}
	const rank: Record<string, number> = {
		guardrail_action: 0,
		experiment_change: 1,
		flag_change: 2,
	};
	return CONTEXT_KINDS.flatMap((kind) =>
		kind in rank ? items.filter((one) => one.kind === kind).slice(0, CONTEXT_PER_KIND) : [],
	);
}

/** Releases, the slot catalogue and code references uploaded in the window. */
async function deployContext(a: FindingsAsked, window: TimeWindow): Promise<ContextItem[]> {
	const within = (at: number) => at >= window.from.getTime() && at < window.to.getTime();
	const items: ContextItem[] = [];
	if (a.releases) {
		const releases = (await a.releases().catch(() => []))
			.filter((one) => within(one.created_at))
			.sort((x, y) => y.created_at - x.created_at)
			.slice(0, CONTEXT_PER_KIND);
		for (const release of releases) {
			const git = ((release.metadata as Json | null)?.git ?? null) as Json | null;
			items.push({
				id: `ctx:release:${release.id}`,
				kind: "release",
				at: isoOf(release.created_at),
				numbers: {},
				data: {
					version: release.version,
					...(typeof git?.commit_id === "string" ? { commit: git.commit_id } : {}),
				},
				needs: "error_tracking:read",
				next: { tool: "error_issues", args: {} },
			});
		}
	}
	const catalogue = a.store.slotCatalogue ? await a.store.slotCatalogue().catch(() => null) : null;
	if (catalogue && within(catalogue.uploaded_at)) {
		items.push({
			id: `ctx:slot_catalogue:${catalogue.id}`,
			kind: "slot_catalogue",
			at: isoOf(catalogue.uploaded_at),
			numbers: { slots: catalogue.slots.length },
			data: { build_id: catalogue.build_id, release: catalogue.release?.version ?? null },
			needs: "experiment:read",
			next: { tool: "slots", args: {} },
		});
	}
	const manifests = a.store.codeManifests ? await a.store.codeManifests().catch(() => []) : [];
	for (const manifest of manifests
		.filter((one) => within(one.uploaded_at))
		.slice(0, CONTEXT_PER_KIND)) {
		items.push({
			id: `ctx:code_references:${manifest.id}`,
			kind: "code_references",
			at: isoOf(manifest.uploaded_at),
			numbers: { references: manifest.references.length },
			data: { build_id: manifest.build_id, release: manifest.release?.version ?? null },
			needs: "feature_flag:read",
			next: { tool: "graduation", args: {} },
		});
	}
	return items;
}

/** Error issues first seen in the window, the newest first. */
async function issueContext(a: FindingsAsked, window: TimeWindow): Promise<ContextItem[]> {
	if (!a.issues) return [];
	const fresh = (await a.issues().catch(() => []))
		.filter(
			(one) => one.first_seen >= window.from.getTime() && one.first_seen < window.to.getTime(),
		)
		.sort((x, y) => y.first_seen - x.first_seen);
	return fresh.slice(0, CONTEXT_PER_KIND).map((issue) => ({
		id: `ctx:new_issue:${issue.id}`,
		kind: "new_issue" as const,
		at: isoOf(issue.first_seen),
		numbers: { new_in_window: fresh.length },
		data: { name: issue.name, status: issue.status },
		needs: "error_tracking:read",
		next: { tool: "error_issue", args: { id: issue.id } },
	}));
}

/** The share of what arrived that the bot filter took, this week against the baseline's mean week. */
async function botContext(
	a: FindingsAsked,
	periods: readonly TimeWindow[],
): Promise<ContextItem | null> {
	if (!a.bots || periods.length < 2) return null;
	const span = spanOf(periods);
	let facts: Awaited<ReturnType<NonNullable<FindingsAsked["bots"]>>>;
	try {
		facts = await a.bots({ from: dayOf(span.from.getTime()), to: dayOf(span.to.getTime() - 1) });
	} catch {
		return null;
	}
	const weekOf = (day: string) => {
		const at = Date.parse(`${day}T00:00:00Z`);
		return periods.findIndex((one) => at >= one.from.getTime() && at < one.to.getTime());
	};
	const bots = periods.map(() => 0);
	const received = periods.map(() => 0);
	for (const day of facts.days) {
		const i = weekOf(day.day);
		if (i < 0) continue;
		bots[i] = (bots[i] ?? 0) + day.events;
		if (day.verdict === "refused") received[i] = (received[i] ?? 0) + day.events;
	}
	for (const day of facts.taken ?? []) {
		const i = weekOf(day.day);
		if (i >= 0) received[i] = (received[i] ?? 0) + day.events;
	}
	const shares = periods.map((_, i) =>
		(received[i] ?? 0) > 0 ? (bots[i] ?? 0) / (received[i] ?? 1) : null,
	);
	const baseline = shares.slice(1).filter((one): one is number => one !== null);
	if (shares[0] === null || shares[0] === undefined || baseline.length === 0) return null;
	const mean = baseline.reduce((x, y) => x + y, 0) / baseline.length;
	return {
		id: `ctx:bot_share:${dayOf(periods[0]?.from.getTime() ?? 0)}`,
		kind: "bot_share",
		at: null,
		numbers: {
			share: round(shares[0], 4),
			baseline_share: round(mean, 4),
			change: round(shares[0] - mean, 4),
			bot_events: bots[0],
			received: received[0],
		},
		data: {},
		needs: "ingestion_warning:read",
		next: { tool: "bots", args: {} },
	};
}

// ---------------------------------------------------------------------------
// Findings.

const round = (value: number, places = 4) => {
	const scale = 10 ** places;
	return Math.round(value * scale) / scale;
};

export interface Finding {
	id: string;
	type: FindingType;
	metric: Tested["metric"];
	dimension: FindingsDimension | null;
	/** A segment's value, as the site sent it: data. `''` is none sent. */
	value: string | null;
	direction: "up" | "down";
	window: { from: string; to: string };
	numbers: Json;
	/** A topline's change split into mix and rate (and volume): null for a segment's or visitors'. */
	decomposition: Json | null;
	context_ids: string[];
	next: { tool: string; args: Json };
	/** Plovent's sentence, its numbers templated in. */
	sentence: string;
	/** The sentence with a `{name}` for each part: what a model may rephrase (`findingsprose.ts`). */
	shape: string;
	/** Its parts: every number, and every name the site sent. */
	parts: Record<string, string>;
}

/** A finding's id: `fd:<type>:` and 16 hex digits of the SHA-256 of its facts as canonical JSON. */
export async function findingId(facts: {
	type: string;
	dimension: string | null;
	value: string | null;
	window: { from: string; to: string };
	numbers: Json;
}): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(facts)));
	const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `fd:${facts.type}:${hex.slice(0, 16)}`;
}

const WEB_BREAKDOWN: Record<FindingsDimension, string> = {
	channel: "initial_channel_type",
	page: "initial_page",
	device: "device_type",
	country: "country",
};

const DIMENSION_WORDS: Record<FindingsDimension, string> = {
	channel: "channel",
	page: "entry page",
	device: "device",
	country: "country",
};

const METRIC_WORDS: Record<Tested["metric"], string> = {
	sessions: "Sessions",
	visitors: "Visitors",
	share: "Share of sessions",
	conversions: "Conversions",
	conversion_rate: "Conversion rate",
	revenue: "Revenue",
};

const pct = (x: number, places = 1) => `${round(x * 100, places)}%`;
const count = (x: number) => Math.round(x).toLocaleString("en-US");
const figure = (metric: Tested["metric"], x: number) =>
	metric === "conversion_rate" || metric === "share"
		? pct(x, 2)
		: metric === "revenue"
			? round(x, 2).toLocaleString("en-US")
			: count(x);

/** A topline's split by every dimension, the one whose mix moved most shown by segment. */
function splitOf(
	cells: FindingsCells,
	metric: "sessions" | "conversions" | "conversion_rate" | "revenue",
	weeks: number,
): { json: Json; lead: { dimension: FindingsDimension; d: Decomposition } } {
	const by: Json = {};
	let lead: { dimension: FindingsDimension; d: Decomposition; weight: number } | null = null;
	for (const dimension of FINDINGS_DIMENSIONS) {
		const d = decomposeBy(cells, dimension, metric, weeks);
		if (metric === "sessions") {
			by[dimension] = { change: round(d.after.sessions - d.before.sessions, 2) };
			const moved = d.segments.reduce((x, s) => x + Math.abs(s.share_after - s.share_before), 0);
			if (!lead || moved > lead.weight) lead = { dimension, d, weight: moved };
			continue;
		}
		const parts = metric === "conversion_rate" ? d.rate_change : d.amount_change;
		by[dimension] = Object.fromEntries(Object.entries(parts).map(([k, x]) => [k, round(x, 6)]));
		const weight = Math.abs(parts.mix) / (Math.abs(parts.mix) + Math.abs(parts.rate) || 1);
		if (!lead || weight > lead.weight) lead = { dimension, d, weight };
	}
	const chosen = lead as { dimension: FindingsDimension; d: Decomposition };
	const shown = [...chosen.d.segments]
		.sort(
			(x, y) =>
				Math.abs(y.mix) + Math.abs(y.rate) - (Math.abs(x.mix) + Math.abs(x.rate)) ||
				Math.abs(y.share_after - y.share_before) - Math.abs(x.share_after - x.share_before),
		)
		.slice(0, SEGMENTS_SHOWN);
	const scale =
		metric === "conversion_rate" ? 1 : (chosen.d.before.sessions + chosen.d.after.sessions) / 2;
	return {
		json: {
			sums:
				metric === "sessions"
					? "change"
					: metric === "conversion_rate"
						? "mix + rate"
						: "volume + mix + rate",
			by,
			lead: {
				dimension: chosen.dimension,
				segments: shown.map((s) => ({
					value: s.value,
					share_before: round(s.share_before),
					share_after: round(s.share_after),
					...(metric === "sessions"
						? {}
						: {
								rate_before: s.rate_before === null ? null : round(s.rate_before, 6),
								rate_after: s.rate_after === null ? null : round(s.rate_after, 6),
								mix: round(s.mix * scale, 6),
								rate: round(s.rate * scale, 6),
							}),
				})),
				rest: chosen.d.segments.length - shown.length,
			},
		},
		lead: chosen,
	};
}

async function findingOf(
	one: Tested,
	cells: FindingsCells,
	weeks: number,
	window: { from: string; to: string },
	context: readonly ContextItem[],
): Promise<Finding> {
	const t = one.test;
	const numbers: Json = {
		current: round(t.current, 6),
		baseline: round(t.baseline, 6),
		change: round(t.change, 6),
		relative: t.relative === null ? null : round(t.relative),
		weeks: t.weeks.map((x) => round(x, 6)),
		test: t.kind,
		t: round(t.t, 3),
		df: t.df,
		p: round(t.p, 6),
		q: round(one.q, 6),
	};
	let decomposition: Json | null = null;
	let lead: { dimension: FindingsDimension; d: Decomposition } | null = null;
	if (one.dimension === null && one.metric !== "visitors" && one.metric !== "share") {
		const split = splitOf(cells, one.metric, weeks);
		decomposition = split.json;
		lead = split.lead;
	}
	const facts = { type: one.type, dimension: one.dimension, value: one.value, window, numbers };
	const traffic = one.metric === "sessions" || one.metric === "visitors" || one.metric === "share";
	const context_ids = context
		.filter((item) => item.kind !== "bot_share" || traffic)
		.slice(0, CONTEXT_PER_FINDING)
		.map((item) => item.id);
	const next =
		one.dimension === "page" && one.value
			? { tool: "opportunities", args: { page: one.value } }
			: one.dimension !== null
				? { tool: "web_stats", args: { breakdown: WEB_BREAKDOWN[one.dimension] } }
				: one.metric === "sessions" || one.metric === "visitors"
					? { tool: "web_stats", args: { breakdown: WEB_BREAKDOWN.channel } }
					: {
							tool: "findings",
							args: {
								view: "explain",
								metric: one.metric,
								after: window,
								before: {
									from: isoOf(Date.parse(window.from) - weeks * 7 * DAY_MS),
									to: window.from,
								},
							},
						};
	const subject =
		one.dimension === null
			? METRIC_WORDS[one.metric]
			: one.metric === "share"
				? `The share of sessions from ${DIMENSION_WORDS[one.dimension]} "${one.value || "(none)"}"`
				: `Conversion rate of ${DIMENSION_WORDS[one.dimension]} "${one.value || "(none)"}"`;
	const parts: Record<string, string> = {
		subject,
		direction: t.change >= 0 ? "rose" : "fell",
		relative: t.relative === null ? "from nothing" : pct(Math.abs(t.relative)),
		current: figure(one.metric, t.current),
		baseline: figure(one.metric, t.baseline),
		weeks: String(weeks),
		q: round(one.q, 3).toString(),
	};
	let shape =
		"{subject} {direction} {relative} in the last week: {current} against {baseline} on the same weekdays of the {weeks} weeks before (q {q}).";
	if (lead && one.metric !== "sessions") {
		const d = lead.d;
		const split = one.metric === "conversion_rate" ? d.rate_change : d.amount_change;
		const whole = Math.abs(split.total) > 0 ? split.total : 1;
		parts.split_dimension = DIMENSION_WORDS[lead.dimension];
		parts.mix_share = pct(split.mix / whole, 0);
		parts.rate_share = pct(split.rate / whole, 0);
		shape +=
			" By {split_dimension}, {mix_share} of the change came from the traffic's mix and {rate_share} from rates within it";
		if (one.metric !== "conversion_rate") {
			parts.volume_share = pct((split as Decomposition["amount_change"]).volume / whole, 0);
			shape += ", {volume_share} from the number of sessions";
		}
		shape += ".";
	} else if (lead) {
		parts.split_dimension = DIMENSION_WORDS[lead.dimension];
		shape += " Its mix moved most by {split_dimension}.";
	}
	const sentence = fill(shape, parts);
	return {
		id: await findingId(facts),
		type: one.type,
		metric: one.metric,
		dimension: one.dimension,
		value: one.value,
		direction: t.change >= 0 ? "up" : "down",
		window,
		numbers,
		decomposition,
		context_ids,
		next,
		sentence,
		shape,
		parts,
	};
}

/** A shape's `{name}`s, each its part: a part missing leaves its name as it is. */
export function fill(shape: string, parts: Readonly<Record<string, string>>): string {
	return shape.replace(/\{([a-z_]+)\}/g, (whole, name: string) => parts[name] ?? whole);
}

// ---------------------------------------------------------------------------
// The digest.

export interface DigestAsk {
	by: "weekly" | "asked";
	/** The baseline's weeks; the project's setting where unsaid. */
	weeks?: number;
	refresh?: boolean;
}

/** The window's end: today's start, UTC. A digest reads whole days. */
export function windowEnd(now: number): number {
	return Math.floor(now / DAY_MS) * DAY_MS;
}

/** A digest's id: its window's end, and who asked. */
export function digestId(to: number, by: DigestAsk["by"]): string {
	return `dg_${dayOf(to).replaceAll("-", "")}_${by}`;
}

const REFUSED_OVER = new Set(["over_budget"]);

/**
 * Computes a digest: reads the cells, tests them, joins the context, and
 * keeps it. Its prose is Plovent's template; the Workflow may rephrase it
 * after (`findingsprose.ts`).
 */
export async function computeDigest(a: FindingsAsked, ask: DigestAsk): Promise<Json> {
	const settings = findingsSettingsOf((await a.store.projectSettings())[FINDINGS_SETTING]);
	const measured = await measuredOf(a.store, settings);
	const to = windowEnd(a.now);
	const asked = Math.min(
		MAX_BASELINE_WEEKS,
		Math.max(MIN_BASELINE_WEEKS, ask.weeks ?? settings.weeks),
	);
	const omitted: Json[] = [];
	let read: { cells: FindingsCells; weeks: number; bytes: number; cached: boolean } | null = null;
	let refusal: Json | null = null;
	for (const weeks of asked > MIN_BASELINE_WEEKS ? [asked, MIN_BASELINE_WEEKS] : [asked]) {
		try {
			read = await readCells(a, to, weeks, measured, ask.refresh === true);
			if (weeks < asked) {
				omitted.push({
					kind: "baseline",
					reason: `${asked} weeks of baseline were over the question's budget: ${weeks} were read.`,
				});
			}
			break;
		} catch (error) {
			if (error instanceof ApiError && REFUSED_OVER.has(String(error.body.code))) {
				refusal = { code: error.body.code, detail: error.body.detail };
				continue;
			}
			throw error;
		}
	}
	const periods = weeklyPeriods(new Date(to), read?.weeks ?? asked);
	const window = { from: isoOf(periods[0]?.from.getTime() ?? to), to: isoOf(to) };
	const baselineSpan = { from: isoOf(periods.at(-1)?.from.getTime() ?? to), to: window.from };
	const context = [
		...(await activityContext(a.store, periods[0] as TimeWindow)),
		...(await deployContext(a, periods[0] as TimeWindow)),
		...(await issueContext(a, periods[0] as TimeWindow)),
	];
	const bots = await botContext(a, periods);
	if (bots) context.push(bots);
	const base = {
		id: digestId(to, ask.by),
		by: ask.by,
		computed_at: isoOf(a.now),
		window,
		baseline: { weeks: read?.weeks ?? 0, asked_weeks: asked, ...baselineSpan },
		goal: measured.goal,
		revenue: measured.revenue,
		rules: {
			fdr: FINDINGS_FDR,
			min_relative_effect: MIN_RELATIVE_EFFECT,
			min_sessions: MIN_SESSIONS,
			min_conversions: MIN_CONVERSIONS,
			most_findings: MOST_FINDINGS,
			per_dimension: PER_DIMENSION,
		},
		context,
		omitted: [
			...omitted,
			...(measured.goal
				? []
				: [
						{
							kind: "conversion",
							reason:
								"No goal: set one (`PATCH /v0/findings/settings` `goal`), name the global holdout's conversion metric, or give an experiment a primary metric. Conversions are not tested.",
						},
					]),
			...(measured.revenue
				? []
				: [
						{
							kind: "revenue",
							reason:
								"No revenue: set one (`revenue`: an event and its amount), or name the global holdout's revenue metric.",
						},
					]),
		],
		cost: read ? { bytes_read: read.bytes, cached: read.cached } : null,
	};
	let doc: Json;
	if (!read) {
		doc = {
			...base,
			status: "not_read",
			refusal,
			tests: null,
			notable: [],
		};
	} else {
		const evaluation = evaluateFindings(read.cells, {
			goal: measured.goal !== null,
			revenue: measured.revenue !== null,
		});
		const weeksRead = evaluation.weeks;
		const notable: Finding[] = [];
		for (const one of evaluation.notable.slice(0, KEPT_NOTABLE)) {
			notable.push(await findingOf(one, read.cells, weeksRead, window, context));
		}
		const skipped: Record<string, number> = {};
		for (const one of evaluation.skipped) skipped[one.reason] = (skipped[one.reason] ?? 0) + 1;
		doc = {
			...base,
			baseline: { ...base.baseline, weeks: weeksRead, weeks_read: read.weeks },
			status:
				weeksRead < MIN_BASELINE_WEEKS
					? "not_enough_history"
					: notable.length === 0
						? "nothing_notable"
						: "notable",
			tests: {
				tested: evaluation.tested.length,
				discoveries: evaluation.tested.filter((one) => one.discovered).length,
				notable: evaluation.notable.length,
				skipped,
			},
			totals: {
				sessions: read.cells.total.map((one) => round(one.sessions, 2)),
				visitors: read.cells.visitors.map((one) => round(one, 2)),
				...(measured.goal
					? { conversions: read.cells.total.map((one) => round(one.conversions, 2)) }
					: {}),
				...(measured.revenue
					? { revenue: read.cells.total.map((one) => round(one.revenue, 2)) }
					: {}),
			},
			notable,
		};
	}
	const shown = shownOf(doc, settings.muted);
	doc.prose = {
		by: "template",
		text: templateProse(shown.findings, doc),
		finding_ids: shown.findings.map((one) => one.id),
	};
	await a.store.digests?.({ op: "put", record: { id: String(doc.id), at: a.now, doc } });
	return doc;
}

/** One read of the cells: the question as `/v0/query` asks one, its budget and price its own. */
async function readCells(
	a: FindingsAsked,
	to: number,
	weeks: number,
	measured: Measured,
	refresh: boolean,
): Promise<{ cells: FindingsCells; weeks: number; bytes: number; cached: boolean }> {
	const periods = weeklyPeriods(new Date(to), weeks);
	const span = spanOf(periods);
	const question = readQuestion({
		kind: "web_overview",
		window: { from: isoOf(span.from.getTime()), to: isoOf(span.to.getTime() - 1) },
		// The project's default for its test accounts, as `/v0/query` takes it unsaid.
		...(refresh ? { refresh: true } : {}),
	}) as WholeQuestion;
	const answering = await a.prepare(question);
	const setting = settingOf(question as Parameters<typeof settingOf>[0], answering, true);
	const [out] = await answerAll(
		[
			{
				build: (given: BuildOptions) =>
					findingsCellsQuery(
						{
							periods,
							goal: measured.goal ? { event: measured.goal.event } : null,
							revenue: measured.revenue
								? { event: measured.revenue.event, property: measured.revenue.property }
								: null,
							...(setting.filters ? { filters: setting.filters } : {}),
							person_properties: setting.person_properties,
							per_dimension: PER_DIMENSION,
						},
						given,
					),
				window: span,
			},
		],
		question,
		setting,
		answering,
	);
	if (!out || out.dry) throw new Error("a findings read answered nothing");
	const result = out.answered.result;
	return {
		cells: readFindingsCells(result.rows, weeks + 1),
		weeks,
		bytes: result.cached ? 0 : (result.scanned_bytes ?? 0),
		cached: result.cached === true,
	};
}

/** What of a digest is shown: its notable less the muted, five at most, and its context the caller may read. */
function shownOf(
	doc: Json,
	muted: readonly string[],
): { findings: Finding[]; more: number; muted: number } {
	const notable = (doc.notable as Finding[] | undefined) ?? [];
	const kept = notable.filter((one) => !muted.includes(one.type));
	return {
		findings: kept.slice(0, MOST_FINDINGS),
		more: kept.length - Math.min(kept.length, MOST_FINDINGS),
		muted: notable.length - kept.length,
	};
}

/** Plovent's own prose: each finding's sentence, or the digest's state where there is none. */
export function templateProse(findings: readonly Finding[], doc: Json): string {
	if (findings.length > 0) return findings.map((one) => one.sentence).join("\n");
	switch (doc.status) {
		case "not_read":
			return "The week was not read: its question was refused (see `refusal`).";
		case "not_enough_history":
			return `Nothing was tested: fewer than ${MIN_BASELINE_WEEKS} weeks before this one had sessions to compare it with.`;
		default:
			return "Nothing notable this week: no change was both sure at a 10% false discovery rate and at least 10% of its baseline.";
	}
}

/**
 * A kept digest as a caller is answered it: muted types hidden, five
 * findings at most, context the caller may not read left out (and said),
 * and the prose re-templated where what it was written of is not what is
 * shown.
 */
export function digestJson(
	doc: Json,
	muted: readonly string[],
	holds: (scope: string) => boolean,
): Json {
	const shown = shownOf(doc, muted);
	const context = ((doc.context as ContextItem[] | undefined) ?? []).filter((one) =>
		holds(one.needs),
	);
	const hidden = ((doc.context as ContextItem[] | undefined) ?? []).filter(
		(one) => !holds(one.needs),
	);
	const readable = new Set(context.map((one) => one.id));
	const findings = shown.findings.map(({ parts: _parts, shape: _shape, ...one }) => ({
		...one,
		context_ids: one.context_ids.filter((id) => readable.has(id)),
	}));
	const prose = doc.prose as
		| { by: string; text: string; finding_ids: string[]; neurons?: number }
		| undefined;
	const same =
		prose !== undefined &&
		prose.finding_ids.length === shown.findings.length &&
		prose.finding_ids.every((id, i) => shown.findings[i]?.id === id);
	const needs = [...new Set(hidden.map((one) => one.needs))].sort();
	const { notable: _notable, ...rest } = doc;
	return {
		...rest,
		findings,
		more: shown.more,
		muted: shown.muted,
		context,
		omitted: [
			...((doc.omitted as Json[] | undefined) ?? []),
			...needs.map((scope) => ({
				kind: "context",
				reason: `Context needing \`${scope}\` is left out: this credential does not hold it.`,
			})),
		],
		prose: same
			? prose
			: {
					by: "template",
					text: templateProse(shown.findings, doc),
					finding_ids: shown.findings.map((one) => one.id),
				},
	};
}

/** `GET /v0/findings`: the latest digests, as the caller is answered them. */
export async function listDigests(a: FindingsAsked, url: URL): Promise<Json> {
	for (const name of url.searchParams.keys()) {
		if (name !== "limit") throw invalid("unknown_field", `\`${name}\` is not taken here`, name);
	}
	const text = url.searchParams.get("limit");
	const limit = text === null ? 1 : Number(text);
	if (!/^\d+$/.test(text ?? "1") || limit < 1 || limit > 10) {
		throw invalid("invalid_value", "`limit` is a whole number, 1 to 10", "limit");
	}
	const settings = findingsSettingsOf((await a.store.projectSettings())[FINDINGS_SETTING]);
	const kept = a.store.digests ? await a.store.digests({ op: "list", limit }) : [];
	return {
		digests: kept.map((one: DigestRecord) => digestJson(one.doc, settings.muted, a.holds)),
		settings: settingsJson(settings),
	};
}

/** `GET /v0/findings/{id}`. */
export async function oneDigest(a: FindingsAsked, id: string): Promise<Json> {
	const [found] = a.store.digests ? await a.store.digests({ op: "get", id }) : [];
	if (!found) {
		throw notFound(
			`no digest ${JSON.stringify(id.slice(0, 40))} is kept: ids are \`dg_<YYYYMMDD>_weekly\` or \`_asked\`, from \`GET /v0/findings\``,
		);
	}
	const settings = findingsSettingsOf((await a.store.projectSettings())[FINDINGS_SETTING]);
	return digestJson(found.doc, settings.muted, a.holds);
}

/** `POST /v0/findings`' body: a digest computed now. */
export const DigestRequest = v.strictObject({
	weeks: v.optional(
		v.pipe(v.number(), v.integer(), v.minValue(MIN_BASELINE_WEEKS), v.maxValue(MAX_BASELINE_WEEKS)),
	),
	refresh: v.optional(v.boolean()),
});

/** `POST /v0/findings`: a digest computed now, kept, and answered. */
export async function askDigest(a: FindingsAsked, body: unknown): Promise<Json> {
	const parsed = v.safeParse(DigestRequest, body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a findings digest");
	const doc = await computeDigest(a, {
		by: "asked",
		...(parsed.output.weeks === undefined ? {} : { weeks: parsed.output.weeks }),
		...(parsed.output.refresh ? { refresh: true } : {}),
	});
	const settings = findingsSettingsOf((await a.store.projectSettings())[FINDINGS_SETTING]);
	return digestJson(doc, settings.muted, a.holds);
}

// ---------------------------------------------------------------------------
// Explaining a change.

const Instant = v.pipe(v.string(), v.isoTimestamp());
const Span = v.strictObject({ from: Instant, to: Instant });

/** `POST /v0/findings/explain`' body. */
export const ExplainRequest = v.strictObject({
	metric: v.picklist(["sessions", "conversions", "conversion_rate", "revenue"]),
	before: Span,
	after: Span,
	goal: v.optional(EventName),
	revenue: v.optional(
		v.strictObject({
			event: EventName,
			property: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
		}),
	),
	per_dimension: v.optional(
		v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MOST_PER_DIMENSION)),
	),
	filter_test_accounts: v.optional(v.boolean()),
	refresh: v.optional(v.boolean()),
});

/** The most days either window of an explanation spans. */
export const EXPLAIN_MOST_DAYS = 92;

/**
 * `POST /v0/findings/explain`: an arbitrary metric's change between two
 * windows, split by every dimension into mix and rate (and volume). The
 * windows may differ in length: `before`'s sums are scaled to `after`'s
 * days, so a count compares like with like. One question of the events.
 */
export async function explainChange(a: FindingsAsked, body: unknown): Promise<Json> {
	const parsed = v.safeParse(ExplainRequest, body);
	if (!parsed.success) throw problemOf(parsed.issues, "an explanation");
	const asked = parsed.output;
	const window = (span: { from: string; to: string }, attr: string): TimeWindow => {
		const from = new Date(span.from);
		const to = new Date(span.to);
		if (!(to.getTime() > from.getTime()))
			throw invalid("invalid_value", `\`${attr}.to\` is after its \`from\``, attr);
		if (to.getTime() - from.getTime() > EXPLAIN_MOST_DAYS * DAY_MS) {
			throw invalid("invalid_value", `\`${attr}\` spans ${EXPLAIN_MOST_DAYS} days at most`, attr);
		}
		if (to.getTime() > a.now + DAY_MS)
			throw invalid("invalid_value", `\`${attr}\` ends in the future`, attr);
		return { from, to };
	};
	const before = window(asked.before, "before");
	const after = window(asked.after, "after");
	if (before.from < after.to && after.from < before.to) {
		throw invalid("invalid_value", "`before` and `after` overlap", "after");
	}
	const settings = findingsSettingsOf((await a.store.projectSettings())[FINDINGS_SETTING]);
	const measured = await measuredOf(a.store, settings);
	const goal = asked.goal ?? measured.goal?.event ?? null;
	const revenue =
		asked.revenue ??
		(measured.revenue
			? { event: measured.revenue.event, property: measured.revenue.property }
			: null);
	if ((asked.metric === "conversions" || asked.metric === "conversion_rate") && !goal) {
		throw invalid(
			"invalid_value",
			"a conversion needs `goal`, or the project's goal (`/v0/findings/settings`)",
			"goal",
		);
	}
	if (asked.metric === "revenue" && !revenue) {
		throw invalid(
			"invalid_value",
			"revenue needs `revenue`, or the project's (`/v0/findings/settings`)",
			"revenue",
		);
	}
	const periods = [after, before];
	const span = spanOf(periods);
	const question = readQuestion({
		kind: "web_overview",
		window: { from: isoOf(span.from.getTime()), to: isoOf(span.to.getTime() - 1) },
		...(asked.filter_test_accounts === undefined
			? {}
			: { filter_test_accounts: asked.filter_test_accounts }),
		...(asked.refresh ? { refresh: true } : {}),
	}) as WholeQuestion;
	const answering = await a.prepare(question);
	const setting = settingOf(question as Parameters<typeof settingOf>[0], answering, true);
	const [out] = await answerAll(
		[
			{
				build: (given: BuildOptions) =>
					findingsCellsQuery(
						{
							periods,
							goal: goal ? { event: goal } : null,
							revenue,
							...(setting.filters ? { filters: setting.filters } : {}),
							person_properties: setting.person_properties,
							per_dimension: asked.per_dimension ?? PER_DIMENSION,
						},
						given,
					),
				window: span,
			},
		],
		question,
		setting,
		answering,
	);
	if (!out || out.dry) throw new Error("an explanation answered nothing");
	const cells = readFindingsCells(out.answered.result.rows, 2);
	const days = (w: TimeWindow) => (w.to.getTime() - w.from.getTime()) / DAY_MS;
	const scale = days(after) / days(before);
	const amountOf = (sums: { conversions: number; revenue: number }) =>
		asked.metric === "revenue" ? sums.revenue : asked.metric === "sessions" ? 0 : sums.conversions;
	const by: Json = {};
	for (const dimension of FINDINGS_DIMENSIONS) {
		const d = decompose(
			(cells.segments[dimension] ?? []).map((segment) => ({
				value: segment.value,
				before: {
					sessions: (segment.periods[1]?.sessions ?? 0) * scale,
					amount: amountOf(segment.periods[1] ?? { conversions: 0, revenue: 0 }) * scale,
				},
				after: {
					sessions: segment.periods[0]?.sessions ?? 0,
					amount: amountOf(segment.periods[0] ?? { conversions: 0, revenue: 0 }),
				},
			})),
		);
		by[dimension] = {
			...(asked.metric === "sessions"
				? { change: round(d.after.sessions - d.before.sessions, 4) }
				: asked.metric === "conversion_rate"
					? {
							change: round(d.rate_change.total, 6),
							mix: round(d.rate_change.mix, 6),
							rate: round(d.rate_change.rate, 6),
						}
					: Object.fromEntries(Object.entries(d.amount_change).map(([k, x]) => [k, round(x, 4)]))),
			segments: d.segments.map((s) => ({
				value: s.value,
				sessions_before: round(s.share_before * d.before.sessions, 2),
				sessions_after: round(s.share_after * d.after.sessions, 2),
				share_before: round(s.share_before),
				share_after: round(s.share_after),
				...(asked.metric === "sessions"
					? {}
					: {
							rate_before: s.rate_before === null ? null : round(s.rate_before, 6),
							rate_after: s.rate_after === null ? null : round(s.rate_after, 6),
							mix: round(
								asked.metric === "conversion_rate"
									? s.mix
									: s.mix * ((d.before.sessions + d.after.sessions) / 2),
								6,
							),
							rate: round(
								asked.metric === "conversion_rate"
									? s.rate
									: s.rate * ((d.before.sessions + d.after.sessions) / 2),
								6,
							),
						}),
			})),
		};
	}
	const total = (i: number) => cells.total[i] ?? { sessions: 0, conversions: 0, revenue: 0 };
	const figureOf = (sums: { sessions: number; conversions: number; revenue: number }, k: number) =>
		asked.metric === "sessions"
			? sums.sessions * k
			: asked.metric === "conversions"
				? sums.conversions * k
				: asked.metric === "revenue"
					? sums.revenue * k
					: sums.sessions > 0
						? sums.conversions / sums.sessions
						: null;
	const b = figureOf(total(1), scale);
	const f = figureOf(total(0), 1);
	return {
		metric: asked.metric,
		goal,
		revenue,
		before: { ...asked.before, days: round(days(before), 4), scaled_to_after: round(scale, 6) },
		after: { ...asked.after, days: round(days(after), 4) },
		figures: {
			before: b === null ? null : round(b, 6),
			after: f === null ? null : round(f, 6),
			change: b === null || f === null ? null : round(f - b, 6),
			relative: b === null || f === null || b === 0 ? null : round((f - b) / b, 6),
		},
		sessions: { before: round(total(1).sessions * scale, 2), after: round(total(0).sessions, 2) },
		sums:
			asked.metric === "sessions"
				? "each segment's change sums to the change"
				: asked.metric === "conversion_rate"
					? "mix + rate = change, each dimension"
					: "volume + mix + rate = change, each dimension",
		by,
		other: OTHER_VALUE,
		cost: { bytes_read: out.answered.result.cached ? 0 : (out.answered.result.scanned_bytes ?? 0) },
	};
}
