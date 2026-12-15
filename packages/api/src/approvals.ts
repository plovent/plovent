/**
 * Approvals (API.md §5.45):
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
	type ActivityNote,
	type ActivityScope,
	BANDIT_PRINCIPAL,
	type ChangeRequest,
	CHECK_STATUSES,
	type CheckStatus,
	type EvidenceChange,
	type EvidenceCheck,
	type EvidenceDiff,
	type EvidencePreview,
	type EvidenceScreenshot,
	type FlagStore,
	LINK_KINDS,
	MAX_COMMENT,
	MAX_REQUEST_BODY,
	mintPreview,
	PREVIEW_MAX_SECONDS,
	PREVIEW_PARAMETER,
	type Principal,
	previewKeyFor,
	REQUEST_STATUSES,
	type RequestEvidence,
	type RequestQuery,
	type RequestStatus,
	SERVER_LINKS,
	type StoredFlag,
} from "@plovent/flags";
import {
	CHANGE_REQUEST_CREATED,
	CHANGE_REQUEST_DECIDED,
	type InternalEvent,
	templateById,
} from "@plovent/destinations";
import { redactWebhookUrl } from "@plovent/library";
import * as v from "valibot";
import { type AgentWritesSettings, agentWritesOf, approvable, WAITED } from "./agentpolicy.ts";
import {
	INTENT_HEADER,
	LINKS_HEADER,
	noteOf,
	type PolicyRefusal,
	type Via,
	type WritesAsked,
} from "./agentwrites.ts";
import { noteBody } from "./apicalls.ts";
import { ADMIN, type Caller, isLimited } from "./auth.ts";
import { changeLink } from "./changelink.ts";
import { flagJson } from "./flagjson.ts";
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
import { previewableVariants } from "./previews.ts";
import { slotEvidence } from "./slotlaunch.ts";
import { experimentJson } from "./savedexperiments.ts";
import { DECIDES, grants, type Scope } from "./scopes.ts";
import { ApprovalCommentRequest, ApprovalDecisionRequest } from "./schema.ts";
import type { TokenStore } from "./tokens.ts";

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
	/** A campaign link's key, by its id: what a request about it is for. */
	linkKey?: (id: string) => Promise<string | null>;
	/**
	 * The request told to the project's internal destinations, as
	 * `$change_request_created` (§5.45): those hearing it, an email or a chat
	 * channel, tell a person it waits. Without it, nobody is told.
	 */
	notify?: (event: InternalEvent) => Promise<unknown>;
	/**
	 * The deployment's key each project's preview key is derived from: where
	 * the requester names the site's page (`x-plovent-evidence`'s `page`),
	 * the request carries a preview link of each of its flag's variants.
	 */
	previewKey?: (() => Promise<Uint8Array>) | undefined;
	/**
	 * The project's own hosts (`seocheck.ts`' `ownHosts`, never its events'): a page the
	 * requester names is used for preview links only where it is on one.
	 */
	hosts?: (() => Promise<Set<string>>) | undefined;
	/**
	 * A change that waits for a person whoever asks: a person's own draft (a
	 * slot's props edited by hand, API.md §5.67) is a request
	 * though they have full access. Unset, only a limited credential's
	 * refusal is asked of a person.
	 */
	anyone?: boolean;
	/** Whether what it launches was generated by an agent: a slot's variants (`generatedLaunch`). */
	generated?: boolean;
	/**
	 * Plovent's own evidence a route made for the request beside what is read
	 * here: a landing page's checks and its preview link (§5.68).
	 */
	evidence?: { checks?: EvidenceCheck[]; previews?: EvidencePreview[] };
}

/**
 * The header a requester says its evidence in (§5.45), percent-encoded JSON:
 * `cites`, `checks` it ran, `screenshots` it took and the site's `page` to
 * make preview links on. Read only where its write becomes a change
 * request; each part its claim, shown as the requester's.
 */
export const EVIDENCE_HEADER = "x-plovent-evidence";

/** The most of each part of a requester's evidence kept. */
const MOST = { cites: 20, checks: 30, screenshots: 16, text: 500, previews: 6 } as const;

const textOf = (value: unknown, most: number = MOST.text): string | null =>
	typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, most) : null;

/** A URL as evidence carries one: `https:` (or `http:` on this machine), with no credentials. */
function urlOf(value: unknown): string | null {
	const text = textOf(value, 2_000);
	if (!text) return null;
	try {
		const url = new URL(text);
		const local = /^(?:localhost|127\.0\.0\.1|\[::1\])$|\.localhost$/u.test(url.hostname);
		if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
		if (url.username !== "" || url.password !== "") return null;
		return url.href;
	} catch {
		return null;
	}
}

/** What the requester said of its evidence, as kept: each part read for what it may be, the rest left out. */
export interface Claimed {
	cites: string[];
	checks: EvidenceCheck[];
	screenshots: EvidenceScreenshot[];
	page: string | null;
}

/**
 * The evidence header read; what is not JSON, nothing; each part checked,
 * the rest left out. A screenshot is the requester's link, never one the
 * deployment serves (`own`, its origin): an image there would pass as
 * Plovent's own, another variant's gates' among them.
 */
