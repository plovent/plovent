/**
 * What a token may do. Written as PostHog writes its scopes: `object:read` or
 * `object:write`, a `write` includes the `read`, and `*` is everything. Where
 * PostHog has the object, the name is PostHog's. API.md §3.2.
 */

export const SCOPES = [
	"query:read",
	"event:read",
	"person:read",
	"person:write",
	"sql:read",
	"token:write",
	"feature_flag:read",
	"feature_flag:write",
	"cohort:read",
	"cohort:write",
	"action:read",
	"action:write",
	"group:read",
	"group:write",
	"session_recording:read",
	"session_recording:write",
	"project:read",
	"project:write",
	"budget:write",
	"ingestion_warning:read",
	"heatmap:read",
	"survey:read",
	"survey:write",
	"early_access_feature:read",
	"early_access_feature:write",
	"experiment:read",
	"experiment:write",
	"activity_log:read",
	"change_request:write",
	"error_tracking:read",
	"error_tracking:write",
	"llm_analytics:read",
	"llm_analytics:write",
	"evaluation:read",
	"evaluation:write",
	"llm_provider_key:read",
	"llm_provider_key:write",
	"hog_function:read",
	"hog_function:write",
	"batch_export:read",
	"batch_export:write",
	"integration:read",
	"integration:write",
	"external_data_source:read",
	"external_data_source:write",
	"insight:read",
	"insight:write",
	"dashboard:read",
	"dashboard:write",
	"alert:read",
	"alert:write",
	"subscription:read",
	"subscription:write",
	"annotation:read",
	"annotation:write",
	"notebook:read",
	"notebook:write",
	"session_recording_playlist:read",
	"session_recording_playlist:write",
	"endpoint:read",
	"endpoint:write",
	"warehouse_view:read",
	"warehouse_view:write",
	"llm_skill:read",
	"llm_skill:write",
	"llm_prompt:read",
	"llm_prompt:write",
	"event_definition:write",
	"property_definition:write",
	"release:write",
	"conversion:write",
	"form:read",
	"form:write",
	"form_submission:read",
	"slot_draft:write",
	"link:read",
	"link:write",
] as const;

export type Scope = (typeof SCOPES)[number];

/** A scope that only reads. */
export type ReadScope = Extract<Scope, `${string}:read`>;

/** Every scope that only reads, in the table's order. */
export const READ_SCOPES = SCOPES.filter((scope): scope is ReadScope => scope.endsWith(":read"));

/**
 * The writes OAuth offers (API.md §9, §5.45): annotations, which only add;
 * flags and experiments, held to the project's agent policy unless the person
 * grants full access; what is written about events and properties; and the
 * project's skills and destinations, which a limited credential's write asks
 * of a person wherever it would send anew; and insights and alerts, which an
 * alert is made of; and the monthly budget, which a limited credential may
 * lower and asks a person to raise; and error tracking's, to triage issues and
 * ask for their diagnoses, where how they are diagnosed is a person's: each of
 * those the `agent` template ticks. Surveys, early access features
 * and cohorts, held to the same policy wherever they widen whom flags reach,
 * are offered unticked; and dashboards, whose limited credentials' changes
 * to a person's, and share links opened, are asked of a person (§5.45), so
 * a person may hold the scope that approves them. Each within the person's
 * own cap: an approval's token carries what a request needs of them
 * (`apps/auth`).
 */
export const OAUTH_WRITES = [
	"annotation:write",
	"feature_flag:write",
	"experiment:write",
	"event_definition:write",
	"property_definition:write",
	"llm_skill:write",
	"hog_function:write",
	"insight:write",
	"alert:write",
	"survey:write",
	"early_access_feature:write",
	"cohort:write",
	"dashboard:write",
	"budget:write",
	"error_tracking:write",
	"form:write",
	"link:write",
] as const satisfies readonly Scope[];

/** What OAuth may grant: every read, and the writes it offers. */
export const OAUTH_SCOPES: readonly Scope[] = [...READ_SCOPES, ...OAUTH_WRITES];

/**
 * What each scope lets its holder do, in a phrase a consent page can show
 * (API.md §3.2 says it at length). Every scope has one: a new scope is not
 * written until it does.
 */
