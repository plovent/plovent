/**
 * Approvals (API.md §5.45; research/agent-writes-design-2026-10-08.md §8):
 * an escalation path, not a gate. A change within an agent's limits never
 * waits for anyone. What the agent policy refuses an agent becomes, where
 * the project has approvals on, a change request a person approves instead:
 * the agent is answered 202 with the request and the page a person approves
 * it on, and nothing is changed until one does.
 *
 * The request keeps the call as the agent made it and the version of the
 * object it would change. An approval makes the call again, through the
 * same route, as the person approving: so it is recorded as theirs, linked
 * to the request, and held to every check a person's own call is. It is
 * made once, and only while the object is at the version the request was
 * asked against: one changed since is refused, and the agent asks again.
 *
 * An agent never approves a request, its own or another's: a person does,
 * on the approval page the auth Worker serves, or with their own token. A
 * refusal of the policy's own switch (`agent_writes.enabled`,
 * `AGENT_WRITES=off`) and of a change to the policy itself is never asked
 * of anyone: those stand. Nor is one whose answer is waiting (the dwell
 * between increases, increases an hour, makes a day): the guardrails the
 * dwell gives time to read their checks would be skipped by an approval. A
 * guardrail's own hold (`agent_guardrail_pending`, `agent_guardrail_breached`)
 * is asked of a person like any other refusal.
 */

import {
	type ActivityScope,
	type ChangeRequest,
	type FlagStore,
	LINK_KINDS,
	MAX_REQUEST_BODY,
	type Principal,
	REQUEST_STATUSES,
	type RequestQuery,
	type RequestStatus,
	SERVER_LINKS,
} from "@plovent/flags";
import { CHANGE_REQUEST_CREATED, type InternalEvent, templateById } from "@plovent/destinations";
import { redactWebhookUrl } from "@plovent/library";
import * as v from "valibot";
import { agentWritesOf, approvable } from "./agentpolicy.ts";
import {
	INTENT_HEADER,
	LINKS_HEADER,
	noteOf,
	type PolicyRefusal,
	type Via,
	type WritesAsked,
} from "./agentwrites.ts";
import { noteBody } from "./apicalls.ts";
import { type Caller, isLimited } from "./auth.ts";
import { changeLink } from "./changelink.ts";
import {
	ApiError,
	conflict,
	invalid,
	json,
	missingScope,
	notConfigured,
	notFound,
} from "./errors.ts";
import { problemOf } from "./issues.ts";
import { OPERATIONS } from "./operations.ts";
import { grants, type Scope } from "./scopes.ts";
import { ApprovalDecisionRequest } from "./schema.ts";

/** Requests a project keeps waiting at most: past it, the policy's refusal stands. */
export const MAX_PENDING_REQUESTS = 100;

/** What a refused call is asked of a person with: the call, and who made it how. */
export interface Escalation {
	/** The operation refused: its `operationId`. */
	operation: string;
	store: FlagStore;
	/** A copy of the call as the agent sent it, its body unread. */
	request: Request;
	/** Its URL as its handler read it: the project's `?project=` taken off. */
	url: URL;
	/** The path's `{key}` or `{id}`. */
	id: string;
	caller: Caller;
	via?: Via;
	now: () => number;
	/** `AGENT_WRITES=off`. */
	killed: boolean;
	/** The project it acts on. */
	project: string;
	/** Where a person approves a request, where the deployment has the auth Worker. */
	page?: (id: number, project: string) => string;
	/** An alert's name, by its id: what a destination's request is for. */
	alertName?: (id: string) => Promise<string | null>;
	/** An insight's name, by its id or short id: what a request about it is for. */
	insightName?: (ref: string) => Promise<string | null>;
	/** A dashboard's name, by its id: what a request about it is for. */
	dashboardName?: (ref: string) => Promise<string | null>;
	/**
	 * The request told to the project's internal destinations, as
	 * `$change_request_created` (§5.45): those hearing it, an email or a chat
	 * channel, tell a person it waits. Without it, nobody is told.
	 */
	notify?: (event: InternalEvent) => Promise<unknown>;
}

/**
 * A request made, as its internal event says it (`$change_request_created`):
 * who asks, what and why it was refused, until when it waits and where to
 * decide it, each as text, "" where there is none. Its distinct id is the
 * project's, as alerts'.
 */
export function changeRequestEvent(
	request: ChangeRequest,
	approveUrl: string | null,
): InternalEvent {
	return {
		event: CHANGE_REQUEST_CREATED,
		properties: {
			request_id: request.id,
			operation: request.operation,
			scope: request.scope,
			item_id: request.item_id ?? "",
			item_key: request.item_key,
			refused_code: request.refused.code,
			refused_detail: request.refused.detail,
			requested_by: request.principal.label || request.principal.id,
			via: request.via,
			reason: request.reason ?? "",
			expires_at: new Date(request.expires_at).toISOString(),
			approve_url: approveUrl ?? "",
		},
	};
}

/** The object a request is asked against: one that exists, at a version; or one it would make. */
interface Bound {
	scope: ActivityScope;
	item_id: string | null;
	item_key: string;
	version: number | null;
	/** What owns the flag it is asked against: `survey/<id>`, `early_access_feature/<id>`. */
	owner?: string;
}

type Body = Record<string, unknown>;

const flagByKey = async (e: Pick<Escalation, "store" | "id">): Promise<Bound | null> => {
	const flag = await e.store.get(e.id);
	return flag
		? {
				scope: "FeatureFlag",
				item_id: String(flag.id),
				item_key: flag.key,
				version: flag.version ?? null,
			}
		: null;
};

async function experimentById(store: FlagStore, given: string): Promise<Bound | null> {
	const id = Number(given);
	if (!Number.isSafeInteger(id) || id <= 0) return null;
	const read = await store.experiments({ op: "get", id });
	return read
		? {
				scope: "Experiment",
				item_id: String(id),
				item_key: read.experiment.name,
				version: read.experiment.version,
			}
		: null;
}

