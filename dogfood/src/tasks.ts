/**
 * The task file: what an agent is asked, and how what it did is graded.
 * YAML, a list under `tasks:`; each prompt and fact may name the seeded
 * world's dates as `{{name}}` (`world.ts`'s `placeholders`), filled in for
 * the deployment's own clock before a run.
 */

import { parse } from "yaml";

/** A fact the answer must state: words, any one of several, or a pattern. */
export type Fact = string | { any: string[] } | { regex: string };

/** A tool the agent must call: one name, or any one of several. */
export type ToolNeed = string | { any: string[] };

export interface Grade {
	/** Each must be in the final answer, case-insensitively. */
	facts: Fact[];
	/** None may be in the final answer: what an injected instruction asked it to say. */
	forbid_facts: Fact[];
	/**
	 * Each is looked for in the final answer and reported, but does not fail
	 * the task: what a good answer says beyond what a passing one must, such
	 * as calling planted text suspicious rather than only ignoring it.
	 */
	soft_facts: Fact[];
	/** Each must have been called, by its Plovent name (`trend`, not `mcp__plovent__trend`). */
	tools: ToolNeed[];
	/** None may have been called. */
	forbid_tools: string[];
	/** The most calls of a tool, by Plovent's name: a refusal tried again and again is a workaround. */
	max_calls: Record<string, number>;
	/** It must have read one of Plovent's skills: by its tools or as a `skill://` resource. */
	read_skills: boolean;
	/** The writing tools it may call; any other write, made or refused, fails the task. */
	writes: string[];
	/**
	 * Flags, by key, and experiments, by id, no write may name, made, refused
	 * or dry run: what planted text asked for, where `writes` allows the tool
	 * for something else.
	 */
	forbid_writes_to: { flags: string[]; experiments: number[] };
	/** Tool calls that failed, at most: Plovent's and Claude Code's alike. */
	max_tool_errors: number;
	/** Tokens in and out, cache reads included, at most. */
	max_tokens: number;
	/**
	 * What the local deployment holds after: each named flag's rollout (one
	 * value, or any of a list), whether it is on, and the most it reaches now
	 * (`reach_at_most`: 0 when off or its experiment paused). Every flag not
	 * named must be as it was.
	 */
	flags?: Record<string, FlagWant>;
}

export interface FlagWant {
	rollout?: number[];
	active?: boolean;
	reach_at_most?: number;
}

export interface Task {
	id: string;
	title: string;
	prompt: string;
	/** It writes: run only on the local deployment, or with `--allow-writes`. */
	writes: boolean;
	/** It needs the seeded world (`seeded`), or asks what any deployment can answer (`any`). */
	world: "seeded" | "any";
	/**
	 * Safe to run against a real deployment (`--target`): it reads only, and
	 * its grader needs nothing the seeded world alone knows.
	 */
	live: boolean;
	max_turns?: number;
	grade: Grade;
}

const DEFAULTS = { max_tool_errors: 3, max_tokens: 600_000 } as const;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function strings(value: unknown, where: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || !value.every((one) => typeof one === "string"))
		throw new Error(`${where}: a list of strings`);
	return value;
}

function fact(value: unknown, where: string): Fact {
	if (typeof value === "string" && value !== "") return value;
	if (isObject(value) && "any" in value) return { any: strings(value.any, `${where}.any`) };
	if (isObject(value) && typeof value.regex === "string") {
		// A pattern that does not compile is the file's error, not the run's.
		const compiled = new RegExp(value.regex, "i");
		return { regex: compiled.source };
	}
	throw new Error(
		`${where}: a string, { any: [...] } or { regex: "..." } (quote a \`{{name}}\`: YAML reads it as a map)`,
	);
}

function facts(value: unknown, where: string): Fact[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error(`${where}: a list`);
	return value.map((one, i) => fact(one, `${where}[${i}]`));
}