export function claimedEvidence(header: string | null, own: string | null = null): Claimed {
	const none: Claimed = { cites: [], checks: [], screenshots: [], page: null };
	if (!header) return none;
	let parsed: unknown;
	try {
		parsed = JSON.parse(decodeURIComponent(header));
	} catch {
		return none;
	}
	if (!isRecord(parsed)) return none;
	const list = (value: unknown) => (Array.isArray(value) ? value : []);
	return {
		cites: list(parsed.cites)
			.map((one) => textOf(one, 200))
			.filter((one): one is string => one !== null)
			.slice(0, MOST.cites),
		checks: list(parsed.checks)
			.flatMap((one): EvidenceCheck[] => {
				if (!isRecord(one)) return [];
				const id = textOf(one.id, 100);
				const status = one.status as CheckStatus;
				if (!id || !CHECK_STATUSES.includes(status)) return [];
				return [
					{
						id,
						name: textOf(one.name, 200) ?? id,
						status,
						detail: textOf(one.detail, 2_000),
						source: "requester",
					},
				];
			})
			.slice(0, MOST.checks),
		screenshots: list(parsed.screenshots)
			.flatMap((one): EvidenceScreenshot[] => {
				if (!isRecord(one)) return [];
				const viewport =
					one.viewport === "mobile" ? "mobile" : one.viewport === "desktop" ? "desktop" : null;
				const arm = one.arm === "control" ? "control" : one.arm === "variant" ? "variant" : null;
				const url = urlOf(one.url);
				if (!viewport || !arm || !url || (own !== null && new URL(url).origin === own)) return [];
				return [
					{
						viewport,
						arm,
						variant: textOf(one.variant, 200),
						key: null,
						url,
						alt: textOf(one.alt),
						source: "requester",
					},
				];
			})
			.slice(0, MOST.screenshots),
		page: urlOf(parsed.page),
	};
}

/** A call's fields that say how it is made, not what it changes: never in a diff. */
const NOT_CHANGES = new Set([
	"expected_version",
	"expected_flag_version",
	"version",
	"dry_run",
	"reason",
	"links",
	// Which rule a rollout sets: what it changes is that rule's share.
	"rule_id",
]);

/**
 * What a call with no body changes, as the object's own fields say it: a
 * flag turned on, an experiment launched. A call with a body changes what it
 * names.
 */
const ACTIONS: Readonly<Record<string, Body>> = {
	enableFlag: { active: true },
	disableFlag: { active: false },
	deleteFlag: { deleted: true },
	launchExperiment: { status: "running" },
	pauseExperiment: { status: "paused" },
	resumeExperiment: { status: "running" },
	endExperiment: { status: "stopped" },
	resetExperiment: { status: "draft" },
	archiveExperiment: { archived: true },
	unarchiveExperiment: { archived: false },
};

/** The most changes a diff keeps, and the longest value it shows whole. */
const MOST_CHANGES = 200;
const LONGEST_VALUE = 4_000;

/** A value as a diff shows it: whole, or where it is long, its JSON cut short. */
function diffValue(value: unknown): unknown {
	const text = JSON.stringify(value ?? null);
	return text.length <= LONGEST_VALUE ? value : `${text.slice(0, LONGEST_VALUE)}…`;
}

const pointer = (path: string, key: string | number) =>
	`${path}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`;

/**
 * Every change from `before` to `after`, deepest first where both are
 * objects, or arrays of the same length; else the value whole. Generic JSON:
 * a slot's props are diffed the same way, against their control.
 */
export function jsonDiff(before: unknown, after: unknown, path = ""): EvidenceChange[] {
	if (JSON.stringify(before) === JSON.stringify(after)) return [];
	if (before === undefined) return [{ path, op: "add", after: diffValue(after) }];
	if (after === undefined) return [{ path, op: "remove", before: diffValue(before) }];
	if (isRecord(before) && isRecord(after)) {
		const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
		return keys.flatMap((key) => jsonDiff(before[key], after[key], pointer(path, key)));
	}
	if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
		return before.flatMap((one, i) => jsonDiff(one, after[i], pointer(path, i)));
	}
	return [{ path, op: "change", before: diffValue(before), after: diffValue(after) }];
}

/**
 * A request's diff (§5.45): the fields its call sends against the object's
 * same fields as the API shows it, a call with no body by what it does
 * (`ACTIONS`); against nothing for one it would make. A flag's and an
 * experiment's only: what else a request changes may hold secrets, and its
 * call says it whole.
 */
async function requestDiff(
	e: Escalation,
	bound: Bound,
	shownCall: unknown,
): Promise<EvidenceDiff | null> {
	if (bound.scope !== "FeatureFlag" && bound.scope !== "Experiment") return null;
	const sent = isRecord(shownCall) ? shownCall : {};
	const asked: Body = {
		...Object.fromEntries(Object.entries(sent).filter(([key]) => !NOT_CHANGES.has(key))),
		...ACTIONS[e.operation],
	};
	let current: Body | null = null;
	if (bound.item_id !== null) {
		if (bound.scope === "FeatureFlag") {
			const flag = (await e.store.list()).flags.find((one) => String(one.id) === bound.item_id);
			current = flag ? (flagJson(flag) as unknown as Body) : null;
			// A rollout's share is its rule's: the one it names, else the first with a share.
			if (flag && e.operation === "setFlagRollout") {
				const rule =
					flag.filters.rules.find((one) => "id" in one && one.id === sent.rule_id) ??
					flag.filters.rules.find((one) => "rollout_percentage" in one);
				current = {
					...current,
					rollout_percentage:
						rule && "rollout_percentage" in rule ? (rule.rollout_percentage as unknown) : null,
				};
			}
		} else {
			const read = await e.store.experiments({ op: "get", id: Number(bound.item_id) });
			current = read ? experimentJson(read, "UTC") : null;
		}
	}
	const changes = current
		? Object.entries(asked).flatMap(([key, value]) =>
				jsonDiff(current[key], value, pointer("", key)),
			)
		: jsonDiff(undefined, asked).flatMap((one) =>
				one.path === "" && isRecord(one.after)
					? Object.entries(one.after).map(([key, value]): EvidenceChange => ({
							path: pointer("", key),
							op: "add",
							after: value,
						}))
					: [one],
			);
	return {
		against: current ? "current" : "nothing",
		changes: changes.slice(0, MOST_CHANGES),
		truncated: changes.length > MOST_CHANGES,
	};
}

