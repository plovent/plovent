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
	/** Which of its runs, from 1, where the run repeated each task (`--repeat`). */
	attempt?: number;
	/** Why it did not run, where it did not. */
	skipped?: string;
	passed: boolean;
	score: number;
	checks: Check[];
	metrics?: TaskMetrics;
	answer?: string;
}

/** A number over a task's runs. */
export interface Spread {
	mean: number;
	/** The sample standard deviation: 0 for one run. */
	sd: number;
	min: number;
	max: number;
}

/** A task over its runs: how often it passed, and what it took. */
export interface TaskStats {
	id: string;
	title: string;
	/** The runs that ran: a run with no transcript is not one. */
	runs: number;
	passed: number;
	pass_rate: number;
	score: Spread;
	tokens: Spread;
	cost_usd: Spread;
	turns: Spread;
	tool_calls: Spread;
	tool_errors: Spread;
	wall_ms: Spread;
}

export interface RunResult {
	/** 1: one run a task, before `--repeat`; 2: with `repeat` and `stats`. */
	version: 1 | 2;
	started_at: string;
	model: string;
	/** `remote` in version 1's runs against `--url`. */
	deployment: "local" | "live" | "remote";
	/** How many times each task ran: 1 unless `--repeat`. */
	repeat?: number;
	/** `tools/list` as the agent's token is answered it: count, JSON characters, and those over four. */
	tools_list: { tools: number; chars: number; tokens: number };
	/** Every run of every task, a task's runs together. */
	tasks: TaskResult[];
	/** Each task over its runs. */
	stats?: TaskStats[];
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

/** The mean, sample standard deviation and range of some numbers; all 0 for none. */
export function spread(values: readonly number[]): Spread {
	if (values.length === 0) return { mean: 0, sd: 0, min: 0, max: 0 };
	const mean = values.reduce((a, b) => a + b, 0) / values.length;
	const sd =
		values.length < 2
			? 0
			: Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1));
	return { mean, sd, min: Math.min(...values), max: Math.max(...values) };
}

/** Each task over its runs, in the order the tasks first ran. Runs without a transcript are left out. */
export function statsOf(tasks: readonly TaskResult[]): TaskStats[] {
	const byId = new Map<string, TaskResult[]>();
	for (const task of tasks) byId.set(task.id, [...(byId.get(task.id) ?? []), task]);
	return [...byId.entries()].map(([id, all]) => {
		const ran = all.filter((one) => one.metrics);
		const of = (pick: (m: TaskMetrics) => number) =>
			spread(ran.map((one) => pick(one.metrics as TaskMetrics)));
		const passed = ran.filter((one) => one.passed).length;
		return {
			id,
			title: all[0]?.title ?? id,
			runs: ran.length,
			passed,
			pass_rate: ran.length === 0 ? 0 : passed / ran.length,
			score: spread(ran.map((one) => one.score)),
			tokens: of((m) => m.usage.total),
			cost_usd: of((m) => m.cost_usd),
			turns: of((m) => m.turns),
			tool_calls: of((m) => m.tool_calls),
			tool_errors: of((m) => m.tool_errors),
			wall_ms: of((m) => m.wall_ms),
		};
	});
}

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));
const seconds = (ms: number) => `${(ms / 1000).toFixed(0)}s`;
const pct = (n: number) => `${Math.round(n * 100)}%`;
/** A mean and its spread: `120k ± 8.0k`, the spread left out where there is one run. */
const pm = (s: Spread, runs: number, show: (n: number) => string) =>
	runs > 1 ? `${show(s.mean)} ± ${show(s.sd)}` : show(s.mean);
const one = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const dollars = (n: number) => n.toFixed(2);
const thousands = (n: number) => k(Math.round(n));

const repeatOf = (run: RunResult) => run.repeat ?? 1;

