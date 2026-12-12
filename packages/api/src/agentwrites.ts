/**
 * Agent writes for flags and experiments, and the activity record's routes
 * (API.md §5.45): narrow writes
 * that change one thing of a flag or an experiment, each taking the version
 * its writer read; the record of every change, whoever made it; putting a
 * change back; and the agent policy (`agentpolicy.ts`) every write by an
 * agent is held to, whichever route it comes by.
 *
 * Agents are principals like people: an assistant signed in through OAuth,
 * or a token issued as an agent's. What differs is only the policy's limits.
 */

import {
	type ActivityEntry,
	type ActivityNote,
	type ActivityQuery,
	type ActivityScope,
	carriesLinks,
	changesOf,
	type CohortFields,
	cookielessOf,
	DEFINITION_SCOPES,
	type ExperimentFields,
	type ExperimentRead,
	experimentStatus,
	flagExposure,
	type FlagStore,
	isRouterRule,
	type Lifecycle,
	LINK_KINDS,
	reachOf as flagReach,
	ruleOf,
	SERVER_LINKS,
	sharesOf,
	type StoredCohort,
	type StoredExperiment,
	type StoredFlag,
} from "@plovent/flags";
import * as v from "valibot";
import {
	admit,
	type AgentWritesSettings,
	agentWritesOf,
	approvable,
	capitalized,
	generatedLaunch,
	increaseBlockers,
	judgeCreate,
	mayTouch,
	nextRung,
	ordered,
	quoted,
	type Refused,
} from "./agentpolicy.ts";
import { noteBody } from "./apicalls.ts";
import { type Caller, isLimited } from "./auth.ts";
import { changeLink } from "./changelink.ts";
import { ApiError, conflict, invalid, json, notConfigured, notFound } from "./errors.ts";
import { flagJson } from "./flagjson.ts";
import { guardrailGate, unwatchedGate } from "./guardrails.ts";
import { problemOf } from "./issues.ts";
import { checkSlotServing } from "./slotlaunch.ts";
import {
	ExperimentRolloutRequest,
	FlagRolloutRequest,
	FlagToggleRequest,
	RevertRequest,
} from "./schema.ts";

/** How a write came: through MCP, by which tool, from which client. */
export interface Via {
	via: "mcp";
	tool?: string;
	client?: string;
}

/** What an agent write's handler is given. */
export interface WritesAsked {
	store: FlagStore;
	request: Request;
	url: URL;
	/** The path's `{key}` or `{id}`. */
	id: string;
	caller: Caller;
	via?: Via;
	now: () => number;
	/** `AGENT_WRITES=off`: no agent writes anywhere in the deployment. */
	killed: boolean;
	/** The copies of the flags evaluation reads, dropped after a change. */
	forget(): Promise<void>;
	/** Marks the project's charts; the annotation's id, or null where the library is not bound. */
	annotate?(content: string, at: number): Promise<string | null>;
	/** Whether the deployment checks guardrails: the `EXPERIMENT_POINTS` Workflow bound (§5.45). */
	guardrailsRun?: boolean;
	/**
	 * The change request this write makes, approved (`approvals.ts`): its
	 * entry links the request, and the caller is the person who approved it.
	 */
	approval?: { request: number };
	/** Whom a flag reaches now, and would once a write is made: a dry run's estimate (`blastradius.ts`). */
	reach?(before: FlagShape, after: FlagShape): Promise<unknown>;
	/**
	 * Written definitions' changes, kept in the library object, put back
	 * (§4.6): where the library is bound.
	 */
	definitions?: DefinitionReverts;
}

/** What putting a written definition's change back reads and writes, in the library object. */
export interface DefinitionReverts {
	/** Whether the definition was written since the entry. */
	changedSince(entry: ActivityEntry): Promise<boolean>;
	/** The definition written back as the entry says it was before, recorded with this note. */
	restore(
		entry: ActivityEntry,
		note: ActivityNote,
	): Promise<{ after: Record<string, unknown> | null; entry: number | null }>;
}

/** What a flag's reach is read from. */
type FlagShape = Pick<StoredFlag, "active" | "filters">;

/** A dry run's reach, where the deployment counts it. */
async function reachOf(w: WritesAsked, before: FlagShape, after: FlagShape) {
	return w.reach ? { reach: await w.reach(before, after) } : {};
}

/** How soon a flag's change reaches what it serves: the definitions' cache, then SDKs' own. */
const LANDS =
	"Flag evaluation sees it within 30 seconds; SDKs that keep flag values see it when they next ask.";

/** How soon a written definition's change reaches the lists: the locations' copies (§4.6). */
const DEFINITION_LANDS =
	"Lists show it at once in this location, and in others within a minute; no event changes.";

/** Whether the agent policy applies: a limited credential, whoever is behind it (§3.2). */
export { isLimited };

/** Why, in the writer's words, percent-encoded UTF-8: what PostHog's `x-posthog-intent` is to it. */
export const INTENT_HEADER = "x-plovent-intent";
/** What a write links, as JSON, percent-encoded: `{"issue", "release", "recording", "change"}`. */
export const LINKS_HEADER = "x-plovent-links";