export const DESCRIPTIONS: Record<Scope, string> = {
	"query:read":
		"Counts: trends, funnels, retention and the rest, and what events and properties are called",
	"event:read": "Events themselves, and the values properties take",
	"person:read": "People, and their properties",
	"person:write": "Erasing people",
	"sql:read": "Any SQL over events, persons, groups and synced tables",
	"token:write": "Issuing, listing and revoking API tokens",
	"feature_flag:read": "Feature flags, and their definitions for server SDKs",
	"feature_flag:write": "Making, changing and deleting feature flags",
	"cohort:read": "Cohorts, and a static cohort's people",
	"cohort:write": "Making and changing cohorts, and who is in a static one",
	"action:read": "Actions",
	"action:write": "Making, changing and deleting actions",
	"group:read": "Group types, and the values of groups' properties",
	"group:write": "Setting group types by hand",
	"session_recording:read": "Session recordings: what people did on screen",
	"session_recording:write": "Deleting session recordings",
	"project:read": "The project's settings: test account filters, path cleaning and channel types",
	"project:write": "Changing the project's settings",
	"budget:write":
		"Changing the project's monthly budget: lowering it, and asking a person to raise it",
	"ingestion_warning:read":
		"Ingestion warnings: what ingest dropped for size, naming the people it happened to",
	"heatmap:read": "Heatmaps and scroll depth",
	"survey:read": "Surveys, and what people answered",
	"survey:write": "Making, launching, stopping and deleting surveys",
	"early_access_feature:read": "Early access features",
	"early_access_feature:write": "Making, changing and deleting early access features",
	"experiment:read": "Experiments, web ones among them, their shared metrics and holdouts",
	"experiment:write":
		"Making, launching, ending and deleting experiments, and their shared metrics and holdouts",
	"activity_log:read":
		"The activity record of flags, experiments and cohorts: every change, who made it, and the object before and after; and agents' tool calls and the gaps they reported",
	"change_request:write":
		"Approving, denying and commenting on change requests, the approver's: never an agent's, and never its own request",
	"error_tracking:read": "Error tracking's issues, their events, rules and source maps",
	"error_tracking:write": "Changing issues and their rules, and uploading source maps",
	"llm_analytics:read": "LLM traces, their sessions and users: prompts and outputs",
	"llm_analytics:write": "Making and changing scorers, and their versions",
	"evaluation:read":
		"AI evaluations, their folders, backfills and settings: their conditions may name people",
	"evaluation:write":
		"Making, changing, running and backfilling AI evaluations, which call models and add events",
	"llm_provider_key:read": "LLM provider keys, masked",
	"llm_provider_key:write": "Keeping, checking and deleting LLM provider keys",
	"hog_function:read": "Destinations, their logs and counts",
	"hog_function:write":
		"Making, changing and testing destinations, which can send events anywhere: a limited credential's new or changed one waits for a person's approval",
	"batch_export:read": "Batch exports, their runs and logs",
	"batch_export:write": "Making, changing, pausing and backfilling batch exports",
	"integration:read": "Integrations, without their secrets",
	"integration:write": "Keeping and deleting integrations' keys",
	"external_data_source:read":
		"Data warehouse sources, their tables and syncs, without their secrets",
	"external_data_source:write": "Connecting, syncing and deleting data warehouse sources",
	"insight:read": "Saved insights",
	"insight:write": "Saving, changing and deleting insights",
	"dashboard:read": "Dashboards and their tiles",
	"dashboard:write": "Making, changing and deleting dashboards",
	"alert:read": "Insight alerts and their checks",
	"alert:write": "Making, changing, snoozing and deleting alerts",
	"subscription:read": "Insight and dashboard subscriptions, and their deliveries' history",
	"subscription:write":
		"Making, changing, pausing, testing and deleting subscriptions, which send their insights' answers to the project's destinations",
	"annotation:read": "Annotations",
	"annotation:write": "Making, changing and deleting annotations",
	"notebook:read": "Notebooks",
	"notebook:write": "Making, changing and deleting notebooks",
	"session_recording_playlist:read": "Recording playlists",
	"session_recording_playlist:write": "Making and changing recording playlists",
	"endpoint:read": "Endpoints: saved queries run by name",
	"endpoint:write": "Making, changing and deleting endpoints",
	"warehouse_view:read": "Views, their runs and lineage",
	"warehouse_view:write": "Making, changing, materializing and running views",
	"llm_skill:read": "The project's skills: instructions its people wrote for agents",
	"llm_skill:write": "Making, publishing, renaming and archiving the project's skills",
	"llm_prompt:read":
		"The project's prompts, their versions and labels: texts its people wrote for models",
	"llm_prompt:write":
		"Making, publishing, labeling, duplicating and archiving the project's prompts",
	"event_definition:write": "Describing, tagging, verifying and hiding events",
	"property_definition:write": "Describing, typing, tagging, verifying and hiding properties",
	"release:write":
		"Uploading a build's slot catalogue and code references, which slot variants are checked and flags graduated against: a site's build's, never an agent's",
	"conversion:write":
		"Sending conversions and their revenue from a server, which experiments and findings count: a server's, never an agent's",
	"form:read": "The site's forms and their counts, never what anyone wrote in them",
	"form:write": "Making, changing and turning off the site's forms",
	"form_submission:read":
		"What people wrote in the site's forms, exported, deleted and sent to destinations: names, emails and messages, never an agent's unless given by name",
	"link:read": "The project's campaign links: where each leads and the tags it adds",
	"link:write":
		"Making, changing and archiving campaign links; a limited credential's lead only to the project's own hosts or those a person listed",
	"slot_draft:write":
		"Editing a slot's props by hand in the props editor, a person's signed in to the app: drafts that a person approves before any visitor sees them, images for them, and requests to the developer's agent; never launching, and never an agent's",
};