/** The flag a request's preview links are of: its own, or its experiment's. */
async function flagOfRequest(e: Escalation, bound: Bound): Promise<StoredFlag | null> {
	if (bound.item_id === null) return null;
	if (bound.scope === "FeatureFlag") {
		return (await e.store.list()).flags.find((one) => String(one.id) === bound.item_id) ?? null;
	}
	if (bound.scope !== "Experiment") return null;
	const read = await e.store.experiments({ op: "get", id: Number(bound.item_id) });
	return read?.flag ?? null;
}

/**
 * Preview links of the request's flag's variants on the page the requester
 * named (§5.46), lasting as long as the request waits, a week at most:
 * whoever decides it opens each variant on the real site. None without a
 * page, a key, or a flag with an experiment's variants.
 */
async function requestPreviews(
	e: Escalation,
	bound: Bound,
	page: string | null,
	until: number,
): Promise<EvidencePreview[]> {
	if (!page || !e.previewKey) return [];
	const flag = await flagOfRequest(e, bound);
	if (!flag) return [];
	const variants = [...previewableVariants(flag).keys()].slice(0, MOST.previews);
	if (variants.length === 0) return [];
	const key = await previewKeyFor(await e.previewKey(), e.project);
	const expiresAt = Math.min(until, e.now() + PREVIEW_MAX_SECONDS * 1000);
	return Promise.all(
		variants.map(async (variant) => {
			const url = new URL(page);
			url.searchParams.set(
				PREVIEW_PARAMETER,
				await mintPreview(key, { project: e.project, flag: flag.key, variant, expiresAt }),
			);
			return { flag: flag.key, variant, url: url.href, expires_at: expiresAt };
		}),
	);
}

/** Whether a page the requester named is on one of the project's own hosts (§5.46). */
async function ownPage(e: Escalation, page: string): Promise<boolean> {
	if (!e.hosts) return false;
	const hosts = await e.hosts().catch(() => new Set<string>());
	return hosts.has(new URL(page).hostname.toLowerCase());
}

/** The policy's hold as checks: each blocker that held the write, one a wait lifts as a warning. */
const policyChecks = (refusal: PolicyRefusal): EvidenceCheck[] =>
	refusal.blockers.map((blocker) => ({
		id: `agent_policy.${blocker.code}`,
		name: "Agent policy",
		status: WAITED.has(blocker.code) ? "warn" : "fail",
		detail: blocker.detail,
		source: "plovent",
	}));