/** A header's value, percent-decoded where it is; as sent where it does not decode. */
function decoded(value: string | null): string | null {
	if (value === null) return null;
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

/** What a write says of itself, from its headers and, where it sends them, its body. */
export function noteOf(w: WritesAsked, extra: Partial<ActivityNote> = {}): ActivityNote {
	const intent = decoded(w.request.headers.get(INTENT_HEADER))?.trim();
	const ray = w.request.headers.get("cf-ray");
	return {
		principal: { id: w.caller.id, label: w.caller.label },
		template: w.caller.template ?? "custom",
		limited: isLimited(w.caller),
		via: w.via ? "mcp" : "api",
		...(w.via?.tool ? { tool: w.via.tool } : {}),
		...(w.via?.client ? { client: w.via.client } : {}),
		...(intent ? { reason: intent } : {}),
		links: linksOf(decoded(w.request.headers.get(LINKS_HEADER))),
		...(ray ? { request: ray } : {}),
		...extra,
		...(w.approval
			? {
					links: {
						...linksOf(decoded(w.request.headers.get(LINKS_HEADER))),
						request: String(w.approval.request),
					},
				}
			: {}),
	};
}

/**
 * The links header read; what is not an object of strings, none. Its
 * `change` is a pull request's or commit's URL, a commit as a reference, or a
 * commit not pushed yet as `{ commit, branch, repo }` (`changeLink`): a URL
 * that is not one is refused, as the body's would be.
 */
function linksOf(header: string | null): NonNullable<ActivityNote["links"]> {
	if (!header) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(header) as unknown;
	} catch {
		return {};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	const links: Record<string, string> = {};
	for (const kind of LINK_KINDS) {
		const value = (parsed as Record<string, unknown>)[kind];
		// The server's own links are never taken from what a caller sends.
		if (SERVER_LINKS.has(kind)) continue;
		if (kind === "change" && value !== undefined && value !== null) {
			const change = changeLink(value);
			if (typeof change !== "string")
				throw invalid("invalid_value", change.problem, "links.change");
			links.change = change;
		} else if (typeof value === "string") links[kind] = value;
	}
	return links;
}

/** A note with what the body says of the write over what its headers say. */
function withBody(
	note: ActivityNote,
	body: { reason?: string | undefined; links?: Record<string, string | undefined> | undefined },
): ActivityNote {
	const links = { ...note.links };
	for (const [kind, value] of Object.entries(body.links ?? {})) {
		if (typeof value === "string") (links as Record<string, string>)[kind] = value;
	}
	return { ...note, ...(body.reason ? { reason: body.reason } : {}), links };
}

/**
 * The agent policy's refusal, as the API answers it: what `approvals.ts`
 * turns into a change request a person approves instead, where the project
 * has approvals on and the refusal is one a person may lift.
 */
export class PolicyRefusal extends ApiError {
	/** The refusal it answers with: the first of its blockers. */
	readonly refused: Refused;
	/** Every way the policy holds the write, in the order they are said (`ordered`). */
	readonly blockers: readonly Refused[];
	/** When it was refused: what its retry header counts from. */
	private readonly at: number;
	/** Whether the write, not a dry run, would ask a person instead (`approvals.ts`). */
	private readonly asks: boolean;

	constructor(refused: Refused | readonly Refused[], now: number, asksPerson = false) {
		const blockers = ordered("code" in refused ? [refused] : refused);
		const first = blockers[0];
		if (!first) throw new Error("a policy refusal names at least one blocker");
		const retry: Record<string, string> =
			first.retryAt === undefined
				? {}
				: { "retry-after": String(secondsUntil(first.retryAt, now)) };
		super(
			first.status,
			{
				type: first.status === 429 ? "throttled_error" : "permission_denied",
				code: first.code,
				detail: first.detail,
				...(first.extra ? { extra: first.extra } : {}),
				...(first.retryAt === undefined
					? {}
					: { retry_after: secondsUntil(first.retryAt, now), retry_at: isoAt(first.retryAt) }),
				blockers: blockers.map((one) => blockerJson(one, now)),
				asks_person: asksPerson,
			},
			retry,
		);
		this.refused = first;
		this.blockers = blockers;
		this.at = now;
		this.asks = asksPerson;
	}

	/**
	 * The refusal naming the credential's template: what the policy held is
	 * the credential's, never a guess at who is behind it (§3.2).
	 */
	named(caller: Caller): PolicyRefusal {
		const template = caller.template ?? "custom";
		const [first, ...rest] = this.blockers;
		if (!first) return this;
		return new PolicyRefusal(
			[
				{
					...first,
					detail: `${first.detail} (This credential is on the \`${template}\` template, which the project's limits hold: one with full access can make this change.)`,
					extra: { ...first.extra, template, limited: true },
				},
				...rest,
			],
			this.at,
			this.asks,
		);
	}

	/** The same refusal, saying whether the write itself, rather than a dry run of it, asks a person instead. */
	asking(asksPerson: boolean): PolicyRefusal {
		return new PolicyRefusal(this.blockers, this.at, asksPerson);
	}
}

const isoAt = (at: number) => new Date(at).toISOString();
/** Whole seconds until an instant, at least one: a `Retry-After`. */
const secondsUntil = (at: number, now: number) => Math.max(1, Math.ceil((at - now) / 1000));

/** One blocker as an answer says it: why, whether a person's approval lifts it, and when time does. */
function blockerJson(one: Refused, now: number) {
	return {
		code: one.code,
		status: one.status,
		detail: one.detail,
		approvable: approvable(one),
		...(one.retryAt === undefined
			? {}
			: { retry_after: secondsUntil(one.retryAt, now), retry_at: isoAt(one.retryAt) }),
		...(one.extra ? { extra: one.extra } : {}),
	};
}

/** The policy's refusal as the API answers it: 403, or 429 with when to try again. */
export function refusal(refused: Refused, now: number): ApiError {
	return new PolicyRefusal(refused, now);
}

export const enforce = (refused: Refused | null, now: number) => {
	if (refused) throw refusal(refused, now);
};

/**
 * What a write meets of the policy, gathered rather than thrown at the first:
 * a dry run, and a write refused, say every blocker at once, the one that no
 * wait lifts first (§5.45).
 */
export class Held {
	private readonly found: Refused[] = [];

	add(...refused: ReadonlyArray<Refused | null | undefined | readonly Refused[]>): this {
		for (const one of refused) {
			if (!one) continue;
			if ("code" in one) this.found.push(one);
			else this.found.push(...one);
		}
		return this;
	}

	/** Refused with them all, where there are any. */
	enforce(now: number): void {
		if (this.found.length > 0) throw new PolicyRefusal(this.found, now);
	}
}

/**
 * Variants an experiment's guardrails cut, restored and split as before
 * (API.md §5.45): a person's to decide, as putting back any rollback of the
 * guardrails' is, the breaches they were cut for overridden from then on. A
 * limited credential's restore is the guardrails' hold
 * (`agent_guardrail_breached`), asked of a person where the project has
 * approvals on; an approval makes it again as that person.
 */
export async function restoreCutVariants(
	w: WritesAsked,
	read: ExperimentRead,
	variants: readonly string[],
): Promise<void> {
	const named = `the experiment ${quoted(read.experiment.name)}`;
	if (isLimited(w.caller)) {
		await admitted(w);
		const access = await w.store.activity({
			op: "access",
			scope: "Experiment",
			item_id: String(read.experiment.id),
		});
		new Held()
			.add(mayTouch(access, "any", capitalized(named)))
			.add({
				code: "agent_guardrail_breached",
				status: 403,
				detail: `Guardrails cut ${variants.join(", ")} of ${named}: whether ${variants.length === 1 ? "it goes" : "they go"} out again is a person's to decide. A change request asks one where this project has approvals on.`,
				extra: { variants: [...variants] },
			})
			.enforce(w.now());
	}
	const written = await w.store.experiments({
		op: "lifecycle",
		id: read.experiment.id,
		change: { action: "restore_variants", variant_keys: [...variants], by: w.caller.label },
		now: w.now(),
		note: noteOf(w),
		if_version: read.experiment.version,
	});
	if (!written) throw notFound(`there is no experiment with the id ${read.experiment.id}`);
	if ("refused" in written) throw storeRefused(written.refused);
	await w.store.guardrails?.({
		op: "restored",
		scope: "Experiment",
		item_id: String(read.experiment.id),
		variants: [...variants],
		now: w.now(),
	});
	await w.forget();
}

/** The project's limits, and whether agents are let in at all. */
export async function admitted(w: WritesAsked): Promise<AgentWritesSettings> {
	const settings = agentWritesOf((await w.store.projectSettings()).agent_writes);
	enforce(admit(settings, w.killed), w.now());
	return settings;
}

async function readBody<T extends v.GenericSchema>(
	request: Request,
	schema: T,
	what: string,
): Promise<v.InferOutput<T>> {
	const text = await request.text();
	if (text.length > 64 * 1024) {
		throw new ApiError(413, {
			type: "invalid_request",
			code: "too_large",
			detail: "the body is over 65536 bytes",
		});
	}
	let body: unknown = {};
	if (text.trim() !== "") {
		try {
			body = JSON.parse(text);
		} catch {
			throw invalid("invalid_json", "the body is not JSON");
		}
	}
	// Its fields' names, for the record of a REST request (§5.48).
	noteBody(request, body);
	const parsed = v.safeParse(schema, body);
	if (!parsed.success) throw problemOf(parsed.issues, what);
	return parsed.output;
}

/** A version the writer read that is not the one kept: a conflict, with the one kept. */
function stale(thing: string, current: number, expected: number): ApiError {
	const error = conflict(
		`${thing} is at version ${current}, not ${expected}: it changed since it was read. Read it again, and decide again.`,
	);
	error.body.extra = { current_version: current };
	return error;
}

/**
 * An experiment's version the writer read that is not the one kept: said
 * apart from its flag's, which every rollout moves where the experiment's
 * stays, so a writer who read the flag's knows which to send.
 */
function staleExperiment(name: string, current: number, expected: number): ApiError {
	const error = conflict(
		`The experiment ${quoted(name)} is at version ${current}, not ${expected}: it changed since it was read, or ${expected} is its flag's version. \`expected_version\` names the experiment's own version, which a rollout leaves as it is; \`expected_flag_version\` names its flag's, which each rollout moves. Read it again, and decide again.`,
	);
	error.body.attr = "expected_version";
	error.body.extra = { current_version: current };
	return error;
}

/**
 * The experiment a flag's write was judged with, as the store holds the
 * write to it (`FlagWriteOptions.ifExperiment`, §5.45): a rollout of an
 * experiment's rule is judged by the experiment, whether it runs and what
 * it did last, and writes its flag alone, so what changed the experiment
 * and left its flag between the two (its end, a reset, a variant cut, an
 * edit) would otherwise go unseen. A limited credential's write is held to
 * the experiment it read; full access, held to no limits, only where it
 * named the experiment's version.
 */
const heldExperiment = (
	held: boolean,
	experiment: Pick<StoredExperiment, "id" | "version"> | undefined,
): { ifExperiment?: { id: number; version: number } } =>
	held && experiment ? { ifExperiment: { id: experiment.id, version: experiment.version } } : {};

/**
 * A flag's write refused as its experiment moved (`heldExperiment`), as the
 * experiment's own route answers it: its versions named as that route names
 * them, the experiment's `current_version` and its flag's
 * `current_flag_version`. Null for any other refusal.
 */
function experimentMoved(refused: { status: number; detail?: string; extra?: unknown }) {
	const extra = refused.extra as
		| { current_version?: number; current_experiment_version?: number | null }
		| undefined;
	if (refused.status !== 409 || extra?.current_experiment_version === undefined) return null;
	const error = conflict(refused.detail ?? "the experiment changed since it was read");
	error.body.attr = "expected_version";
	error.body.extra = {
		current_version: extra.current_experiment_version,
		current_flag_version: extra.current_version,
	};
	return error;
}

/** A store's refusal as the API answers it. */
function storeRefused(refused: {
	status: number;
	detail?: string;
	extra?: unknown;
	problems?: unknown;
}) {
	if (refused.status === 409) {
		const error = conflict(refused.detail ?? "the write conflicts with what is there");
		if (refused.extra) error.body.extra = refused.extra as Record<string, unknown>;
		return error;
	}
	const problems = (refused.problems ?? []) as { code: string; detail: string; attr?: string }[];
	const first = problems[0];
	return invalid(
		first?.code ?? "invalid_value",
		first?.detail ?? "the write was refused",
		first?.attr,
	);
}

// ---------------------------------------------------------------------------
// Flags: one rule's rollout, on, off.

/** A flag as the record keeps it, without its access: what a dry run compares. */
const snapshot = (flag: StoredFlag) => structuredClone(flag) as unknown as Record<string, unknown>;

/** The largest share any of a flag's rules reaches: how widely it is seen. */
const widest = (flag: Pick<StoredFlag, "active" | "filters"> & { deleted?: boolean }) =>
	Math.max(0, ...sharesOf(flag).values());

/** The rule a rollout names: the one sent, else the flag's one rule with a rollout. */
function rolloutRule(flag: StoredFlag, ruleId: string | undefined) {
	const rolling = flag.filters.rules.filter(
		(rule) => rule.rule_type === "percentage_rollout" || rule.rule_type === "experiment",
	);
	if (ruleId !== undefined) {
		const found = flag.filters.rules.find((rule) => rule.id === ruleId);
		if (!found) throw invalid("invalid_value", `the flag has no rule ${ruleId}`, "rule_id");
		if (found.rule_type === "targeted_release") {
			throw invalid(
				"invalid_value",
				"a `targeted_release` rule reaches everyone it targets: it has no rollout to set",
				"rule_id",
			);
		}
		return found as Extract<typeof found, { rollout_percentage: number }>;
	}
	if (rolling.length === 1)
		return rolling[0] as Extract<(typeof rolling)[number], { rollout_percentage: number }>;
	if (rolling.length === 0) {
		throw invalid(
			"invalid_value",
			`the flag ${flag.key} has no rule with a rollout: only \`percentage_rollout\` and \`experiment\` rules have one`,
			"rule_id",
		);
	}
	throw invalid(
		"missing_field",
		`the flag ${flag.key} has ${rolling.length} rules with a rollout: name one as \`rule_id\` (${rolling.map((rule) => rule.id).join(", ")})`,
		"rule_id",
	);
}

async function liveFlag(w: WritesAsked): Promise<StoredFlag> {
	const flag = await w.store.get(w.id);
	if (!flag) throw notFound(`there is no flag with the key ${w.id}`);
	return flag;
}

/** The latest entry the record holds of a thing: what a write just made. */
async function latestEntry(store: FlagStore, scope: ActivityScope, itemId: string) {
	const { entries } = await store.activity({
		op: "list",
		query: { scope, item_id: itemId, limit: 1 },
	});
	return entries[0] ?? null;
}

/** A note on the project's charts for an agent's widening, linked both ways with its entry. */
async function annotated(
	w: WritesAsked,
	entry: ActivityEntry | null,
	words: string,
): Promise<string | null> {
	if (!entry || !entry.limited || entry.exposure !== "increase" || !w.annotate) return null;
	const reason = entry.reason ? ` Why, as the agent said: ${entry.reason.slice(0, 200)}` : "";
	const id = await w.annotate(
		`${entry.principal.label} ${words} (activity ${entry.id}).${reason}`.slice(0, 400),
		entry.at,
	);
	if (id) await w.store.activity({ op: "link", id: entry.id, links: { annotation: id } });
	return id;
}

/**
 * Re-enabling restores at most what the flag reached when it was last turned
 * off: the record's last entry that turned it off, its share before. None
 * found, it is a first turn on, from nothing.
 */
async function lastLiveShare(store: FlagStore, flag: StoredFlag): Promise<number> {
	const served = await lastLive(store, flag);
	return served ? widest(served) : 0;
}

/** The flag as it last served: before the record's last entry that turned it off; null where none did. */
async function lastLive(
	store: FlagStore,
	flag: StoredFlag,
): Promise<Pick<StoredFlag, "active" | "filters"> | null> {
	const { entries } = await store.activity({
		op: "list",
		query: { scope: "FeatureFlag", item_id: String(flag.id), limit: 100 },
	});
	for (const entry of entries) {
		if (entry.exposure !== "decrease") continue;
		const whole = await store.activity({ op: "get", id: entry.id });
		const before = whole?.before as Pick<StoredFlag, "active" | "filters"> | null | undefined;
		if (before?.active) return before;
	}
	return null;
}

/**
 * Resuming restores at most what the experiment's rule served when it last
 * did: the record's last entry of it that let fewer see it, its rule as it
 * was before, its share and its split. None found, it is a first widening,
 * from nothing.
 */
async function lastServed(store: FlagStore, experimentId: number, ruleId: string) {
	const { entries } = await store.activity({
		op: "list",
		query: { experiment_id: experimentId, limit: 100 },
	});
	for (const entry of entries) {
		if (entry.exposure !== "decrease") continue;
		const whole = await store.activity({ op: "get", id: entry.id });
		// Its flag as it was: beside the experiment in the experiment's own entry, the object in its flag's.
		const before = entry.scope === "Experiment" ? whole?.flag_before : whole?.before;
		const share = sharesOf(before ?? null).get(ruleId) ?? 0;
		if (share === 0) continue;
		const rules = (before as Partial<FlagShape> | null | undefined)?.filters?.rules ?? [];
		const rule = rules.find((one) => one.id === ruleId);
		return { share, variants: rule?.rule_type === "experiment" ? rule.variants : [] };
	}
	return null;
}

interface FlagChange {
	flag: StoredFlag;
	planned: StoredFlag;
	fields: { filters?: StoredFlag["filters"]; active?: boolean };
	activity: "rolled_out" | "enabled" | "disabled";
	words: string;
	body: v.InferOutput<typeof FlagToggleRequest>;
	/** The experiment whose rule a rollout moves, where it is one's: its change is the experiment's. */
	experiment?: ExperimentRead;
}

/** A flag's narrow write: checked, judged where an agent makes it, then made, or only shown. */
/**
 * Where the project leaves stopping a running experiment to a person
 * (`stop_experiments` off): an agent's pause, end or ship of one, or a
 * narrowing of whom it reaches, refused; a change request where approvals
 * are on.
 */
function noStop(settings: AgentWritesSettings, doing: string): Refused | null {
	if (settings.stop_experiments) return null;
	return {
		code: "agent_no_stop",
		status: 403,
		detail: `This project leaves stopping a running experiment to a person (\`agent_writes.stop_experiments\` is off): ${doing} is theirs to decide. Tell them what you found, and why it should stop.`,
	};
}

/**
 * A flag's change as it stops a running experiment: its rule paused,
 * lowered or gone, or the flag turned off, for each experiment of the
 * flag's still running.
 */
async function stopsOf(
	w: WritesAsked,
	settings: AgentWritesSettings,
	flag: StoredFlag,
	planned: StoredFlag,
): Promise<Refused[]> {
	if (settings.stop_experiments || !flag.active) return [];
	const refused: Refused[] = [];
	for (const rule of flag.filters.rules) {
		if (rule.rule_type !== "experiment" || rule.paused) continue;
		const after = planned.filters.rules.find((one) => one.id === rule.id);
		const fewer =
			!planned.active ||
			after?.rule_type !== "experiment" ||
			after.paused ||
			(after.rollout_percentage ?? 100) < (rule.rollout_percentage ?? 100);
		if (!fewer) continue;
		const found = await w.store.experiments({ op: "get", id: rule.experiment_id });
		if (!found || experimentStatus(found.experiment, rule) !== "running") continue;
		const one = noStop(
			settings,
			`narrowing whom the experiment ${quoted(found.experiment.name)} reaches, through its flag ${flag.key},`,
		);
		if (one) refused.push(one);
	}
	return refused;
}

async function changeFlag(w: WritesAsked, change: FlagChange): Promise<Response> {
	const { flag, planned, body } = change;
	if (body.expected_version !== undefined && flag.version !== body.expected_version) {
		throw stale(`The flag ${flag.key}`, flag.version, body.expected_version);
	}
	// A slot experiment's variants go live by its launch alone, and are served more only as it judges (§5.52).
	await checkSlotServing(w.store, flag, planned, { limited: isLimited(w.caller), now: w.now() });
	const exposure = flagExposure(flag, planned);
	const changes = changesOf(snapshot(flag), snapshot(planned));
	if (isLimited(w.caller)) {
		const settings = await admitted(w);
		const access = await w.store.activity({
			op: "access",
			scope: "FeatureFlag",
			item_id: String(flag.id),
		});
		const held = new Held().add(mayTouch(access, "rollout", `The flag ${flag.key}`));
		await judgeFlagIncrease(w, settings, change, held);
		held.add(await stopsOf(w, settings, flag, planned));
		held.enforce(w.now());
	}
	if (body.dry_run) {
		return json({
			changed: changes.length > 0,
			dry_run: true,
			flag: flagJson(planned),
			exposure,
			changes,
			activity_id: null,
			blockers: [],
			...(await reachOf(w, flag, planned)),
		});
	}
	if (changes.length === 0) {
		return json({
			changed: false,
			flag: flagJson(flag),
			exposure: "none",
			changes,
			activity_id: null,
		});
	}
	const written = await w.store.update(flag.key, change.fields, w.now(), {
		note: withBody(
			noteOf(w, {
				activity: change.activity,
				// An experiment's rule moved by its flag's route is the experiment's change all the same.
				...(change.experiment ? { experimentId: change.experiment.experiment.id } : {}),
			}),
			body,
		),
		ifVersion: flag.version,
		// An experiment's rule widened by its flag's route is judged by the experiment all the same.
		...heldExperiment(isLimited(w.caller), change.experiment?.experiment),
	});
	if (!written) throw notFound(`there is no flag with the key ${flag.key}`);
	if ("refused" in written) throw storeRefused(written.refused);
	await w.forget();
	const entry = await latestEntry(w.store, "FeatureFlag", String(flag.id));
	const annotation = await annotated(w, entry, change.words);
	return json({
		changed: true,
		flag: flagJson(written.flag),
		exposure,
		changes,
		activity_id: entry?.id ?? null,
		...(annotation ? { annotation_id: annotation } : {}),
	});
}

/** An agent's widening of a flag, judged into `held`; narrowing it is never held up. */
async function judgeFlagIncrease(
	w: WritesAsked,
	settings: AgentWritesSettings,
	change: FlagChange,
	held: Held,
) {
	const { flag, planned } = change;
	const stats = await w.store.activity({
		op: "stats",
		scope: "FeatureFlag",
		item_id: String(flag.id),
		now: w.now(),
	});
	const thing = `the flag ${flag.key}`;
	if (change.activity === "rolled_out") {
		const id = ruleIdOf(flag, planned);
		if (id === undefined) return;
		const before = rolloutRule(flag, id);
		const after = rolloutRule(planned, id);
		if (after.rollout_percentage <= before.rollout_percentage) return;
		// An experiment's rule is the experiment's whichever route widens it: its guardrails'
		// hold, and its own increases, its launch among them, for the dwell.
		const read = change.experiment;
		const running =
			read !== undefined &&
			experimentStatus(read.experiment, ruleOf(read.experiment, flag)) === "running";
		if (flag.active && read && running) {
			const named = `the experiment ${quoted(read.experiment.name)}`;
			held.add(await guardrailGate(w, "Experiment", String(read.experiment.id), named));
		}
		// Its guardrails: no rung after a rollback, nor while the last one is unchecked; and
		// none at all where they could never watch it.
		if (flag.active) {
			const unwatched = read ? null : await unwatchedGate(w, planned, String(flag.id));
			held.add(unwatched ?? (await guardrailGate(w, "FeatureFlag", String(flag.id), thing)));
		}
		// Off, its rollout climbs the ladder all the same, so turning it on can only restore.
		held.add(
			increaseBlockers(settings, read ? await statsOfExperiment(w, read) : stats, w.now(), {
				from: before.rollout_percentage,
				to: after.rollout_percentage,
				ladder: true,
				live: flag.active,
				thing,
			}),
		);
		return;
	}
	if (change.activity === "enabled" && !flag.active) {
		const to = widest(planned);
		const restoring = await lastLiveShare(w.store, flag);
		held.add(
			(await unwatchedGate(w, planned, String(flag.id))) ??
				(await guardrailGate(w, "FeatureFlag", String(flag.id), thing)),
		);
		// Back on to what it reached before it was turned off; else a first turn on, from nothing.
		held.add(
			increaseBlockers(settings, stats, w.now(), {
				from: 0,
				to,
				ladder: to > restoring,
				live: true,
				thing,
			}),
		);
		// Its experiments' splits, moved while it was off, as a web experiment's own route moves
		// one: a variant other than the control given more of those enrolled than it had when the
		// flag last served is widened by turning it on, a rung at most and under the ceiling. A
		// rule that never served has no split to climb from: its shares judge it, above.
		const served = await lastLive(w.store, flag);
		for (const rule of served ? planned.filters.rules : []) {
			if (rule.rule_type !== "experiment" || rule.paused) continue;
			const was = served?.filters.rules.find((one) => one.id === rule.id);
			if (was?.rule_type !== "experiment") continue;
			for (const variant of rule.variants) {
				const from = was.variants.find((one) => one.key === variant.key)?.weight ?? 0;
				if (variant.key === "control" || variant.weight <= from) continue;
				held.add(
					increaseBlockers(settings, stats, w.now(), {
						from,
						to: variant.weight,
						ladder: true,
						live: false,
						thing: `the variant ${variant.key} of ${thing}`,
					}),
				);
			}
		}
	}
}

/** The one rule whose rollout differs between a flag and its plan. */
function ruleIdOf(flag: StoredFlag, planned: StoredFlag): string | undefined {
	return planned.filters.rules.find((rule, i) => {
		const was = flag.filters.rules[i];
		return (
			was &&
			"rollout_percentage" in rule &&
			"rollout_percentage" in was &&
			rule.rollout_percentage !== was.rollout_percentage
		);
	})?.id;
}

/** `POST /v0/flags/{key}/rollout`: one rule's rollout, and nothing else of the flag. */
export async function setFlagRollout(w: WritesAsked): Promise<Response> {
	const body = await readBody(w.request, FlagRolloutRequest, "a rollout");
	const flag = await liveFlag(w);
	const rule = rolloutRule(flag, body.rule_id);
	const filters = {
		...flag.filters,
		rules: flag.filters.rules.map((one) =>
			one.id === rule.id ? { ...one, rollout_percentage: body.rollout_percentage } : one,
		),
	} as StoredFlag["filters"];
	// The experiment that reads the rule, where one does: the same widening as its own rollout's.
	const read =
		rule.rule_type === "experiment"
			? await w.store.experiments({ op: "get", id: rule.experiment_id })
			: null;
	const experiment =
		read && read.flag?.id === flag.id && ruleOf(read.experiment, read.flag)?.id === rule.id
			? read
			: undefined;
	return changeFlag(w, {
		flag,
		planned: { ...flag, filters },
		fields: { filters },
		activity: "rolled_out",
		words: `rolled the flag ${flag.key} out to ${body.rollout_percentage}%`,
		body,
		...(experiment ? { experiment } : {}),
	});
}

/**
 * A graduation's write by a limited credential (§5.54), judged by the agent
 * policy as the flag's own routes judge one: marking it changes nothing
 * served, so only the policy's switch holds it; archiving turns the flag off,
 * so it is judged as a disable is, the flag's `agent_access` and a running
 * experiment's stop included. People pass.
 */
export async function guardGraduation(
	w: WritesAsked,
	action: "mark" | "archive",
	flag: StoredFlag,
): Promise<void> {
	if (!isLimited(w.caller)) return;
	const settings = await admitted(w);
	if (action === "mark") return;
	const access = await w.store.activity({
		op: "access",
		scope: "FeatureFlag",
		item_id: String(flag.id),
	});
	new Held()
		.add(mayTouch(access, "rollout", `The flag ${flag.key}`))
		.add(await stopsOf(w, settings, flag, { ...flag, active: false }))
		.enforce(w.now());
}

/** `POST /v0/flags/{key}/enable` and `…/disable`: the flag on or off, nothing else of it. */
export async function toggleFlag(w: WritesAsked, active: boolean): Promise<Response> {
	const body = await readBody(w.request, FlagToggleRequest, active ? "an enable" : "a disable");
	const flag = await liveFlag(w);
	return changeFlag(w, {
		flag,
		planned: { ...flag, active },
		fields: { active },
		activity: active ? "enabled" : "disabled",
		words: `turned the flag ${flag.key} on, ${widest({ ...flag, active: true })}% at most`,
		body,
	});
}

// ---------------------------------------------------------------------------
// The agent policy on the flag routes that write whole configs.

/** `POST /v0/flags` by an agent: within the makes a day, and starting at the ladder's first rung. */
export async function guardFlagCreate(
	w: WritesAsked,
	fields: { filters?: unknown; active?: boolean; agent_access?: unknown },
): Promise<void> {
	if (!isLimited(w.caller)) return;
	const settings = await admitted(w);
	const held = new Held();
	if (fields.agent_access !== undefined) {
		held.add({
			code: "agent_no_limits",
			status: 403,
			detail: "`agent_access` is set with full access: a limited credential may not set it.",
		});
	}
	const stats = await w.store.activity({
		op: "stats",
		scope: "FeatureFlag",
		item_id: "",
		now: w.now(),
	});
	held.add(judgeCreate(settings, stats, w.now()));
	const made = {
		active: fields.active ?? true,
		filters: (fields.filters ?? { rules: [] }) as StoredFlag["filters"],
	};
	// Whom its rules reach together, and whom its default does: not its widest rule alone.
	const to = Math.max(widest(made), flagReach(made));
	if (to > 0) {
		held.add(
			increaseBlockers(settings, stats, w.now(), {
				from: 0,
				to,
				ladder: true,
				live: false,
				thing: "a new flag",
			}),
		);
		// Reaching people from the start, it is watched from the start: not where nothing could watch it.
		held.add(await unwatchedGate(w, { key: "being made", filters: made.filters }, ""));
	}
	held.enforce(w.now());
}

/** `PATCH` and `DELETE /v0/flags/{key}` by an agent: neither is its to send. */
export function guardFlagWhole(w: WritesAsked, deleting: boolean): void {
	if (!isLimited(w.caller)) return;
	throw refusal(
		deleting
			? {
					code: "agent_no_delete",
					status: 403,
					detail:
						"A limited credential never deletes flags: one with full access can, or this one can turn the flag off.",
				}
			: {
					code: "agent_narrow_only",
					status: 403,
					detail:
						"A limited credential changes a flag through its narrow writes, never a whole config: `POST /v0/flags/{key}/rollout`, `/enable` and `/disable`.",
				},
		w.now(),
	);
}

// ---------------------------------------------------------------------------
// Experiments: the policy on their lifecycle, and their rollout.

/** What the experiments' routes ask of the policy before they write. */
export interface ExperimentGuard {
	/** A new experiment, or a copy: within the makes a day, its rollout the ladder's first rung unless sent. */
	create(fields: ExperimentFields): Promise<ExperimentFields>;
	/**
	 * A copy, beside `create`: a flag already there that it would read, its
	 * source's or the one named, must be a limited credential's own to change.
	 */
	copy(id: number, key: string | undefined): Promise<void>;
	/**
	 * A change by `PATCH`: an agent's own, never deleting it, never launching or
	 * ending it that way, and never its flag's config once it was launched, or
	 * while its rule serves.
	 */
	update(id: number, fields: ExperimentFields): Promise<void>;
	/** A lifecycle action, judged for what it does to who sees the experiment. */
	lifecycle(id: number, change: Lifecycle): Promise<void>;
	/**
	 * A holdout's share changed (`share`), or the holdout deleted (null): every
	 * rule naming it is rewritten, whoever made its flag, so where one does it
	 * is full access's to move.
	 */
	holdout(id: number, share: number | null | undefined): Promise<void>;
	/**
	 * A shared metric's metric changed, or the metric deleted: every experiment
	 * linking it measures by it, a guardrail where it is a secondary one, so
	 * where one does it is full access's to change.
	 */
	savedMetric(id: number): Promise<void>;
	/** Whether the caller may pause or end a running experiment on its own (`stop_experiments`). */
	mayStop(): Promise<boolean>;
	/** The note the write is recorded with. */
	note(): ActivityNote;
}

export function experimentGuard(w: WritesAsked): ExperimentGuard {
	const agent = isLimited(w.caller);
	const read = async (id: number) => {
		const found = await w.store.experiments({ op: "get", id });
		if (!found) throw notFound(`there is no experiment with the id ${id}`);
		return found;
	};
	const owned = async (id: number, thing: string) => {
		const access = await w.store.activity({
			op: "access",
			scope: "Experiment",
			item_id: String(id),
		});
		return mayTouch(access, "any", thing);
	};
	return {
		note: () => noteOf(w),
		async create(fields) {
			if (!agent) return fields;
			const settings = await admitted(w);
			const stats = await w.store.activity({
				op: "stats",
				scope: "Experiment",
				item_id: "",
				now: w.now(),
			});
			const held = new Held().add(judgeCreate(settings, stats, w.now()));
			const first = nextRung(settings.ladder, 0);
			// A flag already there is read as it is: its config is not this write's to send, and
			// it must be a limited credential's own to change, as a copy's is (`copy`).
			const existing =
				fields.external || fields.feature_flag_key === undefined
					? null
					: await w.store.get(fields.feature_flag_key);
			if (existing) {
				const access = await w.store.activity({
					op: "access",
					scope: "FeatureFlag",
					item_id: String(existing.id),
				});
				held.add(mayTouch(access, "any", `The flag ${existing.key}`));
			}
			// Made launched on it, it turns the flag on, every rule of it.
			const rollout = existing
				? widest({ ...existing, active: true })
				: (fields.rollout_percentage ?? first);
			if (fields.start_date !== undefined && fields.start_date !== null) {
				held.add(
					increaseBlockers(settings, stats, w.now(), {
						from: 0,
						to: rollout,
						ladder: true,
						live: false,
						thing: "a new experiment",
					}),
				);
			}
			held.enforce(w.now());
			return fields.external || existing ? fields : { ...fields, rollout_percentage: rollout };
		},
		async copy(id, key) {
			if (!agent) return;
			const found = await w.store.experiments({ op: "get", id });
			// No such experiment, or one on another service's flag: the copy's own write answers.
			if (!found || found.experiment.external) return;
			// Its launch, pause and rollout would write this flag's rule: a copy is no way around whose the flag is.
			const flag = await w.store.get(key ?? found.experiment.feature_flag_key);
			if (!flag) return;
			const access = await w.store.activity({
				op: "access",
				scope: "FeatureFlag",
				item_id: String(flag.id),
			});
			enforce(mayTouch(access, "any", `The flag ${flag.key}`), w.now());
		},
		async update(id, fields) {
			if (!agent) return;
			await admitted(w);
			const held = new Held().add(await owned(id, `The experiment ${id}`));
			if (fields.deleted === true || fields.archived === true) {
				held.add({
					code: "agent_no_delete",
					status: 403,
					detail:
						"A limited credential never deletes or archives an experiment by an edit: one with full access can, or this one can end or pause it.",
				});
			}
			if (fields.start_date !== undefined || fields.end_date !== undefined) {
				held.add({
					code: "agent_narrow_only",
					status: 403,
					detail:
						"A limited credential launches and ends an experiment through `…/launch` and `…/end`, which the policy judges, not by setting its dates.",
				});
			}
			// Its flag's config, once it was launched, paused or its flag off among it, since a pause
			// or the flag's switch would else be a way around; and wherever its rule is serving,
			// whatever its own state: a copy's rule may be one that runs. An edit would move who is
			// enrolled, and into which variant, past every limit.
			const config =
				fields.variants !== undefined ||
				fields.rollout_percentage !== undefined ||
				fields.aggregation_group_type_index !== undefined ||
				// A router's routes are its split: whom it shows which variant (§5.62).
				fields.routes !== undefined ||
				fields.targets !== undefined ||
				fields.route_values !== undefined;
			if (config || fields.holdout_id !== undefined || fields.cookieless !== undefined) {
				const found = await w.store.experiments({ op: "get", id });
				const rule = found ? ruleOf(found.experiment, found.flag ?? undefined) : undefined;
				const serving = found?.flag?.active === true && rule !== undefined && !rule.paused;
				const launched = found !== null && found.experiment.start_date !== null;
				// How it treats cookieless visitors, as it runs (`cookielessOf`, a router's `links`):
				// `visits` and `links` enrol those its `control` holds in the control, everyone not yet
				// asked where the law asks, and `control` takes them out again. Either moves whom it
				// enrolls at once, by no rung of the ladder.
				const treats = (cookieless: ExperimentFields["cookieless"]) => {
					const as = { type: found?.experiment.type, cookieless };
					return carriesLinks(as) ? "links" : cookielessOf(as);
				};
				const treated =
					fields.cookieless !== undefined &&
					found !== null &&
					treats(fields.cookieless) !== treats(found.experiment.cookieless);
				if (
					(serving || launched) &&
					(config ||
						treated ||
						(fields.holdout_id !== undefined && fields.holdout_id !== found?.experiment.holdout_id))
				) {
					held.add({
						code: "agent_narrow_only",
						status: 403,
						detail:
							"A limited credential widens or narrows an experiment that was launched, or whose rule is serving, through `…/rollout`, which the policy judges, not by an edit: its split, holdout, group type and how it treats cookieless visitors (`cookieless`) are then full access's to change.",
					});
				}
			}
			held.enforce(w.now());
		},
		async holdout(id, share) {
			if (!agent || share === undefined) return;
			await admitted(w);
			const held = (await w.store.experiments({ op: "holdouts" })).find((one) => one.id === id);
			// No such holdout, or its share as it is: the write itself answers.
			if (!held || share === held.exclusion_percentage) return;
			const naming = (await w.store.list()).flags.filter((flag) =>
				flag.filters.rules.some(
					(rule) => rule.rule_type === "experiment" && rule.holdout?.id === id,
				),
			);
			if (naming.length === 0) return;
			throw refusal(
				{
					code: "agent_unmeasured",
					status: 403,
					detail: `The holdout ${quoted(held.name)} is held out of every experiment whose rule names it (${naming.map((flag) => flag.key).join(", ")}): ${share === null ? "deleting it" : `moving its share from ${held.exclusion_percentage}% to ${share}%`} moves whom each of them enrolls at once, which no rung measures and no one experiment's maker owns: one with full access makes it.`,
					extra: { flags: naming.map((flag) => flag.key) },
				},
				w.now(),
			);
		},
		async savedMetric(id) {
			if (!agent) return;
			await admitted(w);
			const { saved, experiments } = await w.store.experiments({ op: "saved_metrics" });
			const metric = saved.find((one) => one.id === id);
			const linking = experiments.filter(
				(one) => !one.deleted && one.saved_metrics.some((link) => link.id === id),
			);
			if (!metric || linking.length === 0) return;
			throw refusal(
				{
					code: "agent_not_yours",
					status: 403,
					detail: `The shared metric ${quoted(metric.name)} is what ${linking.length === 1 ? "an experiment measures" : `${linking.length} experiments measure`} by (${linking.map((one) => quoted(one.name)).join(", ")}), a guardrail where one links it as secondary: its metric changed, or the metric deleted, changes each of them, so one with full access makes it. A limited credential changes its name and description, or takes it out of its own experiment's \`saved_metrics\` first.`,
					extra: { experiments: linking.map((one) => one.id) },
				},
				w.now(),
			);
		},
		async mayStop() {
			if (!agent) return true;
			return agentWritesOf((await w.store.projectSettings()).agent_writes).stop_experiments;
		},
		async lifecycle(id, change) {
			if (!agent) return;
			const settings = await admitted(w);
			const found = await read(id);
			const thing = `the experiment ${quoted(found.experiment.name)}`;
			const held = new Held().add(
				await owned(id, `The experiment ${quoted(found.experiment.name)}`),
			);
			if (change.action === "reset") {
				held.add({
					code: "agent_no_reset",
					status: 403,
					detail: "A reset drops an experiment's points: only full access resets one.",
				});
			}
			// Cutting a run short: a pause of a running one; an end, a ship or an archive of a launched one.
			const status = experimentStatus(
				found.experiment,
				ruleOf(found.experiment, found.flag ?? undefined),
			);
			const stops =
				change.action === "pause"
					? status === "running"
					: (change.action === "end" ||
							change.action === "ship_variant" ||
							change.action === "archive") &&
						(status === "running" || status === "paused");
			if (stops) {
				const doing = {
					pause: "pausing",
					end: "ending",
					ship_variant: "shipping",
					archive: "archiving",
				}[change.action as "pause" | "end" | "ship_variant" | "archive"];
				held.add(noStop(settings, `${doing} ${thing}`));
			}
			if (change.action === "ship_variant" && settings.ceiling < 100) {
				held.add({
					code: "agent_no_ship",
					status: 403,
					detail: `Shipping a variant serves it to everyone, past this project's ceiling for limited credentials, ${settings.ceiling}%: one with full access ships it, or raises \`agent_writes.ceiling\` to 100.`,
					extra: { ceiling: settings.ceiling },
				});
			}
			if (change.action === "ship_variant") {
				// A ship serves a variant to everyone: its guardrails' holds hold it as a widening's do,
				// and a variant they cut goes out again only as a person decides (§5.45).
				held.add(await guardrailGate(w, "Experiment", String(id), thing));
				const cut = (found.experiment.cut_variants ?? []).find(
					(one) => one.key === change.variant_key && one.restored_at === null,
				);
				if (cut) {
					held.add({
						code: "agent_guardrail_breached",
						status: 403,
						detail: `Guardrails cut ${cut.key} of ${thing} at ${isoAt(cut.at)}: ${cut.reason} Whether it ships to everyone is a person's to decide. A change request asks one where this project has approvals on.`,
						extra: { variants: [cut.key] },
					});
				}
			}
			// An optimizer's new arm (§5.59's optimizer): a generated variant served at a share the
			// optimizer sets, not the agent, so no rung of the ladder; within its limits only where the
			// project lets generated variants go live unasked, else each one a person's to approve.
			if (change.action === "add_arm") {
				held.add(await guardrailGate(w, "Experiment", String(id), thing));
				held.add(
					generatedLaunch(settings, {
						limited: true,
						generated: true,
						thing: `the arm ${change.variant_key} of ${thing}`,
					}),
				);
			}
			if (change.action === "launch" || change.action === "resume") {
				const flag = found.flag;
				const rule = ruleOf(found.experiment, flag ?? undefined);
				const to = rule?.rollout_percentage ?? 0;
				const stats = await statsOfExperiment(w, found);
				const served =
					change.action === "resume" && rule ? await lastServed(w.store, id, rule.id) : null;
				held.add(await guardrailGate(w, "Experiment", String(id), thing));
				held.add(
					increaseBlockers(settings, stats, w.now(), {
						from: 0,
						to,
						// A launch is a first widening, from nothing; a resume restores at most what it
						// enrolled when it was paused, however its rollout was set since.
						ladder: change.action === "launch" || to > (served?.share ?? 0),
						live: true,
						thing,
					}),
				);
				// Its split as it was paused, too: a variant given more of those enrolled since is
				// widened by the resume, a rung at most and under the ceiling, as a running one's is.
				for (const variant of served && rule ? rule.variants : []) {
					const from = served?.variants.find((one) => one.key === variant.key)?.weight ?? 0;
					if (variant.key === "control" || variant.weight <= from) continue;
					held.add(
						increaseBlockers(settings, stats, w.now(), {
							from,
							to: variant.weight,
							ladder: true,
							live: false,
							thing: `the variant ${variant.key} of ${thing}`,
						}),
					);
				}
				// A slot experiment's test variants are props an agent wrote: a person sees them first
				// where the project says, its change request carrying their checks (§5.52).
				if (change.action === "launch" && found.experiment.type === "slot") {
					held.add(generatedLaunch(settings, { limited: true, generated: true, thing }));
				}
				// A launch turns its flag on, every rule of it: judged as turning the flag on is.
				if (change.action === "launch" && flag && !flag.active) {
					const named = `the flag ${flag.key}`;
					const access = await w.store.activity({
						op: "access",
						scope: "FeatureFlag",
						item_id: String(flag.id),
					});
					held.add(mayTouch(access, "rollout", capitalized(named)));
					held.add(await guardrailGate(w, "FeatureFlag", String(flag.id), named));
					// Its other rules, which the experiment's own rollout says nothing of.
					const rest = widest({
						active: true,
						filters: {
							...flag.filters,
							rules: flag.filters.rules.filter((one) => one.id !== rule?.id),
						},
					});
					if (rest > 0) {
						held.add(
							increaseBlockers(settings, stats, w.now(), {
								from: 0,
								to: rest,
								ladder: rest > (await lastLiveShare(w.store, flag)),
								live: true,
								thing: named,
							}),
						);
					}
				}
			}
			held.enforce(w.now());
		},
	};
}

/** What the policy reads for an experiment: its own increases, and its flag's. */
export async function statsOfExperiment(w: WritesAsked, found: ExperimentRead) {
	const own = await w.store.activity({
		op: "stats",
		scope: "Experiment",
		item_id: String(found.experiment.id),
		now: w.now(),
	});
	if (!found.flag) return own;
	const flag = await w.store.activity({
		op: "stats",
		scope: "FeatureFlag",
		item_id: String(found.flag.id),
		now: w.now(),
	});
	const last = [own.last_increase_at, flag.last_increase_at].filter(
		(at): at is number => at !== null,
	);
	return { ...own, last_increase_at: last.length ? Math.max(...last) : null };
}

/** `POST /v0/experiments/{id}/rollout`: the share its rule enrolls, its split unchanged. */
export async function setExperimentRollout(w: WritesAsked): Promise<Response> {
	const body = await readBody(w.request, ExperimentRolloutRequest, "a rollout");
	const id = Number(w.id);
	const found =
		Number.isSafeInteger(id) && id > 0 ? await w.store.experiments({ op: "get", id }) : null;
	if (!found) throw notFound(`there is no experiment with the id ${w.id}`);
	const { experiment, flag } = found;
	const named = `the experiment ${quoted(experiment.name)}`;
	if (body.expected_version !== undefined && experiment.version !== body.expected_version) {
		throw staleExperiment(experiment.name, experiment.version, body.expected_version);
	}
	const rule = ruleOf(experiment, flag ?? undefined);
	if (!flag || !rule) {
		throw conflict(
			`${capitalized(named)} keeps no rule of a flag here: its rollout is another service's, or its rule is gone`,
		);
	}
	// Its flag's version moves with every rollout, where the experiment's does not.
	if (body.expected_flag_version !== undefined && flag.version !== body.expected_flag_version) {
		const error = conflict(
			`The flag ${flag.key} of ${named} is at version ${flag.version}, not ${body.expected_flag_version}: it changed since it was read. Read it again, and decide again.`,
		);
		error.body.attr = "expected_flag_version";
		error.body.extra = {
			current_flag_version: flag.version,
			experiment_version: experiment.version,
		};
		throw error;
	}
	// A router's share is every route's (§5.62): each enrols as many of whom it holds for.
	const router = experiment.type === "router";
	const filters = {
		...flag.filters,
		rules: flag.filters.rules.map((one) =>
			one.id === rule.id || (router && isRouterRule(one))
				? { ...one, rollout_percentage: body.rollout_percentage }
				: one,
		),
	} as StoredFlag["filters"];
	const planned = { ...flag, filters };
	// A slot experiment's variants go live by its launch alone, and are served more only as it judges (§5.52).
	await checkSlotServing(w.store, flag, planned, { limited: isLimited(w.caller), now: w.now() });
	const exposure = flagExposure(flag, planned);
	const changes = changesOf(snapshot(flag), snapshot(planned));
	if (isLimited(w.caller)) {
		const settings = await admitted(w);
		const access = await w.store.activity({
			op: "access",
			scope: "Experiment",
			item_id: String(experiment.id),
		});
		const held = new Held()
			.add(mayTouch(access, "any", capitalized(named)))
			.add(await stopsOf(w, settings, flag, planned));
		if (body.rollout_percentage > rule.rollout_percentage) {
			const status = experimentStatus(experiment, rule);
			if (status === "running") {
				held.add(await guardrailGate(w, "Experiment", String(experiment.id), named));
			}
			held.add(
				increaseBlockers(settings, await statsOfExperiment(w, found), w.now(), {
					from: rule.rollout_percentage,
					to: body.rollout_percentage,
					ladder: true,
					live: status === "running",
					thing: named,
				}),
			);
		}
		held.enforce(w.now());
	}
	// Both versions, named apart: the experiment's, which a rollout leaves, and its flag's, which it moves.
	const versions = { experiment_version: experiment.version };
	if (body.dry_run) {
		return json({
			changed: changes.length > 0,
			dry_run: true,
			flag: flagJson(planned),
			...versions,
			exposure,
			changes,
			activity_id: null,
			blockers: [],
			...(await reachOf(w, flag, planned)),
		});
	}
	if (changes.length === 0) {
		return json({
			changed: false,
			flag: flagJson(flag),
			...versions,
			exposure: "none",
			changes,
			activity_id: null,
		});
	}
	const written = await w.store.update(flag.key, { filters }, w.now(), {
		note: withBody(noteOf(w, { activity: "rolled_out", experimentId: experiment.id }), body),
		ifVersion: flag.version,
		// And against the experiment it was judged on, or the version of it full access named.
		...heldExperiment(isLimited(w.caller) || body.expected_version !== undefined, experiment),
	});
	if (!written) throw notFound(`there is no flag with the key ${flag.key}`);
	if ("refused" in written) throw experimentMoved(written.refused) ?? storeRefused(written.refused);
	await w.forget();
	const entry = await latestEntry(w.store, "FeatureFlag", String(flag.id));
	const annotation = await annotated(
		w,
		entry,
		`rolled ${named} out to ${body.rollout_percentage}%`,
	);
	return json({
		changed: true,
		flag: flagJson(written.flag),
		...versions,
		exposure,
		changes,
		activity_id: entry?.id ?? null,
		...(annotation ? { annotation_id: annotation } : {}),
	});
}

/** After an agent's launch, resume or ship: the charts marked, and the entry linked. */
export async function annotateExperiment(
	w: WritesAsked,
	experiment: StoredExperiment,
	change: Lifecycle,
): Promise<void> {
	if (!isLimited(w.caller)) return;
	const entry = await latestEntry(w.store, "Experiment", String(experiment.id));
	const words =
		change.action === "ship_variant"
			? `shipped ${change.variant_key} of the experiment ${quoted(experiment.name)}`
			: `${change.action === "launch" ? "launched" : "resumed"} the experiment ${quoted(experiment.name)}`;
	await annotated(w, entry, words);
}

// ---------------------------------------------------------------------------
// The record.

const SCOPES_READ = new Set<string>([
	"FeatureFlag",
	"Experiment",
	"Cohort",
	"Insight",
	"Dashboard",
	"Skill",
	"Destination",
	"Alert",
	"EventDefinition",
	"PropertyDefinition",
	"Project",
	"ProjectSecretAPIKey",
	"Link",
]);

/** The record's page asked: filters, then a page of 1 to 500, 100 unless sent. */
function queryOf(url: URL, fixed: Partial<ActivityQuery>): ActivityQuery {
	const p = url.searchParams;
	const scope = p.get("scope");
	if (scope !== null && !SCOPES_READ.has(scope)) {
		throw invalid(
			"invalid_choice",
			"`scope` is FeatureFlag, Experiment, Cohort, Insight, Dashboard, Skill, Destination, Alert, EventDefinition, PropertyDefinition, Project, ProjectSecretAPIKey or Link",
			"scope",
		);
	}
	const time = (name: string) => {
		const given = p.get(name);
		if (given === null) return undefined;
		const at = Date.parse(given);
		if (!Number.isFinite(at))
			throw invalid("invalid_value", `\`${name}\` is an ISO 8601 time`, name);
		return at;
	};
	const whole = (name: string, low: number, high: number) => {
		const given = p.get(name);
		if (given === null) return undefined;
		const n = Number(given);
		if (!Number.isSafeInteger(n) || n < low || n > high)
			throw invalid("invalid_value", `\`${name}\` is a whole number from ${low} to ${high}`, name);
		return n;
	};
	const limited = p.get("limited");
	if (limited !== null && limited !== "true" && limited !== "false") {
		throw invalid("invalid_value", "`limited` is true or false", "limited");
	}
	const via = p.get("via");
	if (via !== null && via !== "api" && via !== "mcp") {
		throw invalid("invalid_choice", "`via` is api or mcp", "via");
	}
	const query: ActivityQuery = {
		limit: whole("limit", 1, 500) ?? 100,
		...(scope ? { scope: scope as ActivityScope } : {}),
		...(p.get("item_id") ? { item_id: p.get("item_id") as string } : {}),
		...(p.get("principal") ? { principal: p.get("principal") as string } : {}),
		...(limited === null ? {} : { limited: limited === "true" }),
		...(via ? { via } : {}),
		...(time("since") === undefined ? {} : { since: time("since") }),
		...(time("until") === undefined ? {} : { until: time("until") }),
		...(whole("cursor", 1, Number.MAX_SAFE_INTEGER) === undefined
			? {}
			: { before_id: whole("cursor", 1, Number.MAX_SAFE_INTEGER) }),
		...fixed,
	};
	return query;
}

/** An entry as the API answers it: its time as ISO 8601. */
export function entryJson(entry: ActivityEntry) {
	return { ...entry, at: new Date(entry.at).toISOString() };
}

/** `GET /v0/activity`, and the flag's and the experiment's own. */
export async function listActivity(w: WritesAsked, fixed: Partial<ActivityQuery> = {}) {
	const query = queryOf(w.url, fixed);
	// `me`: the caller's own changes.
	if (query.principal === "me") query.principal = w.caller.id;
	const { entries, next } = await w.store.activity({ op: "list", query });
	return json({ entries: entries.map(entryJson), next });
}

/** `GET /v0/flags/{key}/activity`. */
export async function flagActivity(w: WritesAsked) {
	const flag = await liveFlag(w);
	return listActivity(w, { scope: "FeatureFlag", item_id: String(flag.id) });
}

/** `GET /v0/experiments/{id}/activity`: its changes, and its flag's made through it. */
export async function experimentActivity(w: WritesAsked) {
	const id = Number(w.id);
	const found =
		Number.isSafeInteger(id) && id > 0 ? await w.store.experiments({ op: "get", id }) : null;
	if (!found) throw notFound(`there is no experiment with the id ${w.id}`);
	return listActivity(w, { experiment_id: id, scope: undefined, item_id: undefined });
}

/** The entry a path names. */
export async function entryAt(store: FlagStore, id: string): Promise<ActivityEntry> {
	const n = Number(id);
	const entry =
		Number.isSafeInteger(n) && n > 0 ? await store.activity({ op: "get", id: n }) : null;
	if (!entry) throw notFound(`there is no activity entry ${id}`);
	return entry;
}

/** `GET /v0/activity/{id}`: the entry whole, what it changed, and whether it can be put back now. */
export async function activityEntry(w: WritesAsked) {
	const entry = await entryAt(w.store, w.id);
	let plan: RevertPlan | string = await planRevert(w.store, entry, false, w.definitions).catch(
		(error: unknown) => (error instanceof ApiError ? error.body.detail : "it cannot be put back"),
	);
	if (typeof plan !== "string" && plan.kind === "flag") {
		// Checked as its write would be, and nothing written: what the flags object would refuse of it is said now.
		const tried = await w.store.update(plan.flag.key, plan.fields, w.now(), {
			ifVersion: plan.flag.version,
			...(plan.restores === undefined ? {} : { restores: plan.restores }),
			dry: true,
		});
		if (!tried) plan = `the flag ${plan.flag.key} is gone: there is nothing to put back`;
		else if ("refused" in tried) plan = storeRefused(tried.refused).body.detail;
	}
	return json({
		...entryJson(entry),
		changes: changesOf(entry.before ?? entry.flag_before, entry.after ?? entry.flag_after),
		revertible: typeof plan === "string" ? { now: false, why: plan } : { now: true, why: null },
	});
}

// ---------------------------------------------------------------------------
// Putting a change back.

type RevertPlan =
	| {
			kind: "flag";
			flag: StoredFlag;
			fields: Record<string, unknown>;
			planned: StoredFlag;
			/** The config as the entry kept it: a rule it had may come back with its id and seed. */
			restores?: unknown;
	  }
	| { kind: "lifecycle"; read: ExperimentRead; change: Lifecycle }
	| { kind: "cohort"; cohort: StoredCohort; fields: CohortFields }
	| { kind: "definition"; reverts: DefinitionReverts };

/** What putting an entry back would do, or why it cannot: refused as the API answers it. */
async function planRevert(
	store: FlagStore,
	entry: ActivityEntry,
	force = false,
	definitions?: DefinitionReverts,
): Promise<RevertPlan> {
	if (entry.reverted_by !== null) {
		throw conflict(`activity ${entry.id} was put back already, by activity ${entry.reverted_by}`);
	}
	if (entry.reversible === false) {
		throw conflict(entry.irreversible ?? `activity ${entry.id} cannot be put back`);
	}
	if (DEFINITION_SCOPES.includes(entry.scope)) {
		// A written definition, the library object's: written back as it was, where it is as the entry left it.
		if (!definitions) {
			throw notConfigured(
				"written definitions are kept in the project's library object, which this deployment has not bound",
			);
		}
		if (!force) {
			// Written since: a newer entry of it, or a write the record missed.
			const newer = await store.activity({
				op: "newer",
				scope: entry.scope,
				item_id: entry.item_id,
				after_id: entry.id,
			});
			if (newer.length > 0 || (await definitions.changedSince(entry)))
				throw await changedSince(store, entry);
		}
		return { kind: "definition", reverts: definitions };
	}
	if (entry.scope === "Cohort") {
		// A cohort's definition put back: its name, description and conditions as they were.
		const cohort = await store.getCohort(Number(entry.item_id));
		if (!cohort)
			throw conflict(`the cohort ${entry.item_key} is gone: there is nothing to put back`);
		if (!force && cohort.version !== entry.after_version) throw await changedSince(store, entry);
		const before = entry.before as Partial<StoredCohort> | null | undefined;
		if (!before) throw conflict(`activity ${entry.id} keeps no cohort to put back`);
		return {
			kind: "cohort",
			cohort,
			fields: {
				...(before.name === undefined ? {} : { name: before.name }),
				...(before.description === undefined ? {} : { description: before.description }),
				// A static cohort's people are its members, not conditions.
				...(cohort.is_static ? {} : { filters: before.filters }),
			},
		};
	}
	if (entry.scope === "FeatureFlag") {
		const flag = (await store.list()).flags.find((one) => String(one.id) === entry.item_id);
		if (!flag) throw conflict(`the flag ${entry.item_key} is gone: there is nothing to put back`);
		if (!force && flag.version !== entry.after_version) throw await changedSince(store, entry);
		const before = entry.before as
			| (Partial<StoredFlag> & { agent_access?: "none" | "rollout" })
			| null;
		const fields: Record<string, unknown> =
			entry.activity === "created" || !before
				? { active: false }
				: {
						name: before.name,
						filters: before.filters,
						active: before.active,
						evaluation_runtime: before.evaluation_runtime,
						evaluation_contexts: before.evaluation_contexts,
						...(before.agent_access ? { agent_access: before.agent_access } : {}),
					};
		return {
			kind: "flag",
			flag,
			fields,
			planned: { ...flag, ...(fields as Partial<StoredFlag>) },
			...(fields.filters === undefined ? {} : { restores: fields.filters }),
		};
	}
	const id = Number(entry.item_id);
	const read = await store.experiments({ op: "get", id });
	if (!read)
		throw conflict(
			`the experiment ${quoted(entry.item_key)} is gone: there is nothing to put back`,
		);
	if (!force && read.experiment.version !== entry.after_version)
		throw await changedSince(store, entry);
	if (entry.activity === "shipped") {
		const flag = read.flag;
		const before = entry.flag_before as Partial<StoredFlag> | null | undefined;
		if (!flag || !before?.filters) {
			throw conflict(
				`the flag of the experiment ${quoted(entry.item_key)} is gone: its split cannot be put back`,
			);
		}
		const fields = { filters: before.filters, active: before.active };
		return {
			kind: "flag",
			flag,
			fields,
			planned: { ...flag, ...(fields as Partial<StoredFlag>) },
			restores: before.filters,
		};
	}
	const inverse: Record<string, Lifecycle | undefined> = {
		launched: { action: "pause" },
		resumed: { action: "pause" },
		paused: { action: "resume" },
		created: { action: "archive" },
		archived: { action: "unarchive" },
		unarchived: { action: "archive" },
	};
	const change = inverse[entry.activity];
	if (!change) throw conflict(entry.irreversible ?? `activity ${entry.id} cannot be put back`);
	return { kind: "lifecycle", read, change };
}

/** A change made since an entry's: the newer entries, newest first, to put back first. */
async function changedSince(store: FlagStore, entry: ActivityEntry): Promise<ApiError> {
	const newer = await store.activity({
		op: "newer",
		scope: entry.scope,
		item_id: entry.item_id,
		after_id: entry.id,
	});
	const error = new ApiError(409, {
		type: "invalid_request",
		code: "changed_since",
		detail: `${entry.item_key} changed after activity ${entry.id}: put back the newer changes first (${newer.map((one) => one.id).join(", ") || "none recorded"}), or one with full access decides.`,
		extra: { newer: newer.map(entryJson) },
	});
	return error;
}

/**
 * Whether a revert's scope is a flag's, an experiment's or a cohort's: what
 * it needs to be made. A share link's entry is never put back (§5.47), and
 * is refused with its object's write scope held; a proxy secret's (§8) with
 * `token:write`, which issues and revokes one.
 */
export async function revertScope(store: FlagStore, id: string) {
	const { scope } = await entryAt(store, id);
	return scope === "FeatureFlag"
		? "feature_flag:write"
		: scope === "Cohort"
			? "cohort:write"
			: scope === "Insight"
				? "insight:write"
				: scope === "Dashboard"
					? "dashboard:write"
					: scope === "Skill"
						? "llm_skill:write"
						: scope === "Destination"
							? "hog_function:write"
							: scope === "Alert"
								? "alert:write"
								: scope === "EventDefinition"
									? "event_definition:write"
									: scope === "PropertyDefinition"
										? "property_definition:write"
										: scope === "ProjectSecretAPIKey"
											? "token:write"
											: scope === "Link"
												? "link:write"
												: scope === "Project"
													? "budget:write"
													: "experiment:write";
}

/** `POST /v0/activity/{id}/revert`: a change put back, itself an entry that can be put back. */
export async function revertActivity(w: WritesAsked): Promise<Response> {
	const body = await readBody(w.request, RevertRequest, "a revert");
	const entry = await entryAt(w.store, w.id);
	const agent = isLimited(w.caller);
	if (body.force && agent) {
		throw refusal(
			{
				code: "agent_narrow_only",
				status: 403,
				detail:
					"Only full access puts a change back over newer ones: a limited credential puts the newer ones back first.",
			},
			w.now(),
		);
	}
	const plan = await planRevert(w.store, entry, body.force === true, w.definitions);
	const note = withBody(noteOf(w, { activity: "reverted", reverts: entry.id }), body);
	if (plan.kind === "definition") {
		// What lists say, never whom anything reaches: no limit of the policy's holds it.
		const changes = changesOf(entry.after, entry.before);
		if (body.dry_run) {
			return json({
				changed: changes.length > 0,
				dry_run: true,
				reverted: entry.id,
				scope: entry.scope,
				item_id: entry.item_id,
				exposure: "none",
				changes,
				activity_id: null,
				lands: DEFINITION_LANDS,
				blockers: [],
			});
		}
		const restored = await plan.reverts.restore(entry, note);
		return json({
			changed: true,
			reverted: entry.id,
			scope: entry.scope,
			item_id: entry.item_id,
			exposure: "none",
			changes: changesOf(entry.after, restored.after),
			activity_id: restored.entry,
			lands: DEFINITION_LANDS,
		});
	}
	if (plan.kind === "cohort") {
		// A cohort's change widens nothing of its own: whom its flags reach is theirs to tell.
		const changes = changesOf(
			plan.cohort as unknown as Record<string, unknown>,
			{ ...plan.cohort, ...plan.fields } as unknown as Record<string, unknown>,
		);
		if (body.dry_run) {
			return json({
				changed: changes.length > 0,
				dry_run: true,
				reverted: entry.id,
				scope: entry.scope,
				item_id: entry.item_id,
				exposure: "none",
				changes,
				activity_id: null,
				lands: LANDS,
				blockers: [],
			});
		}
		const written = await w.store.updateCohort(plan.cohort.id, plan.fields, w.now(), {
			note,
			ifVersion: plan.cohort.version,
		});
		if (!written) throw notFound(`there is no cohort with the id ${plan.cohort.id}`);
		if ("refused" in written) throw storeRefused(written.refused);
		await w.forget();
		const made = await latestEntry(w.store, "Cohort", String(plan.cohort.id));
		return json({
			changed: true,
			reverted: entry.id,
			scope: entry.scope,
			item_id: entry.item_id,
			exposure: "none",
			changes,
			activity_id: made?.id ?? null,
			lands: LANDS,
		});
	}
	if (plan.kind === "flag") {
		await checkSlotServing(w.store, plan.flag, plan.planned, { limited: agent, now: w.now() });
		const exposure = flagExposure(plan.flag, plan.planned);
		const changes = changesOf(snapshot(plan.flag), snapshot(plan.planned));
		if (agent) {
			const settings = await admitted(w);
			const access = await w.store.activity({
				op: "access",
				scope: "FeatureFlag",
				item_id: String(plan.flag.id),
			});
			const narrow = ["rolled_out", "enabled", "disabled", "reverted"].includes(entry.activity);
			const experimentOwned =
				entry.scope === "Experiment"
					? await w.store.activity({ op: "access", scope: "Experiment", item_id: entry.item_id })
					: null;
			const held = new Held().add(
				mayTouch(
					experimentOwned ?? access,
					narrow ? "rollout" : "any",
					`The flag ${plan.flag.key}`,
				),
			);
			held.add(await stopsOf(w, settings, plan.flag, plan.planned));
			if (exposure === "increase") {
				const thing = `the flag ${plan.flag.key}`;
				// Its guardrails, as any widening's: what they put back is not an agent's to put out
				// again by putting their change back, nor is a rung while the last one is unchecked.
				held.add(await guardrailGate(w, "FeatureFlag", String(plan.flag.id), thing));
				if (entry.experiment_id !== null) {
					held.add(
						await guardrailGate(
							w,
							"Experiment",
							String(entry.experiment_id),
							`the experiment ${entry.experiment_id}`,
						),
					);
				}
				const stats = await w.store.activity({
					op: "stats",
					scope: "FeatureFlag",
					item_id: String(plan.flag.id),
					now: w.now(),
				});
				// Putting back restores what was: judged for the ceiling and the dwell, not the ladder.
				held.add(
					increaseBlockers(settings, stats, w.now(), {
						from: widest(plan.flag),
						to: widest(plan.planned),
						ladder: false,
						live: true,
						thing,
					}),
				);
			}
			held.enforce(w.now());
		}
		if (body.dry_run) {
			return json({
				changed: changes.length > 0,
				dry_run: true,
				reverted: entry.id,
				scope: entry.scope,
				item_id: entry.item_id,
				exposure,
				changes,
				activity_id: null,
				lands: LANDS,
				blockers: [],
				...(await reachOf(w, plan.flag, plan.planned)),
			});
		}
		const written = await w.store.update(plan.flag.key, plan.fields, w.now(), {
			note: {
				...note,
				...(entry.scope === "Experiment" ? { experimentId: Number(entry.item_id) } : {}),
			},
			ifVersion: plan.flag.version,
			...(plan.restores === undefined ? {} : { restores: plan.restores }),
		});
		if (!written) throw notFound(`there is no flag with the key ${plan.flag.key}`);
		if ("refused" in written) throw storeRefused(written.refused);
		await w.forget();
		const made = await latestEntry(w.store, "FeatureFlag", String(plan.flag.id));
		return json({
			changed: true,
			reverted: entry.id,
			scope: entry.scope,
			item_id: entry.item_id,
			exposure,
			changes,
			activity_id: made?.id ?? null,
			lands: LANDS,
		});
	}
	const { read, change } = plan;
	const exposure =
		change.action === "resume" || change.action === "unarchive" ? "increase" : "decrease";
	if (agent) {
		await admitted(w);
		const access = await w.store.activity({
			op: "access",
			scope: "Experiment",
			item_id: String(read.experiment.id),
		});
		enforce(mayTouch(access, "any", `The experiment ${quoted(read.experiment.name)}`), w.now());
		// Judged as the action itself is: a resume's widening, a pause's or an archive's stop.
		await experimentGuard(w).lifecycle(read.experiment.id, change);
	}
	if (body.dry_run) {
		return json({
			changed: true,
			dry_run: true,
			reverted: entry.id,
			scope: entry.scope,
			item_id: entry.item_id,
			exposure,
			changes: [],
			activity_id: null,
			lands: LANDS,
			blockers: [],
		});
	}
	const written = await w.store.experiments({
		op: "lifecycle",
		id: read.experiment.id,
		change,
		now: w.now(),
		note,
		if_version: read.experiment.version,
	});
	if (!written) throw notFound(`there is no experiment with the id ${read.experiment.id}`);
	if ("refused" in written) throw storeRefused(written.refused);
	await w.forget();
	const made = await latestEntry(w.store, "Experiment", String(read.experiment.id));
	return json({
		changed: true,
		reverted: entry.id,
		scope: entry.scope,
		item_id: entry.item_id,
		exposure: made?.exposure ?? exposure,
		changes: changesOf(
			read.experiment as unknown as Record<string, unknown>,
			written.read.experiment as unknown as Record<string, unknown>,
		),
		activity_id: made?.id ?? null,
		lands: LANDS,
	});
}