/**
 * A proxy secret's one scope (API.md §8, §5.46): the deployment takes the
 * visitor's address and place that a site's own proxy passes on with
 * capture as the visitor's. Not an API scope: no operation asks for it, `*`
 * does not include it, the API refuses a secret that holds it, and it is
 * held alone, for one project.
 */
export const PROXY_SCOPE = "capture:proxy";

/**
 * What issuing a proxy secret needs besides `token:write`: whoever holds one
 * chooses the addresses and countries the project's capture counts by, and
 * so the consent rule each visitor gets, as the project's settings do.
 */
export const PROXY_ISSUER_SCOPE: Scope = "project:write";

/** A scope a token can hold: any of the above, or all of them; or a proxy secret's own. */
export type Grant = Scope | "*" | typeof PROXY_SCOPE;

export const GRANTS: readonly Grant[] = [...SCOPES, "*", PROXY_SCOPE];

/** Whether scopes held include `needed`, directly, through `*`, or as the `write` of a `read`. */
export function grants(held: readonly string[], needed: Scope): boolean {
	if (held.includes("*") || held.includes(needed)) return true;
	return needed.endsWith(":read") && held.includes(`${needed.slice(0, -":read".length)}:write`);
}

/**
 * The first of `requested` that a token holding `held` cannot pass on, or
 * null when it can pass on all of them. Nobody issues more than they have:
 * a `limited` issuer holds the scopes held by name (`HELD_BY_NAME`) only
 * where it has them by name, never through `*` alone, so passes on no other.
 */
export function beyond(
	held: readonly string[],
	requested: readonly Grant[],
	limited = false,
): Grant | null {
	for (const scope of requested) {
		if (scope === PROXY_SCOPE) {
			if (!grants(held, PROXY_ISSUER_SCOPE)) return scope;
			continue;
		}
		if (scope === "*") {
			if (!held.includes("*")) return scope;
			continue;
		}
		if (limited && HELD_BY_NAME.has(scope) ? !held.includes(scope) : !grants(held, scope))
			return scope;
	}
	return null;
}

const READS = READ_SCOPES;

/** What the team built, and counting questions: no rows of people's data. */
const VIEWER: readonly Scope[] = [
	"query:read",
	"insight:read",
	"dashboard:read",
	"alert:read",
	"subscription:read",
	"annotation:read",
	"notebook:read",
	"link:read",
	"feature_flag:read",
	"experiment:read",
	"early_access_feature:read",
	"action:read",
	"group:read",
	"llm_skill:read",
	"llm_prompt:read",
];

/**
 * What people build and change, which an editor writes: not people's data,
 * erasing or deleting it, the project's settings, tokens, or anything that
 * sends events out or brings data in.
 */