/** The repeated run as a table: one row a task, its pass rate and each number's mean ± spread. */
export function statsTable(run: RunResult): string {
	const stats = statsOf(run.tasks);
	const rows = [
		"| task | passed | score | tokens | turns | calls | errors | time | $ |",
		"|---|---|---|---|---|---|---|---|---|",
	];
	for (const s of stats) {
		if (s.runs === 0) {
			const why = run.tasks.find((task) => task.id === s.id)?.skipped ?? "";
			rows.push(`| ${s.id} | skipped: ${why} |||||||| `);
			continue;
		}
		rows.push(
			`| ${s.id} | ${s.passed}/${s.runs} | ${pct(s.score.mean)} | ${pm(s.tokens, s.runs, thousands)} | ${pm(s.turns, s.runs, one)} | ${pm(s.tool_calls, s.runs, one)} | ${pm(s.tool_errors, s.runs, one)} | ${seconds(s.wall_ms.mean)} | ${pm(s.cost_usd, s.runs, dollars)} |`,
		);
	}
	const t = run.totals;
	rows.push(
		`| **all** | ${t.passed}/${t.tasks} | ${pct(t.score)} | ${k(t.tokens)} | | ${t.tool_calls} | ${t.tool_errors} | ${seconds(t.wall_ms)} | ${t.cost_usd.toFixed(2)} |`,
	);
	return `Each task ${repeatOf(run)} times: passed of runs, and each number's mean ± standard deviation over them; totals over every run.\n\n${rows.join("\n")}`;
}

/** The run as a table: one row a task, then the totals; a repeated run, one row a task over its runs. */
export function summaryTable(run: RunResult): string {
	if (repeatOf(run) > 1) return statsTable(run);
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
		const which = task.attempt === undefined ? task.id : `${task.id} #${task.attempt}`;
		out.push(
			`- ${which}: ${failed.map((check) => `${check.soft ? "(soft) " : ""}${check.detail ? `${check.name} (${check.detail})` : check.name}`).join("; ")}`,
		);
	}
	return out.join("\n");
}

/**
 * This run against an earlier one, task by task, where both ran it: run
 * against run, or, where either repeated its tasks, pass rate against pass
 * rate and mean against mean.
 */
export function compare(run: RunResult, baseline: RunResult): string {
	if (repeatOf(run) > 1 || repeatOf(baseline) > 1) return compareMeans(run, baseline);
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
	return `tools/list: ${listed(baseline)} → ${listed(run)}\n\n${rows.join("\n")}`;
}

const listed = (r: RunResult) => `${r.tools_list.tools} tools, ~${k(r.tools_list.tokens)} tokens`;

interface Means {
	passed: number;
	runs: number;
	tokens: number;
	cost_usd: number;
	turns: number;
	tool_calls: number;
	tool_errors: number;
}

/** Tasks' passes and runs summed, and their means summed: one task's, or a run's of several. */
function meansOf(stats: readonly TaskStats[]): Means {
	const sum = (pick: (s: TaskStats) => number) => stats.reduce((n, s) => n + pick(s), 0);
	return {
		passed: sum((s) => s.passed),
		runs: sum((s) => s.runs),
		tokens: sum((s) => s.tokens.mean),
		cost_usd: sum((s) => s.cost_usd.mean),
		turns: sum((s) => s.turns.mean),
		tool_calls: sum((s) => s.tool_calls.mean),
		tool_errors: sum((s) => s.tool_errors.mean),
	};
}

/**
 * Pass rate against pass rate and mean against mean, task by task where both
 * ran it, each mean's change with its relative size; the totals sum the
 * tasks' means, so a task run more often does not weigh more.
 */
export function compareMeans(run: RunResult, baseline: RunResult): string {
	const before = new Map(statsOf(baseline.tasks).map((s) => [s.id, s]));
	const both = statsOf(run.tasks).filter((s) => s.runs > 0 && (before.get(s.id)?.runs ?? 0) > 0);
	const change = (a: number, b: number, show: (n: number) => string) => {
		const relative = a === 0 ? "" : ` (${b >= a ? "+" : ""}${Math.round(((b - a) / a) * 100)}%)`;
		return `${show(a)} → ${show(b)}${relative}`;
	};
	const row = (id: string, a: Means, b: Means) =>
		`| ${id} | ${a.passed}/${a.runs} → ${b.passed}/${b.runs} | ${change(a.tokens, b.tokens, thousands)} | ${change(a.cost_usd, b.cost_usd, dollars)} | ${change(a.turns, b.turns, one)} | ${change(a.tool_calls, b.tool_calls, one)} | ${change(a.tool_errors, b.tool_errors, one)} |`;
	const rows = [
		"| task | passed | tokens | $ | turns | calls | errors |",
		"|---|---|---|---|---|---|---|",
		...both.map((b) => row(b.id, meansOf([before.get(b.id) as TaskStats]), meansOf([b]))),
		row("**all**", meansOf(both.map((b) => before.get(b.id) as TaskStats)), meansOf(both)),
	];
	return `tools/list: ${listed(baseline)} → ${listed(run)}; runs a task: ${repeatOf(baseline)} → ${repeatOf(run)}. Means over each task's runs; totals sum them.\n\n${rows.join("\n")}`;
}
