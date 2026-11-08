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
 * Only an issue's latest diagnosis is kept. It names no visitor: the model is
 * told to name none, and the ids it was shown are taken out of what it wrote
 * (`withoutIds`), so an erasure has nothing here to forget.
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
	| "worker_logs";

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
	/** Who asked: an alert's incident, or a person. */
	by: "incident" | "person";
	started_at: number;
	finished_at: number | null;
	/** What the call cost at the model's list price, where it is known. */
	cost_usd: number | null;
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
};

/** The most a project's day may be set to. */
export const MAX_DIAGNOSIS_DAILY_LIMIT = 10_000;
/** How long a diagnosis may be writing before another may be asked: a Workflow that died. */
export const DIAGNOSIS_RUNNING_MS = 10 * 60_000;
/** Issues whose latest diagnosis a project's object keeps: the oldest go past it. */
export const MAX_DIAGNOSES = 2_000;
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

/** A diagnosis asked for: of an issue, for its incident, by whom. */
export interface DiagnosisAsk {
	issue_id: string;
	incident_id: string | null;
	by: Diagnosis["by"];
	/** A person's ask: written again though the incident has one. */
	again?: boolean;
}

/** Whether a diagnosis may be written: and with which config, or why not. */
export type DiagnosisClaim =
	| { claimed: true; config: DiagnosisConfig }
	| { claimed: false; reason: "disabled" | "written" | "running" | "over_limit" };

export interface DiagnosisTables {
	diagnosis(issueId: string): Diagnosis | null;
	putDiagnosis(diagnosis: Diagnosis): void;
	/** Diagnoses counted on the UTC day starting at `day`. */
	dayCount(day: number): number;
	countDay(day: number): void;
	pruneDays(before: number): void;
	/** All but the newest `keep` by when started dropped. */
	trim(keep: number): void;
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
	tables.countDay(day);
	tables.pruneDays(day - DAYS_KEPT * DAY_MS);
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
	});
	tables.trim(MAX_DIAGNOSES);
	return { claimed: true, config };
}

/** The model a config runs. */
export const diagnosisModelOf = (config: DiagnosisConfig): string =>
	config.model ?? DEFAULT_DIAGNOSIS_MODEL;

export class MapDiagnosisTables implements DiagnosisTables {
	readonly rows = new Map<string, Diagnosis>();
	readonly days = new Map<number, number>();
	diagnosis(issueId: string) {
		const row = this.rows.get(issueId);
		return row ? structuredClone(row) : null;
	}
	putDiagnosis(diagnosis: Diagnosis) {
		this.rows.set(diagnosis.issue_id, structuredClone(diagnosis));
	}
	dayCount(day: number) {
		return this.days.get(day) ?? 0;
	}
	countDay(day: number) {
		this.days.set(day, this.dayCount(day) + 1);
	}
	pruneDays(before: number) {
		for (const day of this.days.keys()) if (day < before) this.days.delete(day);
	}
	trim(keep: number) {
		const newest = [...this.rows.values()].sort((a, b) => b.started_at - a.started_at);
		for (const row of newest.slice(keep)) this.rows.delete(row.issue_id);
	}
}

export const DIAGNOSIS_SCHEMA = `
CREATE TABLE IF NOT EXISTS issue_diagnoses (
	issue_id TEXT PRIMARY KEY,
	started_at INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS issue_diagnoses_started ON issue_diagnoses (started_at);
CREATE TABLE IF NOT EXISTS diagnosis_days (
	day INTEGER PRIMARY KEY,
	count INTEGER NOT NULL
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
		return row ? (JSON.parse(row.doc) as Diagnosis) : null;
	}
	putDiagnosis(diagnosis: Diagnosis) {
		this.sql.exec(
			`INSERT INTO issue_diagnoses (issue_id, started_at, doc) VALUES (?, ?, ?)
			 ON CONFLICT (issue_id) DO UPDATE SET started_at = excluded.started_at, doc = excluded.doc`,
			diagnosis.issue_id,
			diagnosis.started_at,
			JSON.stringify(diagnosis),
		);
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
	pruneDays(before: number) {
		this.sql.exec("DELETE FROM diagnosis_days WHERE day < ?", before);
	}
	trim(keep: number) {
		this.sql.exec(
			`DELETE FROM issue_diagnoses WHERE issue_id NOT IN
			 (SELECT issue_id FROM issue_diagnoses ORDER BY started_at DESC, issue_id DESC LIMIT ?)`,
			keep,
		);
	}
}

/** A diagnosis's methods of the issue store, over its tables and the project's settings. */
export interface DiagnosisStore {
	diagnosisConfig(): Promise<DiagnosisConfig>;
	updateDiagnosisConfig(change: Partial<DiagnosisConfig>): Promise<DiagnosisConfig>;
	claimDiagnosis(ask: DiagnosisAsk, now: number): Promise<DiagnosisClaim>;
	/** A claimed diagnosis written, or failed; one claimed since by another is left as it is. */
	finishDiagnosis(diagnosis: Diagnosis): Promise<void>;
	diagnosis(issueId: string): Promise<Diagnosis | null>;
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
				if (claimed && claimed.started_at !== diagnosis.started_at) return;
				kept.putDiagnosis(diagnosis);
			}),
		diagnosis: async (issueId) => tables().diagnosis(issueId),
	};
}

const URL_PATTERN = /\b(?:https?|ftp|file|data|javascript):|\bwww\.[a-z0-9-]+\./i;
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

/** A summary with each of `ids` the model was shown written as "a visitor". */
export function withoutIds(summary: DiagnosisSummary, ids: readonly string[]): DiagnosisSummary {
	const named = ids.filter((id) => id.length >= 3).sort((a, b) => b.length - a.length);
	if (named.length === 0) return summary;
	const scrub = (text: string) => named.reduce((out, id) => out.split(id).join("a visitor"), text);
	return {
		what_happened: scrub(summary.what_happened),
		likely_cause: scrub(summary.likely_cause),
		who_is_affected: scrub(summary.who_is_affected),
		suggested_next_step: scrub(summary.suggested_next_step),
	};
}