const BUILT: readonly Scope[] = [
	"feature_flag:write",
	"cohort:write",
	"action:write",
	"group:write",
	"survey:write",
	"early_access_feature:write",
	"experiment:write",
	"error_tracking:write",
	"insight:write",
	"dashboard:write",
	"alert:write",
	"subscription:write",
	"annotation:write",
	"notebook:write",
	"session_recording_playlist:write",
	"endpoint:write",
	"warehouse_view:write",
	"llm_skill:write",
	"llm_prompt:write",
	"llm_analytics:write",
	"evaluation:write",
	"event_definition:write",
	"property_definition:write",
	"budget:write",
	"release:write",
	"form:write",
	"link:write",
	// A slot's props edited by hand, as drafts a person approves (§5.67).
	"slot_draft:write",
];

/**
 * What an approver reads to judge a change request (API.md §3.2, §5.45):
 * the viewer's reads, the record of changes and the requests in it, the
 * project's settings (its limits among them), and each object a request may
 * change, read; and deciding requests, `change_request:write`. No write of
 * anything a request changes, so an approver approves what was asked and
 * makes nothing of their own; no rows of people's data.
 */
const APPROVER: readonly Scope[] = [
	...VIEWER,
	"activity_log:read",
	"project:read",
	"cohort:read",
	"survey:read",
	"hog_function:read",
	"error_tracking:read",
	"change_request:write",
];

/**
 * Presets: names for sets of scopes, taken wherever scopes are listed (a
 * token's, an account's, Access's) and kept as the scopes they stand for,
 * so changing one here changes no token already issued (API.md §3.2).
 * Roles first, by what someone does with the project; then PostHog's own API
 * key presets, where Plovent has their scopes (`API_KEY_SCOPE_PRESETS` in
 * PostHog's `frontend/src/lib/scopes.tsx` at 39a866d).
 */
export const PRESETS = {
	/** Looks at what the team built, and asks counting questions: no rows of people's data. */
	viewer: VIEWER,
	/** Reads everything: events, people, recordings and SQL among it. */
	analyst: READS,
	/**
	 * Decides change requests and comments on them, and reads what judging
	 * them needs: the flag or experiment, its results, a preview link of its
	 * variant (`POST /v0/flags/{key}/preview` is a read), the record. Changes
	 * nothing itself; an approval makes the request's own call, as theirs
	 * (§5.45). For a person who signs off on agents' changes, by the emailed
	 * sign-in link like anyone; limited, as it holds no write a limit holds.
	 */
	approver: APPROVER,
	/**
	 * An agent's, and what a credential is issued from unless it says (§3.2,
	 * §5.45): the viewer's reads, heatmaps and scroll depth, error tracking,
	 * recordings, the project's settings (its limits among them) and the
	 * record of changes, to investigate; flags, experiments and annotations
	 * to change, held to the project's limits; and what is written about
	 * events and properties, and the project's skills, to leave context for
	 * the next agent: a skill it writes waits for a person's approval (§5.44);
	 * destinations, to read and to propose, each that would send anew
	 * waiting for a person's approval (§5.25); and insights and alerts, to
	 * watch the project's numbers and say when they move (§5.28, §5.29),
	 * only where an alert sends waiting for a person; and error tracking, to
	 * triage issues and ask for their AI diagnoses (since 2026-11-09), how
	 * they are diagnosed a person's (§5.22).
	 * Not the project's settings, which reach consent and privacy: a person's;
	 * but its monthly budget, lowered on its own, raised by a person (§3.10).
	 * Rows of people's data (events, persons, heatmaps' points, SQL) only
	 * where the maker adds their scopes.
	 */
	agent: [
		...VIEWER,
		// Aggregates only: the points behind them, `heatmap_events`, need `event:read` too.
		"heatmap:read",
		"error_tracking:read",
		// What a visit was, to diagnose it, as its player shows it: never what the recording masks (§5.8).
		"session_recording:read",
		"project:read",
		"activity_log:read",
		"feature_flag:write",
		"experiment:write",
		"annotation:write",
		"event_definition:write",
		"property_definition:write",
		"llm_skill:write",
		"hog_function:read",
		"hog_function:write",
		"insight:write",
		"alert:write",
		// Its budget: lower on its own, higher only where a person approves (§3.10).
		"budget:write",
		// Issues, their rules and diagnoses: the diagnosis config, which can send them to another provider, a person's (§5.22).
		"error_tracking:write",
		// The site's forms, to build them with its pages: never what people wrote in them (§5.65).
		"form:read",
		"form:write",
		// Campaign links, to its own hosts or those a person listed (§5.71).
		"link:write",
	],
	/**
	 * Changes a slot's props by hand in the props editor (§5.67), and reads
	 * what the team built: the viewer's reads and `slot_draft:write`. Their
	 * edits are drafts, launched only once a person who decides change
	 * requests approves; they change no flag or experiment otherwise. For a
	 * marketer with no access to the site's repository, by the emailed
	 * sign-in link like anyone; limited.
	 */
	marketer: [...VIEWER, "slot_draft:write"],
	/** An analyst who builds too: insights, dashboards, flags, experiments, surveys and the rest. */
	editor: [...READS, ...BUILT],
	/** Everything: `*`. */
	admin: ["*"],
	/** PostHog's "Local feature flag evaluation": a server SDK's `/flags/definitions`. */
	local_evaluation: ["feature_flag:read"],
	/** PostHog's "Source map upload": posthog-cli's symbol sets (its `organization:read` aside). */
	source_map_upload: ["error_tracking:write"],
	/**
	 * A site's build (`PLOVENT_API_TOKEN`): its source maps, its slot catalogue
	 * and code references, and the live slot variants its prerendered pages
	 * render. Never an agent's: what it uploads is what slot variants are
	 * checked and flags graduated against (§5.52, §5.54).
	 */
	build: ["error_tracking:write", "release:write", "experiment:read"],
	/**
	 * A server's conversions (`POST /v0/conversions`, §5.61): an order, a
	 * signed contract, a CRM's closed deal, with its revenue. That alone: it
	 * reads nothing, and never an agent's, as what it sends is what agents'
	 * experiments are judged by.
	 */
	conversions: ["conversion:write"],
	/** PostHog's "Performing analytics queries". */
	analytics: ["query:read"],
	/** PostHog's "Endpoint execution". */
	endpoints: ["endpoint:read"],
	/** PostHog's "Read-only access": the analyst's. */
	read_only_access: READS,
	/** PostHog's "All access": the admin's. */
	all_access: ["*"],
} as const satisfies Record<string, readonly Grant[]>;

