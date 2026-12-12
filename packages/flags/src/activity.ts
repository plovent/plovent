/**
 * The activity record of a project's flags and experiments: every change to
 * one, whoever makes it and however it arrives, kept in the project's flags
 * object in the same write as the change (API.md §5.45). Every credential is recorded the same way, an agent's as
 * a person's: its id and label, the template it was issued from, and whether
 * the project's limits held it.
 *
 * Each entry keeps the whole object before and after the change, so a change
 * can be put back exactly (§7), where PostHog's activity log keeps diffs. The
 * field-level changes PostHog's `Change` lists are worked out from the two
 * when an entry is read, never kept twice.
 *
 * The record is kept as long as Cloudflare allows: no time limit, within a
 * budget of bytes well under a Durable Object's 10 GB, past which the oldest
 * entries move to R2 where the deployment gives the object a bucket
 * (`activityarchive.ts`), and go only where it gives none, or past twice the
 * budget (decided 2026-10-08).
 *
 * A change an agent may not make itself can be asked of a person instead
 * (`changerequests.ts`): the request, and what came of it, are entries too.
 */

import type { StoredExperiment } from "./experiments.ts";
import type { Config, Rule } from "./types.ts";

export const ACTIVITY_SCOPES = [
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
] as const;
/**
 * PostHog's scope names: what the record is of. A flag, whoever changes it:
 * a person, an agent, or a survey or an early access feature writing the
 * flags it owns; an experiment, a web experiment among them; a cohort,
 * whose definition decides whom the flags reading it reach; an insight's
 * or a dashboard's share link (API.md §5.47), which the library object
 * keeps and records here after (`recordActivity` on the store); and a
 * project skill's change requests (§5.44): what a limited credential asked
 * of a person, and what came of it. The skill's versions are its own
 * history, kept in the library object. And a destination's change requests
 * (§5.25): what a limited credential asked to send, and what came of it.
 * And an insight's or an alert's change requests (§5.45): a limited
 * credential's change to one a person made, as an insight's share link's
 * turning on, and what came of them. And an event's or a property's
 * definition (API.md §4.6), which the library object keeps and records here
 * after, as share links are, whoever writes it. And the project's monthly
 * budget (§3.10), whoever changes it, and a limited credential's raise asked
 * of a person. And the project's proxy secrets (API.md §8), each issued and
 * revoked by its own id, whoever does it, through the API, an agent or the
 * app: PostHog's name for a project's secret API key, which is what one is.
 * Their entries keep the secret's id, label, project and times, never the
 * secret or its hash, and are never put back: a revoked secret is gone, and
 * an issued one is revoked. And a campaign link (API.md §5.71), which the
 * library object keeps and records here after: made and changed, whoever
 * does it, and a limited credential's asked of a person; put back by
 * changing it back.
 */
export type ActivityScope = (typeof ACTIVITY_SCOPES)[number];

/** The scopes whose entries are share links': none is a flag's, an experiment's or a cohort's. */
export const SHARE_SCOPES: readonly ActivityScope[] = ["Insight", "Dashboard"];

/** The scopes whose entries are written definitions': what lists say, never whom anything reaches. */
export const DEFINITION_SCOPES: readonly ActivityScope[] = [
	"EventDefinition",
	"PropertyDefinition",
];

/** The scopes the agent policy's counts are of: what it limits. */
export const POLICY_SCOPES: readonly ActivityScope[] = ["FeatureFlag", "Experiment"];

export const ACTIVITY_VERBS = [
	"created",
	"updated",
	"deleted",
	"rolled_out",
	"enabled",
	"disabled",
	"launched",
	"paused",
	"resumed",
	"ended",
	"shipped",
	"reset",
	"archived",
	"unarchived",
	// Plovent's: an experiment's variants its guardrails cut, and restored by a person (§5.45).
	"variant_cut",
	"variant_restored",
	// Plovent's: a bandit's update wrote a new version of its split (§5.59).
	"reweighted",
	// A static cohort's people added or taken out (`recordMembers`).
	"members_added",
	"members_removed",
	"reverted",
	// A change asked of a person (`changerequests.ts`), and what came of it
	// other than the change itself: denied, expired, or approved but not made.
	"requested",
	"denied",
	"expired",
	"failed",
	// A share link's (§5.47), PostHog's "sharing enabled", "sharing disabled" and
	// "access token refreshed"; and its settings or passwords changed.
	"sharing_enabled",
	"sharing_disabled",
	"sharing_updated",
	"access_token_refreshed",
	// Plovent's: a preview link made for one of a flag's variants (API.md §5.46), which changes nothing.
	"previewed",
	// Plovent's: a flag marked graduated once a deploy without it was seen (§5.54), which changes nothing it serves.
	"graduated",
] as const;
/** What happened, as PostHog's activity names it where it has the verb. */
export type ActivityVerb = (typeof ACTIVITY_VERBS)[number];

/** The verbs of a change request's entries: none of them changes anything. */
export const REQUEST_VERBS: ReadonlySet<ActivityVerb> = new Set([
	"requested",
	"denied",
	"expired",
	"failed",
]);

/** Whether a change let more people see something, fewer, or neither. */
export type Exposure = "increase" | "decrease" | "none";

/** What an entry links, as the agent said: each a string the caller gave. */
export interface ActivityLinks {
	issue?: string;
	release?: string;
	recording?: string;
	/**
	 * A pull request or a commit: its URL, a commit as its writer names it, or
	 * one not pushed yet as `git:<commit>?branch=…&repo=…`.
	 */
	change?: string;
	/** The annotation made for it on the charts: the server's. */
	annotation?: string;
	/** The change request it asked, or answered (`changerequests.ts`): the server's. */
	request?: string;
	/**
	 * What a flag's change was made through, where something owns the flag:
	 * `survey/<id>` or `early_access_feature/<id>`; or `holdout/<id>`, a
	 * holdout's change written to a rule naming it. The server's.
	 */
	owner?: string;
}

export const LINK_KINDS = [
	"issue",
	"release",
	"recording",
	"change",
	"annotation",
	"request",
	"owner",
] as const;
/** The links only the server makes: never taken from what a caller sends. */
export const SERVER_LINKS: ReadonlySet<string> = new Set(["annotation", "request", "owner"]);