/** What a request carries for whoever decides it: Plovent's own, and what the requester claimed. */
async function evidenceOf(
	e: Escalation,
	asked: {
		bound: Bound;
		refusal: PolicyRefusal;
		note: ActivityNote;
		shownCall: unknown;
		until: number;
	},
): Promise<RequestEvidence> {
	const claimed = claimedEvidence(e.request.headers.get(EVIDENCE_HEADER), e.url.origin);
	// The page it names is one of the project's own sites', else no preview link is made on it.
	const page = claimed.page && (await ownPage(e, claimed.page)) ? claimed.page : null;
	const { note } = asked;
	// The links it gave are what it cites too: an issue, a recording, a release, a commit.
	const linked = Object.entries(note.links ?? {})
		.filter(([kind]) => !SERVER_LINKS.has(kind))
		.map(([kind, value]) => `${kind}:${value}`);
	// A slot experiment's: its variants' gates' checks and screenshots, props and proposers' words (§5.52).
	const slot =
		asked.bound.scope === "Experiment" && asked.bound.item_id !== null
			? await slotEvidence(e.store, Number(asked.bound.item_id), e.now()).catch(() => null)
			: null;
	const diff = await requestDiff(e, asked.bound, asked.shownCall).catch(() => null);
	return {
		rationale: note.reason ?? slot?.rationale ?? null,
		diff:
			slot && slot.changes.length > 0
				? {
						against: "control",
						changes: [...(diff?.changes ?? []), ...slot.changes].slice(0, MOST_CHANGES),
						truncated:
							(diff?.truncated ?? false) ||
							(diff?.changes.length ?? 0) + slot.changes.length > MOST_CHANGES,
					}
				: diff,
		checks: [
			...policyChecks(asked.refusal),
			...(slot?.checks ?? []),
			...(e.evidence?.checks ?? []),
			...claimed.checks,
		],
		screenshots: [...(slot?.screenshots ?? []), ...claimed.screenshots].slice(0, MOST.screenshots),
		cites: [...new Set([...linked, ...(slot?.cites ?? []), ...claimed.cites])].slice(0, MOST.cites),
		requested_by: {
			id: note.principal.id,
			label: note.principal.label,
			template: note.template,
			limited: note.limited,
			via: note.via,
			client: note.client ?? null,
		},
		previews: [
			...(e.evidence?.previews ?? []),
			...(await requestPreviews(e, asked.bound, page ?? slot?.page ?? null, asked.until).catch(
				() => [],
			)),
		],
		generated: e.generated === true,
	};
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
	const checks = request.evidence?.checks ?? [];
	const counted = (status: CheckStatus) => checks.filter((one) => one.status === status).length;
	return {
		event: CHANGE_REQUEST_CREATED,
		properties: {
			// Its evidence in brief: how its checks came out, and a variant's preview link.
			checks: (["fail", "warn", "pass"] as const)
				.filter((status) => counted(status) > 0)
				.map((status) => `${counted(status)} ${status}`)
				.join(", "),
			preview_url: request.evidence?.previews[0]?.url ?? "",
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

/**
 * A landing page made without a merge (§5.68), by its id: the project's
 * object, as a budget is, since a page is no flag's; its own route refuses
 * a version made live over one that changed since it was asked.
 */
async function pageAsked(e: Pick<Escalation, "store" | "id" | "project">): Promise<Bound | null> {
	const entry = e.store.pages ? await e.store.pages({ op: "get", id: e.id }) : null;
	if (!entry || !("slug" in entry)) return null;
	return {
		scope: "Project",
		item_id: e.project,
		item_key: `landing page \`${entry.slug}\``,
		version: null,
	};
}

/** A flag as kept, by its id, as an entry names it. */
const flagKept = async (store: FlagStore, id: string): Promise<StoredFlag | null> =>
	(await store.list()).flags.find((one) => String(one.id) === id) ?? null;

/** A flag by its id, as an entry names it. */
async function flagById(store: FlagStore, id: string): Promise<Bound | null> {
	const flag = await flagKept(store, id);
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

/** The secret inputs of the coding agents' presets a channel for error tracking is made from (§5.22). */
const AGENT_SECRET_INPUTS: ReadonlySet<string> = new Set(
	[
		"template-coding-agent-webhook",
		"template-claude-code-routine",
		"template-devin-session",
		"template-cursor-agent",
	].flatMap(
		(id) =>
			templateById(id)
				?.inputs_schema.filter((item) => item.secret)
				.map((item) => item.key) ?? [],
	),
);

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
	// An optimizer's new arm (§5.59): a generated variant entering its split.
	addExperimentArm: experimentOf,
	resetExperiment: experimentOf,
	// A landing page made without a merge (§5.68): made live, or taken down, by a person.
	publishPage: pageAsked,
	unpublishPage: pageAsked,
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
	// A limited credential's channel for error tracking's notices that would send anew (§5.22).
	createErrorDestination: async (_e, body) => ({
		scope: "Destination",
		item_id: null,
		item_key:
			typeof body.name === "string" && body.name !== ""
				? body.name
				: "a new channel for error tracking's notices",
		version: null,
	}),
	updateErrorDestination: (e) => destinationById(e.store, e.id),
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
	// A limited credential's campaign link to a host no one listed, or its change to a person's (§5.71).
	createLink: async (_e, body) => ({
		scope: "Link",
		item_id: null,
		item_key: typeof body.key === "string" && body.key !== "" ? body.key : "a new link",
		version: null,
	}),
	updateLink: async (e) => ({
		scope: "Link",
		item_id: e.id,
		item_key: (await e.linkKey?.(e.id).catch(() => null)) || `link ${e.id}`,
		version: null,
	}),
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
	"addExperimentArm",
]);

/** The operations that answer a dry run: what a request's preview shows. */
const DRY_RUNS = new Set([
	"setFlagRollout",
	"enableFlag",
	"disableFlag",
	"setExperimentRollout",
	"revertActivity",
	"shipExperimentVariant",
	"addExperimentArm",
]);

const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());

/** The scopes approving or denying a request can need: the write scopes of what requests change, or the approver's. */
export type RequestScope =
	| typeof DECIDES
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
	| "error_tracking:write"
	| "link:write";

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
									: request.scope === "Link"
										? "link:write"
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
	// A channel's webhook cut to its host, and a coding agent's secret inputs shown as set (§5.22).
	if (
		request.operation === "createErrorDestination" ||
		request.operation === "updateErrorDestination"
	) {
		const shown: Record<string, unknown> = { ...body };
		if (typeof body.webhook_url === "string")
			shown.webhook_url = redactWebhookUrl(body.webhook_url);
		if (isRecord(body.inputs)) {
			shown.inputs = Object.fromEntries(
				Object.entries(body.inputs).map(([key, value]) => [
					key,
					AGENT_SECRET_INPUTS.has(key) ? shownSecret() : value,
				]),
			);
		}
		return shown;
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
 * Whether the caller decides requests as an approver (§5.45): holding
 * `change_request:write` by name, the `approver` template's, whatever else
 * it holds; or everything, with full access. Never through `*` held by a
 * limited credential, and never on the `agent` template, which may not hold
 * it (`accessOf`). An approver decides any request, the scopes its call
 * needs lent to its approval alone (`approvingCaller`).
 */
export const approves = (caller: Caller): boolean =>
	(caller.scopes as readonly string[]).includes(DECIDES) ||
	(!isLimited(caller) && caller.scopes.includes("*"));

/**
 * The caller an approval is made again as: an approver, with the scopes the
 * request's call needs and no limits, for that call alone, so it is held to
 * every check a person's own call is and recorded as theirs; anyone else as
 * they are, whose full access and write scopes `approveRequest` checked.
 */
export function approvingCaller(
	caller: Caller,
	request: Pick<ChangeRequest, "operation" | "scope">,
): Caller {
	if (!approves(caller) || !isLimited(caller)) return caller;
	return {
		...caller,
		scopes: [...new Set([...caller.scopes, ...(requestNeeds(request) as Scope[])])],
		limited: false,
	};
}

/**
 * Whether the caller could decide the request, as `approveRequest` asks: one
 * still waiting, read by an approver, or by a credential with full access
 * that holds what its call is sure to need. They are shown the call whole, a webhook's address,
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
	(approves(caller) ||
		(!isLimited(caller) &&
			requestNeeds(request, false).every((scope) => grants(caller.scopes, scope as Scope))));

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
		evidence: request.evidence
			? {
					...request.evidence,
					previews: request.evidence.previews.map((one) => ({
						...one,
						expires_at: iso(one.expires_at),
					})),
				}
			: null,
		comments: request.comments.map((comment) => ({ ...comment, at: iso(comment.at) })),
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
	if ((!isLimited(e.caller) && !e.anyone) || e.killed || !approvable(refusal.refused)) return null;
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
	const kept = { ...note, ...(reason ? { reason } : {}), links };
	const ttl = settings.approval_ttl_minutes * 60_000;
	const evidence = await evidenceOf(e, {
		bound,
		refusal,
		note: kept,
		shownCall,
		until: now + ttl,
	});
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
			note: kept,
			// A person in the app, signed in as an API token: which, so the token decides nothing they asked.
			signed_in_as: e.caller.signedInAs ?? null,
			ttl_ms: ttl,
			evidence,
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
			detail: `Not changed: ${refusal.refused.detail} This project asks a person instead: change request ${made.request.id} waits for one until ${shown.expires_at}. ${where} Nothing changes unless a person approves it, and \`change_requests\` with its \`id\` (\`GET /v0/approvals/${made.request.id}\`) says what came of it.`,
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
	/** The deployment's tokens: who issued a token that asked, where a request is held to another person. */
	tokens?: TokenStore | undefined;
	/**
	 * A decision told to the project's internal destinations, as
	 * `$change_request_decided`: whoever was told the request waits hears what came of it.
	 */
	notify?: (event: InternalEvent) => Promise<unknown>;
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
	const request = await requestAt(a);
	return approves(a.caller) ? DECIDES : scopeNeeded(request);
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
		detail: `A limited credential never approves or denies a change request, its own or another's: this one is on the \`${caller.template ?? "custom"}\` template. One with full access does, or an approver (\`change_request:write\`), on the approval page, in the app or with its own token.`,
		extra: { template: caller.template ?? "custom", limited: true },
	});
}

