/**
 * Whether a plan keeps every read to its project: what a deployment whose
 * projects share the tables relies on, checked of the SQL a builder writes
 * rather than trusted of it.
 *
 * A read is a table of the deployment's own, named in the SQL as
 * `DEFAULT_CATALOG` names it — `plovent.<table>`, which no CTE is called —
 * and it keeps to the project when the WHERE of the SELECT reading it holds
 * `project_id = '<project>'` of it as a conjunct: of its alias where it has
 * one, outside every OR. `WHERE false` reads nothing, and passes. A scan of
 * one, for the estimate, must name `project_id` among its columns.
 */

import { DEFAULT_CATALOG } from "./catalog.ts";
import { isSynced } from "./estimate.ts";
import type { QueryPlan } from "./types.ts";

/** The namespace every table of the deployment's own is named under. */
const NAMESPACE = (DEFAULT_CATALOG.events.split(".")[0] as string).replace(/\W/g, "\\$&");

/** Words that follow a table where it has no alias. */
const KEYWORDS = new Set([
	"where",
	"group",
	"order",
	"limit",
	"left",
	"right",
	"inner",
	"full",
	"cross",
	"join",
	"on",
	"using",
	"union",
	"except",
	"intersect",
	"qualify",
	"having",
	"window",
	"select",
	"and",
	"or",
]);

/** Where the WHERE of a SELECT ends, at its own depth. */
const ENDS = new Set([
	"group",
	"order",
	"limit",
	"qualify",
	"having",
	"window",
	"union",
	"except",
	"intersect",
]);

/** The SQL with each string literal's contents blanked, so no quote's text is read as SQL. */
function blanked(sql: string): string {
	let out = "";
	let quoted = false;
	for (let i = 0; i < sql.length; i++) {
		const ch = sql[i] as string;
		if (quoted) {
			if (ch === "'" && sql[i + 1] === "'") {
				out += "  ";
				i++;
			} else if (ch === "'") {
				quoted = false;
				out += ch;
			} else out += ch === "\n" ? ch : " ";
		} else {
			if (ch === "'") quoted = true;
			out += ch;
		}
	}
	return out;
}

/**
 * The words of `text` from `from`, each with where it starts and its depth
 * from there: in parentheses, or between a CASE and its END, deeper.
 */
function* words(
	text: string,
	from: number,
): Generator<{ word: string; at: number; depth: number }> {
	let depth = 0;
	let cases = 0;
	const pattern = /[A-Za-z_][A-Za-z0-9_.]*|[()]/g;
	pattern.lastIndex = from;
	for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
		const word = match[0];
		if (word === "(") depth++;
		else if (word === ")") {
			depth--;
			if (depth < 0) return;
		} else if (word.toLowerCase() === "case") cases++;
		else if (word.toLowerCase() === "end" && cases > 0) cases--;
		else yield { word, at: match.index, depth: depth + cases };
	}
}

/**
 * The WHERE of the SELECT that reads a table named at `from`: its conjuncts,
 * as text, where its operators are all ANDs; `or` where an OR stands between
 * them; `none` where it has no WHERE.
 */
function whereAfter(
	sql: string,
	masked: string,
	from: number,
): { conjuncts: string[] } | "or" | "none" {
	let start = -1;
	let end = masked.length;
	const ands: number[] = [];
	for (const { word, at, depth } of words(masked, from)) {
		if (depth !== 0) continue;
		const lower = word.toLowerCase();
		if (start < 0) {
			if (lower === "where") start = at + word.length;
			else if (ENDS.has(lower)) return "none";
			continue;
		}
		if (ENDS.has(lower)) {
			end = at;
			break;
		}
		if (lower === "or") return "or";
		if (lower === "and") ands.push(at);
	}
	if (start < 0) return "none";
	// In a subquery, the clause ends where its parentheses close.
	const cuts = [start, ...ands.flatMap((at) => [at, at + 3]), closeOf(masked, start, end)];
	const conjuncts: string[] = [];
	for (let i = 0; i < cuts.length; i += 2) {
		conjuncts.push(sql.slice(cuts[i] as number, cuts[i + 1] as number).trim());
	}
	return { conjuncts };
}

/** Where the parentheses a clause starting at `start` is in close, or `end`. */
function closeOf(masked: string, start: number, end: number): number {
	let depth = 0;
	for (let i = start; i < end; i++) {
		if (masked[i] === "(") depth++;
		else if (masked[i] === ")") {
			depth--;
			if (depth < 0) return i;
		}
	}
	return end;
}

/**
 * Each read of the deployment's tables in `plan` that does not keep to
 * `project`, as `<table>: <why>`: none where every one does.
 */
export function unkept(plan: QueryPlan, project = "test"): string[] {
	const problems: string[] = [];
	const masked = blanked(plan.sql);
	const keep = (alias: string | null) =>
		`${alias ? `${alias}.` : ""}project_id = '${project.replaceAll("'", "''")}'`;
	const named = new RegExp(`\\b${NAMESPACE}\\.(\\w+)\\b`, "g");
	for (const match of masked.matchAll(named)) {
		const table = match[1] as string;
		const after = (match.index ?? 0) + match[0].length;
		const next = /^\s+(?:AS\s+)?([A-Za-z_]\w*)/i.exec(masked.slice(after))?.[1];
		const alias = next && !KEYWORDS.has(next.toLowerCase()) ? next : null;
		const where = whereAfter(plan.sql, masked, after);
		const at = `${table}${alias ? ` ${alias}` : ""}`;
		if (where === "none") problems.push(`${at}: read with no WHERE`);
		else if (where === "or") problems.push(`${at}: its WHERE is an OR`);
		else if (!where.conjuncts.some((c) => c === keep(alias) || c.toLowerCase() === "false")) {
			problems.push(`${at}: no ${keep(alias)} among ${JSON.stringify(where.conjuncts)}`);
		}
	}
	for (const scan of plan.scans ?? []) {
		if (isSynced(scan.table)) continue;
		if (!scan.columns.includes("project_id")) {
			problems.push(`${scan.table}: a scan without project_id, ${JSON.stringify(scan.columns)}`);
		}
	}
	return problems;
}