/** The longest `reason` kept: PostHog's intent header's. */
export const MAX_REASON = 500;
/** The longest client name kept. */
export const MAX_CLIENT = 64;
/** The longest link kept. */
export const MAX_LINK = 2048;

/** Who made a change and how: what the API knows of its caller, and what the caller said. */
export interface ActivityNote {
	principal: { id: string; label: string };
	/** The template of the credential that made it (API.md §3.2): a preset's name, `custom`, `full_access`, `system`. */
	template: string;
	/** Whether the project's limits held it: the credential's, not who was behind it. */
	limited: boolean;
	via: "api" | "mcp";
	tool?: string | undefined;
	/** The client's own claim of what it is: MCP's `clientInfo`. */
	client?: string | undefined;
	/** The agent's own claim of why. */
	reason?: string | undefined;
	links?: ActivityLinks | undefined;
	/** The Cloudflare Ray ID of the request: the join to Cloudflare's own logs. */
	request?: string | undefined;
	/** The entry this write puts back. */
	reverts?: number | undefined;
	/** The verb, where the store cannot tell it from the write: `rolled_out`, `enabled`, `disabled`, `reverted`. */
	activity?: ActivityVerb | undefined;
	/** The experiment a flag's change is for: its rollout set through the experiment. */
	experimentId?: number | undefined;
}

/** One change, as kept. */
export interface ActivityEntry {
	id: number;
	at: number;
	scope: ActivityScope;
	/** The flag's or the experiment's id, as a string. */
	item_id: string;
	/** The flag's key, or the experiment's name. */
	item_key: string;
	activity: ActivityVerb;
	principal: { id: string; label: string };
	template: string;
	limited: boolean;
	via: "api" | "mcp";
	tool: string | null;
	client: string | null;
	reason: string | null;
	links: ActivityLinks;
	experiment_id: number | null;
	request: string | null;
	exposure: Exposure;
	before_version: number | null;
	after_version: number | null;
	reverts: number | null;
	reverted_by: number | null;
	/** Whether it can be put back: wholly, partly, or not at all. */
	reversible: boolean | "partly";
	/** What putting it back cannot undo. */
	irreversible: string | null;
	/** The object before and after, whole, as kept: on one entry's read only. */
	before?: Record<string, unknown> | null;
	after?: Record<string, unknown> | null;
	/** An experiment's flag before and after, where the change wrote it. */
	flag_before?: Record<string, unknown> | null;
	flag_after?: Record<string, unknown> | null;
}

/** What an entry is made from: the change, and who made it. */
export interface ActivityDraft {
	at: number;
	scope: ActivityScope;
	item_id: string;
	item_key: string;
	activity: ActivityVerb;
	note: ActivityNote;
	before: Record<string, unknown> | null;
	after: Record<string, unknown> | null;
	flag_before?: Record<string, unknown> | null;
	flag_after?: Record<string, unknown> | null;
	before_version: number | null;
	after_version: number | null;
	experiment_id: number | null;
	/**
	 * Whom a cohort's change reaches, where the store tells it from the
	 * running flags that read the cohort (`ownereffect.ts`): none without.
	 */
	exposure?: Exposure | undefined;
}

/** A page of the record, newest first, filtered. */
export interface ActivityQuery {
	scope?: ActivityScope | undefined;
	item_id?: string | undefined;
	/** An experiment's changes, and its flag's made through it. */
	experiment_id?: number | undefined;
	principal?: string | undefined;
	/** Only changes the project's limits held, or only those they did not. */
	limited?: boolean | undefined;
	via?: "api" | "mcp" | undefined;
	/** Epoch ms, inclusive. */
	since?: number | undefined;
	/** Epoch ms, exclusive. */
	until?: number | undefined;
	/** Entries older than this id: the next page's cursor. */
	before_id?: number | undefined;
	limit: number;
}

/** What the agent policy reads of the record: counts over windows, and an item's last increase. */
export interface ActivityStats {
	/** When anyone last let more people see this item: what an increase waits on. */
	last_increase_at: number | null;
	/** Limited credentials' increases in the project over the last hour. */
	increases_last_hour: number;
	/** Limited credentials' flags and experiments made in the project over the last day. */
	creates_last_day: number;
}

/** Who made an object, and how far limited credentials may change it. */
export interface AgentAccess {
	/** `limited`: a limited credential made it, and they may change it within the policy. */
	owner: "limited" | "full";
	/** An object made with full access opened to limited credentials: `rollout`, its rollout and on/off only. */
	access: "none" | "rollout";
}

export type ActivityCall =
	| { op: "list"; query: ActivityQuery }
	| { op: "get"; id: number }
	| { op: "newer"; scope: ActivityScope; item_id: string; after_id: number }
	| { op: "stats"; scope: ActivityScope; item_id: string; now: number }
	| { op: "access"; scope: ActivityScope; item_id: string }
	| { op: "set_access"; scope: ActivityScope; item_id: string; access: AgentAccess["access"] }
	| { op: "link"; id: number; links: ActivityLinks }
	// Each principal the record holds, with the label it last wrote with: what seeds the
	// library's directory of principals, once (API.md §5.51).
	| { op: "principals" };

/** A principal the record holds: its id, the label of its newest entry, and when that was. */
export interface ActivityPrincipal {
	id: string;
	label: string;
	seen_at: number;
}

export type ActivityAnswer<C extends ActivityCall> = C extends { op: "principals" }
	? ActivityPrincipal[]
	: C extends { op: "list" }
		? { entries: ActivityEntry[]; next: number | null }
		: C extends { op: "get" }
			? ActivityEntry | null
			: C extends { op: "newer" }
				? ActivityEntry[]
				: C extends { op: "stats" }
					? ActivityStats
					: C extends { op: "access" }
						? AgentAccess
						: C extends { op: "set_access" }
							? AgentAccess
							: C extends { op: "link" }
								? ActivityEntry | null
								: never;

/** How many bytes the record keeps before its oldest entries move or go: a tenth of an object's 10 GB. */
export const ACTIVITY_BUDGET_BYTES = 1_000_000_000;
/** What pruning or archiving brings it down to, so it does not run on every write once full. */
export const PRUNED_TO = 0.9;
/**
 * Where the record is archived, how far past its budget it may grow while
 * the archive is behind: past this, the oldest go, as they would with none.
 */