export type Preset = keyof typeof PRESETS;

export const PRESET_NAMES = Object.keys(PRESETS) as Preset[];

/**
 * The templates that give full access, by choosing them: what their holders
 * change of flags and experiments skips the project's rollout limits and
 * guardrail rollback (§5.45). Every other template, and scopes listed by
 * hand, is limited unless `full_access` is asked for.
 */
export const FULL_ACCESS_PRESETS: readonly Preset[] = ["editor", "admin", "all_access"];

/**
 * The grant that gives an OAuth token full access (§9): offered on the
 * consent page to a person whose own role has it, unticked. Not an API scope.
 */
export const FULL_ACCESS = "full_access";

/**
 * The scope that decides change requests whatever else a credential holds
 * (§5.45): an approver's. Held by name, never through `*` alone by a limited
 * credential, so a limited token issued with everything is no approver.
 */
export const DECIDES = "change_request:write" satisfies Scope;

/**
 * The scope a build's uploads need (§5.52, §5.54): its slot catalogue and
 * code references, which the deployment checks slot variants and graduates
 * flags against. Held by name, never through `*` alone by a limited
 * credential; never on the `agent` template, and never offered over OAuth,
 * so no agent writes the evidence its own changes are judged by.
 */
export const RELEASES = "release:write" satisfies Scope;

/**
 * The scope sending conversions needs (§5.61): revenue and outcomes that
 * experiments, the global holdout and findings count. Held by name, never
 * through `*` alone by a limited credential; never on the `agent` template,
 * and never offered over OAuth, so no agent writes the outcomes its own
 * changes are judged by. A public project token never sends one.
 */
export const CONVERSIONS = "conversion:write" satisfies Scope;

/**
 * The scope what people wrote in the site's forms needs (§5.65): their
 * values, an export of them, deleting them, and the destinations they are
 * sent to. Held by name, never through `*` alone by a limited credential, and
 * not on the `agent` template, so an agent builds a form and reads its counts
 * but reads no one's message unless a person gives it this by name.
 */
export const FORM_SUBMISSIONS = "form_submission:read" satisfies Scope;

