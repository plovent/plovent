/**
 * An issue's AI diagnosis (the urgent errors path's step 12, API.md §5.22):
 * a model's reading of what went wrong, why it likely did, who it reaches and
 * what to do next, kept in the project's object beside its issues.
 *
 * PostHog's counterpart is its issue summary (products/error_tracking/
 * backend/logic/issue_summaries.py and issue_summary_prompt.py at
 * 3f112de3b3): written once as an issue is made, from its first exception,
 * as four fields, a team held to a token bucket (200, refilled 60 an hour),
 * a summary dropped whole where a field holds a URL or a shell command. Here
 * the same four fields, and one a project's incident (`lifecycle.ts`): an
 * issue's first-party alert starts one, a person may ask for another, and
 * the project's day is held to `daily_limit` of them, 200 unless set.
 *
 * Only an issue's latest diagnosis is kept, 30 days at most. The model is
 * told to name no visitor, and the ids it was shown, and any email address,
 * are taken out of what it wrote (`withoutIds`). What it read was still
 * theirs, though, and an error's message may name someone in words no id
 * matches: so each diagnosis keeps the visitors and sessions it was shown
 * (`visitors`, never served), and erasing a person deletes every diagnosis
 * written from them (`eraseDiagnoses`).
 *
 * Beside them, each issue's latest alert's exception (`keepAlertExceptions`):
 * a person who asks within the minutes before the events table has it reads
 * it from there. Kept, erased and expired as diagnoses are.
 */

import type { LifecycleTables } from "./lifecycle.ts";

/** What the model writes: PostHog's four fields. */
export interface DiagnosisSummary {
	what_happened: string;
	/** Starts "Likely" or "Possibly": a hypothesis, never a finding. */
	likely_cause: string;
	who_is_affected: string;
	suggested_next_step: string;
}

/** Where a diagnosis is: asked and being written, written, or failed with a reason. */
export type DiagnosisState = "running" | "ready" | "failed";

/** What the model was shown, by source, as the answer lists it. */
export type DiagnosisSource =
	| "issue"
	| "exception"
	| "stack"
	| "release"
	| "incident"
	| "recording"
	| "server_occurrences"
	| "worker_logs"
	| "worker_traces";

export interface Diagnosis {
	issue_id: string;
	/** The incident it was written for, where the issue had one. */
	incident_id: string | null;
	state: DiagnosisState;
	summary: DiagnosisSummary | null;
	/** Why it failed, where it did. */
	reason: string | null;
	provider: string;
	model: string;
	sources: DiagnosisSource[];
	/**
	 * What started it: an alert's incident, or asked for, by a person or an
	 * agent alike. Written "person" before 2026-11-10, read as "asked".
	 */
	by: "incident" | "asked";
	started_at: number;
	finished_at: number | null;
	/** What the call cost at the model's list price, where it is known. */
	cost_usd: number | null;
	/**
	 * Workers AI's neurons it took, counted against the project's day: its
	 * cost in them, else an estimate for a call whose usage went unsaid; 0
	 * where no Workers AI model was asked. Absent from one kept before.
	 */
	neurons?: number;
	/**
	 * Neurons counted against its day as it was claimed, before the model was
	 * asked (`DIAGNOSIS_RESERVED_NEURONS`): given back as it is written, for
	 * what it took. In the row of one being written only: never read out of
	 * the store (`DiagnosisStore.diagnosis`), nor served.
	 */
	reserved?: number;
	/**
	 * The visitors' ids and sessions the model was shown, kept beside it (not
	 * in it) so erasing one of them deletes it; never served.
	 */
	visitors?: string[];
}

/** An issue's latest alert's exception, kept for a diagnosis asked before the table has it. */
export interface AlertException {
	issue_id: string;
	/** When it happened, epoch ms. */
	at: number;
	/** What a diagnosis reads of its properties (`ALERT_EXCEPTION_KEYS`). */
	properties: Record<string, unknown>;
	/** Whose it was: ids and sessions, for an erasure. */
	visitors: string[];
}