export const ARCHIVING_CEILING = 2;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// ---------------------------------------------------------------------------
// What a change did.

/**
 * Each rule's share of the people it reaches, by its id: none of them when the
 * flag is off. A rule with no id yet, as a flag about to be made sends its
 * rules, is told apart by its place, so no rule's share stands in for another's.
 */
export function sharesOf(flag: { active?: unknown; deleted?: unknown; filters?: unknown } | null) {
	const shares = new Map<string, number>();
	if (!flag || flag.active === false || flag.deleted === true) return shares;
	const filters = flag.filters as Partial<Config> | undefined;
	for (const [place, rule] of (filters?.rules ?? []).entries()) {
		shares.set((rule as { id?: string }).id ?? `#${place}`, shareOf(rule));
	}
	return shares;
}

function shareOf(rule: Rule): number {
	if (rule.rule_type === "targeted_release") return 100;
	if (rule.rule_type === "experiment" && rule.paused) return 0;
	return typeof rule.rollout_percentage === "number" ? rule.rollout_percentage : 100;
}

/** Whether a value is on, as `flag_evaluates_to` reads one: anything but `false` and none. */
const isOn = (value: unknown): boolean => value !== false && value !== null && value !== undefined;

/**
 * The most of its people a flag could give a value that is on, a percentage:
 * what its rules reach together, each one's misses going on to the next where
 * it says so, and whoever no rule decides where its default is on. Whom a
 * rule targets is not counted, so each is taken to target everyone or no one,
 * whichever reaches more; a rule giving what is off is passed by, as lowering
 * it would leave it. None of them when the flag is off.
 */
export function reachOf(
	flag: { active?: unknown; deleted?: unknown; filters?: unknown } | null,
): number {
	if (!flag || flag.active === false || flag.deleted === true) return 0;
	const filters = flag.filters as Partial<Config> | null | undefined;
	const fallback = isOn(filters?.default_value) ? 1 : 0;
	const rules: Rule[] = Array.isArray(filters?.rules) ? filters.rules : [];
	let reach = fallback;
	for (const rule of [...rules].reverse()) {
		if (rule === null || typeof rule !== "object") continue;
		if (rule.rule_type !== "experiment" && !isOn(rule.value)) continue;
		const share = shareOf(rule) / 100;
		const taken = Number.isFinite(share) ? Math.min(Math.max(share, 0), 1) : 1;
		const paused = rule.rule_type === "experiment" && rule.paused;
		const missed =
			rule.rule_type !== "targeted_release" && !paused && rule.on_rollout_miss === "continue"
				? reach
				: fallback;
		reach = Math.max(reach, taken + (1 - taken) * missed);
	}
	return Math.round(reach * 10_000) / 100;
}

/**
 * Whether a flag's change let more people see it, fewer, or neither: a rule
 * reaching more of its people, a new rule reaching any, or the flag turned on,
 * is more; any of those the other way, with none more, is fewer. Targeting is
 * neither: who a rule targets is not how many of them it reaches.
 */
export function flagExposure(
	before: { active?: unknown; deleted?: unknown; filters?: unknown } | null,
	after: { active?: unknown; deleted?: unknown; filters?: unknown } | null,
): Exposure {
	const was = sharesOf(before);
	const is = sharesOf(after);
	let more = false;
	let fewer = false;
	for (const [id, share] of is) {
		const prior = was.get(id) ?? 0;
		if (share > prior) more = true;
		else if (share < prior) fewer = true;
	}
	for (const [id, share] of was) if (!is.has(id) && share > 0) fewer = true;
	return more ? "increase" : fewer ? "decrease" : "none";
}

/**
 * A running experiment's split, its variants other than the control: more
 * of those it enrolls sent to them is more, fewer is fewer. A draft's or a
 * stopped flag's splits no one.
 */
export function splitExposure(
	flagBefore: Record<string, unknown> | null,
	flagAfter: Record<string, unknown> | null,
): Exposure {
	if (flagBefore?.active !== true || flagAfter?.active !== true) return "none";
	const weights = (flag: Record<string, unknown>) => {
		const out = new Map<string, number>();
		for (const rule of (flag.filters as Partial<Config> | undefined)?.rules ?? []) {
			if (rule.rule_type !== "experiment" || rule.paused) continue;
			for (const variant of rule.variants ?? []) {
				if (variant.key !== "control") out.set(`${rule.id}/${variant.key}`, variant.weight);
			}
		}
		return out;
	};
	const was = weights(flagBefore);
	const is = weights(flagAfter);
	let fewer = false;
	for (const [key, weight] of is) {
		const prior = was.get(key) ?? 0;
		if (weight > prior) return "increase";
		if (weight < prior) fewer = true;
	}
	for (const [key, weight] of was) if (!is.has(key) && weight > 0) fewer = true;
	return fewer ? "decrease" : "none";
}

/** An experiment's change: by its flag where the change wrote it, else by what it did. */
export function experimentExposure(
	activity: ActivityVerb,
	flagBefore: Record<string, unknown> | null | undefined,
	flagAfter: Record<string, unknown> | null | undefined,
): Exposure {
	if (flagBefore !== undefined && flagAfter !== undefined && (flagBefore || flagAfter)) {
		const seen = flagExposure(flagBefore ?? null, flagAfter ?? null);
		if (seen !== "none") return seen;
		// The same people enrolled, split otherwise: a web experiment's shares moved while it runs.
		const split = splitExposure(flagBefore ?? null, flagAfter ?? null);
		if (split !== "none") return split;
	}
	if (
		activity === "launched" ||
		activity === "resumed" ||
		activity === "shipped" ||
		activity === "variant_restored"
	)
		return "increase";
	if (activity === "paused" || activity === "variant_cut") return "decrease";
	return "none";
}

/**
 * Whether a change can be put back, and what putting it back cannot undo
 * (design §7). A flag something owns follows its owner: its change is put
 * back by changing the owner back, never by itself.
 */
