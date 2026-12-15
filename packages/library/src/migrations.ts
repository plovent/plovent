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
import { LINK_TABLES } from "./links.ts";
import { LIVE_DRIFT_TABLES, LIVE_TABLES } from "./live.ts";
import { NOTEBOOK_TABLES } from "./notebooks.ts";
import { PLAYLIST_TABLES } from "./playlists.ts";
import { PRINCIPAL_TABLES } from "./principals.ts";
import { PROMPT_TABLES } from "./prompts.ts";
import { SHARING_TABLES } from "./sharing.ts";
import { SKILL_TABLES } from "./skills.ts";
import { SUBSCRIPTION_TABLES } from "./subscriptions.ts";
import { VISIBILITY_PROMPT_TABLES } from "./visibility.ts";
import type { Sql, Transact } from "./sql.ts";

/**
 * Logs alerts' tables, as migration 8 made them: logs alerts were retired on
 * 2026-11-10, Cloudflare's own observability keeping logs, and migration 19
 * drops them. Kept here as shipped, as every migration is.
 */
const RETIRED_LOGS_ALERT_TABLES: readonly string[] = [
	`CREATE TABLE logs_alerts (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		enabled INTEGER NOT NULL DEFAULT 1,
		severity_levels TEXT NOT NULL DEFAULT '[]',
		service_names TEXT NOT NULL DEFAULT '[]',
		filters TEXT,
		threshold_count INTEGER NOT NULL DEFAULT 100,
		threshold_operator TEXT NOT NULL DEFAULT 'above',
		window_minutes INTEGER NOT NULL DEFAULT 5,
		check_interval_minutes INTEGER NOT NULL DEFAULT 5,
		state TEXT NOT NULL DEFAULT 'not_firing',
		evaluation_periods INTEGER NOT NULL DEFAULT 1,
		datapoints_to_alarm INTEGER NOT NULL DEFAULT 1,
		cooldown_minutes INTEGER NOT NULL DEFAULT 0,
		snooze_until INTEGER,
		schedule_restriction TEXT,
		next_check_at INTEGER,
		last_notified_at INTEGER,
		last_checked_at INTEGER,
		consecutive_failures INTEGER NOT NULL DEFAULT 0,
		first_enabled_at INTEGER,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		updated_at INTEGER,
		revision INTEGER NOT NULL DEFAULT 0,
		in_flight TEXT,
		in_flight_until INTEGER
	)`,
	"CREATE INDEX logs_alerts_due ON logs_alerts (enabled, next_check_at)",
	`CREATE TABLE logs_alert_events (
		id TEXT PRIMARY KEY,
		alert_id TEXT NOT NULL,
		kind TEXT NOT NULL DEFAULT 'check',
		created_at INTEGER NOT NULL,
		result_count INTEGER,
		threshold_breached INTEGER NOT NULL,
		state_before TEXT NOT NULL,
		state_after TEXT NOT NULL,
		error_message TEXT,
		query_duration_ms INTEGER
	)`,
	"CREATE INDEX logs_alert_events_by_alert ON logs_alert_events (alert_id, created_at)",
];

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
	{
		version: 8,
		name: "alert_kinds",
		statements: [...ALERT_COST_TABLES, ...RETIRED_LOGS_ALERT_TABLES],
	},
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
	// Logs alerts retired (2026-11-10): Cloudflare's Workers Logs and its alerts keep logs.
	{
		version: 19,
		name: "logs_alerts_retired",
		statements: ["DROP TABLE logs_alert_events", "DROP TABLE logs_alerts"],
	},
	// Who wrote here, by id and label, for a maker's id to read as who it was (API.md §5.51).
	{ version: 20, name: "principals", statements: PRINCIPAL_TABLES },
	// When an alert's firing began, which a guardrail naming it reads (API.md §5.45).
	{
		version: 21,
		name: "alert_firing_started",
		statements: ["ALTER TABLE alerts ADD COLUMN firing_started_at INTEGER"],
	},
	// Campaign links: a key that redirects to a destination, with its campaign tags (API.md §5.71).
	{ version: 22, name: "links", statements: LINK_TABLES },
	// AI visibility's prompts: the questions each answer engine is asked daily (API.md §5.72).
	{ version: 23, name: "ai_visibility_prompts", statements: VISIBILITY_PROMPT_TABLES },
	// Live alerts: an event watched as it is stored, what it counted, and what it told (API.md §5.29).
	{ version: 24, name: "live_alerts", statements: LIVE_TABLES },
	// Live alerts' hours held to the committed table, a week of them (API.md §5.29).
	{ version: 25, name: "live_drift", statements: LIVE_DRIFT_TABLES },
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