/** The exception's properties a diagnosis reads, kept of an alert's. */
const ALERT_EXCEPTION_KEYS = [
	"$exception_list",
	"$exception_level",
	"$exception_release",
	"$exception_symbolication",
	"$lib",
	"$lib_version",
	"$current_url",
	"$browser",
	"$os",
	"$session_id",
	"$cf_ray",
] as const;
/** The most of an alert's exception kept: a larger one is not. */
const MAX_ALERT_EXCEPTION_BYTES = 64 * 1024;

const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const textOf = (value: unknown): string | null =>
	typeof value === "string" && value !== "" ? value : null;

/**
 * What a diagnosis keeps of an alert (a lifecycle internal event's
 * properties): its exception's own, where it carried them and they fit, with
 * whose it was. Null otherwise.
 */
export function alertExceptionOf(alert: Record<string, unknown>): AlertException | null {
	const props = alert.exception_props;
	const issueId = textOf(alert.issue_id);
	if (!isObject(props) || !issueId) return null;
	const properties: Record<string, unknown> = {};
	for (const key of ALERT_EXCEPTION_KEYS) if (key in props) properties[key] = props[key];
	if (!Array.isArray(properties.$exception_list)) return null;
	if (new TextEncoder().encode(JSON.stringify(properties)).length > MAX_ALERT_EXCEPTION_BYTES) {
		return null;
	}
	const occurrence = isObject(alert.occurrence) ? alert.occurrence : {};
	const visitors = [
		occurrence.distinct_id,
		occurrence.session_id,
		props.$session_id,
		props.$anon_distinct_id,
		props.$device_id,
		props.distinct_id,
	]
		.map(textOf)
		.filter((one): one is string => one !== null);
	const at = Date.parse(textOf(alert.exception_timestamp) ?? "");
	return {
		issue_id: issueId,
		at: Number.isFinite(at) ? at : 0,
		properties,
		visitors: [...new Set(visitors)],
	};
}

/** Which model diagnoses a project's issues, and how many a day. */
export interface DiagnosisConfig {
	enabled: boolean;
	/** Workers AI through the deployment's `AI` binding, or AI Gateway's catalogue through it. */
	provider: "workers_ai" | "ai_gateway";
	/** The provider's model; null for `DEFAULT_DIAGNOSIS_MODEL` (Workers AI's). */
	model: string | null;
	/** Diagnoses the project may have written a UTC day, by alert and person alike. */
	daily_limit: number;
	/**
	 * Workers AI's neurons the project's diagnoses may take a UTC day; null for
	 * no limit but `daily_limit`. 2,500 unless set: a quarter of the 10,000 a
	 * Cloudflare account has free each day, so four sites' diagnoses cost
	 * nothing. Asked of Workers AI only: AI Gateway's catalogue is paid apart.
	 */
	daily_neurons: number | null;
}

/**
 * Workers AI's GLM 4.7 Flash: Z.ai's, as PostHog's summaries run Z.ai's GLM
 * 5.2; asked in OpenAI's chat completion form, with a 131k context, at $0.06
 * in and $0.40 out a million tokens (Cloudflare's pricing page, 2026-11-08).
 */
export const DEFAULT_DIAGNOSIS_MODEL = "@cf/zai-org/glm-4.7-flash";

export const DEFAULT_DIAGNOSIS_CONFIG: DiagnosisConfig = {
	enabled: true,
	provider: "workers_ai",
	model: null,
	daily_limit: 200,
	daily_neurons: 2_500,
};

/** Workers AI's price of a neuron, in dollars: $0.011 a thousand (its pricing page, 2026-11-08). */
export const USD_PER_NEURON = 0.011 / 1000;
/**
 * What a claimed diagnosis counts against its project's day until it is
 * written: about the most one takes (30,000 tokens read and 8,000 written at
 * GLM 4.7 Flash's price, 456 neurons). Counted as it is claimed, so diagnoses
 * claimed together, none yet written, cannot pass `daily_neurons` between
 * them; what it took is counted in its place when it is written.
 */
export const DIAGNOSIS_RESERVED_NEURONS = 500;
/** The most a project's neurons may be set to a day: a million, $11. */
export const MAX_DIAGNOSIS_DAILY_NEURONS = 1_000_000;