export function reversibility(
	scope: ActivityScope,
	activity: ActivityVerb,
	exposure: Exposure,
	owner?: string,
): { reversible: boolean | "partly"; irreversible: string | null } {
	if (REQUEST_VERBS.has(activity)) {
		return {
			reversible: false,
			irreversible: "A request changes nothing: what came of it is its own entry.",
		};
	}
	if (activity === "previewed") {
		return {
			reversible: false,
			irreversible:
				"A preview link changes nothing and is not taken back: it shows its variant to whoever opens it until it lapses.",
		};
	}
	if (activity === "graduated") {
		return {
			reversible: false,
			irreversible:
				"A graduation changes nothing the flag serves: its code no longer reads the flag, and the flag answers its value until it is archived.",
		};
	}
	if (scope === "Skill") {
		return {
			reversible: false,
			irreversible:
				"A skill's versions are its history: publish the one before again to put it back.",
		};
	}
	if (scope === "Destination") {
		return {
			reversible: false,
			irreversible:
				"A destination is put back by changing it back, or turned off: what it sent stays sent.",
		};
	}
	if (scope === "ProjectSecretAPIKey") {
		return {
			reversible: false,
			irreversible:
				activity === "deleted"
					? "A revoked proxy secret is gone for good: issue another, and set it on the proxy's host."
					: "An issued proxy secret is revoked, not put back: DELETE /v0/tokens/{id} by its id.",
		};
	}
	if (scope === "Link") {
		return {
			reversible: false,
			irreversible:
				"A link is put back by changing it back: PATCH /v0/links/{id}. Whoever followed it meanwhile went where it pointed.",
		};
	}
	if (scope === "Project") {
		return {
			reversible: false,
			irreversible:
				"A budget is put back by setting it again: PATCH /v0/project/budget, a raise by a limited credential asked of a person.",
		};
	}
	if (DEFINITION_SCOPES.includes(scope)) {
		// What was written is written again: its making forgotten, its forgetting made again.
		return { reversible: true, irreversible: null };
	}
	if (SHARE_SCOPES.includes(scope)) {
		return {
			reversible: false,
			irreversible:
				"A share link is changed back by changing it: a rotated token is never brought back, and who saw the link while it was on has seen it.",
		};
	}
	if (scope === "FeatureFlag" && owner !== undefined) {
		return {
			reversible: false,
			irreversible: owner.startsWith("survey/")
				? "A survey's flags follow the survey: change the survey back, and its flags go with it."
				: owner.startsWith("holdout/")
					? "A holdout's share is every rule's that names it: change the holdout back, and its rules go with it."
					: "An early access feature's flag follows its stage: change the feature back, and its flag goes with it.",
		};
	}
	if (scope === "Cohort") {
		if (activity === "created") {
			return {
				reversible: false,
				irreversible: "A made cohort is deleted, not put back: flags may read it now.",
			};
		}
		if (activity === "deleted") {
			return {
				reversible: false,
				irreversible:
					"A deleted cohort's static people are gone, and its id is never named again: it is made again, not put back.",
			};
		}
		if (activity === "members_added" || activity === "members_removed") {
			return {
				reversible: false,
				irreversible:
					"A static cohort's people are taken out or added again, not put back: each is on their own person.",
			};
		}
		return {
			reversible: true,
			irreversible:
				exposure === "none" ? null : "Whom the flags reading it served while it held stay served.",
		};
	}
	const served =
		exposure === "none" ? null : "Who was served the flag while the change held stays served.";
	if (scope === "FeatureFlag") {
		if (activity === "deleted")
			return { reversible: false, irreversible: "A deleted flag is made again, not put back." };
		return { reversible: true, irreversible: served };
	}
	switch (activity) {
		case "deleted":
			return {
				reversible: false,
				irreversible:
					"A deleted web experiment is gone, its points with it: it is made again, not put back.",
			};
		case "ended":
			return {
				reversible: false,
				irreversible: "An ended experiment stays ended: its end date and conclusion stand.",
			};
		case "reset":
			return { reversible: false, irreversible: "A reset drops the experiment's points." };
		case "updated":
			return {
				reversible: false,
				irreversible: "An experiment's edit is undone by editing it back.",
			};
		case "launched":
			return {
				reversible: "partly",
				irreversible:
					"Putting a launch back pauses the experiment: its start date, points and exposures stay.",
			};
		case "shipped":
			return {
				reversible: "partly",
				irreversible:
					"Putting a ship back restores the flag's split; the experiment stays ended, and who was served the shipped variant stays served.",
			};
		case "variant_cut":
			return {
				reversible: false,
				irreversible:
					"A variant its guardrails cut is restored through them (`restore`), a person's to decide: who was shown the control since stays so.",
			};
		case "variant_restored":
			return {
				reversible: false,
				irreversible:
					"A restored variant is cut again only by its guardrails, or ended with the experiment.",
			};
		case "reweighted":
			return {
				reversible: false,
				irreversible:
					"A bandit's version stays its own people's split: its next update moves it, or pausing the bandit holds it.",
			};
		default:
			return { reversible: true, irreversible: served };
	}
}

const FIELDS_COMPARED = [
	"name",
	"active",
	"filters",
	"deleted",
	"evaluation_runtime",
	"evaluation_contexts",
	"agent_access",
	"description",
	"start_date",
	"end_date",
	"archived",
	"conclusion",
	"conclusion_comment",
	"metrics",
	"metrics_secondary",
	"holdout_id",
	"tags",
	"cut_variants",
	// A share link's (§5.47).
	"enabled",
	"access_token_suffix",
	"settings",
	"password_required",
	"passwords",
	// A written definition's (API.md §4.6): `description` and `tags` above.
	"verified",
	"verified_at",
	"verified_by",
	"hidden",
	"owner",
	"primary_property",
	"property_type",
] as const;

/** PostHog's `Change`s: each field that differs, before and after, worked out from the snapshots. */
export function changesOf(
	before: Record<string, unknown> | null | undefined,
	after: Record<string, unknown> | null | undefined,
): { field: string; before: unknown; after: unknown }[] {
	const changes: { field: string; before: unknown; after: unknown }[] = [];
	for (const field of FIELDS_COMPARED) {
		const was = before?.[field];
		const is = after?.[field];
		if (was === undefined && is === undefined) continue;
		if (JSON.stringify(was) !== JSON.stringify(is))
			changes.push({ field, before: was ?? null, after: is ?? null });
	}
	return changes;
}