const experimentOf = (e: Pick<Escalation, "store" | "id">) => experimentById(e.store, e.id);

/** A flag by its id, as an entry names it. */
async function flagById(store: FlagStore, id: string): Promise<Bound | null> {
	const flag = (await store.list()).flags.find((one) => String(one.id) === id);
	return flag
		? {
				scope: "FeatureFlag",
				item_id: String(flag.id),
				item_key: flag.key,
				version: flag.version ?? null,
			}
		: null;
}

/** A cohort by its id, as a path or an entry names it. */
async function cohortById(store: FlagStore, given: string): Promise<Bound | null> {
	const id = Number(given);
	if (!Number.isSafeInteger(id) || id <= 0) return null;
	const cohort = await store.getCohort(id);
	return cohort
		? {
				scope: "Cohort",
				item_id: String(cohort.id),
				item_key: cohort.name !== "" ? cohort.name : `cohort ${cohort.id}`,
				version: cohort.version,
			}
		: null;
}

const cohortOf = (e: Pick<Escalation, "store" | "id">) => cohortById(e.store, e.id);

/**
 * A survey's request is asked against the flag whose reach it widens, the
 * survey's audience: its targeting flag, or its own where it has none.
 */
async function surveyFlagOf(e: Pick<Escalation, "store" | "id">): Promise<Bound | null> {
	const survey = await e.store.getSurvey(e.id);
	if (!survey) return null;
	const id = survey.targeting_flag_id ?? survey.internal_targeting_flag_id;
	const flag = id === null ? null : await flagById(e.store, String(id));
	return flag ? { ...flag, owner: `survey/${survey.id}` } : null;
}

/** An early access feature's request is asked against its flag. */
async function featureFlagOf(e: Pick<Escalation, "store" | "id">): Promise<Bound | null> {
	const feature = await e.store.getFeature(e.id);
	if (!feature?.feature_flag_id) return null;
	const flag = await flagById(e.store, String(feature.feature_flag_id));
	return flag ? { ...flag, owner: `early_access_feature/${feature.id}` } : null;
}

/** Something new a write through an owner would make, by the name it is given. */
const toBeMade =
	(scope: ActivityScope, what: string) =>
	async (_e: Escalation, body: Body): Promise<Bound> => ({
		scope,
		item_id: null,
		item_key: typeof body.name === "string" ? body.name : what,
		version: null,
	});

/**
 * A project skill's write, asked against the skill by name: its version is
 * the route's own to hold, as `base_version`, so none is bound here.
 */
const skillNamed = async (e: Pick<Escalation, "id">): Promise<Bound> => ({
	scope: "Skill",
	item_id: e.id,
	item_key: e.id,
	version: null,
});

/** A skill a write would make, by the name its body gives it. */
const skillToBeMade =
	(field: string) =>
	async (_e: Escalation, body: Body): Promise<Bound> => ({
		scope: "Skill",
		item_id: null,
		item_key: typeof body[field] === "string" ? (body[field] as string) : "a new skill",
		version: null,
	});

/** A destination by its id, at the version of what it runs, which a request is asked against. */
async function destinationById(store: FlagStore, id: string): Promise<Bound | null> {
	const fn = (await store.getHogFunction(id)) as {
		id: string;
		name: string | null;
		version: number;
	} | null;
	return fn
		? { scope: "Destination", item_id: fn.id, item_key: fn.name || fn.id, version: fn.version }
		: null;
}

/** A destination an alert's write would make, by the alert it is for, named where it can be. */
const alertDestination = async (e: Pick<Escalation, "id" | "alertName">): Promise<Bound> => {
	const name = await e.alertName?.(e.id).catch(() => null);
	return {
		scope: "Destination",
		item_id: null,
		item_key: `for the alert ${name ? `${JSON.stringify(name)} (${e.id})` : e.id}`,
		version: null,
	};
};

/** An insight a limited credential's write changes, by the id or short id in its path (§5.45). */
const insightAsked = async (e: Pick<Escalation, "id" | "insightName">): Promise<Bound> => ({
	scope: "Insight",
	item_id: e.id,
	item_key: (await e.insightName?.(e.id).catch(() => null)) || `insight ${e.id}`,
	version: null,
});

/** A dashboard a limited credential's write changes, by its id: its tiles and its share link among it (§5.45). */
const dashboardAsked = async (e: Pick<Escalation, "id" | "dashboardName">): Promise<Bound> => ({
	scope: "Dashboard",
	item_id: e.id,
	item_key: (await e.dashboardName?.(e.id).catch(() => null)) || `dashboard ${e.id}`,
	version: null,
});

/** An alert a limited credential's write changes, by its id (§5.45). */
const alertAsked = async (e: Pick<Escalation, "id" | "alertName">): Promise<Bound> => ({
	scope: "Alert",
	item_id: e.id,
	item_key: (await e.alertName?.(e.id).catch(() => null)) || e.id,
	version: null,
});

/**
 * What a suppression or the threshold turned off is asked against: the
 * project's error tracking, which keeps no version, so its call, made again,
 * applies what was asked.
 */
const inErrorTracking =
	(key: (e: Escalation, body: Body) => string) =>
	async (e: Escalation, body: Body): Promise<Bound> => ({
		scope: "Project",
		item_id: e.project,
		item_key: key(e, body),
		version: null,
	});

/**
 * The operations whose refusals can be asked of a person, each with how it
 * finds the object it changes. One not listed is refused as before.
 */
