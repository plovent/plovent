/**
 * The library object's schema, as the migrations that make it, in order. Each
 * resource keeps its own tables' SQL (`insights.ts`, `dashboards.ts`); this
 * says when each arrived. A migration is never changed once shipped: what a
 * later resource needs, or a table's change, is the next one, appended.
 *
 * The object applies those it has not, in order, each in one transaction,
 * and records each: `migrations` says how far an object is.
 */

import { AGENT_API_TABLES, AGENT_RECOVERY_TABLES, AGENT_TABLES } from "./agents.ts";
import { ALERT_COST_TABLES, ALERT_TABLES } from "./alerts.ts";
import { ANNOTATION_TABLES } from "./annotations.ts";
import { DASHBOARD_TABLES } from "./dashboards.ts";
import { DEFINITION_TABLES } from "./definitions.ts";
import { ENDPOINT_TABLES } from "./endpoints.ts";
import { INSIGHT_TABLES } from "./insights.ts";
import { LOGS_ALERT_TABLES } from "./logs-alerts.ts";
import { NOTEBOOK_TABLES } from "./notebooks.ts";
import { PLAYLIST_TABLES } from "./playlists.ts";
import { PROMPT_TABLES } from "./prompts.ts";
import { SHARING_TABLES } from "./sharing.ts";
import { SKILL_TABLES } from "./skills.ts";
import { SUBSCRIPTION_TABLES } from "./subscriptions.ts";
import type { Sql, Transact } from "./sql.ts";

export interface Migration {
	/** One more than the one before it, from 1. */
	version: number;
	name: string;
	statements: readonly string[];
}

export const MIGRATIONS: readonly Migration[] = [
	{ version: 1, name: "insights", statements: INSIGHT_TABLES },
	{ version: 2, name: "dashboards", statements: DASHBOARD_TABLES },
	// Reserved while they are built side by side, each filled by its resource's tables.
	{ version: 3, name: "alerts", statements: ALERT_TABLES },
	{ version: 4, name: "annotations", statements: ANNOTATION_TABLES },
	{ version: 5, name: "notebooks", statements: NOTEBOOK_TABLES },
	{ version: 6, name: "playlists", statements: PLAYLIST_TABLES },
	{ version: 7, name: "endpoints", statements: ENDPOINT_TABLES },
	// Reserved on 2026-10-04 while they are built side by side, each filled by
	// its resource's tables. None ships empty: an object that applied an empty
	// slot would never make its tables.
	{ version: 8, name: "alert_kinds", statements: [...ALERT_COST_TABLES, ...LOGS_ALERT_TABLES] },
	{ version: 9, name: "definitions", statements: DEFINITION_TABLES },
	{ version: 10, name: "subscriptions", statements: SUBSCRIPTION_TABLES },
	{ version: 11, name: "prompts", statements: PROMPT_TABLES },
	{ version: 12, name: "skills", statements: SKILL_TABLES },
	{ version: 13, name: "sharing", statements: SHARING_TABLES },
	{ version: 14, name: "agents", statements: AGENT_TABLES },
	// Which insights and alerts a limited credential made, theirs to change (API.md §5.45).
	{
		version: 15,
		name: "agent_made",
		statements: [
			"ALTER TABLE insights ADD COLUMN agent_made INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE alerts ADD COLUMN agent_made INTEGER NOT NULL DEFAULT 0",
		],
	},
	// REST requests recorded as tool calls are, and failing tools told of (API.md §5.48).
	{ version: 16, name: "agent_api_calls", statements: AGENT_API_TABLES },
	// Which dashboards a limited credential made, theirs to change (API.md §5.45).
	{
		version: 17,
		name: "dashboard_agent_made",
		statements: ["ALTER TABLE dashboards ADD COLUMN agent_made INTEGER NOT NULL DEFAULT 0"],
	},
	// Whether a failing tool told of is still failing, for its recovery to be told (API.md §5.48).
	{ version: 18, name: "agent_tool_recovery", statements: AGENT_RECOVERY_TABLES },
];

/**
 * Applies the migrations an object has not, in order: the version it is at
 * after. A list out of order, or with a gap, is a fault, refused before
 * anything is applied.
 */
export function migrate(
	sql: Sql,
	transact: Transact,
	now: number,
	migrations: readonly Migration[] = MIGRATIONS,
): number {
	for (const [index, migration] of migrations.entries()) {
		if (migration.version !== index + 1)
			throw new Error(
				`migration ${migration.name} is version ${migration.version}, not ${index + 1}`,
			);
	}
	sql.exec(
		"CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)",
	);
	const at =
		sql
			.exec<{ version: number | null }>("SELECT max(version) AS version FROM migrations")
			.toArray()[0]?.version ?? 0;
	for (const migration of migrations.slice(at)) {
		transact(() => {
			for (const statement of migration.statements) sql.exec(statement);
			sql.exec(
				"INSERT INTO migrations (version, name, applied_at) VALUES (?, ?, ?)",
				migration.version,
				migration.name,
				now,
			);
		});
	}
	return migrations.length > at ? migrations.length : at;
}