/** The verb for an experiment's lifecycle change. */
export function lifecycleVerb(action: string): ActivityVerb {
	switch (action) {
		case "launch":
			return "launched";
		case "pause":
			return "paused";
		case "resume":
			return "resumed";
		case "end":
			return "ended";
		case "ship_variant":
			return "shipped";
		case "reset":
			return "reset";
		case "archive":
			return "archived";
		case "unarchive":
			return "unarchived";
		case "cut_variants":
			return "variant_cut";
		case "restore_variants":
			return "variant_restored";
		case "bandit_version":
			return "reweighted";
		default:
			return "updated";
	}
}

/**
 * What an experiment's entry keeps of it: the document as stored, a
 * bandit's versions but its last two, with how many there are, so an
 * hourly update's entry stays the size of one.
 */
export const experimentSnapshot = (experiment: StoredExperiment | null) => {
	if (!experiment) return null;
	const kept = structuredClone(experiment) as unknown as Record<string, unknown>;
	const bandit = experiment.bandit;
	if (bandit && bandit.versions.length > 2) {
		kept.bandit = {
			...structuredClone(bandit),
			versions: structuredClone(bandit.versions.slice(-2)),
			version_count: bandit.versions.length,
		};
	}
	return kept;
};

/** A note's text cut to what is kept, and its links checked for shape. */
export function cleanNote(note: ActivityNote): ActivityNote {
	const links: ActivityLinks = {};
	for (const kind of LINK_KINDS) {
		const value = note.links?.[kind];
		if (typeof value === "string" && value.trim() !== "")
			links[kind] = value.trim().slice(0, MAX_LINK);
	}
	return {
		...note,
		...(note.reason === undefined ? {} : { reason: note.reason.slice(0, MAX_REASON) }),
		...(note.client === undefined ? {} : { client: note.client.slice(0, MAX_CLIENT) }),
		links,
	};
}

/** An entry made from its draft, before it is kept: what both stores keep. */
export function entryOf(id: number, draft: ActivityDraft): ActivityEntry {
	const note = cleanNote(draft.note);
	// Who a cohort's change reaches is its readers', which the store tells where it can.
	const exposure =
		draft.scope === "FeatureFlag"
			? // A flag made on for whoever no rule decides reaches them, whatever its rules' shares say.
				draft.before === null && note.links?.owner === undefined && reachOf(draft.after) > 0
				? "increase"
				: flagExposure(draft.before, draft.after)
			: draft.scope === "Cohort" ||
				  draft.scope === "Skill" ||
				  draft.scope === "Destination" ||
				  draft.scope === "Alert" ||
				  draft.scope === "ProjectSecretAPIKey" ||
				  draft.scope === "Link" ||
				  SHARE_SCOPES.includes(draft.scope) ||
				  DEFINITION_SCOPES.includes(draft.scope)
				? (draft.exposure ?? "none")
				: experimentExposure(draft.activity, draft.flag_before, draft.flag_after);
	const { reversible, irreversible } = reversibility(
		draft.scope,
		draft.activity,
		exposure,
		note.links?.owner,
	);
	return {
		id,
		at: draft.at,
		scope: draft.scope,
		item_id: draft.item_id,
		item_key: draft.item_key,
		activity: draft.activity,
		principal: { id: note.principal.id, label: note.principal.label },
		template: note.template,
		limited: note.limited,
		via: note.via,
		tool: note.tool ?? null,
		client: note.client ?? null,
		reason: note.reason ?? null,
		links: note.links ?? {},
		experiment_id: draft.experiment_id ?? note.experimentId ?? null,
		request: note.request ?? null,
		exposure,
		before_version: draft.before_version,
		after_version: draft.after_version,
		reverts: note.reverts ?? null,
		reverted_by: null,
		reversible,
		irreversible,
		before: draft.before,
		after: draft.after,
		...(draft.flag_before === undefined ? {} : { flag_before: draft.flag_before }),
		...(draft.flag_after === undefined ? {} : { flag_after: draft.flag_after }),
	};
}

/** An entry without its snapshots: what a list answers. */
export function summaryOf(entry: ActivityEntry): ActivityEntry {
	const { before: _b, after: _a, flag_before: _fb, flag_after: _fa, ...rest } = entry;
	return rest;
}

/** Whether an entry is one a page of the record asks for. */
export function matches(entry: ActivityEntry, query: ActivityQuery): boolean {
	return (
		(query.scope === undefined || entry.scope === query.scope) &&
		(query.item_id === undefined || entry.item_id === query.item_id) &&
		(query.experiment_id === undefined || entry.experiment_id === query.experiment_id) &&
		(query.principal === undefined || entry.principal.id === query.principal) &&
		(query.limited === undefined || entry.limited === query.limited) &&
		(query.via === undefined || entry.via === query.via) &&
		(query.since === undefined || entry.at >= query.since) &&
		(query.until === undefined || entry.at < query.until) &&
		(query.before_id === undefined || entry.id < query.before_id)
	);
}

const sizeOf = (value: unknown) =>
	value === undefined || value === null
		? 0
		: new TextEncoder().encode(JSON.stringify(value)).length;

// ---------------------------------------------------------------------------
// In memory: what the API's own tests stand on.

/** The record in memory, as `MemoryFlagStore` keeps it. */
export class MemoryActivity {
	private entries: ActivityEntry[] = [];
	private nextId = 1;
	private access = new Map<string, AgentAccess>();
	private readonly budget: number;
	/**
	 * The entries moved past the budget, as the object moves them to R2:
	 * kept, and read as the object reads its archive. Absent, they go.
	 */
	private readonly archived: ActivityEntry[] | null;

	constructor(budget = ACTIVITY_BUDGET_BYTES, options: { archive?: boolean } = {}) {
		this.budget = budget;
		this.archived = options.archive ? [] : null;
	}

	/** How many entries the archive holds: what a test reads. */
	get archivedCount(): number {
		return this.archived?.length ?? 0;
	}

