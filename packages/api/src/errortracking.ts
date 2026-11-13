/**
 * Error tracking's resources (API.md §5.22): its issues, their
 * fingerprints and its rules, as PostHog's error tracking API keeps them
 * (`products/error_tracking/backend/presentation/views` at `6e7cc9f`), in
 * the issues object (`@plovent/error-tracking`).
 */

import {
	type IssueStore,
	type IssueView,
	type RuleKind,
	type StoredFingerprint,
	type StoredRule,
} from "@plovent/error-tracking";
import type { FilterNode } from "@plovent/query";
import type * as v from "valibot";
import { invalid, notConfigured, notFound } from "./errors.ts";
import { readFilters } from "./filters.ts";
import type { Filters } from "./schema.ts";
import { uuidOf } from "./surveys.ts";
import { type Clock, iso } from "./time.ts";

export function issuesOf(store: IssueStore | undefined): IssueStore {
	if (!store) {
		throw notConfigured(
			"error tracking needs the ISSUES Durable Object, which this deployment has not bound",
		);
	}
	return store;
}

export const noIssue = (id: string) => notFound(`there is no issue with the id ${id}`);

/**
 * A merge or a split refused (§5.22): of an issue that keeps exceptions past
 * the hourly limit of new issues, a kind's or the rest's. Each of them is
 * stored under its own fingerprint, which the change would not move, so it
 * would be left naming an issue that is gone.
 */
export const pastLimit = (change: string, attr: string) =>
	invalid(
		"past_limit",
		`an issue that keeps exceptions past the hourly limit of new issues cannot be ${change}: they are stored under their own fingerprints, which would not follow it`,
		attr,
	);

/** An issue's id from its path: a UUID, in any case, or no issue. */
export function issueIdOf(raw: string): string {
	const id = uuidOf(raw);
	if (!id) throw noIssue(raw);
	return id;
}

/** An issue as PostHog's `ErrorTrackingIssueReadSerializer` gives it, but for assignees, cohorts and links. */
export function issueJson(issue: IssueView) {
	return {
		id: issue.id,
		status: issue.status,
		severity: issue.severity,
		name: issue.name,
		description: issue.description,
		first_seen: iso(issue.first_seen),
		created_at: iso(issue.created_at),
	};
}

export function fingerprintJson(row: StoredFingerprint) {
	return {
		fingerprint: row.fingerprint,
		issue_id: row.issue_id,
		first_seen: iso(row.first_seen),
		created_at: iso(row.created_at),
	};
}

/** The rule kinds' paths, by kind. */
export const RULE_PATHS: Record<RuleKind, string> = {
	suppression: "suppression_rules",
	grouping: "grouping_rules",
	severity: "severity_rules",
};

const noRule = (kind: RuleKind, id: string) =>
	notFound(`there is no ${kind} rule with the id ${id}`);

/** A rule's id from its path: a UUID, or no rule. */
export function ruleIdOf(kind: RuleKind, raw: string): string {
	const id = uuidOf(raw);
	if (!id) throw noRule(kind, raw);
	return id;
}

export { noRule };

/**
 * A rule as PostHog's serializers give each kind: its filters as sent, its
 * order and dates, and its kind's own field. `disabled_data` is never set
 * here, a rule's filters being checked when written.
 */
export function ruleJson(rule: StoredRule, issue?: { id: string; name: string } | null) {
	return {
		id: rule.id,
		filters: rule.filters,
		order_key: rule.order_key,
		...(rule.kind === "suppression" ? { sampling_rate: rule.sampling_rate ?? 1 } : {}),
		...(rule.kind === "severity" ? { severity: rule.severity ?? null } : {}),
		...(rule.kind === "grouping"
			? { description: rule.description ?? null, issue: issue ?? null }
			: {}),
		created_at: iso(rule.created_at),
		updated_at: iso(rule.updated_at),
	};
}

/**
 * A rule's filters checked as a question's are (§5.2), and kept only where
 * they read what a rule reads: the exception event's own properties.
 */
export function ruleTree(
	filters: v.InferOutput<typeof Filters>,
	attr: string,
	clock: Clock,
): FilterNode[] {
	const walk = (node: unknown, at: string): void => {
		if (typeof node !== "object" || node === null) return;
		if ("any" in node)
			return (node.any as unknown[]).forEach((child, i) => walk(child, `${at}.any[${i}]`));
		if ("all" in node)
			return (node.all as unknown[]).forEach((child, i) => walk(child, `${at}.all[${i}]`));
		if ((node as { type?: unknown }).type !== "event") {
			throw invalid(
				"invalid_value",
				"a rule reads the exception event's own properties: its filters are `event` filters",
				`${at}.type`,
			);
		}
	};
	filters.forEach((filter, i) => walk(filter, `${attr}[${i}]`));
	const node = readFilters(filters, attr, clock);
	return node ? [node] : [];
}