/** The most a project's day may be set to. */
export const MAX_DIAGNOSIS_DAILY_LIMIT = 10_000;
/** How long a diagnosis may be writing before another may be asked: a Workflow that died. */
export const DIAGNOSIS_RUNNING_MS = 10 * 60_000;
/** Issues whose latest diagnosis a project's object keeps: the oldest go past it. */
export const MAX_DIAGNOSES = 2_000;
/** How long a diagnosis is kept from when it was asked: what it read may be a person's. */
export const DIAGNOSIS_KEPT_MS = 30 * 86_400_000;
/** UTC days whose counts are kept. */
const DAYS_KEPT = 7;
const DAY_MS = 86_400_000;

const DIAGNOSIS_CONFIG = "diagnosis_config";

/** A project's diagnosis config, the defaults under what it set. */
export function diagnosisConfigOf(tables: Pick<LifecycleTables, "setting">): DiagnosisConfig {
	return { ...DEFAULT_DIAGNOSIS_CONFIG, ...tables.setting<DiagnosisConfig>(DIAGNOSIS_CONFIG) };
}

/** The config changed: a part of it, the rest kept. */
export function updateDiagnosisConfig(
	tables: Pick<LifecycleTables, "setting" | "putSetting">,
	change: Partial<DiagnosisConfig>,
): DiagnosisConfig {
	const next = { ...diagnosisConfigOf(tables), ...change };
	tables.putSetting(DIAGNOSIS_CONFIG, next);
	return next;
}

/** One written before 2026-11-10 said a person asked it: now "asked", an agent's ask alike. */
const askedNotPerson = <T extends { by: string }>(one: T): T & { by: "incident" | "asked" } =>
	({ ...one, by: one.by === "incident" ? "incident" : "asked" }) as T & {
		by: "incident" | "asked";
	};

/** A diagnosis asked for: of an issue, for its incident, by whom. */
export interface DiagnosisAsk {
	issue_id: string;
	incident_id: string | null;
	by: Diagnosis["by"];
	/** An ask: written again though the incident has one. */
	again?: boolean;
}

/** Whether a diagnosis may be written: and with which config, or why not. */
export type DiagnosisClaim =
	| { claimed: true; config: DiagnosisConfig }
	| { claimed: false; reason: DiagnosisRefusal };

/** Why a diagnosis was not claimed: turned off, written for the incident, being written, past the day's count or its neurons. */
export type DiagnosisRefusal = "disabled" | "written" | "running" | "over_limit" | "over_neurons";

/** What a project's diagnoses took a UTC day: its neurons with what those being written reserve. */
export interface DiagnosisDay {
	diagnoses: number;
	neurons: number;
}

export interface DiagnosisTables {
	diagnosis(issueId: string): Diagnosis | null;
	putDiagnosis(diagnosis: Diagnosis): void;
	/** Diagnoses counted on the UTC day starting at `day`. */
	dayCount(day: number): number;
	countDay(day: number): void;
	/** Workers AI's neurons taken on the day. */
	dayNeurons(day: number): number;
	addNeurons(day: number, neurons: number): void;
	pruneDays(before: number): void;
	/** All but the newest `keep` by when started dropped. */
	trim(keep: number): void;
	/** Those asked before `before` dropped, and alerts' exceptions from before it: how many. */
	expire(before: number): number;
	/** Those shown any of these visitors' ids or sessions dropped, and their alerts' exceptions: how many. */
	eraseVisitors(ids: readonly string[]): number;
	/** An issue's alert's exception kept, where it is not older than the one kept. */
	keepException(row: AlertException): void;
	alertException(issueId: string): AlertException | null;
}

const dayOf = (now: number) => Math.floor(now / DAY_MS) * DAY_MS;

/**
 * A diagnosis claimed, or why not: none where the project turned them off;
 * none for an incident already written for, unless a person asks again; none
 * while one is being written; none past the day's limit. A claim counts on
 * the day and is kept as running.
 */