	/** Keeps a change's entry; marks the entry it puts back. */
	record(draft: ActivityDraft): ActivityEntry {
		const entry = entryOf(this.nextId++, draft);
		this.entries.push(structuredClone(entry));
		if (entry.reverts !== null) {
			const reverted =
				this.entries.find((one) => one.id === entry.reverts) ??
				this.archived?.find((one) => one.id === entry.reverts);
			if (reverted) reverted.reverted_by = entry.id;
		}
		if (draft.note.limited && draft.activity === "created") {
			this.access.set(`${draft.scope}/${draft.item_id}`, { owner: "limited", access: "none" });
		}
		this.prune();
		return summaryOf(entry);
	}

	/** Marks something a limited credential made, which a write to another object made with it. */
	own(scope: ActivityScope, itemId: string): void {
		const key = `${scope}/${itemId}`;
		this.access.set(key, { owner: "limited", access: this.access.get(key)?.access ?? "none" });
	}

	call<C extends ActivityCall>(call: C): ActivityAnswer<C> {
		return structuredClone(this.answer(call)) as ActivityAnswer<C>;
	}

	private answer(call: ActivityCall): unknown {
		switch (call.op) {
			case "list": {
				// The archive's entries are older than every one kept: the page runs on into them.
				const found = [...this.entries, ...(this.archived ?? [])]
					.filter((entry) => matches(entry, call.query))
					.sort((a, b) => b.id - a.id);
				const page = found.slice(0, call.query.limit).map(summaryOf);
				const next = found.length > call.query.limit ? (page.at(-1)?.id ?? null) : null;
				return { entries: page, next };
			}
			case "get":
				return (
					this.entries.find((entry) => entry.id === call.id) ??
					this.archived?.find((entry) => entry.id === call.id) ??
					null
				);
			case "newer":
				return this.entries
					.filter(
						(entry) =>
							entry.scope === call.scope &&
							entry.item_id === call.item_id &&
							entry.id > call.after_id,
					)
					.sort((a, b) => b.id - a.id)
					.map(summaryOf);
			case "stats":
				return statsOf(this.entries, call.scope, call.item_id, call.now);
			case "access":
				return (
					this.access.get(`${call.scope}/${call.item_id}`) ?? { owner: "full", access: "none" }
				);
			case "set_access": {
				const key = `${call.scope}/${call.item_id}`;
				const now = {
					owner: this.access.get(key)?.owner ?? "full",
					access: call.access,
				} as const;
				this.access.set(key, now);
				return now;
			}
			case "link": {
				const entry = this.entries.find((one) => one.id === call.id);
				if (!entry) return null;
				entry.links = { ...entry.links, ...cleanNote({ ...NOBODY, links: call.links }).links };
				return summaryOf(entry);
			}
			case "principals": {
				const newest = new Map<string, ActivityPrincipal>();
				for (const entry of this.entries) {
					const { id, label } = entry.principal;
					const kept = newest.get(id);
					if (id !== "" && (!kept || entry.at >= kept.seen_at))
						newest.set(id, { id, label, seen_at: entry.at });
				}
				return [...newest.values()];
			}
		}
	}

	/** Past the budget, the oldest move to the archive, or go where there is none. */
	private prune(): void {
		let total = this.entries.reduce((sum, entry) => sum + sizeOf(entry), 0);
		if (total <= this.budget) return;
		while (this.entries.length > 1 && total > this.budget * PRUNED_TO) {
			const gone = this.entries.shift() as ActivityEntry;
			this.archived?.push(gone);
			total -= sizeOf(gone);
		}
	}
}

/** A note with nobody behind it: only to clean links with. */
const NOBODY: ActivityNote = {
	principal: { id: "", label: "" },
	template: "system",
	limited: false,
	via: "api",
};

function statsOf(
	entries: readonly ActivityEntry[],
	scope: ActivityScope,
	itemId: string,
	now: number,
): ActivityStats {
	let last: number | null = null;
	let increases = 0;
	let creates = 0;
	for (const entry of entries) {
		if (entry.scope === scope && entry.item_id === itemId && entry.exposure === "increase") {
			last = last === null ? entry.at : Math.max(last, entry.at);
		}
		if (entry.limited && entry.exposure === "increase" && entry.at > now - HOUR_MS) increases++;
		if (
			entry.limited &&
			entry.activity === "created" &&
			POLICY_SCOPES.includes(entry.scope) &&
			entry.at > now - DAY_MS
		) {
			creates++;
		}
	}
	return { last_increase_at: last, increases_last_hour: increases, creates_last_day: creates };
}

// ---------------------------------------------------------------------------
// In the flags object's SQLite.