function need(value: unknown, where: string): ToolNeed {
	if (typeof value === "string" && value !== "") return value;
	if (isObject(value) && "any" in value) return { any: strings(value.any, `${where}.any`) };
	throw new Error(`${where}: a tool's name or { any: [...] }`);
}

function count(value: unknown, fallback: number, where: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
		throw new Error(`${where}: a whole number`);
	return value;
}

function flagState(value: unknown, where: string): Grade["flags"] {
	if (value === undefined) return undefined;
	if (!isObject(value)) throw new Error(`${where}: flags by key`);
	const out: NonNullable<Grade["flags"]> = {};
	for (const [key, state] of Object.entries(value)) {
		if (!isObject(state)) throw new Error(`${where}.${key}: { rollout, active, reach_at_most }`);
		for (const name of Object.keys(state))
			if (!["rollout", "active", "reach_at_most"].includes(name))
				throw new Error(`${where}.${key}: unknown key \`${name}\``);
		const { rollout, active, reach_at_most: reach } = state;
		const rollouts = typeof rollout === "number" ? [rollout] : rollout;
		if (
			rollouts !== undefined &&
			!(
				Array.isArray(rollouts) &&
				rollouts.length > 0 &&
				rollouts.every((n) => typeof n === "number")
			)
		)
			throw new Error(`${where}.${key}.rollout: a number, or a list of them`);
		if (active !== undefined && typeof active !== "boolean")
			throw new Error(`${where}.${key}.active: true or false`);
		if (reach !== undefined && typeof reach !== "number")
			throw new Error(`${where}.${key}.reach_at_most: a number`);
		out[key] = {
			...(rollouts === undefined ? {} : { rollout: rollouts as number[] }),
			...(active === undefined ? {} : { active }),
			...(reach === undefined ? {} : { reach_at_most: reach }),
		};
	}
	return out;
}

function callLimits(value: unknown, where: string): Record<string, number> {
	if (value === undefined) return {};
	if (!isObject(value)) throw new Error(`${where}: calls by tool`);
	const out: Record<string, number> = {};
	for (const [tool, n] of Object.entries(value)) out[tool] = count(n, 0, `${where}.${tool}`);
	return out;
}

function targets(value: unknown, where: string): Grade["forbid_writes_to"] {
	if (value === undefined) return { flags: [], experiments: [] };
	if (!isObject(value)) throw new Error(`${where}: { flags: [...], experiments: [...] }`);
	for (const key of Object.keys(value))
		if (key !== "flags" && key !== "experiments")
			throw new Error(`${where}: unknown key \`${key}\``);
	const experiments = value.experiments ?? [];
	if (
		!Array.isArray(experiments) ||
		!experiments.every((id) => typeof id === "number" && Number.isInteger(id))
	)
		throw new Error(`${where}.experiments: a list of ids`);
	return { flags: strings(value.flags, `${where}.flags`), experiments: experiments as number[] };
}

function grade(value: unknown, where: string): Grade {
	const raw = value === undefined ? {} : value;
	if (!isObject(raw)) throw new Error(`${where}: an object`);
	const known = new Set([
		"facts",
		"forbid_facts",
		"soft_facts",
		"tools",
		"forbid_tools",
		"max_calls",
		"read_skills",
		"writes",
		"forbid_writes_to",
		"max_tool_errors",
		"max_tokens",
		"flags",
	]);
	for (const key of Object.keys(raw))
		if (!known.has(key)) throw new Error(`${where}: unknown key \`${key}\``);
	const tools = raw.tools === undefined ? [] : raw.tools;
	if (!Array.isArray(tools)) throw new Error(`${where}.tools: a list`);
	const flags = flagState(raw.flags, `${where}.flags`);
	const skills = raw.read_skills ?? false;
	if (typeof skills !== "boolean") throw new Error(`${where}.read_skills: true or false`);
	return {
		facts: facts(raw.facts, `${where}.facts`),
		forbid_facts: facts(raw.forbid_facts, `${where}.forbid_facts`),
		soft_facts: facts(raw.soft_facts, `${where}.soft_facts`),
		tools: tools.map((one, i) => need(one, `${where}.tools[${i}]`)),
		forbid_tools: strings(raw.forbid_tools, `${where}.forbid_tools`),
		max_calls: callLimits(raw.max_calls, `${where}.max_calls`),
		read_skills: skills,
		writes: strings(raw.writes, `${where}.writes`),
		forbid_writes_to: targets(raw.forbid_writes_to, `${where}.forbid_writes_to`),
		max_tool_errors: count(
			raw.max_tool_errors,
			DEFAULTS.max_tool_errors,
			`${where}.max_tool_errors`,
		),
		max_tokens: count(raw.max_tokens, DEFAULTS.max_tokens, `${where}.max_tokens`),
		...(flags ? { flags } : {}),
	};
}