export function claimDiagnosis(
	tables: DiagnosisTables,
	settings: Pick<LifecycleTables, "setting">,
	ask: DiagnosisAsk,
	provider: { provider: string; model: string },
	now: number,
): DiagnosisClaim {
	const config = diagnosisConfigOf(settings);
	if (!config.enabled) return { claimed: false, reason: "disabled" };
	const before = tables.diagnosis(ask.issue_id);
	if (before?.state === "running" && now - before.started_at < DIAGNOSIS_RUNNING_MS) {
		return { claimed: false, reason: "running" };
	}
	if (before && !ask.again && before.state === "ready" && before.incident_id === ask.incident_id) {
		return { claimed: false, reason: "written" };
	}
	const day = dayOf(now);
	if (tables.dayCount(day) >= config.daily_limit) return { claimed: false, reason: "over_limit" };
	// One still said to be written is one whose Workflow died: what it reserved goes to
	// the claim that takes its place, and does not stand in that claim's way.
	const stale = before?.state === "running" ? before : null;
	const given = stale?.reserved ?? 0;
	const givenToday = stale && dayOf(stale.started_at) === day ? given : 0;
	const metered = config.provider === "workers_ai" && config.daily_neurons !== null;
	if (metered && tables.dayNeurons(day) - givenToday >= (config.daily_neurons as number)) {
		return { claimed: false, reason: "over_neurons" };
	}
	if (stale && given > 0) tables.addNeurons(dayOf(stale.started_at), -given);
	const reserved = metered ? DIAGNOSIS_RESERVED_NEURONS : 0;
	if (reserved > 0) tables.addNeurons(day, reserved);
	tables.countDay(day);
	tables.pruneDays(day - DAYS_KEPT * DAY_MS);
	tables.expire(now - DIAGNOSIS_KEPT_MS);
	tables.putDiagnosis({
		issue_id: ask.issue_id,
		incident_id: ask.incident_id,
		state: "running",
		summary: null,
		reason: null,
		provider: provider.provider,
		model: provider.model,
		sources: [],
		by: ask.by,
		started_at: now,
		finished_at: null,
		cost_usd: null,
		...(reserved > 0 ? { reserved } : {}),
	});
	tables.trim(MAX_DIAGNOSES);
	return { claimed: true, config };
}

/** The model a config runs. */
export const diagnosisModelOf = (config: DiagnosisConfig): string =>
	config.model ?? DEFAULT_DIAGNOSIS_MODEL;

/** A diagnosis as its row keeps it: its visitors kept beside it. */
const docOf = (diagnosis: Diagnosis): Diagnosis => {
	const { visitors: _, ...doc } = diagnosis;
	return doc;
};

/** A diagnosis as it is read and written: without what its claim reserved, its row's own while it runs. */
const unreserved = (diagnosis: Diagnosis): Diagnosis => {
	const { reserved: _, ...read } = diagnosis;
	return read;
};