export const ACTIVITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS activity (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	at INTEGER NOT NULL,
	scope TEXT NOT NULL,
	item_id TEXT NOT NULL,
	item_key TEXT NOT NULL,
	activity TEXT NOT NULL,
	principal_id TEXT NOT NULL,
	principal_label TEXT NOT NULL,
	template TEXT NOT NULL,
	limited INTEGER NOT NULL,
	via TEXT NOT NULL,
	tool TEXT,
	client TEXT,
	reason TEXT,
	links TEXT NOT NULL,
	experiment_id INTEGER,
	request TEXT,
	exposure TEXT NOT NULL,
	before_version INTEGER,
	after_version INTEGER,
	reverts INTEGER,
	reverted_by INTEGER,
	reversible TEXT NOT NULL,
	irreversible TEXT,
	bytes INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_item ON activity (scope, item_id, id);
CREATE INDEX IF NOT EXISTS activity_at ON activity (at);
CREATE TABLE IF NOT EXISTS activity_snapshots (
	entry INTEGER NOT NULL,
	side TEXT NOT NULL,
	json TEXT NOT NULL,
	PRIMARY KEY (entry, side)
);
CREATE TABLE IF NOT EXISTS activity_total (one INTEGER PRIMARY KEY CHECK (one = 1), bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS agent_access (
	scope TEXT NOT NULL,
	item_id TEXT NOT NULL,
	owner TEXT NOT NULL,
	access TEXT NOT NULL,
	PRIMARY KEY (scope, item_id)
);
CREATE TABLE IF NOT EXISTS activity_archive (
	first_id INTEGER PRIMARY KEY,
	last_id INTEGER NOT NULL,
	at_from INTEGER NOT NULL,
	at_to INTEGER NOT NULL,
	entries INTEGER NOT NULL,
	bytes INTEGER NOT NULL,
	key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS activity_archive_marks (
	id INTEGER PRIMARY KEY,
	reverted_by INTEGER,
	links TEXT
);
`;

export interface ActivityRow extends Record<string, SqlStorageValue> {
	id: number;
	at: number;
	scope: string;
	item_id: string;
	item_key: string;
	activity: string;
	principal_id: string;
	principal_label: string;
	template: string;
	limited: number;
	via: string;
	tool: string | null;
	client: string | null;
	reason: string | null;
	links: string;
	experiment_id: number | null;
	request: string | null;
	exposure: string;
	before_version: number | null;
	after_version: number | null;
	reverts: number | null;
	reverted_by: number | null;
	reversible: string;
	irreversible: string | null;
	bytes: number;
}

export function rowEntry(row: ActivityRow): ActivityEntry {
	return {
		id: row.id,
		at: row.at,
		scope: row.scope as ActivityScope,
		item_id: row.item_id,
		item_key: row.item_key,
		activity: row.activity as ActivityVerb,
		principal: { id: row.principal_id, label: row.principal_label },
		template: row.template,
		limited: row.limited === 1,
		via: row.via as "api" | "mcp",
		tool: row.tool,
		client: row.client,
		reason: row.reason,
		links: JSON.parse(row.links) as ActivityLinks,
		experiment_id: row.experiment_id,
		request: row.request,
		exposure: row.exposure as Exposure,
		before_version: row.before_version,
		after_version: row.after_version,
		reverts: row.reverts,
		reverted_by: row.reverted_by,
		reversible: row.reversible === "partly" ? "partly" : row.reversible === "true",
		irreversible: row.irreversible,
	};
}

const SIDES = ["before", "after", "flag_before", "flag_after"] as const;

/**
 * Keeps a change's entry in the object's SQLite. Called in the same
 * synchronous stretch as the change's own write, so the two are kept together
 * or not at all.
 */
export function recordActivity(
	sql: SqlStorage,
	draft: ActivityDraft,
	budget = ACTIVITY_BUDGET_BYTES,
	/** Whether the object archives its oldest entries (`activityarchive.ts`), rather than dropping them. */
	archiving = false,
): ActivityEntry {
	const made = entryOf(0, draft);
	const snapshots = SIDES.flatMap((side) => {
		const value = made[side];
		return value === undefined || value === null ? [] : [[side, JSON.stringify(value)] as const];
	});
	const bytes =
		snapshots.reduce((sum, [, json]) => sum + new TextEncoder().encode(json).length, 0) + 512;
	const id = sql
		.exec<{ id: number }>(
			`INSERT INTO activity (at, scope, item_id, item_key, activity, principal_id, principal_label,
			 template, limited, via, tool, client, reason, links, experiment_id, request, exposure,
			 before_version, after_version, reverts, reverted_by, reversible, irreversible, bytes)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?) RETURNING id`,
			made.at,
			made.scope,
			made.item_id,
			made.item_key,
			made.activity,
			made.principal.id,
			made.principal.label,
			made.template,
			made.limited ? 1 : 0,
			made.via,
			made.tool,
			made.client,
			made.reason,
			JSON.stringify(made.links),
			made.experiment_id,
			made.request,
			made.exposure,
			made.before_version,
			made.after_version,
			made.reverts,
			String(made.reversible),
			made.irreversible,
			bytes,
		)
		.one().id;
	for (const [side, json] of snapshots) {
		sql.exec("INSERT INTO activity_snapshots (entry, side, json) VALUES (?, ?, ?)", id, side, json);
	}
	if (made.reverts !== null) {
		const marked = sql.exec(
			"UPDATE activity SET reverted_by = ? WHERE id = ?",
			id,
			made.reverts,
		).rowsWritten;
		// An archived entry put back: its archive holds it as it was, a mark what changed since.
		if (marked === 0) {
			sql.exec(
				`INSERT INTO activity_archive_marks (id, reverted_by) VALUES (?, ?)
				 ON CONFLICT (id) DO UPDATE SET reverted_by = excluded.reverted_by`,
				made.reverts,
				id,
			);
		}
	}
	if (made.limited && made.activity === "created") ownAgent(sql, made.scope, made.item_id);
	sql.exec(
		`INSERT INTO activity_total (one, bytes) VALUES (1, ?)
		 ON CONFLICT (one) DO UPDATE SET bytes = bytes + excluded.bytes`,
		bytes,
	);
	pruneActivity(sql, archiving ? budget * ARCHIVING_CEILING : budget);
	return summaryOf({ ...made, id });
}

/** The bytes the record keeps now, its snapshots with it. */
export function activityBytes(sql: SqlStorage): number {
	return sql.exec<{ bytes: number }>("SELECT bytes FROM activity_total").toArray()[0]?.bytes ?? 0;
}

/** Entries whole, their snapshots with them, from `first` to `last` ids, oldest first. */
export function entriesBetween(sql: SqlStorage, first: number, last: number): ActivityEntry[] {
	const entries = sql
		.exec<ActivityRow>("SELECT * FROM activity WHERE id BETWEEN ? AND ? ORDER BY id", first, last)
		.toArray()
		.map(rowEntry);
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	for (const snapshot of sql
		.exec<{ entry: number; side: string; json: string }>(
			"SELECT entry, side, json FROM activity_snapshots WHERE entry BETWEEN ? AND ?",
			first,
			last,
		)
		.toArray()) {
		const entry = byId.get(snapshot.entry);
		if (entry) entry[snapshot.side as (typeof SIDES)[number]] = JSON.parse(snapshot.json);
	}
	for (const entry of entries) {
		entry.before ??= null;
		entry.after ??= null;
	}
	return entries;
}

/** Marks something a limited credential made, which a write to another object made with it. */
export function ownAgent(sql: SqlStorage, scope: ActivityScope, itemId: string): void {
	sql.exec(
		`INSERT INTO agent_access (scope, item_id, owner, access) VALUES (?, ?, 'limited', 'none')
		 ON CONFLICT (scope, item_id) DO UPDATE SET owner = 'limited'`,
		scope,
		itemId,
	);
}

/** The oldest entries gone, a batch at a time, while the record is past its budget. */
function pruneActivity(sql: SqlStorage, budget: number): void {
	let total =
		sql.exec<{ bytes: number }>("SELECT bytes FROM activity_total").toArray()[0]?.bytes ?? 0;
	if (total <= budget) return;
	for (let round = 0; round < 100 && total > budget * PRUNED_TO; round++) {
		const batch = sql
			.exec<{ id: number; bytes: number }>("SELECT id, bytes FROM activity ORDER BY id LIMIT 100")
			.toArray();
		if (batch.length <= 1) break;
		const last = (batch.at(-1) as { id: number }).id;
		sql.exec("DELETE FROM activity_snapshots WHERE entry <= ?", last);
		sql.exec("DELETE FROM activity WHERE id <= ?", last);
		total -= batch.reduce((sum, row) => sum + row.bytes, 0);
	}
	sql.exec("UPDATE activity_total SET bytes = ? WHERE one = 1", Math.max(0, total));
}

/** Answers a call on the record from the object's SQLite. */
export function activityCall<C extends ActivityCall>(sql: SqlStorage, call: C): ActivityAnswer<C> {
	return answerFromSql(sql, call) as ActivityAnswer<C>;
}

function answerFromSql(sql: SqlStorage, call: ActivityCall): unknown {
	switch (call.op) {
		case "list": {
			const { query } = call;
			const where: string[] = [];
			const args: SqlStorageValue[] = [];
			const add = (clause: string, value: SqlStorageValue) => {
				where.push(clause);
				args.push(value);
			};
			if (query.scope !== undefined) add("scope = ?", query.scope);
			if (query.item_id !== undefined) add("item_id = ?", query.item_id);
			if (query.experiment_id !== undefined) add("experiment_id = ?", query.experiment_id);
			if (query.principal !== undefined) add("principal_id = ?", query.principal);
			if (query.limited !== undefined) add("limited = ?", query.limited ? 1 : 0);
			if (query.via !== undefined) add("via = ?", query.via);
			if (query.since !== undefined) add("at >= ?", query.since);
			if (query.until !== undefined) add("at < ?", query.until);
			if (query.before_id !== undefined) add("id < ?", query.before_id);
			const rows = sql
				.exec<ActivityRow>(
					`SELECT * FROM activity ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
					 ORDER BY id DESC LIMIT ?`,
					...args,
					query.limit + 1,
				)
				.toArray();
			const page = rows.slice(0, query.limit).map(rowEntry);
			return { entries: page, next: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null };
		}
		case "get": {
			const row = sql
				.exec<ActivityRow>("SELECT * FROM activity WHERE id = ?", call.id)
				.toArray()[0];
			if (!row) return null;
			const entry = rowEntry(row);
			for (const snapshot of sql
				.exec<{ side: string; json: string }>(
					"SELECT side, json FROM activity_snapshots WHERE entry = ?",
					call.id,
				)
				.toArray()) {
				entry[snapshot.side as (typeof SIDES)[number]] = JSON.parse(snapshot.json);
			}
			entry.before ??= null;
			entry.after ??= null;
			return entry;
		}
		case "newer":
			return sql
				.exec<ActivityRow>(
					"SELECT * FROM activity WHERE scope = ? AND item_id = ? AND id > ? ORDER BY id DESC LIMIT 100",
					call.scope,
					call.item_id,
					call.after_id,
				)
				.toArray()
				.map(rowEntry);
		case "stats": {
			const last = sql
				.exec<{ at: number | null }>(
					"SELECT MAX(at) AS at FROM activity WHERE scope = ? AND item_id = ? AND exposure = 'increase'",
					call.scope,
					call.item_id,
				)
				.toArray()[0]?.at;
			const increases = sql
				.exec<{ n: number }>(
					"SELECT COUNT(*) AS n FROM activity WHERE limited = 1 AND exposure = 'increase' AND at > ?",
					call.now - HOUR_MS,
				)
				.one().n;
			const creates = sql
				.exec<{ n: number }>(
					"SELECT COUNT(*) AS n FROM activity WHERE limited = 1 AND activity = 'created' AND scope IN ('FeatureFlag', 'Experiment') AND at > ?",
					call.now - DAY_MS,
				)
				.one().n;
			return {
				last_increase_at: last ?? null,
				increases_last_hour: increases,
				creates_last_day: creates,
			} satisfies ActivityStats;
		}
		case "access": {
			const row = sql
				.exec<{ owner: string; access: string }>(
					"SELECT owner, access FROM agent_access WHERE scope = ? AND item_id = ?",
					call.scope,
					call.item_id,
				)
				.toArray()[0];
			return row
				? ({ owner: row.owner, access: row.access } as AgentAccess)
				: ({ owner: "full", access: "none" } satisfies AgentAccess);
		}
		case "set_access": {
			sql.exec(
				`INSERT INTO agent_access (scope, item_id, owner, access) VALUES (?, ?, 'full', ?)
				 ON CONFLICT (scope, item_id) DO UPDATE SET access = excluded.access`,
				call.scope,
				call.item_id,
				call.access,
			);
			return answerFromSql(sql, { op: "access", scope: call.scope, item_id: call.item_id });
		}
		case "link": {
			const row = sql
				.exec<ActivityRow>("SELECT * FROM activity WHERE id = ?", call.id)
				.toArray()[0];
			if (!row) return null;
			const links = {
				...(JSON.parse(row.links) as ActivityLinks),
				...cleanNote({ ...NOBODY, links: call.links }).links,
			};
			sql.exec("UPDATE activity SET links = ? WHERE id = ?", JSON.stringify(links), call.id);
			return rowEntry({ ...row, links: JSON.stringify(links) });
		}
		case "principals":
			// SQLite takes the bare columns from the row `MAX` chose: each principal's newest label.
			return sql
				.exec<{ id: string; label: string; seen_at: number }>(
					`SELECT principal_id AS id, principal_label AS label, MAX(at) AS seen_at
					 FROM activity WHERE principal_id <> '' GROUP BY principal_id`,
				)
				.toArray()
				.map((row) => ({ id: row.id, label: row.label, seen_at: row.seen_at }));
	}
}