const BINDINGS: Record<string, (e: Escalation, body: Body) => Promise<Bound | null>> = {
	createFlag: async (_e, body) =>
		typeof body.key === "string"
			? { scope: "FeatureFlag", item_id: null, item_key: body.key, version: null }
			: null,
	updateFlag: flagByKey,
	deleteFlag: flagByKey,
	setFlagRollout: flagByKey,
	enableFlag: flagByKey,
	disableFlag: flagByKey,
	createExperiment: async (_e, body) => ({
		scope: "Experiment",
		item_id: null,
		item_key: typeof body.name === "string" ? body.name : "a new experiment",
		version: null,
	}),
	duplicateExperiment: async (e) => {
		const copied = await experimentOf(e);
		return copied
			? {
					scope: "Experiment",
					item_id: null,
					item_key: `a copy of ${copied.item_key}`,
					version: null,
				}
			: null;
	},
	updateExperiment: experimentOf,
	launchExperiment: experimentOf,
	pauseExperiment: experimentOf,
	resumeExperiment: experimentOf,
	endExperiment: experimentOf,
	shipExperimentVariant: experimentOf,
	resetExperiment: experimentOf,
	archiveExperiment: experimentOf,
	unarchiveExperiment: experimentOf,
	setExperimentRollout: experimentOf,
	// A cut variant restored (§5.45): the guardrails' hold, a person's to lift.
	setExperimentGuardrails: experimentOf,
	revertActivity: async (e) => {
		const id = Number(e.id);
		const entry =
			Number.isSafeInteger(id) && id > 0 ? await e.store.activity({ op: "get", id }) : null;
		if (!entry) return null;
		return entry.scope === "FeatureFlag"
			? flagById(e.store, entry.item_id)
			: entry.scope === "Cohort"
				? cohortById(e.store, entry.item_id)
				: experimentById(e.store, entry.item_id);
	},
	// What owns flags, or what flags read (`ownerpolicy.ts`): web experiments are experiments.
	createWebExperiment: toBeMade("Experiment", "a new web experiment"),
	updateWebExperiment: experimentOf,
	deleteWebExperiment: experimentOf,
	launchWebExperiment: experimentOf,
	endWebExperiment: experimentOf,
	createSurvey: toBeMade("FeatureFlag", "a new survey"),
	updateSurvey: surveyFlagOf,
	launchSurvey: surveyFlagOf,
	createFeature: toBeMade("FeatureFlag", "a new early access feature"),
	updateFeature: featureFlagOf,
	updateCohort: cohortOf,
	addCohortPersons: cohortOf,
	removeCohortPersons: cohortOf,
	// A limited credential's every skill write (§5.44): guidance later agents read.
	createSkill: skillToBeMade("name"),
	duplicateSkill: skillToBeMade("new_name"),
	publishSkill: skillNamed,
	archiveSkill: skillNamed,
	renameSkill: skillNamed,
	createSkillFile: skillNamed,
	renameSkillFile: skillNamed,
	deleteSkillFile: skillNamed,
	// A limited credential's destination that would send anew (§5.25): where the project's data goes.
	createHogFunction: async (_e, body) => ({
		scope: "Destination",
		item_id: null,
		item_key: typeof body.name === "string" && body.name !== "" ? body.name : "a new destination",
		version: null,
	}),
	updateHogFunction: (e) => destinationById(e.store, e.id),
	createAlertDestination: alertDestination,
	// A limited credential's change to an insight or an alert a person made (§5.45), and a share link it opens (§5.47).
	updateInsight: insightAsked,
	updateInsightSharing: insightAsked,
	refreshInsightSharing: insightAsked,
	createInsightSharePassword: insightAsked,
	deleteInsightSharePassword: insightAsked,
	// A limited credential's raise of the monthly budget (§3.10): what its owner is told past.
	updateBudget: async (e) => ({
		scope: "Project",
		item_id: e.project,
		item_key: "monthly budget",
		version: null,
	}),
	// A limited credential's suppression of exceptions (§5.22): what no issue, notice or alert hears of.
	createSuppressionRule: inErrorTracking(() => "a new error suppression rule"),
	updateSuppressionRule: inErrorTracking((e) => `error suppression rule ${e.id}`),
	updateIssue: inErrorTracking((e) => `error issue ${e.id}, suppressed`),
	bulkIssues: inErrorTracking((_e, body) =>
		Array.isArray(body.ids)
			? `${body.ids.length} error issues, suppressed`
			: "error issues, suppressed",
	),
	mergeIssues: inErrorTracking((e) => `error issues merged into suppressed issue ${e.id}`),
	// And the threshold turned off: no issue would say it reached it.
	updateThresholdConfig: inErrorTracking(() => "the error threshold, turned off"),
	updateAlert: alertAsked,
	deleteAlert: alertAsked,
	deleteAlertDestinations: alertAsked,
	// And a dashboard a person made, and any dashboard's share link it opens (§5.45, §5.47).
	updateDashboard: dashboardAsked,
	createInsightTile: dashboardAsked,
	createTextTile: dashboardAsked,
	updateTextTile: dashboardAsked,
	deleteTile: dashboardAsked,
	moveTile: dashboardAsked,
	copyTile: dashboardAsked,
	reorderTiles: dashboardAsked,
	updateDashboardSharing: dashboardAsked,
	refreshDashboardSharing: dashboardAsked,
	createDashboardSharePassword: dashboardAsked,
	deleteDashboardSharePassword: dashboardAsked,
};

/**
 * The operations whose body takes the version its writer read: an approval
 * sends the version its request was asked against, so a change made since
 * is refused by the write itself, not only by the check before it.
 */
const TAKES_VERSION = new Set([
	"updateFlag",
	"setFlagRollout",
	"enableFlag",
	"disableFlag",
	"setExperimentRollout",
	"launchExperiment",
	"pauseExperiment",
	"resumeExperiment",
	"endExperiment",
	"shipExperimentVariant",
]);

/** The operations that answer a dry run: what a request's preview shows. */
const DRY_RUNS = new Set([
	"setFlagRollout",
	"enableFlag",
	"disableFlag",
	"setExperimentRollout",
	"revertActivity",
	"shipExperimentVariant",
]);

const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());