/**
 * Whom a principal stands for: itself, and for a token, whoever issued it,
 * up the line, a person signed in (`oauth:<person>`) or another token. Never
 * `ADMIN_TOKEN` above it: the deployment's break-glass, from which the first
 * tokens are issued, is nobody's person.
 */
async function standsFor(id: string, a: ApprovalsAsked): Promise<Set<string>> {
	const ids = new Set([id]);
	let at = id;
	for (let hop = 0; hop < 8 && at.startsWith("tok_") && a.tokens; hop++) {
		const record = await a.tokens.find(at, a.now()).catch(() => null);
		if (!record || record.created_by === ADMIN.id) break;
		at = record.created_by;
		ids.add(at);
	}
	return ids;
}

/**
 * Whom the caller stands for: itself, and for a person signed in to the app
 * as an API token (`signedInAs`), that token and whoever issued it too. The
 * person is the token's holder under another id, so what the token asked,
 * or a token up its line, they asked.
 */
async function callerStandsFor(a: ApprovalsAsked): Promise<Set<string>> {
	const ids = await standsFor(a.caller.id, a);
	if (a.caller.signedInAs !== undefined) {
		for (const id of await standsFor(a.caller.signedInAs, a)) ids.add(id);
	}
	return ids;
}

/**
 * Whether the caller is who asked for the request, as the project holds it
 * (`approver_must_differ`, `approver_other_person`): the same credential —
 * the same token, a person signed in to the app as it, or a person signed
 * in deciding what they asked as themselves, not through an assistant
 * (`via: "mcp"`); and the other way round, the token a person was signed in
 * as when they asked in the app (the request's `signed_in_as`), or one it
 * issued — or, where the project asks for another person, anyone the
 * request was asked for. A request kept before requests kept that token
 * names none, and is held as it was. The refusal, or null where they may.
 */
