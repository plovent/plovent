/**
 * The table AI visibility's checks are written to (API.md §5.72): one
 * Iceberg table a project, in the deployment's `warehouse` namespace, read
 * by SQL as `ai_visibility_checks`, a row a check: one prompt asked of one
 * engine once.
 *
 * - **No answer past its first 300 characters** is kept.
 * - **Lists are JSON text** (`citations`, `domains`): the tables hold
 *   plain columns alone, so a list is a JSON array SQL's JSON functions
 *   read.
 * - **Rows are of prompts and answers**, never of a visitor.
 */

import { type ColumnType, projectTableName } from "../ads/tables.ts";
import type { AiCheck } from "./types.ts";

export interface AiTableSpec {
	name: string;
	version: number;
	columns: ReadonlyArray<readonly [string, ColumnType]>;
	description: string;
}

export const AI_CHECKS_TABLE = {
	name: "ai_visibility_checks",
	version: 1,
	columns: [
		["check_id", "string"],
		["date", "string"],
		["checked_at", "timestamptz"],
		["run", "string"],
		["prompt_id", "string"],
		["prompt", "string"],
		["engine", "string"],
		["provider", "string"],
		["model", "string"],
		["country", "string"],
		["language", "string"],
		["cited", "boolean"],
		["own_best_position", "long"],
		["citation_count", "long"],
		["citations", "string"],
		["domains", "string"],
		["brand_named", "boolean"],
		["answer_snippet", "string"],
		["cost_usd", "double"],
		["cost_source", "string"],
		["searches", "long"],
		["error", "string"],
	],
	description:
		"AI visibility's checks: each active prompt asked each day of each answer engine turned on (with the owner's own keys), whether the answer cites one of the project's own hosts (`cited`, `own_best_position`), what it cites (`citations`, a JSON array of `{url, host, position}`, tracking parameters dropped; `domains`, a JSON array of the hosts), whether it names the brand, its first 300 characters, what the call cost and any error. Of prompts and answers, never visitors",
} as const satisfies AiTableSpec;

/** The project's checks table: `aiv_checks_v1_<project>_<tag>`, as the ad tables are named. */
export const aiChecksTableName = (project: string) =>
	projectTableName("aiv", "checks", AI_CHECKS_TABLE.version, project);

/** A check as its row holds it. */
export function checkRowOf(check: AiCheck): Record<string, unknown> {
	return {
		check_id: check.check_id,
		date: check.date,
		checked_at: check.checked_at,
		run: check.run,
		prompt_id: check.prompt_id,
		prompt: check.prompt,
		engine: check.engine,
		provider: check.provider,
		model: check.model,
		country: check.country,
		language: check.language,
		cited: check.cited,
		own_best_position: check.own_best_position,
		citation_count: check.citations.length,
		citations: JSON.stringify(check.citations),
		domains: JSON.stringify(check.domains),
		brand_named: check.brand_named,
		answer_snippet: check.answer_snippet,
		cost_usd: check.cost_usd,
		cost_source: check.cost_source,
		searches: check.searches,
		error: check.error,
	};
}

/** A table SQL may read, as `@plovent/sql` takes one (`WarehouseTableRef`). */
export interface AiTableRef {
	name: string;
	keys: readonly string[];
	location: string;
	columns: readonly string[];
}

/** The project's AI visibility table SQL may read, once made. */
export function aiTableRefs(namespace: string, project: string, made: boolean): AiTableRef[] {
	if (!made) return [];
	return [
		{
			name: AI_CHECKS_TABLE.name,
			keys: [],
			location: `${namespace}.${aiChecksTableName(project)}`,
			columns: AI_CHECKS_TABLE.columns.map(([column]) => column),
		},
	];
}