/** The scopes approving or denying a request can need: the write scopes of what requests change. */
export type RequestScope =
	| "feature_flag:write"
	| "experiment:write"
	| "cohort:write"
	| "survey:write"
	| "early_access_feature:write"
	| "llm_skill:write"
	| "hog_function:write"
	| "insight:write"
	| "dashboard:write"
	| "alert:write"
	| "budget:write"
	| "error_tracking:write";

/** What each operation a request makes again needs, where it is not its object's scope's. */
const OPERATION_SCOPES: Readonly<Record<string, RequestScope>> = {
	createSurvey: "survey:write",
	updateSurvey: "survey:write",
	launchSurvey: "survey:write",
	createFeature: "early_access_feature:write",
	updateFeature: "early_access_feature:write",
	// An alert's destination is made again through its alert's route, which needs `hog_function:write` too.
	createAlertDestination: "alert:write",
	// A raise of the monthly budget (§3.10).
	updateBudget: "budget:write",
	// What drops exceptions at ingest (§5.22).
	createSuppressionRule: "error_tracking:write",
	updateSuppressionRule: "error_tracking:write",
	updateIssue: "error_tracking:write",
	bulkIssues: "error_tracking:write",
	mergeIssues: "error_tracking:write",
	updateThresholdConfig: "error_tracking:write",
};

/** The write scope a request's decision needs: its call's. */
function scopeNeeded(request: Pick<ChangeRequest, "operation" | "scope">): RequestScope {
	return (
		OPERATION_SCOPES[request.operation] ??
		(request.scope === "FeatureFlag"
			? "feature_flag:write"
			: request.scope === "Cohort"
				? "cohort:write"
				: request.scope === "Skill"
					? "llm_skill:write"
					: request.scope === "Destination"
						? "hog_function:write"
						: request.scope === "Insight"
							? "insight:write"
							: request.scope === "Dashboard"
								? "dashboard:write"
								: request.scope === "Alert"
									? "alert:write"
									: "experiment:write")
	);
}

/**
 * The scopes approving a request may need: its decision's, and every scope
 * its call's route declares, one of a question's reads among them, as the
 * object it is for asks. What the approval page's token carries of them is
 * the person's own (`apps/auth`).
 */
export function requestNeeds(
	request: Pick<ChangeRequest, "operation" | "scope">,
	alternatives = true,
): string[] {
	const needs = new Set<string>([scopeNeeded(request)]);
	const declared = OPERATIONS.find((one) => one.id === request.operation)?.needs;
	if (typeof declared === "string") {
		if (declared !== "nothing" && declared !== "a token") needs.add(declared);
	} else if (declared && !Array.isArray(declared)) {
		const { scope, also, and } = declared as {
			scope: string;
			also?: readonly string[];
			and: readonly string[];
		};
		if (scope !== "a token") needs.add(scope);
		for (const one of also ?? []) needs.add(one);
		// One of these, as the object's question asks: each where they are all said.
		if (alternatives) for (const one of and) needs.add(one);
	}
	return [...needs];
}

const isRecord = (value: unknown): value is Body =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** A destination's function as kept: what tells which inputs a call that changes it holds as secrets. */
type KeptDestination = { inputs_schema?: unknown; template_id?: unknown } | null;

/**
 * Inputs as a destination's own reads show them (§5.25): each secret one that
 * is sent only as `{"secret": true}`. Secret by any of the schemas at hand;
 * with none at hand, each one sent, as none can be told from a secret.
 */
function shownInputs(inputs: unknown, schemas: readonly unknown[] | null): unknown {
	if (!isRecord(inputs)) return inputs;
	const secret = new Set(
		(schemas ?? []).flatMap((schema) =>
			(Array.isArray(schema) ? schema : []).flatMap((item) =>
				isRecord(item) && item.secret === true && typeof item.key === "string" ? [item.key] : [],
			),
		),
	);
	return Object.fromEntries(
		Object.entries(inputs).map(([key, value]) => [
			key,
			value && (schemas === null || secret.has(key)) ? { secret: true } : value,
		]),
	);
}

/**
 * The calls that name people: a static cohort's, added or taken out. Whom
 * they name is personal data, by person id or by a distinct id, which is as
 * often an address; the record of the change itself names person ids alone.
 */
const NAMES_PEOPLE = new Set(["addCohortPersons", "removeCohortPersons"]);

/**
 * A record with each of these lists of people shown as how many it names,
 * `{"count": n}`, never whom: what kind of change it is still reads. One
 * counted already, as a decided request keeps it, is shown as it is.
 */
const counting = (record: Body, lists: readonly string[]): Body => ({
	...record,
	...Object.fromEntries(
		lists
			.filter((list) => list in record)
			.map((list) => {
				const named = record[list];
				const counted = isRecord(named) && typeof named.count === "number" ? named.count : null;
				return [list, { count: Array.isArray(named) ? named.length : counted }];
			}),
	),
});

/**
 * The calls that make a share link's password (§5.47): one the caller names
 * (`raw_password`), and the one the route answers, this once.
 */
const SHARE_PASSWORDS = new Set(["createInsightSharePassword", "createDashboardSharePassword"]);

/**
 * The calls that answer a share link (§5.47): its token, and the URL that
 * carries it, with which anyone opens what it shows.
 */
const SHARE_LINKS = new Set([
	"updateInsightSharing",
	"refreshInsightSharing",
	"updateDashboardSharing",
	"refreshDashboardSharing",
]);

/** A secret as a read shows one: that there is one, as a destination's own reads say it. */
const shownSecret = () => ({ secret: true });

/**
 * A request's call as it is shown. The request keeps the call whole, to make
 * it again once a person approves; but whoever reads the record reads no
 * secret from it, as no read of the destination itself gives one back: a
 * destination's secret inputs are shown only as sent, by its call's own
 * `inputs_schema`, its function's as kept (`kept`) and its template's; and an
 * alert destination's webhook cut to its scheme and host, as its alert shows it;
 * and a share link's password, where the call names one, as a secret input is.
 * Nor whom it names: a cohort's people to add or take out are shown as how many.
 * Shown again, what was shown reads the same: a decided request keeps its call
 * so (`RequestDraft.shown`), and is read through here as one waiting is.
 */
