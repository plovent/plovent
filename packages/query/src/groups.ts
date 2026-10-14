/**
 * PostHog's groups in questions: an event's group of a type, and its
 * properties as the group is now. An event names its groups in `groups`, by
 * type name, as `$groups` sent them; PostHog's `$group_N` is the same key, by
 * the type's index, which the API turns into its name. A group is its latest
 * version in the groups table, by key, as PostHog's `group_N` join takes the
 * latest `_timestamp`; an event in a group the table has no row for reads
 * no property of it.
 */

import { type Built, projectWhere } from "./common.ts";
import { type Dialect, literal } from "./dialect.ts";
import type { Property } from "./filters.ts";
import { groupRevenueSql } from "./person-revenue.ts";
import type { Scan } from "./types.ts";

/** An event's key in a group type: null where it is in none, or an empty one, as PostHog's `''`. */
export function groupKeySql(name: string, events: string, dialect: Dialect): string {
	return `nullif(${dialect.jsonText(`${events}groups`, literal(name))}, '')`;
}

/** The group types a set of properties reads, each once, by name. */
export function groupTypesOf(properties: readonly Property[]): string[] {
	const names = properties.flatMap((property) =>
		property.type === "group" && property.group_type !== undefined ? [property.group_type] : [],
	);
	return [...new Set(names)].sort();
}

/** An alias for each group type a question reads: `RowContext.groups`. */
export function groupAliases(names: readonly string[]): Map<string, string> {
	return new Map(names.map((name, i) => [name, `grp${i}.`]));
}

/**
 * The joins of the groups `names` as they are now, to the events `events`
 * (an alias with its dot): each type's latest version by key, its
 * properties and when it was made.
 */
export function groupJoins(
	b: GroupReads,
	names: readonly string[],
	aliases: ReadonlyMap<string, string>,
	events: string,
): string {
	const latest = (column: string) => `${b.dialect.first(column, "version DESC")} AS ${column}`;
	return names
		.map((name) => {
			const alias = (aliases.get(name) as string).slice(0, -1);
			const groups = `SELECT group_key AS key, ${latest("properties")}, ${latest("created_at")}
        FROM ${b.catalog.groups}
        WHERE ${projectWhere(b.project)}
          AND group_type = ${literal(name)}
        GROUP BY group_key`;
			const revenue = revenueOf(b, name);
			// Its revenue and MRR now, PostHog's `$virt_revenue` and `$virt_mrr`, where a question reads them.
			const joined = revenue
				? `SELECT g.key, g.properties, g.created_at, r.revenue, r.mrr
        FROM (${groups}) g
        LEFT JOIN (${revenue.sql}) r ON r.key = g.key`
				: groups;
			return `
    LEFT JOIN (${joined}) ${alias} ON ${alias}.key = ${groupKeySql(name, events, b.dialect)}`;
		})
		.join("");
}

/** What groups are read with: the project's tables, and its revenue where a question reads it. */
type GroupReads = Pick<Built, "project" | "catalog" | "dialect"> &
	Partial<Pick<Built, "lag" | "late" | "revenue">>;

/** A group type's revenue now, where a question reads it (`BuildOptions.revenue`). */
function revenueOf(b: GroupReads, name: string) {
	if (!b.revenue?.groups?.includes(name)) return null;
	return groupRevenueSql(
		b.revenue,
		{
			project: b.project,
			catalog: b.catalog,
			dialect: b.dialect,
			lag: b.lag ?? 0,
			...(b.late ? { late: b.late } : {}),
		},
		name,
	);
}

/** What one reading of the joins scans: each type's rows, whole; and its revenue, where joined. */
export function groupScans(names: readonly string[], b?: GroupReads): Scan[] {
	return names.flatMap((name) => [
		{
			table: "groups" as const,
			columns: ["project_id", "group_type", "group_key", "properties", "created_at", "version"],
		},
		...((b ? revenueOf(b, name)?.scans : undefined) ?? []),
	]);
}
