/**
 * How long log records are kept (API.md §5.23): a project's days, and rules
 * keeping the records they match longer or shorter, as PostHog keeps them
 * (`posthog/models/team/logs_retention.py`, and its ingest worker's
 * `nodejs/src/logs/retention/compile-retention-rules.ts`,
 * `evaluate-retention.ts` and `retention-stage.ts` at `019dfc5109`, MIT, (c)
 * PostHog Inc.; `LICENSES/posthog`).
 *
 * - **Tiers**: PostHog's, 14 days or a whole number of 30-day months, to
 *   2,580 (seven years), up to the deployment's `LOGS_MAX_RETENTION_DAYS`,
 *   30 unless set. The cap stands for both of what PostHog gates more on:
 *   its flag for months past one, and its paid feature for more than 14.
 * - **At intake** every record is stamped with its days: the first enabled
 *   rule whose filters hold, else the project's, else the deployment's
 *   `LOGS_RETENTION_DAYS`; none past the cap. The daily job deletes each
 *   day's records by their days (`scripts/expire_signals.py`).
 */

import type { LogRow } from "@plovent/schema";
import {
	compileFilters,
	type FilteredRecord,
	type FilterGroup,
	matchFilterGroup,
} from "./filters.ts";

/** PostHog's default: what a project keeps until it says. */
export const DEFAULT_RETENTION_DAYS = 14;
/** A custom period is whole 30-day months. */
export const RETENTION_MONTH_DAYS = 30;
/** 86 months: seven years, PostHog's ceiling. */
export const MAX_RETENTION_DAYS = RETENTION_MONTH_DAYS * 86;
/** What PostHog lets every team set, without its flag. */
export const BASE_TIERS_DAYS: readonly number[] = [DEFAULT_RETENTION_DAYS, 30];
/** `LOGS_MAX_RETENTION_DAYS` unless set. */
export const DEFAULT_MAX_RETENTION_DAYS = 30;

/** Whether days are a tier: 14, or whole months to 2,580. PostHog's `isValidRetentionDays`. */
export function isValidRetentionDays(days: number): boolean {
	if (!Number.isInteger(days)) return false;
	if (days === DEFAULT_RETENTION_DAYS) return true;
	return days > 0 && days <= MAX_RETENTION_DAYS && days % RETENTION_MONTH_DAYS === 0;
}

/**
 * A deployment's number of days from its setting: the default where unset,
 * or set to anything but a whole number of days, one at least.
 */
export function daysOf(setting: string | number | undefined, fallback: number): number {
	if (setting === undefined || String(setting).trim() === "") return fallback;
	const n = Number(setting);
	return Number.isInteger(n) && n >= 1 ? n : fallback;
}

/**
 * Why a period is not one this deployment keeps, in PostHog's words
 * (`logs_retention_days_error`), or null when it is: the base tiers where the
 * cap is a month or less, else 14 or a multiple of 30 up to the cap.
 */
export function retentionDaysError(
	days: number,
	cap: number,
	field = "retention_days",
): string | null {
	const base = BASE_TIERS_DAYS.filter((tier) => tier <= cap);
	if (base.includes(days)) return null;
	if (cap <= 30) return `${field} must be one of [${base.join(", ")}]`;
	const most = Math.min(cap - (cap % RETENTION_MONTH_DAYS), MAX_RETENTION_DAYS);
	if (days <= 0 || days % RETENTION_MONTH_DAYS !== 0 || days > most) {
		return `${field} must be ${DEFAULT_RETENTION_DAYS} or a multiple of ${RETENTION_MONTH_DAYS} days, up to ${most}`;
	}
	return null;
}

/** One change a day: a change applies to what arrives after it, so a period flapping leaves the data hard to reason about. */
export const RETENTION_UPDATE_THROTTLE_HOURS = 24;

/** The throttle's words where the period changed too recently, else null. PostHog's `retention_update_throttle_error`. */
export function retentionUpdateThrottleError(
	lastUpdated: string | null,
	now: number,
): string | null {
	if (!lastUpdated) return null;
	const parsed = Date.parse(lastUpdated);
	if (Number.isNaN(parsed)) return null;
	const since = now - parsed;
	if (since >= RETENTION_UPDATE_THROTTLE_HOURS * 3_600_000) return null;
	const hoursRemaining = RETENTION_UPDATE_THROTTLE_HOURS - since / 3_600_000;
	return `You can only update retention settings once per ${RETENTION_UPDATE_THROTTLE_HOURS} hours. Please wait ${Math.ceil(hoursRemaining)} more hour(s).`;
}

/**
 * Enabled retention rules read at intake, at most: each is matched against
 * every record, so the first hundred by order. PostHog's
 * `MAX_ENABLED_RETENTION_RULES`.
 */
export const MAX_ENABLED_RETENTION_RULES = 100;

/** A retention rule as kept, enabled, in its order. */
export interface RetentionRuleRow {
	id: string;
	config: Record<string, unknown>;
	version?: number;
}

export interface CompiledRetentionRule {
	id: string;
	/** Which records it keeps; null holds of none. */
	filterGroup: FilterGroup | null;
	retentionDays: number;
}

export interface CompiledRetentionRuleSet {
	rules: CompiledRetentionRule[];
}

/** The enabled rules, the first hundred, ready to match: a rule whose days are no tier is left out. */
export function compileRetentionRuleSet(
	rows: readonly RetentionRuleRow[],
): CompiledRetentionRuleSet {
	const rules: CompiledRetentionRule[] = [];
	for (const row of rows.slice(0, MAX_ENABLED_RETENTION_RULES)) {
		const config = row.config ?? {};
		const retentionDays = config.retention_days;
		if (typeof retentionDays !== "number" || !isValidRetentionDays(retentionDays)) continue;
		rules.push({
			id: row.id,
			filterGroup: config.filters === undefined ? null : compileFilters(config.filters),
			retentionDays,
		});
	}
	return { rules };
}

/** The first rule's days whose filters hold of a record; null where none does. */
export function evaluateRetentionDays(
	ruleSet: CompiledRetentionRuleSet | null,
	record: FilteredRecord,
): number | null {
	if (!ruleSet || ruleSet.rules.length === 0) return null;
	for (const rule of ruleSet.rules) {
		if (rule.filterGroup && matchFilterGroup(rule.filterGroup, record)) return rule.retentionDays;
	}
	return null;
}

/** As `evaluateRetentionDays`, but null where matching throws: the record takes the project's days. */
export function safeEvaluateRetentionDays(
	ruleSet: CompiledRetentionRuleSet | null,
	record: FilteredRecord,
): number | null {
	try {
		return evaluateRetentionDays(ruleSet, record);
	} catch (error) {
		console.warn("logs retention: a rule threw; the record takes the project's days", error);
		return null;
	}
}

/** A record as stamped: what its rules read, and its days. */
export type StampedRecord = FilteredRecord & Pick<LogRow, "retention_days">;

/**
 * Each record stamped with how long it is kept: its rule's days, else the
 * default, none past the cap. How many a rule matched.
 */
export function stampRetention(
	records: readonly StampedRecord[],
	ruleSet: CompiledRetentionRuleSet | null,
	defaultDays: number,
	cap: number,
): { matched: number } {
	let matched = 0;
	for (const record of records) {
		const ruleValue = safeEvaluateRetentionDays(ruleSet, record);
		if (ruleValue !== null) matched++;
		record.retention_days = Math.min(ruleValue ?? defaultDays, cap);
	}
	return { matched };
}