function shownBody(
	request: Pick<ChangeRequest, "operation">,
	body: unknown,
	kept: KeptDestination | undefined,
	whole = false,
): unknown {
	if (whole || !isRecord(body)) return body;
	if (NAMES_PEOPLE.has(request.operation)) return counting(body, ["person_ids", "distinct_ids"]);
	if (SHARE_PASSWORDS.has(request.operation)) {
		return body.raw_password ? { ...body, raw_password: shownSecret() } : body;
	}
	if (request.operation === "createAlertDestination") {
		return typeof body.webhook_url === "string"
			? { ...body, webhook_url: redactWebhookUrl(body.webhook_url) }
			: body;
	}
	if (request.operation !== "createHogFunction" && request.operation !== "updateHogFunction") {
		return body;
	}
	const templateOf = (id: unknown) =>
		typeof id === "string" ? templateById(id)?.inputs_schema : undefined;
	// A change names no schema where it keeps its function's: without that one, nothing tells its secrets.
	const untold = request.operation === "updateHogFunction" && !("inputs_schema" in body) && !kept;
	const schemas = untold
		? null
		: [
				body.inputs_schema,
				kept?.inputs_schema,
				templateOf(body.template_id),
				templateOf(kept?.template_id),
			];
	return {
		...body,
		...("inputs" in body ? { inputs: shownInputs(body.inputs, schemas) } : {}),
		...(Array.isArray(body.mappings)
			? {
					mappings: body.mappings.map((mapping) =>
						isRecord(mapping) && "inputs" in mapping
							? { ...mapping, inputs: shownInputs(mapping.inputs, [mapping.inputs_schema]) }
							: mapping,
					),
				}
			: {}),
	};
}

/**
 * What making a call answered, as a request shows it, and as it keeps it. A
 * request has an answer only once it is decided, when no one reads whom it
 * named or what it made: where its call names people, the answer's own lists
 * of them (`persons`, the ids changed, and `not_found`, what was sent that
 * names nobody) are how many; a share's password, which its route answers
 * this once, is that there is one; and a share link is as the activity
 * record keeps one, its token's last six characters (`sharing.ts`), never the
 * token or the URL that carries it. An answer that is no object, one kept
 * cut as text before answers were kept as shown, tells none of these from
 * the rest: it is not shown. The whole answer is the approver's alone, in
 * what approving answers them.
 */
function shownAnswer(
	operation: string,
	result: NonNullable<ChangeRequest["result"]>,
): NonNullable<ChangeRequest["result"]> {
	const names = NAMES_PEOPLE.has(operation);
	const password = SHARE_PASSWORDS.has(operation);
	if (!names && !password && !SHARE_LINKS.has(operation)) return result;
	const { status, body } = result;
	if (!isRecord(body)) return { status, body: null };
	if (names) return { status, body: counting(body, ["persons", "not_found"]) };
	if (password)
		return { status, body: body.password ? { ...body, password: shownSecret() } : body };
	const token = body.access_token;
	return {
		status,
		body: {
			...body,
			...(typeof token === "string"
				? { access_token: shownSecret(), access_token_suffix: token.slice(-6) }
				: {}),
			...(body.url ? { url: shownSecret() } : {}),
		},
	};
}

const shownResult = (
	request: Pick<ChangeRequest, "operation" | "result">,
): ChangeRequest["result"] => request.result && shownAnswer(request.operation, request.result);

/**
 * The function a request would change, as kept now, where it is a
 * destination's: what its call's secret inputs are told by.
 */
async function keptDestination(
	store: FlagStore,
	request: Pick<ChangeRequest, "operation" | "item_id">,
): Promise<KeptDestination | undefined> {
	if (request.operation !== "updateHogFunction" || request.item_id === null) return undefined;
	return (await store.getHogFunction(request.item_id).catch(() => null)) as KeptDestination;
}

/**
 * Whether the caller could decide the request, as `approveRequest` asks: one
 * still waiting, read by a credential with full access that holds what its
 * call is sure to need. They are shown the call whole, a webhook's address,
 * a destination's inputs and a share's password as sent, and the people a
 * cohort's names: whoever approves a destination must see where it would
 * send, and every Discord webhook is at one host; and whoever approves a
 * cohort's people must see who they are. Anyone else who reads the record,
 * the agent that asked among them, reads no secret from it, and no person's
 * id; nor does anyone once it is decided, its answer included, when the
 * request keeps none either (`RequestDraft.shown`).
 */
const decides = (
	caller: Caller,
	request: Pick<ChangeRequest, "operation" | "scope" | "status">,
): boolean =>
	request.status === "pending" &&
	!isLimited(caller) &&
	requestNeeds(request, false).every((scope) => grants(caller.scopes, scope as Scope));

/**
 * A request as `requestJson` shows it to `reader`: its call whole where they
 * could decide it (`decides`), else its destination read for what the call
 * may show.
 */
const shownRequest = async (
	store: FlagStore,
	request: ChangeRequest,
	page?: (id: number, project: string) => string,
	project?: string,
	reader?: Caller,
) =>
	reader && decides(reader, request)
		? requestJson(request, page, project, undefined, true)
		: requestJson(request, page, project, await keptDestination(store, request));

/**
 * A request as the API shows one: its times as ISO 8601, its body as JSON, its
 * secrets and the people it names left out of it unless `whole` (for whoever
 * could decide it), those of its answer left out of that for anyone
 * (`shownAnswer`), and where to approve it.
 */