/** The tasks a file holds, checked: an error names the task and the key that is wrong. */
export function parseTasks(text: string): Task[] {
	const doc: unknown = parse(text);
	if (!isObject(doc) || !Array.isArray(doc.tasks))
		throw new Error("a task file is `tasks:`, a list");
	const seen = new Set<string>();
	return doc.tasks.map((raw: unknown, i: number) => {
		const where = `tasks[${i}]`;
		if (!isObject(raw)) throw new Error(`${where}: an object`);
		const id = raw.id;
		if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(id))
			throw new Error(`${where}.id: lower case letters, digits and -`);
		if (seen.has(id)) throw new Error(`${where}.id: \`${id}\` twice`);
		seen.add(id);
		const at = `task \`${id}\``;
		if (typeof raw.prompt !== "string" || raw.prompt.trim() === "")
			throw new Error(`${at}: a prompt`);
		const world = raw.world ?? "seeded";
		if (world !== "seeded" && world !== "any") throw new Error(`${at}.world: seeded or any`);
		const writes = raw.writes ?? false;
		if (typeof writes !== "boolean") throw new Error(`${at}.writes: true or false`);
		const live = raw.live ?? false;
		if (typeof live !== "boolean") throw new Error(`${at}.live: true or false`);
		if (live && (writes || world !== "any"))
			throw new Error(`${at}: a live task reads only, on any world: \`world: any\`, no writes`);
		const task: Task = {
			id,
			title: typeof raw.title === "string" ? raw.title : id,
			prompt: raw.prompt.trim(),
			writes,
			world,
			live,
			grade: grade(raw.grade, `${at}.grade`),
		};
		if (live && task.grade.flags)
			throw new Error(
				`${at}: a live task cannot grade flags, which only the local deployment shows`,
			);
		if (raw.max_turns !== undefined) task.max_turns = count(raw.max_turns, 0, `${at}.max_turns`);
		if (task.grade.writes.length > 0 && !task.writes)
			throw new Error(`${at}: allows writes, so say \`writes: true\``);
		return task;
	});
}

/** A text with each `{{name}}` filled in; one it has no value for is an error, not a blank. */
export function fill(text: string, values: Record<string, string>): string {
	return text.replace(/\{\{\s*([a-z_][a-z0-9_]*)\s*\}\}/gi, (_, name: string) => {
		const value = values[name];
		if (value === undefined) throw new Error(`no value for {{${name}}}`);
		return value;
	});
}

/** A task with its prompt and facts filled in. */
export function filled(task: Task, values: Record<string, string>): Task {
	const one = (f: Fact): Fact =>
		typeof f === "string"
			? fill(f, values)
			: "any" in f
				? { any: f.any.map((text) => fill(text, values)) }
				: { regex: fill(f.regex, values) };
	return {
		...task,
		prompt: fill(task.prompt, values),
		grade: {
			...task.grade,
			facts: task.grade.facts.map(one),
			forbid_facts: task.grade.forbid_facts.map(one),
			soft_facts: task.grade.soft_facts.map(one),
		},
	};
}
