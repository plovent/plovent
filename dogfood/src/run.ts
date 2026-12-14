/**
 * `pnpm dogfood`: a real coding agent, headless, asked each task of a task
 * file against Plovent over MCP, graded, and its transcript kept to read.
 *
 *   pnpm dogfood                                   # every golden task, local
 *   pnpm dogfood --only top-events,signup-drop     # some of them
 *   pnpm dogfood --repeat 3                        # each three times: pass rates and means
 *   pnpm dogfood --baseline dogfood/results/<run>/results.json
 *   pnpm dogfood --target https://… --token-file ~/.plovent-agent-token
 *
 * Locally, each run of a task gets a deployment of its own
 * (`deployment.ts`), seeded with the same world (`world.ts`), so a write in
 * one cannot change another's answer. Against `--target`, a real
 * deployment, only the tasks marked `live` run — they read only, and their
 * graders need no seeded world — and no writing tool is offered at all. It
 * costs model usage: it is never part of `pnpm test`.
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MODERN, tools } from "@plovent/mcp";
import { runAgent } from "./agent.ts";
import { type FlagState, gradeTask } from "./grade.ts";
import { liveMcpUrl } from "./live.ts";
import {
	compare,
	failures,
	metricsOf,
	type RunResult,
	statsOf,
	summaryTable,
	type TaskResult,
	totalsOf,
} from "./report.ts";
import { readable, readSession } from "./session.ts";
import { filled, parseTasks, type Task } from "./tasks.ts";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "..");

const { values } = parseArgs({
	options: {
		tasks: { type: "string", default: join(ROOT, "tasks", "golden.yaml") },
		only: { type: "string" },
		model: { type: "string", default: "sonnet" },
		"max-turns": { type: "string", default: "30" },
		timeout: { type: "string", default: "600" },
		repeat: { type: "string", default: "1" },
		jobs: { type: "string", default: "1" },
		out: { type: "string" },
		baseline: { type: "string" },
		target: { type: "string" },
		"token-file": { type: "string" },
		claude: { type: "string" },
	},
});

/** Plovent's writing tools, and the names of those folded into them, as graded calls are named. */
const WRITE_TOOLS = new Set(
	tools().flatMap((tool) => (tool.writes ? [tool.name, ...Object.keys(tool.retired ?? {})] : [])),
);

function whole(name: string, low: number, high: number): number {
	const n = Number(values[name as keyof typeof values]);
	if (!Number.isInteger(n) || n < low || n > high)
		throw new Error(`--${name}: a whole number from ${low} to ${high}`);
	return n;
}

/** `tools/list` as this token is answered it: what the agent reads before its first word. */
async function toolsList(mcpUrl: string, token: string): Promise<RunResult["tools_list"]> {
	const response = await fetch(mcpUrl, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": MODERN,
			"mcp-method": "tools/list",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
			params: {
				_meta: {
					"io.modelcontextprotocol/protocolVersion": MODERN,
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
	if (!response.ok) throw new Error(`tools/list: ${response.status}`);
	const body = (await response.json()) as { result?: { tools?: unknown[] } };
	const tools = body.result?.tools ?? [];
	const chars = JSON.stringify(tools).length;
	return { tools: tools.length, chars, tokens: Math.ceil(chars / 4) };
}

interface Target {
	mcpUrl: string;
	token: string;
	values: Record<string, string>;
	flags(): Promise<FlagState[] | undefined>;
	close(): Promise<void>;
}

async function localTarget(): Promise<Target> {
	const { startDeployment } = await import("./deployment.ts");
	const { placeholders } = await import("./world.ts");
	const deployment = await startDeployment();
	return {
		mcpUrl: deployment.mcpUrl,
		token: deployment.token,
		values: placeholders(deployment.now),
		flags: async () => (await deployment.snapshot()).flags,
		close: () => deployment.close(),
	};
}

/** A real deployment: its MCP endpoint, and the token from its file, which is never printed. */
function liveTarget(mcpUrl: string, tokenFile: string): Target {
	const token = readFileSync(tokenFile, "utf8").trim();
	if (token === "") throw new Error(`${tokenFile} holds no token`);
	return {
		mcpUrl,
		token,
		values: { today: new Date().toISOString().slice(0, 10) },
		flags: async () => undefined,
		close: async () => {},
	};
}

async function runTask(
	task: Task,
	attempt: number | undefined,
	target: Target,
	out: string,
	options: { live: boolean; scratch: string },
): Promise<TaskResult> {
	const asked = filled(task, target.values);
	const name = attempt === undefined ? task.id : `${task.id}.${attempt}`;
	const scratch = mkdtempSync(join(options.scratch, `${name}-`));
	// The developer's repository, fresh each run: the agent may read it, never write it.
	const app = join(scratch, "app");
	cpSync(join(ROOT, "app"), app, { recursive: true });
	const before = await target.flags();
	const transcript = join(out, `${name}.jsonl`);
	const run = await runAgent({
		prompt: asked.prompt,
		cwd: app,
		mcpUrl: target.mcpUrl,
		token: target.token,
		model: values.model,
		maxTurns: task.max_turns ?? Number(values["max-turns"]),
		timeoutMs: Number(values.timeout) * 1000,
		scratch,
		transcript,
		// Against a real deployment, no writing tool at all.
		blocked: options.live ? [...WRITE_TOOLS] : [],
		...(values.claude ? { claude: values.claude } : {}),
	});
	const after = await target.flags();
	writeFileSync(
		join(out, `${name}.md`),
		`# ${name}: ${task.title}\n\n> ${asked.prompt.replaceAll("\n", "\n> ")}\n\n${readable(run.lines)}`,
	);
	const head = { id: task.id, title: task.title, ...(attempt === undefined ? {} : { attempt }) };
	if (run.lines.length === 0) {
		const why = run.timed_out ? "timed out" : `exit ${run.exit}: ${run.stderr.trim().slice(-500)}`;
		return { ...head, skipped: `no transcript (${why})`, passed: false, score: 0, checks: [] };
	}
	const session = readSession(run.lines);
	if (session.mcp_status !== "connected")
		console.warn(`  ${name}: the MCP server's status was ${session.mcp_status}`);
	const graded = gradeTask(asked, session, {
		writeTools: WRITE_TOOLS,
		...(before && after ? { before, after } : {}),
	});
	return {
		...head,
		passed: graded.passed,
		score: graded.score,
		checks: graded.checks,
		metrics: metricsOf(session, run.wall_ms),
		answer: session.answer,
	};
}

/** Runs `work` over `items`, `jobs` at a time, keeping their order in what it returns. */
async function pooled<T, R>(items: readonly T[], jobs: number, work: (item: T) => Promise<R>) {
	const results: R[] = [];
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const at = next++;
			results[at] = await work(items[at] as T);
		}
	};
	await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, worker));
	return results;
}