export function requestJson(
	request: ChangeRequest,
	page?: (id: number, project: string) => string,
	project?: string,
	kept?: KeptDestination,
	whole = false,
) {
	let body: unknown = request.body;
	try {
		body = request.body === null ? null : JSON.parse(request.body);
	} catch {
		// Kept as sent.
	}
	return {
		...request,
		at: iso(request.at),
		expires_at: iso(request.expires_at),
		decided_at: iso(request.decided_at),
		body: shownBody(request, body, kept, whole),
		result: shownResult(request),
		approve_url:
			request.status === "pending" && page && project !== undefined
				? page(request.id, project)
				: null,
		needs: requestNeeds(request),
	};
}

/**
 * What asking a person needs, where a refusal may be asked of one: none where
 * it may not — a credential with full access, agents shut out, a refusal no
 * person lifts, a project without approvals, a call no request can bind —
 * and a dry run's marked, which asks nothing of anyone.
 */
async function escalation(e: Escalation, refusal: PolicyRefusal) {
	if (!isLimited(e.caller) || e.killed || !approvable(refusal.refused)) return null;
	const requests = e.store.requests?.bind(e.store);
	const bind = BINDINGS[e.operation];
	if (!requests || !bind) return null;
	const settings = agentWritesOf((await e.store.projectSettings()).agent_writes);
	if (!settings.enabled || !settings.approvals) return null;
	const text = await e.request.text().catch(() => "");
	if (text.length > MAX_REQUEST_BODY) return null;
	let body: Body = {};
	if (text.trim() !== "") {
		try {
			const parsed = JSON.parse(text) as unknown;
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
			body = parsed as Body;
		} catch {
			return null;
		}
	}
	const bound = await bind(e, body);
	if (!bound) return null;
	const dry = body.dry_run === true || e.url.searchParams.get("dry_run") === "true";
	return { requests, bound, body, text, settings, dry };
}

/**
 * A refusal of the agent policy, asked of a person instead where it may be:
 * the 202 answer with the request, or null where the refusal stands. A dry
 * run asks nothing of anyone: where its write would ask, it is told so.
 */
export async function escalate(
	e: Escalation,
	refusal: PolicyRefusal,
): Promise<Response | { dry_run_asks: true } | null> {
	const asked = await escalation(e, refusal);
	if (!asked) return null;
	// A dry run asks nothing of anyone: it says only that the write would.
	if (asked.dry) return { dry_run_asks: true };
	const { requests, bound, body, text, settings } = asked;
	const note = noteOf({
		caller: e.caller,
		request: e.request,
		...(e.via ? { via: e.via } : {}),
	} as WritesAsked);
	const links = { ...note.links, ...(bound.owner ? { owner: bound.owner } : {}) };
	if (body.links && typeof body.links === "object") {
		for (const [kind, value] of Object.entries(body.links as Body)) {
			if (!LINK_KINDS.includes(kind as never) || SERVER_LINKS.has(kind)) continue;
			// A change's commit, pushed or not, kept as its write keeps it.
			const kept = kind === "change" ? changeLink(value) : value;
			if (typeof kept === "string") (links as Record<string, string>)[kind] = kept;
		}
	}
	const reason =
		typeof body.reason === "string" && body.reason.trim() !== "" ? body.reason : note.reason;
	const now = e.now();
	// The call as whoever could not decide it is shown it: all that is kept of it once it is decided.
	const shownCall = shownBody(
		{ operation: e.operation },
		body,
		await keptDestination(e.store, { operation: e.operation, item_id: bound.item_id }),
	);
	const made = await requests({
		op: "make",
		draft: {
			scope: bound.scope,
			item_id: bound.item_id,
			item_key: bound.item_key,
			version: bound.version,
			operation: e.operation,
			method: e.request.method,
			path: `${e.url.pathname}${e.url.search}`,
			body: text.trim() === "" ? null : text,
			shown: text.trim() === "" ? null : JSON.stringify(shownCall),
			refused: { code: refusal.refused.code, detail: refusal.refused.detail },
			note: { ...note, ...(reason ? { reason } : {}), links },
			ttl_ms: settings.approval_ttl_minutes * 60_000,
		},
		now,
		max_pending: MAX_PENDING_REQUESTS,
	});
	if ("refused" in made) {
		// Too many waiting already: the policy's refusal stands, and says so.
		throw new ApiError(
			refusal.status,
			{ ...refusal.body, detail: `${refusal.body.detail} And ${made.refused.detail}.` },
			refusal.headers,
		);
	}
	const shown = await shownRequest(e.store, made.request, e.page, e.project);
	if (e.notify) {
		// A person told it waits, where the project has a destination hearing it. A telling
		// that fails is logged, never the agent's answer: the request stands either way.
		await e
			.notify(changeRequestEvent(made.request, shown.approve_url))
			.catch((error: unknown) =>
				console.error("change request not told", error instanceof Error ? error.message : "error"),
			);
	}
	const where = shown.approve_url
		? `Show your user this page, where they approve or deny it: ${shown.approve_url}`
		: `A person approves it with \`POST /v0/approvals/${made.request.id}/approve\`, or denies it with \`…/deny\`.`;
	return json(
		{
			approval_required: true,
			detail: `Not changed: ${refusal.refused.detail} This project asks a person instead: change request ${made.request.id} waits for one until ${shown.expires_at}. ${where} Nothing changes unless a person approves it, and \`change_request\` (\`GET /v0/approvals/${made.request.id}\`) says what came of it.`,
			request: shown,
			// What the policy held, every way it did, as a refusal says it (§5.45).
			refused: {
				status: refusal.status,
				code: refusal.refused.code,
				detail: refusal.refused.detail,
				blockers: refusal.body.blockers ?? [],
			},
		},
		202,
	);
}