export class MapDiagnosisTables implements DiagnosisTables {
	readonly rows = new Map<string, Diagnosis>();
	/** Each issue's diagnosis's visitors. */
	readonly visitors = new Map<string, Set<string>>();
	readonly exceptions = new Map<string, AlertException>();
	keepException(row: AlertException) {
		const before = this.exceptions.get(row.issue_id);
		if (!before || before.at <= row.at) this.exceptions.set(row.issue_id, structuredClone(row));
	}
	alertException(issueId: string) {
		const row = this.exceptions.get(issueId);
		return row ? structuredClone(row) : null;
	}
	readonly days = new Map<number, number>();
	readonly neurons = new Map<number, number>();
	diagnosis(issueId: string) {
		const row = this.rows.get(issueId);
		return row ? structuredClone(row) : null;
	}
	putDiagnosis(diagnosis: Diagnosis) {
		this.rows.set(diagnosis.issue_id, structuredClone(docOf(diagnosis)));
		this.visitors.set(diagnosis.issue_id, new Set(diagnosis.visitors ?? []));
	}
	dayCount(day: number) {
		return this.days.get(day) ?? 0;
	}
	countDay(day: number) {
		this.days.set(day, this.dayCount(day) + 1);
	}
	dayNeurons(day: number) {
		return this.neurons.get(day) ?? 0;
	}
	addNeurons(day: number, neurons: number) {
		this.neurons.set(day, this.dayNeurons(day) + neurons);
	}
	pruneDays(before: number) {
		for (const day of this.days.keys()) if (day < before) this.days.delete(day);
		for (const day of this.neurons.keys()) if (day < before) this.neurons.delete(day);
	}
	trim(keep: number) {
		const newest = [...this.rows.values()].sort((a, b) => b.started_at - a.started_at);
		for (const row of newest.slice(keep)) this.drop(row.issue_id);
		const latest = [...this.exceptions.values()].sort((a, b) => b.at - a.at);
		for (const row of latest.slice(keep)) this.exceptions.delete(row.issue_id);
	}
	expire(before: number) {
		const old = [...this.rows.values()].filter((row) => row.started_at < before);
		for (const row of old) this.drop(row.issue_id);
		const stale = [...this.exceptions.values()].filter((row) => row.at < before);
		for (const row of stale) this.exceptions.delete(row.issue_id);
		return old.length + stale.length;
	}
	eraseVisitors(ids: readonly string[]) {
		const shown = [...this.visitors].filter(([, seen]) => ids.some((id) => seen.has(id)));
		for (const [issueId] of shown) this.drop(issueId);
		const theirs = [...this.exceptions.values()].filter((row) =>
			row.visitors.some((visitor) => ids.includes(visitor)),
		);
		for (const row of theirs) this.exceptions.delete(row.issue_id);
		return shown.length + theirs.length;
	}
	private drop(issueId: string) {
		this.rows.delete(issueId);
		this.visitors.delete(issueId);
	}
}

export const DIAGNOSIS_SCHEMA = `
CREATE TABLE IF NOT EXISTS issue_diagnoses (
	issue_id TEXT PRIMARY KEY,
	started_at INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS issue_diagnoses_started ON issue_diagnoses (started_at);
CREATE TABLE IF NOT EXISTS diagnosis_visitors (
	visitor TEXT NOT NULL,
	issue_id TEXT NOT NULL,
	PRIMARY KEY (visitor, issue_id)
);
CREATE INDEX IF NOT EXISTS diagnosis_visitors_issue ON diagnosis_visitors (issue_id);
CREATE TABLE IF NOT EXISTS diagnosis_exceptions (
	issue_id TEXT PRIMARY KEY,
	at INTEGER NOT NULL,
	doc TEXT NOT NULL,
	visitors TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS diagnosis_exceptions_at ON diagnosis_exceptions (at);
CREATE TABLE IF NOT EXISTS diagnosis_days (
	day INTEGER PRIMARY KEY,
	count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS diagnosis_neurons (
	day INTEGER PRIMARY KEY,
	neurons REAL NOT NULL
);
`;

