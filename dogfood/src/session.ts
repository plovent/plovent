/**
 * What an agent did, read from Claude Code's `stream-json` transcript: its
 * answer, every tool call and how it came back, what it cost, and the
 * habits worth counting — retries, repeats, whether it asked `tool_schema`
 * or read a skill. Pure: a transcript in, a session out.
 */

type Json = Record<string, unknown>;

/** The MCP server's name in the agent's config: its tools are `mcp__plovent__<tool>`. */
export const SERVER = "plovent";
const PREFIX = `mcp__${SERVER}__`;

export interface ToolCall {
	/** The name the agent called: `mcp__plovent__trend`, `Read`. */
	name: string;
	/** plovent's own name for it, `trend`; a built-in's as it is. */
	tool: string;
	plovent: boolean;
	input: unknown;
	ok: boolean;
	/** A failed call's code, where its text has one: the API's, a refusal's, or MCP's. */
	code?: string;
	/** A failed call's words, cut short. */
	error?: string;
	/** The result's length in characters: what it cost the context. */
	result_chars: number;
}

export interface Usage {
	input: number;
	cache_creation: number;
	cache_read: number;
	output: number;
	/** All four: what the run read and wrote. */
	total: number;
}

export interface Session {
	/** The final answer: the result's text, or the last thing it said if it stopped short. */
	answer: string;
	calls: ToolCall[];
	usage: Usage;
	/** The context of its first request, tools and system prompt and all. */
	start_context_tokens: number;
	/** What the agent was offered: Claude Code's init. */
	tools_offered: string[];
	/** Whether the MCP server connected, as Claude Code's init says. */
	mcp_status: string;
	turns: number;
	cost_usd: number;
	duration_ms: number;
	/** `success`, `error_max_turns`, ... as Claude Code's result says; `none` without one. */
	outcome: string;
	/** Calls of a tool straight after the same tool failed. */
	retries: number;
	/** Calls identical to an earlier one: name and input. */
	repeats: number;
	used_tool_schema: boolean;
	read_skills: boolean;
	permission_denials: number;
	/** The plovent tools whose schemas Claude Code's ToolSearch loaded: the list is deferred. */
	loaded: string[];
	model: string;
}

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const num = (value: unknown): number => (typeof value === "number" ? value : 0);

function usageOf(value: unknown): Usage {
	const u = isObject(value) ? value : {};
	const input = num(u.input_tokens);
	const cache_creation = num(u.cache_creation_input_tokens);
	const cache_read = num(u.cache_read_input_tokens);
	const output = num(u.output_tokens);
	return {
		input,
		cache_creation,
		cache_read,
		output,
		total: input + cache_creation + cache_read + output,
	};
}

/** A tool result's text, whichever shape Claude Code gave it. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content))
		return content
			.map((part) =>
				!isObject(part)
					? ""
					: typeof part.text === "string"
						? part.text
						: // What ToolSearch loads: a tool's schema, named.
							typeof part.tool_name === "string"
							? `(loaded ${part.tool_name})`
							: "",
			)
			.join("\n");
	return "";
}

/**
 * A failed call's code: plovent's API problem (`code`), a write's refusal
 * (`refused.code`), MCP's JSON-RPC error (`MCP error -32602`), or Claude
 * Code's own (`InputValidationError`); otherwise none.
 */
export function errorCode(text: string): string | undefined {
	const rpc = /MCP error (-?\d+)/.exec(text);
	if (rpc) return `mcp_${rpc[1]}`;
	const start = text.indexOf("{");
	if (start >= 0) {
		try {
			const body: unknown = JSON.parse(text.slice(start));
			if (isObject(body)) {
				if (isObject(body.refused) && typeof body.refused.code === "string")
					return body.refused.code;
				if (typeof body.code === "string") return body.code;
				if (isObject(body.error) && typeof body.error.code === "string") return body.error.code;
				if (typeof body.type === "string") return body.type;
			}
		} catch {
			// Not JSON after all: words.
		}
	}
	const named = /<tool_use_error>\s*(\w+Error)/.exec(text) ?? /^(\w+Error)\b/.exec(text);
	return named?.[1];
}