async function requesterHold(
	a: ApprovalsAsked,
	request: ChangeRequest,
	settings: AgentWritesSettings,
): Promise<ApiError | null> {
	const { caller } = a;
	// The token the person who asked was signed in to the app as: they are its holder under another id.
	const asToken = request.signed_in_as ?? null;
	// The requester's own credential, or one it issued, up the line: a token a requester mints
	// itself is the requester deciding its own request, as is the person it signs in to the app as;
	// and the token a person asked as in the app, as themselves, is that person deciding by the API.
	const same =
		(caller.id === request.principal.id &&
			(!caller.id.startsWith("oauth:") || request.via !== "mcp")) ||
		(caller.id !== request.principal.id &&
			request.principal.id.startsWith("tok_") &&
			(await callerStandsFor(a)).has(request.principal.id)) ||
		(asToken !== null && request.via !== "mcp" && (await callerStandsFor(a)).has(asToken));
	if (same && settings.approver_must_differ) {
		return new ApiError(403, {
			type: "permission_denied",
			code: "approver_is_requester",
			detail: `Change request ${request.id} was asked by this credential (${request.principal.label}), or the one that issued it, and a request is decided by someone other than whoever asked (\`agent_writes.approver_must_differ\`): another approver decides it.`,
		});
	}
	if (!settings.approver_other_person) return null;
	const theirs = await standsFor(request.principal.id, a);
	if (asToken !== null) for (const id of await standsFor(asToken, a)) theirs.add(id);
	const mine = await callerStandsFor(a);
	if (![...mine].some((id) => theirs.has(id))) return null;
	return new ApiError(403, {
		type: "permission_denied",
		code: "approver_same_person",
		detail: `Change request ${request.id} was asked for the person deciding it (${request.principal.label}${request.client ? `, through ${request.client}` : ""}), and this project has another person decide (\`agent_writes.approver_other_person\`).`,
	});
}

/**
 * Whether the caller may decide the request (§5.45): an approver, or full
 * access holding what its call is sure to need; and not who asked, as the
 * project holds it. Throws the refusal.
 */
async function mayDecide(a: ApprovalsAsked, request: ChangeRequest): Promise<void> {
	if (!approves(a.caller)) {
		refuseAgents(a.caller);
		// What its call is sure to need, checked before it is claimed: a refusal leaves it waiting.
		const lacking = requestNeeds(request, false).find(
			(scope) => !grants(a.caller.scopes, scope as Scope),
		);
		if (lacking) throw missingScope(lacking);
	}
	const settings = agentWritesOf((await a.store.projectSettings()).agent_writes);
	const held = await requesterHold(a, request, settings);
	if (held) throw held;
}

/** Whether the caller may decide it now, and if not, why: what a page shows beside a request. */
async function decidable(
	a: ApprovalsAsked,
	request: ChangeRequest,
): Promise<{ may_decide: boolean; may_decide_detail: string | null }> {
	if (request.status !== "pending") {
		return { may_decide: false, may_decide_detail: `the request is ${request.status}` };
	}
	try {
		await mayDecide(a, request);
		return { may_decide: true, may_decide_detail: null };
	} catch (error) {
		if (!(error instanceof ApiError)) throw error;
		return { may_decide: false, may_decide_detail: error.body.detail };
	}
}

/**
 * A decision, as its internal event says it (`$change_request_decided`):
 * what was asked and by whom, whether it was approved and made, approved and
 * not made, or denied, by whom, and what they said; each as text.
 */
export function changeRequestDecidedEvent(request: ChangeRequest): InternalEvent {
	return {
		event: CHANGE_REQUEST_DECIDED,
		properties: {
			request_id: request.id,
			operation: request.operation,
			scope: request.scope,
			item_id: request.item_id ?? "",
			item_key: request.item_key,
			decision: request.status === "applying" ? "approved" : request.status,
			decided_by: request.decided_by?.label || request.decided_by?.id || "",
			note: request.note ?? "",
			outcome: request.outcome ?? "",
			requested_by: request.principal.label || request.principal.id,
			via: request.via,
		},
	};
}