export class SqlDiagnosisTables implements DiagnosisTables {
	private readonly sql: SqlStorage;
	constructor(sql: SqlStorage) {
		this.sql = sql;
	}
	diagnosis(issueId: string) {
		const rows = this.sql
			.exec<{ doc: string }>("SELECT doc FROM issue_diagnoses WHERE issue_id = ?", issueId)
			.toArray();
		const row = rows[0];
		return row ? askedNotPerson(JSON.parse(row.doc) as Diagnosis) : null;
	}
	putDiagnosis(diagnosis: Diagnosis) {
		this.sql.exec(
			`INSERT INTO issue_diagnoses (issue_id, started_at, doc) VALUES (?, ?, ?)
			 ON CONFLICT (issue_id) DO UPDATE SET started_at = excluded.started_at, doc = excluded.doc`,
			diagnosis.issue_id,
			diagnosis.started_at,
			JSON.stringify(docOf(diagnosis)),
		);
		this.sql.exec("DELETE FROM diagnosis_visitors WHERE issue_id = ?", diagnosis.issue_id);
		for (const visitor of new Set(diagnosis.visitors ?? [])) {
			this.sql.exec(
				"INSERT INTO diagnosis_visitors (visitor, issue_id) VALUES (?, ?)",
				visitor,
				diagnosis.issue_id,
			);
		}
	}
	dayCount(day: number) {
		const rows = this.sql
			.exec<{ count: number }>("SELECT count FROM diagnosis_days WHERE day = ?", day)
			.toArray();
		return rows[0]?.count ?? 0;
	}
	countDay(day: number) {
		this.sql.exec(
			`INSERT INTO diagnosis_days (day, count) VALUES (?, 1)
			 ON CONFLICT (day) DO UPDATE SET count = count + 1`,
			day,
		);
	}
	dayNeurons(day: number) {
		const rows = this.sql
			.exec<{ neurons: number }>("SELECT neurons FROM diagnosis_neurons WHERE day = ?", day)
			.toArray();
		return rows[0]?.neurons ?? 0;
	}
	addNeurons(day: number, neurons: number) {
		this.sql.exec(
			`INSERT INTO diagnosis_neurons (day, neurons) VALUES (?, ?)
			 ON CONFLICT (day) DO UPDATE SET neurons = neurons + excluded.neurons`,
			day,
			neurons,
		);
	}
	pruneDays(before: number) {
		this.sql.exec("DELETE FROM diagnosis_days WHERE day < ?", before);
		this.sql.exec("DELETE FROM diagnosis_neurons WHERE day < ?", before);
	}
	trim(keep: number) {
		this.sql.exec(
			`DELETE FROM issue_diagnoses WHERE issue_id NOT IN
			 (SELECT issue_id FROM issue_diagnoses ORDER BY started_at DESC, issue_id DESC LIMIT ?)`,
			keep,
		);
		this.dropOrphans();
		this.sql.exec(
			`DELETE FROM diagnosis_exceptions WHERE issue_id NOT IN
			 (SELECT issue_id FROM diagnosis_exceptions ORDER BY at DESC, issue_id DESC LIMIT ?)`,
			keep,
		);
	}
	expire(before: number) {
		const dropped = this.sql.exec(
			"DELETE FROM issue_diagnoses WHERE started_at < ?",
			before,
		).rowsWritten;
		if (dropped > 0) this.dropOrphans();
		const stale = this.sql.exec("DELETE FROM diagnosis_exceptions WHERE at < ?", before);
		return dropped + stale.rowsWritten;
	}
	keepException(row: AlertException) {
		this.sql.exec(
			`INSERT INTO diagnosis_exceptions (issue_id, at, doc, visitors) VALUES (?, ?, ?, ?)
			 ON CONFLICT (issue_id) DO UPDATE SET at = excluded.at, doc = excluded.doc,
			 visitors = excluded.visitors WHERE excluded.at >= diagnosis_exceptions.at`,
			row.issue_id,
			row.at,
			JSON.stringify(row.properties),
			JSON.stringify(row.visitors),
		);
	}
	alertException(issueId: string) {
		const row = this.sql
			.exec<{ at: number; doc: string; visitors: string }>(
				"SELECT at, doc, visitors FROM diagnosis_exceptions WHERE issue_id = ?",
				issueId,
			)
			.toArray()[0];
		return row
			? {
					issue_id: issueId,
					at: row.at,
					properties: JSON.parse(row.doc) as Record<string, unknown>,
					visitors: JSON.parse(row.visitors) as string[],
				}
			: null;
	}
	eraseVisitors(ids: readonly string[]) {
		const issues = new Set<string>();
		// In parts, under SQLite's 100 bound parameters.
		for (let i = 0; i < ids.length; i += 90) {
			const part = ids.slice(i, i + 90);
			for (const row of this.sql
				.exec<{ issue_id: string }>(
					`SELECT DISTINCT issue_id FROM diagnosis_visitors WHERE visitor IN (${part.map(() => "?").join(", ")})`,
					...part,
				)
				.toArray()) {
				issues.add(row.issue_id);
			}
		}
		for (const issueId of issues) {
			this.sql.exec("DELETE FROM issue_diagnoses WHERE issue_id = ?", issueId);
			this.sql.exec("DELETE FROM diagnosis_visitors WHERE issue_id = ?", issueId);
		}
		// Alerts' exceptions keep their visitors as JSON, at most `MAX_DIAGNOSES`: each read.
		const named = new Set(ids);
		let exceptions = 0;
		for (const row of this.sql
			.exec<{ issue_id: string; visitors: string }>(
				"SELECT issue_id, visitors FROM diagnosis_exceptions",
			)
			.toArray()) {
			if ((JSON.parse(row.visitors) as string[]).some((visitor) => named.has(visitor))) {
				this.sql.exec("DELETE FROM diagnosis_exceptions WHERE issue_id = ?", row.issue_id);
				exceptions++;
			}
		}
		return issues.size + exceptions;
	}
	private dropOrphans() {
		this.sql.exec(
			"DELETE FROM diagnosis_visitors WHERE issue_id NOT IN (SELECT issue_id FROM issue_diagnoses)",
		);
	}
}