/** What the routes are given. */
export interface ApprovalsAsked {
	store: FlagStore;
	request: Request;
	url: URL;
	id: string;
	caller: Caller;
	now: () => number;
	project: string;
	page?: (id: number, project: string) => string;
	/**
	 * The request's call made again, through its own route, as the caller:
	 * held to the version it was asked against, or only to see what it would
	 * do (`dry_run`). What the route answered, whatever it was.
	 */
	replay(request: ChangeRequest, dryRun: boolean): Promise<Response>;
}

function storeOf(a: Pick<ApprovalsAsked, "store">) {
	const requests = a.store.requests?.bind(a.store);
	if (!requests) {
		throw notConfigured(
			"change requests are kept in the project's flags object, which this deployment has not bound",
		);
	}
	return requests;
}

/** A request's id from its path. */
function idOf(given: string): number {
	const id = Number(given);
	if (!Number.isSafeInteger(id) || id <= 0) throw notFound(`there is no change request ${given}`);
	return id;
}

/** The request a path names. */
async function requestAt(a: ApprovalsAsked): Promise<ChangeRequest> {
	const found = await storeOf(a)({ op: "get", id: idOf(a.id), now: a.now() });
	if (!found) throw notFound(`there is no change request ${a.id}`);
	return found;
}

/**
 * The scope approving or denying a request needs: the write scope of what
 * it changes, the call's own; a survey's or a feature's, theirs.
 */
export async function requestScope(a: ApprovalsAsked): Promise<RequestScope> {
	return scopeNeeded(await requestAt(a));
}

/** A refusal of a call on a request, as the API answers it. */
function refusedError(refused: { status: 404 | 409 | 429; code: string; detail: string }) {
	if (refused.status === 404) return notFound(refused.detail);
	const error = conflict(refused.detail);
	error.body.code = refused.code;
	return error;
}

/** A limited credential never decides a request: full access does (§5.45). */
function refuseAgents(caller: Caller): void {
	if (!isLimited(caller)) return;
	throw new ApiError(403, {
		type: "permission_denied",
		code: "agent_cannot_approve",
		detail: `A limited credential never approves or denies a change request, its own or another's: this one is on the \`${caller.template ?? "custom"}\` template. One with full access does, on the approval page or with its own token.`,
		extra: { template: caller.template ?? "custom", limited: true },
	});
}

/** `GET /v0/approvals`: the project's change requests, newest first. */
export async function listRequests(a: ApprovalsAsked): Promise<Response> {
	const p = a.url.searchParams;
	const status = p.get("status");
	if (status !== null && !(REQUEST_STATUSES as readonly string[]).includes(status)) {
		throw invalid(
			"invalid_choice",
			`\`status\` is one of ${REQUEST_STATUSES.join(", ")}`,
			"status",
		);
	}
	const scope = p.get("scope");
	if (
		scope !== null &&
		scope !== "FeatureFlag" &&
		scope !== "Experiment" &&
		scope !== "Cohort" &&
		scope !== "Skill" &&
		scope !== "Destination" &&
		scope !== "Insight" &&
		scope !== "Dashboard" &&
		scope !== "Alert" &&
		scope !== "Project"
	) {
		throw invalid(
			"invalid_choice",
			"`scope` is FeatureFlag, Experiment, Cohort, Skill, Destination, Insight, Dashboard, Alert or Project",
			"scope",
		);
	}
	const whole = (name: string, low: number, high: number) => {
		const given = p.get(name);
		if (given === null) return undefined;
		const n = Number(given);
		if (!Number.isSafeInteger(n) || n < low || n > high)
			throw invalid("invalid_value", `\`${name}\` is a whole number from ${low} to ${high}`, name);
		return n;
	};
	const principal = p.get("principal");
	const cursor = whole("cursor", 1, Number.MAX_SAFE_INTEGER);
	const query: RequestQuery = {
		limit: whole("limit", 1, 500) ?? 100,
		...(status ? { status: status as RequestStatus } : {}),
		...(scope ? { scope: scope as ActivityScope } : {}),
		...(p.get("item_id") ? { item_id: p.get("item_id") as string } : {}),
		// `me`: the caller's own requests.
		...(principal ? { principal: principal === "me" ? a.caller.id : principal } : {}),
		...(cursor === undefined ? {} : { before_id: cursor }),
	};
	const { requests, next } = await storeOf(a)({ op: "list", query, now: a.now() });
	return json({
		requests: await Promise.all(
			requests.map((request) => shownRequest(a.store, request, a.page, a.project, a.caller)),
		),
		next,
	});
}

/**
 * `GET /v0/approvals/{id}`: one request; with `preview=true`, for a person,
 * what approving it would do now: its call's dry run, made as the caller.
 */
export async function oneRequest(a: ApprovalsAsked): Promise<Response> {
	const request = await requestAt(a);
	const shown = await shownRequest(a.store, request, a.page, a.project, a.caller);
	if (a.url.searchParams.get("preview") !== "true") return json(shown);
	let preview: Record<string, unknown>;
	if (isLimited(a.caller)) {
		preview = { available: false, detail: "a preview is shown to a person deciding the request" };
	} else if (request.status !== "pending") {
		preview = { available: false, detail: `the request is ${request.status}` };
	} else if (!DRY_RUNS.has(request.operation)) {
		preview = {
			available: false,
			detail: "this call answers no dry run: its body says what it would do",
		};
	} else {
		const answered = await a.replay(request, true);
		const body = await answered.json().catch(() => null);
		preview = answered.ok
			? { available: true, answer: body }
			: {
					available: false,
					detail:
						(body as { detail?: unknown } | null)?.detail ??
						`its route answered ${answered.status}`,
				};
	}
	return json({ ...shown, preview });
}