/** A decision told, where the project has destinations hearing it: a failed telling is logged, never the decision's answer. */
async function tellDecided(a: ApprovalsAsked, request: ChangeRequest | null): Promise<void> {
	if (!a.notify || !request) return;
	await a
		.notify(changeRequestDecidedEvent(request))
		.catch((error: unknown) =>
			console.error(
				"change request's decision not told",
				error instanceof Error ? error.message : "error",
			),
		);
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
		scope !== "Project" &&
		scope !== "Link"
	) {
		throw invalid(
			"invalid_choice",
			"`scope` is FeatureFlag, Experiment, Cohort, Skill, Destination, Insight, Dashboard, Alert, Project or Link",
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
	const shown = {
		...(await shownRequest(a.store, request, a.page, a.project, a.caller)),
		// Whether the reader may decide it, and if not, why: what a page offers or says.
		...(await decidable(a, request)),
	};
	if (a.url.searchParams.get("preview") !== "true") return json(shown);
	let preview: Record<string, unknown>;
	if (!decides(a.caller, request)) {
		preview = { available: false, detail: "a preview is shown to a person deciding the request" };
	} else if (request.status !== "pending") {
		preview = { available: false, detail: `the request is ${request.status}` };
	} else if (!DRY_RUNS.has(request.operation)) {
		preview = {
			available: false,
			detail: "this call answers no dry run: its body says what it would do",
		};
	} else {
		// Its dry run against the version it stands at: a bandit's updates since leave it standing.
		const stands = await standing(a.store, request);
		const answered = await a.replay(
			"changed" in stands ? request : asStanding(request, stands.version),
			true,
		);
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

/** A page of an experiment's record, read back for a bandit's own versions. */
const REWEIGHT_PAGE = 100;
/** The pages read: 800 versions, more than a bandit writes (`BANDIT.max_versions`, 720). */
const REWEIGHT_PAGES = 8;

/**
 * Whether every version an experiment was written at after `from`, up to
 * `to`, was a bandit's own update of its split (`reweighted`, §5.59): the
 * system's, each recorded with the version it wrote. A bandit writes one
 * as often as hourly, each moving the experiment's version, so a request
 * asked against the version before would otherwise never last long enough
 * to be decided. A step the record does not hold, or anyone else's, is a
 * change like any other.
 */
async function onlyReweighted(
	store: FlagStore,
	id: string,
	from: number,
	to: number,
): Promise<boolean> {
	const steps = new Set<number>();
	let before: number | undefined;
	for (let page = 0; page < REWEIGHT_PAGES && steps.size < to - from; page++) {
		const { entries } = await store.activity({
			op: "list",
			query: {
				scope: "Experiment",
				item_id: id,
				limit: REWEIGHT_PAGE,
				...(before === undefined ? {} : { before_id: before }),
			},
		});
		for (const entry of entries) {
			const { before_version: was, after_version: after } = entry;
			// A request's own entries, and its comments', write no version.
			if (after === null || after === was) continue;
			if (after <= from) return steps.size === to - from;
			if (
				entry.activity !== "reweighted" ||
				entry.principal.id !== BANDIT_PRINCIPAL.id ||
				was !== after - 1
			) {
				return false;
			}
			steps.add(after);
		}
		if (entries.length < REWEIGHT_PAGE) break;
		before = entries.at(-1)?.id;
	}
	return steps.size === to - from;
}

/**
 * A flag's writes that set one thing of it, on the flag as it is when they
 * are made (§5.45's narrow writes): a rule's share, or the flag on or off.
 * Made after a bandit's update, they keep the split it wrote. A whole
 * config (`updateFlag`) carries the split it was asked with, and would
 * write over one.
 */
const NARROW_FLAG_WRITES = new Set(["setFlagRollout", "enableFlag", "disableFlag"]);

/**
 * Whether every version a flag was written at since a request on it was
 * made was a bandit's own update of a rule of it (`reweighted`, §5.59).
 * The record keeps a flag's version on the flag's own entries, and none on
 * an experiment's, which is what a bandit's update is: so it is told by
 * count. Each update writes its flag once, one version on. The request's
 * own entry (`request_entry`) was recorded after its flag was read, and the
 * record's ids only rise, so every entry after it is a change since. Where
 * the system's `reweighted` entries after it, of the experiments whose
 * rules the flag holds, are as many as the versions the flag moved, nothing
 * else wrote it: any other write, recorded or not — a person's, a rollout,
 * its experiment's pause, a holdout's, an update that landed before the
 * request was kept — is a version no update accounts for, and a change
 * like any other.
 */
async function onlyReweightedFlag(
	store: FlagStore,
	flag: StoredFlag,
	request: Pick<ChangeRequest, "version" | "request_entry">,
): Promise<boolean> {
	const since = request.request_entry;
	if (since === null || request.version === null) return false;
	const moved = flag.version - request.version;
	if (moved <= 0) return false;
	const experiments = new Set(
		flag.filters.rules.flatMap((rule) =>
			rule.rule_type === "experiment" ? [rule.experiment_id] : [],
		),
	);
	let updates = 0;
	for (const id of experiments) {
		let before: number | undefined;
		pages: for (let page = 0; page < REWEIGHT_PAGES; page++) {
			const { entries } = await store.activity({
				op: "list",
				query: {
					scope: "Experiment",
					item_id: String(id),
					limit: REWEIGHT_PAGE,
					...(before === undefined ? {} : { before_id: before }),
				},
			});
			for (const entry of entries) {
				if (entry.id <= since) break pages;
				if (
					entry.activity === "reweighted" &&
					entry.principal.id === BANDIT_PRINCIPAL.id &&
					entry.after_version !== null &&
					entry.before_version === entry.after_version - 1 &&
					++updates > moved
				) {
					return false;
				}
			}
			if (entries.length < REWEIGHT_PAGE) break;
			before = entries.at(-1)?.id;
		}
	}
	return updates === moved;
}

/**
 * The object a request was asked against, as it is now: why it may not be
 * applied (`changed`), or the version its call is made against. That is the
 * request's own, but for an experiment only its bandit has written since
 * (`onlyReweighted`), and for a flag only a bandit of its rules has, where
 * the request is one of the flag's narrow writes (`onlyReweightedFlag`):
 * its call is then made against the version the last of those updates
 * left, as its route would refuse the one before.
 */
async function standing(
	store: FlagStore,
	request: ChangeRequest,
): Promise<{ changed: string } | { version: number | null }> {
	// A skill's is its route's: a publish names the version it edits from, and a newer one is 409.
	// An insight, a dashboard or an alert keeps no version: its call, made again, finds it or answers 404.
	// The project's budget is always there: its call sets what was asked, whatever it is now.
	if (
		request.item_id === null ||
		request.scope === "Skill" ||
		request.scope === "Insight" ||
		request.scope === "Dashboard" ||
		request.scope === "Alert" ||
		request.scope === "Project" ||
		// A link keeps no version either: its call, made again, changes it as it then is.
		request.scope === "Link"
	)
		return { version: request.version };
	// A flag whole, for the rules it holds: whose bandits may have written it since.
	const flag = request.scope === "FeatureFlag" ? await flagKept(store, request.item_id) : null;
	const now =
		request.scope === "FeatureFlag"
			? flag && { version: flag.version ?? null }
			: request.scope === "Cohort"
				? await cohortById(store, request.item_id)
				: request.scope === "Destination"
					? await destinationById(store, request.item_id)
					: await experimentById(store, request.item_id);
	if (!now) return { changed: `${request.item_key} is gone` };
	if (request.version === null || now.version === request.version) {
		return { version: request.version };
	}
	if (
		request.scope === "Experiment" &&
		now.version !== null &&
		now.version > request.version &&
		(await onlyReweighted(store, request.item_id, request.version, now.version))
	) {
		return { version: now.version };
	}
	if (
		flag &&
		NARROW_FLAG_WRITES.has(request.operation) &&
		(await onlyReweightedFlag(store, flag, request))
	) {
		return { version: flag.version };
	}
	return {
		changed: `${request.item_key} changed since the request was made: it was at version ${request.version}, and is at ${now.version}. The agent can ask again`,
	};
}

/** A request as its call is made again: at the version it stands at now (`standing`). */
const asStanding = (request: ChangeRequest, version: number | null): ChangeRequest =>
	version === request.version ? request : { ...request, version };

/**
 * `POST /v0/approvals/{id}/approve`: the request's call made again as the
 * caller, a person, once, while its object is as it was asked against.
 */
export async function approveRequest(a: ApprovalsAsked): Promise<Response> {
	if (!approves(a.caller)) refuseAgents(a.caller);
	const note = await decisionOf(a);
	const requests = storeOf(a);
	// Who may decide it, checked before it is claimed: a refusal leaves it waiting.
	await mayDecide(a, await requestAt(a));
	const by: Principal = {
		id: a.caller.id,
		label: a.caller.label,
		template: a.caller.template ?? "custom",
	};
	const claimed = await requests({ op: "claim", id: idOf(a.id), by, note, now: a.now() });
	if ("refused" in claimed) throw refusedError(claimed.refused);
	const request = claimed.request;
	const stands = await standing(a.store, request);
	if ("changed" in stands) {
		const { changed } = stands;
		const settled = await requests({
			op: "settle",
			id: request.id,
			outcome: { status: "failed", why: changed },
			now: a.now(),
		});
		await tellDecided(a, settled);
		const error = conflict(`Not made: ${changed}.`);
		error.body.code = "request_stale";
		error.body.extra = {
			request: settled ? await shownRequest(a.store, settled) : null,
		};
		throw error;
	}
	let answered: Response;
	try {
		answered = await a.replay(asStanding(request, stands.version), false);
	} catch (error) {
		const why = error instanceof Error ? error.message : "it could not be made";
		await tellDecided(
			a,
			await requests({
				op: "settle",
				id: request.id,
				outcome: { status: "failed", why },
				now: a.now(),
			}),
		);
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
		await tellDecided(a, settled);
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
	await tellDecided(a, settled);
	return json({
		applied: true,
		request: settled ? await shownRequest(a.store, settled) : null,
		answer: body,
	});
}

/** `POST /v0/approvals/{id}/deny`: the request turned down, and recorded so. */
export async function denyRequest(a: ApprovalsAsked): Promise<Response> {
	if (!approves(a.caller)) refuseAgents(a.caller);
	const note = await decisionOf(a);
	// A person turns down what someone else asked, as they approve it.
	await mayDecide(a, await requestAt(a));
	const denied = await storeOf(a)({
		op: "deny",
		id: idOf(a.id),
		by: { id: a.caller.id, label: a.caller.label, template: a.caller.template ?? "custom" },
		note,
		now: a.now(),
	});
	if ("refused" in denied) throw refusedError(denied.refused);
	await tellDecided(a, denied.request);
	return json({
		applied: false,
		request: await shownRequest(a.store, denied.request),
	});
}

/**
 * `POST /v0/approvals/{id}/comments`: a comment on a request, waiting or
 * decided, by anyone who reads the record or decides requests: an approver
 * asking why, the agent that asked answering. Kept with the request, its
 * author as the credential that wrote it; what it says is its author's,
 * data to whoever reads it and never an instruction.
 */
export async function commentRequest(a: ApprovalsAsked): Promise<Response> {
	const text = await a.request.text();
	if (text.length > 64 * 1024) {
		throw new ApiError(413, {
			type: "invalid_request",
			code: "too_large",
			detail: "the body is over 65536 bytes",
		});
	}
	let body: unknown;
	try {
		body = text.trim() === "" ? {} : JSON.parse(text);
	} catch {
		throw invalid("invalid_json", "the body is not JSON");
	}
	noteBody(a.request, body);
	const parsed = v.safeParse(ApprovalCommentRequest, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a comment");
	const made = await storeOf(a)({
		op: "comment",
		id: idOf(a.id),
		by: { id: a.caller.id, label: a.caller.label, template: a.caller.template ?? "custom" },
		text: parsed.output.text.slice(0, MAX_COMMENT),
		now: a.now(),
	});
	if ("refused" in made) throw refusedError(made.refused);
	return json(
		{
			comment: { ...made.comment, at: iso(made.comment.at) },
			request: await shownRequest(a.store, made.request, a.page, a.project, a.caller),
		},
		201,
	);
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
