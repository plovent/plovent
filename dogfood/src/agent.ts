/**
 * Claude Code, headless, as a developer's agent runs: `claude -p` with
 * plovent as its one MCP server, read-only file tools over the developer's
 * repository, and nothing of this machine's own settings, skills or servers.
 * The token reaches it in the environment, never on a command line or in a
 * file: the MCP config names `${PLOVENT_DOGFOOD_TOKEN}`, which Claude Code
 * expands.
 */

import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SERVER } from "./session.ts";

const TOKEN_ENV = "PLOVENT_DOGFOOD_TOKEN";

/** The built-in tools it has: reading the repository, and MCP's resources and tool search. */
export const BUILT_INS = [
	"Read",
	"Glob",
	"Grep",
	"ListMcpResourcesTool",
	"ReadMcpResourceTool",
	"ToolSearch",
] as const;

export interface AgentOptions {
	prompt: string;
	/** The developer's repository: where it runs, and all it can read. */
	cwd: string;
	mcpUrl: string;
	token: string;
	model: string;
	maxTurns: number;
	timeoutMs: number;
	/** Where the config goes: a directory of the run's own. */
	scratch: string;
	/** Each line of the transcript is appended here as it comes. */
	transcript: string;
	/** Writing tools it may not call at all: every one, against a deployment that is not local. */
	blocked: readonly string[];
	claude?: string;
}

export interface AgentRun {
	lines: string[];
	wall_ms: number;
	exit: number | null;
	timed_out: boolean;
	/** The end of what it said on stderr, for a run that failed to start. */
	stderr: string;
}

/** The MCP config: plovent over HTTP, its token from the environment. */
export function mcpConfig(url: string): string {
	return JSON.stringify({
		mcpServers: {
			[SERVER]: {
				type: "http",
				url,
				headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
			},
		},
	});
}

/** Claude Code's arguments for a run, the prompt last. */
export function claudeArgs(
	options: Omit<AgentOptions, "token" | "transcript">,
	config: string,
): string[] {
	return [
		"-p",
		"--output-format",
		"stream-json",
		"--verbose",
		"--model",
		options.model,
		"--max-turns",
		String(options.maxTurns),
		"--mcp-config",
		config,
		"--strict-mcp-config",
		"--tools",
		BUILT_INS.join(","),
		"--allowedTools",
		`mcp__${SERVER}`,
		...BUILT_INS,
		...(options.blocked.length > 0
			? ["--disallowedTools", ...options.blocked.map((tool) => `mcp__${SERVER}__${tool}`)]
			: []),
		// Anything not allowed above is refused, never asked.
		"--permission-mode",
		"dontAsk",
		// None of this machine's settings, hooks, skills or commands.
		"--setting-sources",
		"",
		"--disable-slash-commands",
		"--no-session-persistence",
		"--",
		options.prompt,
	];
}

export function runAgent(options: AgentOptions): Promise<AgentRun> {
	const config = join(options.scratch, "mcp.json");
	writeFileSync(config, mcpConfig(options.mcpUrl), { mode: 0o600 });
	writeFileSync(options.transcript, "");
	const args = claudeArgs(options, config);
	const started = Date.now();
	return new Promise((resolve, reject) => {
		const child = spawn(options.claude ?? "claude", args, {
			cwd: options.cwd,
			env: { ...process.env, [TOKEN_ENV]: options.token },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const lines: string[] = [];
		// The token is never written down, should anything ever echo it.
		const keep = (line: string) => {
			const safe = line.split(options.token).join("[token]");
			lines.push(safe);
			appendFileSync(options.transcript, `${safe}\n`);
		};
		let buffered = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
		}, options.timeoutMs);
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			buffered += chunk;
			let at = buffered.indexOf("\n");
			while (at >= 0) {
				const line = buffered.slice(0, at);
				buffered = buffered.slice(at + 1);
				if (line.trim() !== "") keep(line);
				at = buffered.indexOf("\n");
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk.split(options.token).join("[token]")).slice(-4000);
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (exit) => {
			clearTimeout(timer);
			if (buffered.trim() !== "") keep(buffered);
			resolve({ lines, wall_ms: Date.now() - started, exit, timed_out: timedOut, stderr });
		});
	});
}