/** A diagnosis's methods of the issue store, over its tables and the project's settings. */
export interface DiagnosisStore {
	diagnosisConfig(): Promise<DiagnosisConfig>;
	updateDiagnosisConfig(change: Partial<DiagnosisConfig>): Promise<DiagnosisConfig>;
	claimDiagnosis(ask: DiagnosisAsk, now: number): Promise<DiagnosisClaim>;
	/**
	 * A claimed diagnosis written, or failed, its neurons counted on the day it
	 * was claimed; one claimed since by another is left as it is, its neurons
	 * counted all the same, as they were spent.
	 */
	finishDiagnosis(diagnosis: Diagnosis): Promise<void>;
	diagnosis(issueId: string): Promise<Diagnosis | null>;
	/** What the project's diagnoses took the UTC day `now` is in. */
	diagnosisDay(now: number): Promise<DiagnosisDay>;
	/** Every diagnosis shown any of these visitors' ids or sessions deleted, and their alerts' exceptions: how many. */
	eraseDiagnoses(ids: readonly string[]): Promise<number>;
	/** Each alert's exception kept for its issue, the latest an issue (`alertExceptionOf`). */
	keepAlertExceptions(alerts: readonly Record<string, unknown>[], now: number): Promise<void>;
	/** An issue's latest alert's exception's properties, or null. */
	alertException(issueId: string): Promise<Record<string, unknown> | null>;
}

export function diagnosisStore(
	tables: () => DiagnosisTables,
	settings: () => Pick<LifecycleTables, "setting" | "putSetting">,
	atomically: <T>(write: () => T) => T,
): DiagnosisStore {
	return {
		diagnosisConfig: async () => diagnosisConfigOf(settings()),
		updateDiagnosisConfig: async (change) =>
			atomically(() => updateDiagnosisConfig(settings(), change)),
		claimDiagnosis: async (ask, now) =>
			atomically(() => {
				const config = diagnosisConfigOf(settings());
				return claimDiagnosis(
					tables(),
					settings(),
					ask,
					{ provider: config.provider, model: diagnosisModelOf(config) },
					now,
				);
			}),
		finishDiagnosis: async (diagnosis) =>
			atomically(() => {
				const kept = tables();
				const claimed = kept.diagnosis(diagnosis.issue_id);
				const ours = claimed?.started_at === diagnosis.started_at;
				// What it took, in place of what its claim reserved, which its row keeps while it is
				// written; one said twice finds it written and counts nothing more, and one whose
				// claim another took gave its reserve to that.
				if (!(ours && claimed?.state !== "running")) {
					const taken = (diagnosis.neurons ?? 0) - (ours ? (claimed?.reserved ?? 0) : 0);
					if (taken !== 0) kept.addNeurons(dayOf(diagnosis.started_at), taken);
				}
				if (claimed && !ours) return;
				kept.putDiagnosis(unreserved(diagnosis));
			}),
		diagnosis: async (issueId) => {
			const kept = tables().diagnosis(issueId);
			return kept && unreserved(kept);
		},
		diagnosisDay: async (now) => {
			const kept = tables();
			const day = dayOf(now);
			return { diagnoses: kept.dayCount(day), neurons: kept.dayNeurons(day) };
		},
		eraseDiagnoses: async (ids) =>
			ids.length === 0 ? 0 : atomically(() => tables().eraseVisitors([...ids])),
		keepAlertExceptions: async (alerts, now) => {
			const kept = alerts.flatMap((alert) => alertExceptionOf(alert) ?? []);
			if (kept.length === 0) return;
			atomically(() => {
				const rows = tables();
				for (const row of kept) rows.keepException(row);
				rows.expire(now - DIAGNOSIS_KEPT_MS);
				rows.trim(MAX_DIAGNOSES);
			});
		},
		alertException: async (issueId) => tables().alertException(issueId)?.properties ?? null,
	};
}

