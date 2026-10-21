/**
 * `pnpm dogfood`: a real coding agent, headless, asked each task of a task
 * file against plovent over MCP, graded, and its transcript kept to read.
 *
 *   pnpm dogfood                                   # every golden task, local
 *   pnpm dogfood --only top-events,signup-drop     # some of them
 *   pnpm dogfood --baseline dogfood/results/<run>/results.json
 *   pnpm dogfood --url https://…/v0/mcp --token-file ~/.plovent-token
 *
 * Locally, each task gets a deployment of its own (`deployment.ts`), seeded
 * with the same world (`world.ts`), so a write in one cannot change
 * another's answer. Against `--url`, only tasks that need no seeded world
 * run, and no writing tool is offered unless `--allow-writes`. It costs
 * model usage: it is never part of `pnpm test`.
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MODERN, TOOLS } from "@plovent/mcp";
import { runAgent } from "./agent.ts";
import { type FlagState, gradeTask } from "./grade.ts";
import {
	compare,
	failures,
	metricsOf,
	type RunResult,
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
		out: { type: "string" },
		baseline: { type: "string" },
		url: { type: "string" },
		"token-file": { type: "string" },
		"allow-writes": { type: "boolean", default: false },
		claude: { type: "string" },
	},
});

const WRITE_TOOLS = new Set(TOOLS.filter((tool) => tool.writes).map((tool) => tool.name));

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
	now?: number;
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
		now: deployment.now,
		values: placeholders(deployment.now),
		flags: async () => (await deployment.snapshot()).flags,
		close: () => deployment.close(),
	};
}

function remoteTarget(url: string, tokenFile: string): Target {
	const token = readFileSync(tokenFile, "utf8").trim();
	if (token === "") throw new Error(`${tokenFile} is empty`);
	return {
		mcpUrl: url,
		token,
		values: { today: new Date().toISOString().slice(0, 10) },
		flags: async () => undefined,
		close: async () => {},
	};
}

async function runTask(
	task: Task,
	target: Target,
	out: string,
	options: { remote: boolean; scratch: string },
): Promise<TaskResult> {
	const asked = filled(task, target.values);
	const scratch = mkdtempSync(join(options.scratch, `${task.id}-`));
	// The developer's repository, fresh each task: the agent may read it, never write it.
	const app = join(scratch, "app");
	cpSync(join(ROOT, "app"), app, { recursive: true });
	const before = await target.flags();
	const transcript = join(out, `${task.id}.jsonl`);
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
		blocked: options.remote && !values["allow-writes"] ? [...WRITE_TOOLS] : [],
		...(values.claude ? { claude: values.claude } : {}),
	});
	const after = await target.flags();
	writeFileSync(
		join(out, `${task.id}.md`),
		`# ${task.id}: ${task.title}\n\n> ${asked.prompt.replaceAll("\n", "\n> ")}\n\n${readable(run.lines)}`,
	);
	if (run.lines.length === 0) {
		const why = run.timed_out ? "timed out" : `exit ${run.exit}: ${run.stderr.trim().slice(-500)}`;
		return {
			id: task.id,
			title: task.title,
			skipped: `no transcript (${why})`,
			passed: false,
			score: 0,
			checks: [],
		};
	}
	const session = readSession(run.lines);
	if (session.mcp_status !== "connected")
		console.warn(`  ${task.id}: the MCP server's status was ${session.mcp_status}`);
	const graded = gradeTask(asked, session, {
		writeTools: WRITE_TOOLS,
		...(before && after ? { before, after } : {}),
	});
	return {
		id: task.id,
		title: task.title,
		passed: graded.passed,
		score: graded.score,
		checks: graded.checks,
		metrics: metricsOf(session, run.wall_ms),
		answer: session.answer,
	};
}

async function main() {
	const remote = values.url !== undefined;
	if (remote && !values["token-file"]) throw new Error("--url needs --token-file");
	let tasks = parseTasks(readFileSync(values.tasks, "utf8"));
	if (values.only) {
		const wanted = new Set(values.only.split(",").map((id) => id.trim()));
		const unknown = [...wanted].filter((id) => !tasks.some((task) => task.id === id));
		if (unknown.length > 0) throw new Error(`no task ${unknown.join(", ")}`);
		tasks = tasks.filter((task) => wanted.has(task.id));
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const out = resolve(values.out ?? join(ROOT, "results", stamp));
	mkdirSync(out, { recursive: true });
	const scratch = mkdtempSync(join(tmpdir(), "plovent-dogfood-"));
	const started = new Date().toISOString();

	const results: TaskResult[] = [];
	let toolsListed: RunResult["tools_list"] | undefined;
	try {
		for (const task of tasks) {
			if (remote && task.world === "seeded") {
				results.push({
					id: task.id,
					title: task.title,
					skipped: "needs the seeded world",
					passed: false,
					score: 0,
					checks: [],
				});
				continue;
			}
			if (remote && task.writes && !values["allow-writes"]) {
				results.push({
					id: task.id,
					title: task.title,
					skipped: "writes (--allow-writes)",
					passed: false,
					score: 0,
					checks: [],
				});
				continue;
			}
			const target = remote
				? remoteTarget(values.url as string, values["token-file"] as string)
				: await localTarget();
			try {
				toolsListed ??= await toolsList(target.mcpUrl, target.token);
				console.log(`${task.id}: running`);
				const result = await runTask(task, target, out, { remote, scratch });
				results.push(result);
				const m = result.metrics;
				console.log(
					`${task.id}: ${result.skipped ? `skipped (${result.skipped})` : `${result.passed ? "passed" : "FAILED"} ${Math.round(result.score * 100)}%`}${m ? `, ${m.usage.total} tokens, ${m.tool_calls} calls, ${m.tool_errors} errors, $${m.cost_usd.toFixed(2)}` : ""}`,
				);
			} finally {
				await target.close();
			}
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}

	const run: RunResult = {
		version: 1,
		started_at: started,
		model: values.model,
		deployment: remote ? "remote" : "local",
		tools_list: toolsListed ?? { tools: 0, chars: 0, tokens: 0 },
		tasks: results,
		totals: totalsOf(results),
	};
	writeFileSync(join(out, "results.json"), `${JSON.stringify(run, null, "\t")}\n`);
	const sections = [
		`# dogfood ${started}\n\nmodel ${run.model}, ${run.deployment}; tools/list ${run.tools_list.tools} tools, ~${run.tools_list.tokens} tokens`,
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