/** The session a transcript's lines record. Lines that are not JSON are skipped. */
export function readSession(lines: readonly string[]): Session {
	const calls: ToolCall[] = [];
	const pending = new Map<string, ToolCall>();
	let answer = "";
	let lastText = "";
	let usage: Usage = { input: 0, cache_creation: 0, cache_read: 0, output: 0, total: 0 };
	let start = 0;
	let tools: string[] = [];
	let mcp = "absent";
	let turns = 0;
	let cost = 0;
	let duration = 0;
	let outcome = "none";
	let denials = 0;
	let model = "";
	const loaded = new Set<string>();
	let resulted = false;
	for (const line of lines) {
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isObject(event)) continue;
		if (event.type === "system" && event.subtype === "init") {
			tools = Array.isArray(event.tools) ? event.tools.filter((t) => typeof t === "string") : [];
			model = typeof event.model === "string" ? event.model : "";
			const servers = Array.isArray(event.mcp_servers) ? event.mcp_servers : [];
			const ours = servers.find((s) => isObject(s) && s.name === SERVER);
			if (isObject(ours) && typeof ours.status === "string") mcp = ours.status;
		} else if (event.type === "assistant" && isObject(event.message)) {
			const message = event.message;
			if (start === 0) {
				const u = usageOf(message.usage);
				start = u.input + u.cache_creation + u.cache_read;
			}
			const content = Array.isArray(message.content) ? message.content : [];
			for (const part of content) {
				if (!isObject(part)) continue;
				if (part.type === "text" && typeof part.text === "string" && part.text.trim() !== "")
					lastText = part.text;
				if (
					part.type === "tool_use" &&
					typeof part.id === "string" &&
					typeof part.name === "string"
				) {
					const plovent = part.name.startsWith(PREFIX);
					const call: ToolCall = {
						name: part.name,
						tool: plovent ? part.name.slice(PREFIX.length) : part.name,
						plovent,
						input: part.input,
						ok: true,
						result_chars: 0,
					};
					calls.push(call);
					pending.set(part.id, call);
				}
			}
		} else if (event.type === "user" && isObject(event.message)) {
			const content = Array.isArray(event.message.content) ? event.message.content : [];
			for (const part of content) {
				if (!isObject(part) || part.type !== "tool_result" || typeof part.tool_use_id !== "string")
					continue;
				const call = pending.get(part.tool_use_id);
				if (!call) continue;
				pending.delete(part.tool_use_id);
				const text = textOf(part.content);
				if (Array.isArray(part.content))
					for (const ref of part.content)
						if (
							isObject(ref) &&
							typeof ref.tool_name === "string" &&
							ref.tool_name.startsWith(PREFIX)
						)
							loaded.add(ref.tool_name.slice(PREFIX.length));
				call.result_chars = text.length;
				if (part.is_error === true) {
					call.ok = false;
					const code = errorCode(text);
					if (code) call.code = code;
					call.error = text.slice(0, 400);
				}
			}
		} else if (event.type === "result") {
			resulted = true;
			answer = typeof event.result === "string" ? event.result : "";
			usage = usageOf(event.usage);
			turns = num(event.num_turns);
			cost = num(event.total_cost_usd);
			duration = num(event.duration_ms);
			outcome = typeof event.subtype === "string" ? event.subtype : "none";
			denials = Array.isArray(event.permission_denials) ? event.permission_denials.length : 0;
		}
	}
	if (!resulted || answer.trim() === "") answer = lastText;
	return {
		answer,
		calls,
		usage,
		start_context_tokens: start,
		tools_offered: tools,
		mcp_status: mcp,
		turns,
		cost_usd: cost,
		duration_ms: duration,
		outcome,
		retries: retriesOf(calls),
		repeats: repeatsOf(calls),
		used_tool_schema: calls.some((call) => call.plovent && call.tool === "tool_schema"),
		read_skills: calls.some(readsSkill),
		permission_denials: denials,
		loaded: [...loaded],
		model,
	};
}

/** A call that reads plovent's skills: its tools, or a `skill://` resource. */
function readsSkill(call: ToolCall): boolean {
	if (call.plovent)
		return call.tool === "skill" || call.tool === "skill_file" || call.tool === "skills";
	if (call.tool !== "ReadMcpResourceTool") return false;
	return (
		isObject(call.input) &&
		typeof call.input.uri === "string" &&
		call.input.uri.startsWith("skill://")
	);
}

function retriesOf(calls: readonly ToolCall[]): number {
	const failed = new Set<string>();
	let retries = 0;
	for (const call of calls) {
		if (failed.has(call.name)) retries++;
		if (call.ok) failed.delete(call.name);
		else failed.add(call.name);
	}
	return retries;
}

function repeatsOf(calls: readonly ToolCall[]): number {
	const seen = new Set<string>();
	let repeats = 0;
	for (const call of calls) {
		const key = `${call.name} ${JSON.stringify(call.input)}`;
		if (seen.has(key)) repeats++;
		seen.add(key);
	}
	return repeats;
}

/**
 * The transcript as a person reads it: what the agent said, each call with
 * its input, and each result, cut short. For reading runs, which is the point.
 */
export function readable(lines: readonly string[], cut = 1500): string {
	const out: string[] = [];
	const clip = (text: string) =>
		text.length > cut ? `${text.slice(0, cut)}… (${text.length} chars)` : text;
	for (const line of lines) {
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isObject(event)) continue;
		if (event.type === "system" && event.subtype === "init") {
			const tools = Array.isArray(event.tools) ? event.tools.length : 0;
			out.push(`## init\n\nmodel ${String(event.model)}, ${tools} tools offered\n`);
		} else if (event.type === "assistant" && isObject(event.message)) {
			const content = Array.isArray(event.message.content) ? event.message.content : [];
			for (const part of content) {
				if (!isObject(part)) continue;
				if (part.type === "text" && typeof part.text === "string")
					out.push(`### assistant\n\n${part.text}\n`);
				if (part.type === "thinking" && typeof part.thinking === "string" && part.thinking !== "")
					out.push(`### thinking\n\n${clip(part.thinking)}\n`);
				if (part.type === "tool_use")
					out.push(
						`### call ${String(part.name)}\n\n\`\`\`json\n${clip(JSON.stringify(part.input, null, 1))}\n\`\`\`\n`,
					);
			}
		} else if (event.type === "user" && isObject(event.message)) {
			const content = Array.isArray(event.message.content) ? event.message.content : [];
			for (const part of content) {
				if (!isObject(part) || part.type !== "tool_result") continue;
				const label = part.is_error === true ? "error" : "result";
				out.push(`### ${label}\n\n\`\`\`\n${clip(textOf(part.content))}\n\`\`\`\n`);
			}
		} else if (event.type === "result") {
			out.push(
				`## result: ${String(event.subtype)}, ${String(event.num_turns)} turns, $${num(event.total_cost_usd).toFixed(4)}\n\n${typeof event.result === "string" ? event.result : ""}\n`,
			);
		}
	}
	return out.join("\n");
}