/**
 * The scopes a limited credential holds only by name, never through `*`
 * alone (§3.2): deciding change requests, a build's uploads, a server's
 * conversions and what people wrote in forms. What it does not hold it does
 * not pass on either (`beyond`), or a limited token issued with everything
 * would issue itself an approver.
 */
export const HELD_BY_NAME: ReadonlySet<Scope> = new Set<Scope>([
	DECIDES,
	RELEASES,
	CONVERSIONS,
	FORM_SUBMISSIONS,
]);

/**
 * The scope the props editor's writes need (§5.67): a slot's props edited
 * by hand, as drafts a person approves. A person's, signed in to the app:
 * the routes refuse any other caller whatever it holds, and the `agent`
 * template never holds it.
 */
export const SLOT_DRAFTS = "slot_draft:write" satisfies Scope;

/** The template a credential was issued from, and whether the project's limits hold it. */
export interface Access {
	/** A preset's name; `custom` for scopes listed by hand, or several presets. */
	template: string;
	/**
	 * Whether the project's rollout limits and guardrail rollback hold what it
	 * changes of flags and experiments, and it may not approve change requests
	 * or change those limits (§5.45).
	 */
	limited: boolean;
}

/**
 * A credential's template and limits, from the scopes and presets named and
 * `full_access` as asked (§3.2): limited unless full access was chosen, by a
 * full-access template (`editor`, `admin`, `all_access`, or `*`) or by
 * `full_access: true`. `full_access: false` limits any template. A string
 * where the two contradict: `agent` is the limited template.
 */
export function accessOf(
	given: readonly string[],
	fullAccess: boolean | undefined,
): Access | string {
	const named = given.filter((name): name is Preset => Object.hasOwn(PRESETS, name));
	const full = given.includes("*") || named.some((preset) => FULL_ACCESS_PRESETS.includes(preset));
	if (named.includes("agent") && (full || fullAccess === true)) {
		return full
			? "`agent` is the limited template, and the rest named give full access: name one or the other"
			: "`agent` is the limited template: `full_access` cannot be true with it";
	}
	// Nor uploads a build's catalogue or code references, which its own changes are judged by (§5.52).
	if (named.includes("agent") && given.includes(RELEASES)) {
		return "`agent` is an agent's template, and a build's uploads (`release:write`) are never an agent's: issue the build a credential of its own (`build`)";
	}
	// Nor sends the conversions its experiments are judged by (§5.61).
	if (named.includes("agent") && (named.includes("conversions") || given.includes(CONVERSIONS))) {
		return "`agent` is an agent's template, and conversions (`conversion:write`) are never an agent's: issue the server that sends them a credential of its own (`conversions`)";
	}
	// Nor edits a slot's props by hand, a person's (§5.67): an agent proposes a variant instead.
	if (named.includes("agent") && (named.includes("marketer") || given.includes(SLOT_DRAFTS))) {
		return "`agent` is an agent's template, and the props editor (`slot_draft:write`) is a person's: an agent proposes a variant with `propose_variant`";
	}
	// An agent never decides a change request (§5.45): an approver's credential is its own.
	if (named.includes("agent") && (named.includes("approver") || given.includes(DECIDES))) {
		return "`agent` is an agent's template, and an agent never decides change requests: issue the approver a credential of its own (`approver`)";
	}
	const template =
		named.length === 1
			? (named[0] as string)
			: named.length === 0 && given.length === 1 && given[0] === "*"
				? "admin"
				: "custom";
	return { template, limited: fullAccess === undefined ? !full : !fullAccess };
}

/**
 * A credential kept before templates (2026-10-08): `*`, the admin's, has full
 * access; anything else is limited, the safe reading of a choice never made.
 */
export function legacyAccessOf(scopes: readonly string[]): Access {
	return scopes.includes("*")
		? { template: "admin", limited: false }
		: { template: "custom", limited: true };
}

/**
 * Scopes as given, each preset among them as the scopes it stands for, each
 * once, in order; `*` alone where it is among them. A name that is neither
 * is kept as given, for the caller's check to refuse.
 */
export function expandScopes(given: readonly string[]): string[] {
	const out = new Set<string>();
	for (const name of given) {
		const preset: readonly string[] | undefined = Object.hasOwn(PRESETS, name)
			? PRESETS[name as Preset]
			: undefined;
		for (const scope of preset ?? [name]) out.add(scope);
	}
	return out.has("*") ? ["*"] : [...out];
}
