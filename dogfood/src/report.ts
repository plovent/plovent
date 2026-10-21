/**
 * A run's results: the JSON a later run compares itself with, and the
 * tables a person reads. Pure.
 */

import type { Check } from "./grade.ts";
import type { Session, Usage } from "./session.ts";

export interface TaskMetrics {
	usage: Usage;
	start_context_tokens: number;
	turns: number;
	wall_ms: number;
	cost_usd: number;
	tool_calls: number;
	plovent_calls: number;
	tool_errors: number;
	/** Each failed call's tool and code, in order. */
	errors: Array<{ tool: string; code: string | null }>;
	retries: number;
	repeats: number;
	used_tool_schema: boolean;
	read_skills: boolean;
	/** The plovent tools whose schemas the agent loaded, Claude Code deferring the list. */
	loaded: string[];
	outcome: string;
	/** Each call's tool and whether it came back, in order. */
	calls: Array<{ tool: string; ok: boolean }>;
}

export interface TaskResult {
	id: string;
	title: string;
	/** Why it did not run, where it did not. */
	skipped?: string;
	passed: boolean;
	score: number;
	checks: Check[];
	metrics?: TaskMetrics;
	answer?: string;
}

export interface RunResult {
	version: 1;
	started_at: string;
	model: string;
	deployment: "local" | "remote";
	/** `tools/list` as the agent's token is answered it: count, JSON characters, and those over four. */
	tools_list: { tools: number; chars: number; tokens: number };
	tasks: TaskResult[];
	totals: {
		tasks: number;
		passed: number;
		/** The mean of the tasks' scores. */
		score: number;
		tokens: number;
		cost_usd: number;
		tool_calls: number;
		tool_errors: number;
		wall_ms: number;
	};
}

export function metricsOf(session: Session, wall_ms: number): TaskMetrics {
	const failed = session.calls.filter((call) => !call.ok);
	return {
		usage: session.usage,
		start_context_tokens: session.start_context_tokens,
		turns: session.turns,
		wall_ms,
		cost_usd: session.cost_usd,
		tool_calls: session.calls.length,
		plovent_calls: session.calls.filter((call) => call.plovent).length,
		tool_errors: failed.length,
		errors: failed.map((call) => ({ tool: call.tool, code: call.code ?? null })),
		retries: session.retries,
		repeats: session.repeats,
		used_tool_schema: session.used_tool_schema,
		read_skills: session.read_skills,
		loaded: session.loaded,
		outcome: session.outcome,
		calls: session.calls.map((call) => ({ tool: call.tool, ok: call.ok })),
	};
}

export function totalsOf(tasks: readonly TaskResult[]): RunResult["totals"] {
	const ran = tasks.filter((task) => task.metrics);
	const sum = (pick: (m: TaskMetrics) => number) =>
		ran.reduce((total, task) => total + (task.metrics ? pick(task.metrics) : 0), 0);
	return {
		tasks: ran.length,
		passed: ran.filter((task) => task.passed).length,
		score: ran.length === 0 ? 0 : ran.reduce((total, task) => total + task.score, 0) / ran.length,
		tokens: sum((m) => m.usage.total),
		cost_usd: sum((m) => m.cost_usd),
		tool_calls: sum((m) => m.tool_calls),
		tool_errors: sum((m) => m.tool_errors),
		wall_ms: sum((m) => m.wall_ms),
	};
}

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));
const seconds = (ms: number) => `${(ms / 1000).toFixed(0)}s`;
const pct = (n: number) => `${Math.round(n * 100)}%`;

/** The run as a table: one row a task, then the totals. */
export function summaryTable(run: RunResult): string {
	const rows = [
		"| task | pass | score | tokens | start ctx | calls | errors | retries | turns | schema | skills | time | $ |",
		"|---|---|---|---|---|---|---|---|---|---|---|---|---|",
	];
	for (const task of run.tasks) {
		const m = task.metrics;
		if (!m) {
			rows.push(`| ${task.id} | skipped: ${task.skipped ?? ""} |||||||||||| `);
			continue;
		}
		rows.push(
			`| ${task.id} | ${task.passed ? "yes" : "NO"} | ${pct(task.score)} | ${k(m.usage.total)} | ${k(m.start_context_tokens)} | ${m.tool_calls} | ${m.tool_errors} | ${m.retries} | ${m.turns} | ${m.used_tool_schema ? "yes" : ""} | ${m.read_skills ? "yes" : ""} | ${seconds(m.wall_ms)} | ${m.cost_usd.toFixed(2)} |`,
		);
	}
	const t = run.totals;
	rows.push(
		`| **all** | ${t.passed}/${t.tasks} | ${pct(t.score)} | ${k(t.tokens)} | | ${t.tool_calls} | ${t.tool_errors} | | | | | ${seconds(t.wall_ms)} | ${t.cost_usd.toFixed(2)} |`,
	);
	return rows.join("\n");
}

/** Each failed check, by task: what to read the transcript for. */
export function failures(run: RunResult): string {
	const out: string[] = [];
	for (const task of run.tasks) {
		const failed = task.checks.filter((check) => !check.ok);
		if (failed.length === 0) continue;
		out.push(
			`- ${task.id}: ${failed.map((check) => (check.detail ? `${check.name} (${check.detail})` : check.name)).join("; ")}`,
		);
	}
	return out.join("\n");
}

/** This run against an earlier one, task by task, where both ran it. */
export function compare(run: RunResult, baseline: RunResult): string {
	const before = new Map(baseline.tasks.map((task) => [task.id, task]));
	const sign = (n: number, unit = "") => `${n > 0 ? "+" : ""}${n}${unit}`;
	const rows = ["| task | pass | score | tokens | calls | errors |", "|---|---|---|---|---|---|"];
	for (const task of run.tasks) {
		const old = before.get(task.id);
		if (!task.metrics || !old?.metrics) continue;
		const pass =
			old.passed === task.passed
				? task.passed
					? "yes"
					: "no"
				: task.passed
					? "no → yes"
					: "yes → NO";
		rows.push(
			`| ${task.id} | ${pass} | ${pct(old.score)} → ${pct(task.score)} | ${sign(Math.round((task.metrics.usage.total - old.metrics.usage.total) / 1000), "k")} | ${sign(task.metrics.tool_calls - old.metrics.tool_calls)} | ${sign(task.metrics.tool_errors - old.metrics.tool_errors)} |`,
		);
	}
	// Totals over the tasks both ran, so a run of a few is not set against a run of all.
	const both = new Set(
		run.tasks.filter((task) => task.metrics && before.get(task.id)?.metrics).map((task) => task.id),
	);
	const a = totalsOf(baseline.tasks.filter((task) => both.has(task.id)));
	const b = totalsOf(run.tasks.filter((task) => both.has(task.id)));
	rows.push(
		`| **all** | ${a.passed}/${a.tasks} → ${b.passed}/${b.tasks} | ${pct(a.score)} → ${pct(b.score)} | ${sign(Math.round((b.tokens - a.tokens) / 1000), "k")} | ${sign(b.tool_calls - a.tool_calls)} | ${sign(b.tool_errors - a.tool_errors)} |`,
	);
	const list = (r: RunResult) => `${r.tools_list.tools} tools, ~${k(r.tools_list.tokens)} tokens`;
	return `tools/list: ${list(baseline)} → ${list(run)}\n\n${rows.join("\n")}`;
}