/**
 * Files' extensions that are no top-level domain, which a dotted name before
 * a slash may end in and be no host: `Next.js/React`.
 */
const FILE_EXTENSIONS =
	"js|jsx|mjs|cjs|ts|tsx|mts|cts|json|css|scss|html?|vue|svelte|astro|rb|go|kt|php|cs";
/**
 * A link: a scheme, `www.`, or a bare host with a path (`evil.example/fix`),
 * a dotted name ending in letters and then a slash, which a chat or an
 * agent's terminal would open as readily as one with its scheme.
 */
const URL_PATTERN = new RegExp(
	String.raw`\b(?:https?|ftp|file|data|javascript):|\bwww\.[a-z0-9-]+\.|\b(?:[a-z0-9-]+\.)+(?!(?:${FILE_EXTENSIONS})\/)[a-z]{2,}\/`,
	"i",
);
const COMMAND_PATTERN =
	/(?:^|[\s`$;|&(])(?:curl|wget|rm\s+-|sudo|chmod|chown|bash\s+-c|sh\s+-c|powershell|eval\s*\(|npx\s|pnpm\s+dlx|pip\s+install|npm\s+install)\b/i;

/**
 * Whether a summary may be kept: none of its fields a URL or a shell command,
 * as PostHog drops a summary whole for one (`issue_summaries.py`), since what
 * the model read was written by visitors' browsers and anyone's requests.
 */
export function safeSummary(summary: DiagnosisSummary): boolean {
	return Object.values(summary).every(
		(field) => !URL_PATTERN.test(field) && !COMMAND_PATTERN.test(field),
	);
}

/** An email address, wherever the model wrote one: an error's message may carry a visitor's. */
const EMAIL_PATTERN = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/**
 * A summary with each of `ids` the model was shown written as "a visitor":
 * whole ids only, not inside a longer name or path, and none shorter than 6
 * characters, so an id that is also a word ("admin") leaves the text alone;
 * then any other email address as "an email address".
 */
export function withoutIds(summary: DiagnosisSummary, ids: readonly string[]): DiagnosisSummary {
	const named = ids.filter((id) => id.length >= 6).sort((a, b) => b.length - a.length);
	const escaped = named.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	const pattern =
		named.length > 0
			? new RegExp(`(?<![\\w@.-])(?:${escaped.join("|")})(?![\\w@-]|\\.\\w)`, "g")
			: null;
	const scrub = (text: string) =>
		(pattern ? text.replace(pattern, "a visitor") : text).replace(
			EMAIL_PATTERN,
			"an email address",
		);
	return {
		what_happened: scrub(summary.what_happened),
		likely_cause: scrub(summary.likely_cause),
		who_is_affected: scrub(summary.who_is_affected),
		suggested_next_step: scrub(summary.suggested_next_step),
	};
}

/**
 * A summary whose likely cause reads as a hypothesis: "Possibly: " before one
 * that starts neither "Likely" nor "Possibly", as the prompt asks and GLM 4.7
 * Flash did not always write (plovent-test, 2026-11-08). PostHog checks the
 * same of its summaries' `likely_cause`.
 */
export function hedged(summary: DiagnosisSummary): DiagnosisSummary {
	if (/^(likely|possibly)\b/i.test(summary.likely_cause)) return summary;
	return { ...summary, likely_cause: `Possibly: ${summary.likely_cause}` };
}
