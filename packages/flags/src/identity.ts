/**
 * The server's part of a written flag: rule ids and assignment seeds
 * (FLAGS.md §5). PostHog's writer owns them (`resolve_identity` in
 * `products/feature_flags/backend/facade/config_writes.py`), and so does this
 * one, extended to experiments and holdouts:
 * - **A rule id** names a rule wherever it moves. A rule without one is new
 *   and gets one; a rule may send back one its flag has, and nothing else.
 * - **A rule's seed** decides who its rollout and variants take. A rule keeps
 *   its seed while it keeps its id and its type; a new rule, or one whose
 *   type changes, gets a new seed, which starts its assignment afresh.
 * - **A holdout's seed** is shared by every rule in the project with the
 *   holdout's id, so each holds out the same people.
 *
 * A client may send a seed back, never choose one: changing a seed resets an
 * assignment, which is its own operation, and not built.
 */

import type { ConfigProblem } from "./config.ts";
import type { Config } from "./types.ts";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const SEEDED = new Set(["percentage_rollout", "experiment"]);

/** The seeds of the holdouts in a project's flags, by holdout id. */
export function holdoutSeedsOf(configs: Iterable<Config>): Map<number, string> {
	const seeds = new Map<number, string>();
	for (const config of configs) {
		for (const rule of config.rules) {
			if (rule.rule_type === "experiment" && rule.holdout && !seeds.has(rule.holdout.id)) {
				seeds.set(rule.holdout.id, rule.holdout.seed);
			}
		}
	}
	return seeds;
}

export type Resolved =
	| { filters: unknown; problems: [] }
	| { filters: null; problems: ConfigProblem[] };

/**
 * `submitted` with its ids and seeds resolved against the flag's stored
 * `filters` (null for a new flag) and the project's holdouts. Fills in
 * `assignment_algorithm`, which has one value. Shapes it does not know are
 * left for `checkConfig` to report.
 */
export function resolveIdentity(
	submitted: unknown,
	stored: Config | null,
	holdoutSeeds: ReadonlyMap<number, string>,
	allocate: () => string = () => crypto.randomUUID(),
	/**
	 * A revert's: the flag's config as the record kept it before the change put
	 * back, never a client's. A rule it had may come back with the id and the
	 * seed it had then, though the flag has it no longer, or as another type.
	 */
	restores: Config | null = null,
): Resolved {
	if (!isObject(submitted) || !Array.isArray(submitted.rules))
		return { filters: submitted, problems: [] };
	const storedRules = new Map((stored?.rules ?? []).map((rule) => [rule.id, rule]));
	const restoredRules = new Map((restores?.rules ?? []).map((rule) => [rule.id, rule]));
	const holdouts = new Map(holdoutSeeds);
	const claimed = new Set<string>();
	const problems: ConfigProblem[] = [];
	const problem = (attr: string, detail: string, code: ConfigProblem["code"] = "invalid") =>
		problems.push({ code, attr, detail });

	const rules = submitted.rules.map((rule: unknown, index) => {
		if (!isObject(rule)) return rule;
		const path = `filters.rules[${index}]`;
		const resolved: Json = { ...rule };
		let current: Json | undefined;
		if (!Object.hasOwn(rule, "id")) resolved.id = allocate();
		else if (
			typeof rule.id !== "string" ||
			!(storedRules.has(rule.id) || restoredRules.has(rule.id))
		) {
			problem(
				`${path}.id`,
				"Rule ids are assigned by the server. Send one this flag has, or leave it out.",
			);
		} else if (claimed.has(rule.id)) problem(`${path}.id`, "Used by another rule.", "not_unique");
		else {
			claimed.add(rule.id);
			// As the flag has it now, where it has it as this type; else as the record kept it.
			const has = storedRules.get(rule.id);
			const had = restoredRules.get(rule.id);
			current = (has?.rule_type === rule.rule_type ? has : (had ?? has)) as unknown as Json;
		}
		if (!SEEDED.has(rule.rule_type as string)) return resolved;
		resolved.assignment_algorithm ??= "sha1_60_v1";

		const kept = current?.rule_type === rule.rule_type ? current : undefined;
		const seed = seedOf(rule.seed, kept?.seed, `${path}.seed`, allocate, problem);
		if (seed !== undefined) resolved.seed = seed;

		if (rule.rule_type === "experiment" && isObject(rule.holdout)) {
			const holdout = rule.holdout;
			const id = holdout.id;
			const storedHoldout = isObject(kept?.holdout) ? kept.holdout : undefined;
			const own = storedHoldout?.id === id ? storedHoldout?.seed : undefined;
			const shared = typeof id === "number" ? holdouts.get(id) : undefined;
			// A holdout a revert brings back, which no rule of the project names now: its seed as kept.
			const had = typeof rule.id === "string" ? restoredRules.get(rule.id) : undefined;
			const hadHoldout = had?.rule_type === "experiment" ? had.holdout : undefined;
			const restored = hadHoldout && hadHoldout.id === id ? hadHoldout.seed : undefined;
			const holdoutSeed = seedOf(
				holdout.seed,
				own ?? shared ?? restored,
				`${path}.holdout.seed`,
				allocate,
				problem,
			);
			if (holdoutSeed !== undefined) {
				resolved.holdout = { ...holdout, seed: holdoutSeed };
				if (typeof id === "number" && !holdouts.has(id)) holdouts.set(id, holdoutSeed);
			}
		}
		return resolved;
	});
	if (problems.length > 0) return { filters: null, problems };
	return { filters: { ...submitted, rules }, problems: [] };
}

/** A seed as sent, against the one it must be: kept when sent back, allocated when there is none. */
function seedOf(
	sent: unknown,
	existing: unknown,
	attr: string,
	allocate: () => string,
	problem: (attr: string, detail: string) => void,
): string | undefined {
	if (typeof existing === "string") {
		if (sent === undefined || sent === existing) return existing;
		problem(attr, "Cannot be changed: that would reset who is assigned what, which is not built.");
		return undefined;
	}
	if (sent !== undefined) {
		problem(attr, "Assignment seeds are assigned by the server. Leave this field out.");
		return undefined;
	}
	return allocate();
}