async function main() {
	const live = values.target !== undefined;
	if (live && !values["token-file"]) throw new Error("--target needs --token-file");
	if (!live && values["token-file"]) throw new Error("--token-file is for --target");
	const mcpUrl = live ? liveMcpUrl(values.target as string) : undefined;
	const repeat = whole("repeat", 1, 20);
	const jobs = whole("jobs", 1, 8);
	let tasks = parseTasks(readFileSync(values.tasks, "utf8"));
	if (values.only) {
		const wanted = new Set(values.only.split(",").map((id) => id.trim()));
		const unknown = [...wanted].filter((id) => !tasks.some((task) => task.id === id));
		if (unknown.length > 0) throw new Error(`no task ${unknown.join(", ")}`);
		tasks = tasks.filter((task) => wanted.has(task.id));
	}
	if (live) {
		const unsafe = tasks.filter((task) => !task.live).map((task) => task.id);
		if (values.only && unsafe.length > 0)
			throw new Error(`not marked live, so never run against --target: ${unsafe.join(", ")}`);
		tasks = tasks.filter((task) => task.live);
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const out = resolve(values.out ?? join(ROOT, "results", stamp));
	mkdirSync(out, { recursive: true });
	const scratch = mkdtempSync(join(tmpdir(), "plovent-dogfood-"));
	const started = new Date().toISOString();
	if (mcpUrl) console.log(`live: ${mcpUrl}, the tasks marked live, no writing tools`);

	const runs = tasks.flatMap((task) =>
		Array.from({ length: repeat }, (_, i) => ({ task, attempt: repeat > 1 ? i + 1 : undefined })),
	);
	let toolsListed: RunResult["tools_list"] | undefined;
	let results: TaskResult[];
	try {
		results = await pooled(runs, jobs, async ({ task, attempt }): Promise<TaskResult> => {
			const name = attempt === undefined ? task.id : `${task.id} #${attempt}`;
			const target = mcpUrl
				? liveTarget(mcpUrl, values["token-file"] as string)
				: await localTarget();
			try {
				toolsListed ??= await toolsList(target.mcpUrl, target.token);
				console.log(`${name}: running`);
				const result = await runTask(task, attempt, target, out, { live, scratch });
				const m = result.metrics;
				console.log(
					`${name}: ${result.skipped ? `skipped (${result.skipped})` : `${result.passed ? "passed" : "FAILED"} ${Math.round(result.score * 100)}%`}${m ? `, ${m.usage.total} tokens, ${m.tool_calls} calls, ${m.tool_errors} errors, $${m.cost_usd.toFixed(2)}` : ""}`,
				);
				return result;
			} finally {
				await target.close();
			}
		});
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}

	const run: RunResult = {
		version: 2,
		started_at: started,
		model: values.model,
		deployment: live ? "live" : "local",
		repeat,
		tools_list: toolsListed ?? { tools: 0, chars: 0, tokens: 0 },
		tasks: results,
		stats: statsOf(results),
		totals: totalsOf(results),
	};
	writeFileSync(join(out, "results.json"), `${JSON.stringify(run, null, "\t")}\n`);
	const sections = [
		`# dogfood ${started}\n\nmodel ${run.model}, ${run.deployment}${repeat > 1 ? `, each task ${repeat} times` : ""}; tools/list ${run.tools_list.tools} tools, ~${run.tools_list.tokens} tokens`,
		summaryTable(run),
	];
	const failed = failures(run);
	if (failed) sections.push(`## Failed checks\n\n${failed}`);
	if (values.baseline) {
		const baseline = JSON.parse(readFileSync(values.baseline, "utf8")) as RunResult;
		sections.push(`## Against ${values.baseline}\n\n${compare(run, baseline)}`);
	}
	const summary = `${sections.join("\n\n")}\n`;
	writeFileSync(join(out, "summary.md"), summary);
	console.log(`\n${summary}\nTranscripts and results: ${out}`);
}

await main();