async function decisionOf(a: ApprovalsAsked): Promise<string | null> {
	const text = await a.request.text();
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
	noteBody(a.request, body);
	const parsed = v.safeParse(ApprovalDecisionRequest, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a decision");
	return parsed.output.note ?? null;
}

/** The object a request was asked against, as it is now: why it may not be applied, or null where it may. */
async function drift(store: FlagStore, request: ChangeRequest): Promise<string | null> {
	// A skill's is its route's: a publish names the version it edits from, and a newer one is 409.
	// An insight, a dashboard or an alert keeps no version: its call, made again, finds it or answers 404.
	// The project's budget is always there: its call sets what was asked, whatever it is now.
	if (
		request.item_id === null ||
		request.scope === "Skill" ||
		request.scope === "Insight" ||
		request.scope === "Dashboard" ||
		request.scope === "Alert" ||
		request.scope === "Project"
	)
		return null;
	const now =
		request.scope === "FeatureFlag"
			? await flagById(store, request.item_id)
			: request.scope === "Cohort"
				? await cohortById(store, request.item_id)
				: request.scope === "Destination"
					? await destinationById(store, request.item_id)
					: await experimentById(store, request.item_id);
	if (!now) return `${request.item_key} is gone`;
	if (request.version !== null && now.version !== request.version) {
		return `${request.item_key} changed since the request was made: it was at version ${request.version}, and is at ${now.version}. The agent can ask again`;
	}
	return null;
}

/**
 * `POST /v0/approvals/{id}/approve`: the request's call made again as the
 * caller, a person, once, while its object is as it was asked against.
 */
export async function approveRequest(a: ApprovalsAsked): Promise<Response> {
	refuseAgents(a.caller);
	const note = await decisionOf(a);
	const requests = storeOf(a);
	// What its call is sure to need, checked before it is claimed: a refusal leaves it waiting.
	const lacking = requestNeeds(await requestAt(a), false).find(
		(scope) => !grants(a.caller.scopes, scope as Scope),
	);
	if (lacking) throw missingScope(lacking);
	const by: Principal = {
		id: a.caller.id,
		label: a.caller.label,
		template: a.caller.template ?? "custom",
	};
	const claimed = await requests({ op: "claim", id: idOf(a.id), by, note, now: a.now() });
	if ("refused" in claimed) throw refusedError(claimed.refused);
	const request = claimed.request;
	const changed = await drift(a.store, request);
	if (changed) {
		const settled = await requests({
			op: "settle",
			id: request.id,
			outcome: { status: "failed", why: changed },
			now: a.now(),
		});
		const error = conflict(`Not made: ${changed}.`);
		error.body.code = "request_stale";
		error.body.extra = {
			request: settled ? await shownRequest(a.store, settled) : null,
		};
		throw error;
	}
	let answered: Response;
	try {
		answered = await a.replay(request, false);
	} catch (error) {
		const why = error instanceof Error ? error.message : "it could not be made";
		await requests({
			op: "settle",
			id: request.id,
			outcome: { status: "failed", why },
			now: a.now(),
		});
		throw error;
	}
	const text = await answered.text();
	let body: unknown = text;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		// Kept as it came.
	}
	// Kept as any reader is shown it from now on; the answer whole is the approver's, below.
	const result = shownAnswer(request.operation, { status: answered.status, body });
	if (!answered.ok) {
		const detail = (body as { detail?: unknown } | null)?.detail;
		const why = typeof detail === "string" ? detail : `its route answered ${answered.status}`;
		const settled = await requests({
			op: "settle",
			id: request.id,
			outcome: { status: "failed", why, result },
			now: a.now(),
		});
		const error = conflict(`Approved, and not made: ${why}`);
		error.body.code = "request_failed";
		error.body.extra = {
			request: settled ? await shownRequest(a.store, settled) : null,
			answer: body,
		};
		throw error;
	}
	const entry = (body as { activity_id?: unknown } | null)?.activity_id;
	const settled = await requests({
		op: "settle",
		id: request.id,
		outcome: {
			status: "applied",
			entry: typeof entry === "number" ? entry : null,
			result,
		},
		now: a.now(),
	});
	return json({
		applied: true,
		request: settled ? await shownRequest(a.store, settled) : null,
		answer: body,
	});
}

/** `POST /v0/approvals/{id}/deny`: the request turned down, and recorded so. */
export async function denyRequest(a: ApprovalsAsked): Promise<Response> {
	refuseAgents(a.caller);
	const note = await decisionOf(a);
	const denied = await storeOf(a)({
		op: "deny",
		id: idOf(a.id),
		by: { id: a.caller.id, label: a.caller.label, template: a.caller.template ?? "custom" },
		note,
		now: a.now(),
	});
	if ("refused" in denied) throw refusedError(denied.refused);
	return json({
		applied: false,
		request: await shownRequest(a.store, denied.request),
	});
}

/**
 * The call a request makes again, as its route reads one: its path, its
 * method, and its body with the version it was asked against where the
 * route takes one; and the agent's reason and links in their headers, so
 * the change is recorded with them.
 */
export function replayed(
	request: ChangeRequest,
	dryRun: boolean,
): { path: string; method: string; headers: Record<string, string>; body: string | null } {
	let body: Body | null = null;
	if (request.body !== null) {
		try {
			const parsed = JSON.parse(request.body) as unknown;
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
				body = parsed as Body;
		} catch {
			// A body that does not read is sent as it was: its route refuses it.
		}
	}
	const versioned = TAKES_VERSION.has(request.operation) && request.version !== null;
	if (versioned || dryRun) {
		body = {
			...body,
			...(versioned ? { expected_version: request.version } : {}),
			...(dryRun ? { dry_run: true } : {}),
		};
	}
	const links = Object.fromEntries(
		Object.entries(request.links).filter(([kind]) => !SERVER_LINKS.has(kind)),
	);
	return {
		path: request.path,
		method: request.method,
		headers: {
			"content-type": "application/json",
			...(request.reason ? { [INTENT_HEADER]: encodeURIComponent(request.reason) } : {}),
			...(Object.keys(links).length
				? { [LINKS_HEADER]: encodeURIComponent(JSON.stringify(links)) }
				: {}),
		},
		body: body === null ? (request.body ?? null) : JSON.stringify(body),
	};
}
