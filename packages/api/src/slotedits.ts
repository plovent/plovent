/**
 * The props editor (API.md §5.67, the internal plan's B7): a person
 * with no repository access changes a slot's props by hand, sees the change
 * on the site's own page, and asks for it to launch; what its props cannot
 * say is asked of the developer's agent. A form, not a canvas: only
 * `<plovent-slot>` elements are outlined, only their props are edited, and
 * nothing is ever written into the live site's page.
 *
 * - **Where it runs.** The app's own page (`/slots/edit`) frames the site's
 *   page; the forms, the person's session and every write stay on the app's
 *   origin, where the auth Worker signs each call as them. The framed page
 *   holds no credential of theirs: its token (`openSlotEditSession`, a
 *   `pe1.` token, `@plovent/flags`' `preview.ts`) names the person, the
 *   app's origin and the variant shown, lasts fifteen minutes, and lets the
 *   site's Worker do three things for that page alone: let the app's origin
 *   frame it, outline its slots with a script it serves to the session, and
 *   show the draft's variant as a preview link would, unexposed. A script on
 *   the site's page, the site's own or a third party's, sees nothing of the
 *   person but which slot they clicked. An overlay talking to the API from
 *   the site's origin would have to hold the person's credential where every
 *   script on that page could use it; a frame keeps it out of reach.
 * - **Who.** A person signed in (`oauth:<id>`, not through an assistant)
 *   holding `slot_draft:write`: the `marketer` preset's, and the editor's.
 *   An agent proposes with `propose_variant` instead, as before. No session
 *   is anonymous, and no session writes.
 * - **Saving** is a proposal (`proposals.ts`): the schema and locked props
 *   checked first, nothing written where they fail; the props a variant of
 *   the slot's draft, its gates run and kept with it. The page reloads with
 *   that variant shown, so the preview is the site's own components with
 *   the props, never a stand-in drawn by the editor. A slot whose
 *   experiment is running is not edited here: ask the agent, or end it.
 * - **Launching** is asked of a person, always (`submitSlotDraft`): a change
 *   request to launch the draft, made whoever submits, full access too
 *   (`escalate`'s `anyone`), carrying the variants' props, checks,
 *   screenshots and preview links (B6). Approving it launches the draft as
 *   the approver, held to every check a launch is.
 * - **Ask the agent**: a request kept in the project's queue
 *   (`slotrequests.ts`) until an agent session claims it; the developer's
 *   agent answers it with a pull request, whose link it leaves. No agent is
 *   run for it here: the queue waits for whichever session reads it next,
 *   and the app shows it waiting.
 */

import {
	EDIT_SESSION_DEFAULT_SECONDS,
	EDIT_SESSION_MAX_SECONDS,
	editorOriginOk,
	type FlagStore,
	mintEditSession,
	PREVIEW_PARAMETER,
	previewKeyFor,
	ruleOf,
	SLOT_CLAIM_MS,
	type SlotChecksRecord,
	type SlotRequest,
	type SlotRequestPrincipal,
	type SlotRequestStatus,
	type SlotRequestsAnswer,
	type SlotRequestsOp,
	slotEntry,
	type StoredExperiment,
	type StoredFlag,
} from "@plovent/flags";
import * as v from "valibot";
import { type Refused } from "./agentpolicy.ts";
import { INTENT_HEADER, PolicyRefusal, type Via } from "./agentwrites.ts";
import { EVIDENCE_HEADER, type Escalation, escalate } from "./approvals.ts";
import { type Caller } from "./auth.ts";
import { slotBrand } from "./brand.ts";
import { ApiError, invalid, json, notConfigured, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { pageOf } from "./previews.ts";
import { slotExperimentOf } from "./proposals.ts";
import { checksHashOf, checksRecord } from "./slotlaunch.ts";
import { slotFields } from "./slotfields.ts";
import {
	SlotDraftRequest,
	SlotDraftSubmit,
	SlotEditSessionRequest,
	SlotRequestAction,
	SlotRequestAsk,
} from "./sloteditschema.ts";
import { deployedCatalogue } from "./slots.ts";

type Json = Record<string, unknown>;

const iso = (at: number | null | undefined) =>
	typeof at === "number" ? new Date(at).toISOString() : null;

/**
 * The person asking, where it is one: signed in to the app (`oauth:<id>`)
 * and not through an assistant. Anyone else is refused, 403
 * `person_only`: the props editor is a person's, an agent's way the
 * proposals'.
 */
export function personOf(caller: Caller, via: Via | undefined): SlotRequestPrincipal {
	if (!caller.id.startsWith("oauth:") || via !== undefined) {
		throw new ApiError(403, {
			type: "permission_denied",
			code: "person_only",
			detail:
				"The props editor is a person's, signed in to the app: a token, an assistant or the deployment's admin token proposes a variant with `POST /v0/slots/{key}/proposals` (MCP `propose_variant`) instead.",
		});
	}
	return { id: caller.id, label: caller.label };
}

// --- Sessions ----------------------------------------------------------------------

/** What opening a session needs. */
export interface SessionAsked {
	store: FlagStore;
	project: string;
	caller: Caller;
	via?: Via | undefined;
	body: unknown;
	now: number;
	/** The app's origin, the one that frames the page: none, and no session is opened. */
	editorOrigin?: string | undefined;
	previewKey?: (() => Promise<Uint8Array>) | undefined;
}

/** A slot's experiment not ended, its flag and its variants' keys, the control first. */
async function slotFlag(
	store: FlagStore,
	slot: string,
): Promise<{ flag: string; variants: string[]; control: string } | null> {
	const current = await slotExperimentOf(store, slot);
	if (!current) return null;
	const { experiment, flag } = current.read;
	const rule = ruleOf(experiment, flag ?? undefined);
	const control = experiment.baseline ?? "control";
	return {
		flag: experiment.feature_flag_key,
		variants: (rule?.variants ?? []).map((one) => one.key),
		control,
	};
}

/** `POST /v0/slots/edit_sessions`: the site's page with an editor's session, for the app's frame. */
export async function openEditSession(asked: SessionAsked): Promise<Response> {
	const person = personOf(asked.caller, asked.via);
	const parsed = v.safeParse(SlotEditSessionRequest, asked.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "an editor's session");
	const body = parsed.output;
	if (!asked.editorOrigin || !editorOriginOk(asked.editorOrigin) || !asked.previewKey) {
		throw notConfigured(
			"the props editor needs the app's origin (the auth Worker, `AUTH_ISSUER`) and the preview key (the COOKIELESS Durable Object), which this deployment has not both",
		);
	}
	const url = pageOf(body.url);
	let flag: string | null = null;
	let variant: string | null = null;
	if (body.slot !== undefined) {
		const catalogue = await deployedCatalogue(asked.store);
		if (!slotEntry(catalogue, body.slot)) {
			throw notFound(`the deployed catalogue has no slot \`${body.slot}\``);
		}
		const found = await slotFlag(asked.store, body.slot);
		if (found) {
			const shown = body.variant ?? found.control;
			if (!found.variants.includes(shown)) {
				throw invalid(
					"invalid_value",
					`the slot \`${body.slot}\`'s experiment has no variant \`${shown}\`: its variants are ${found.variants.map((one) => `\`${one}\``).join(", ")}`,
					"variant",
				);
			}
			flag = found.flag;
			variant = shown;
		} else if (body.variant !== undefined && body.variant !== "control") {
			throw invalid(
				"invalid_value",
				`the slot \`${body.slot}\` has no experiment yet, so no variant but its control: save a draft first`,
				"variant",
			);
		}
	} else if (body.variant !== undefined) {
		throw invalid("invalid_value", "a variant is a slot's: name the `slot` too", "variant");
	}
	const seconds = Math.min(
		body.expires_in ?? EDIT_SESSION_DEFAULT_SECONDS,
		EDIT_SESSION_MAX_SECONDS,
	);
	const expiresAt = asked.now + seconds * 1000;
	const key = await previewKeyFor(await asked.previewKey(), asked.project);
	const token = await mintEditSession(key, {
		project: asked.project,
		person: person.id,
		origin: asked.editorOrigin,
		flag,
		variant,
		expiresAt,
	});
	url.searchParams.set(PREVIEW_PARAMETER, token);
	return json(
		{
			url: url.href,
			editor_origin: asked.editorOrigin,
			slot: body.slot ?? null,
			flag,
			variant,
			expires_at: new Date(Math.floor(expiresAt / 1000) * 1000).toISOString(),
		},
		201,
	);
}

// --- The form and the drafts -------------------------------------------------------

/** A change request as the editor lists one: who asked, where it stands, and where it is decided. */
interface RequestShort {
	id: number;
	status: string;
	at: string;
	asked_by: string;
	approve_url: string | null;
}

/** The change requests waiting on an experiment, newest first. */
async function waitingOn(
	store: FlagStore,
	experimentId: number,
	now: number,
	page?: (id: number, project: string) => string,
	project?: string,
): Promise<RequestShort[]> {
	if (!store.requests) return [];
	const { requests } = await store.requests({
		op: "list",
		query: { status: "pending", scope: "Experiment", item_id: String(experimentId), limit: 20 },
		now,
	});
	return requests.map((one) => ({
		id: one.id,
		status: one.status,
		at: new Date(one.at).toISOString(),
		asked_by: one.principal.label,
		approve_url: page && project !== undefined ? page(one.id, project) : null,
	}));
}

/** A slot experiment's variants as the editor shows them: the control, and each with its props and checks. */
async function variantsOf(
	store: FlagStore,
	experiment: StoredExperiment,
	flag: StoredFlag | null,
	now: number,
) {
	const rule = ruleOf(experiment, flag ?? undefined);
	const control = experiment.baseline ?? "control";
	return Promise.all(
		(rule?.variants ?? []).map(async (one) => {
			const value = (typeof one.value === "object" && one.value !== null ? one.value : {}) as Json;
			if (one.key === control) return { key: one.key, control: true, props: null, checks: null };
			const id = typeof value.checks === "string" ? value.checks : null;
			const record: SlotChecksRecord | null = id ? await checksRecord(store, id, now) : null;
			return {
				key: one.key,
				control: false,
				props: (value.props as Json | undefined) ?? null,
				checks: id
					? {
							id,
							status: record?.status ?? null,
							current: record !== null && record.props_hash === checksHashOf(value),
							by: record?.by ?? null,
							at: iso(record?.at),
						}
					: null,
			};
		}),
	);
}

/** What the form and the drafts list are read with. */
export interface DraftsAsked {
	store: FlagStore;
	now: number;
	project: string;
	page?: ((id: number, project: string) => string) | undefined;
	/** The project's own hosts (`seocheck.ts`' `ownHosts`): the sites the editor opens. */
	hosts?: (() => Promise<Set<string>>) | undefined;
}

/** A slot's experiment not ended, as the editor shows it; null where it has none. */
async function draftOf(a: DraftsAsked, slot: string) {
	const current = await slotExperimentOf(a.store, slot);
	if (!current) return null;
	const { experiment, flag } = current.read;
	return {
		id: experiment.id,
		name: experiment.name,
		status: current.status,
		flag: experiment.feature_flag_key,
		variants: await variantsOf(a.store, experiment, flag, a.now),
		requests: await waitingOn(a.store, experiment.id, a.now, a.page, a.project),
	};
}

/** `GET /v0/slots/{key}/form`: the slot's props as a form, its draft, and what waits on it. */
export async function slotForm(
	a: DraftsAsked & { key: string; editor: boolean },
): Promise<Response> {
	const catalogue = await deployedCatalogue(a.store);
	const entry = slotEntry(catalogue, a.key);
	if (!entry) throw notFound(`the deployed catalogue has no slot \`${a.key}\``);
	const pack = await slotBrand(a.store, entry.key);
	const brand = pack ? { hash: pack.hash, enums: pack.enums } : null;
	const open = a.store.slotRequests
		? ((await a.store.slotRequests({
				op: "list",
				slot: entry.key,
				limit: 100,
				now: a.now,
			})) as SlotRequest[])
		: [];
	return json({
		slot: entry.key,
		version: entry.version,
		schema_hash: entry.schema_hash,
		fields: slotFields(entry.schema, { locked: entry.locked, enums: brand?.enums ?? null }),
		locked: entry.locked,
		routes: entry.routes,
		brand,
		experiment: await draftOf(a, entry.key),
		requests_open: open.filter((one) => one.status === "open" || one.status === "claimed").length,
		editor: a.editor,
	});
}

/**
 * `GET /v0/slots/drafts`: each slot's experiment not ended, the catalogue's
 * routes, and the project's own hosts, the main one first, that the editor opens.
 */
export async function listDrafts(a: DraftsAsked): Promise<Response> {
	const hosts = a.hosts ? [...(await a.hosts().catch(() => new Set<string>()))] : [];
	const catalogue = await deployedCatalogue(a.store);
	if (!catalogue) return json({ results: [], routes: {}, hosts });
	const results = [];
	for (const entry of catalogue.slots) {
		const experiment = await draftOf(a, entry.key);
		if (experiment) results.push({ slot: entry.key, experiment });
	}
	return json({ results, routes: catalogue.routes, hosts });
}

// --- Saving and submitting ---------------------------------------------------------

/** What saving a draft is given: the person, and the proposal's own path to write it through. */
export interface SaveAsked {
	store: FlagStore;
	caller: Caller;
	via?: Via | undefined;
	key: string;
	body: unknown;
	/** A proposal of these props, as `POST /v0/slots/{key}/proposals` makes one. */
	propose(body: Json): Promise<Response>;
}

/**
 * `POST /v0/slots/{key}/drafts`: a person's edit, written as a proposal is
 * (gate 1 first, nothing written where it fails; then the gates), its
 * rationale the person's note or that it was edited by hand. A slot whose
 * experiment is running or paused is refused, 409 `slot_experiment_running`:
 * the editor changes drafts, never what visitors are being shown.
 */
export async function saveDraft(a: SaveAsked): Promise<Response> {
	const person = personOf(a.caller, a.via);
	const parsed = v.safeParse(SlotDraftRequest, a.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a draft");
	const body = parsed.output;
	const current = await slotExperimentOf(a.store, a.key);
	if (current && current.status !== "draft") {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "slot_experiment_running",
			detail: `The slot \`${a.key}\` has an experiment ${current.status} (${current.read.experiment.id}, \`${current.read.experiment.name}\`): the props editor changes a draft, never what visitors are shown. Ask the agent (\`POST /v0/slots/requests\`), or have it ended first.`,
			extra: { experiment_id: current.read.experiment.id },
		});
	}
	const answered = await a.propose({
		props: body.props,
		rationale:
			body.note && body.note !== ""
				? body.note
				: `Edited by hand in the props editor by ${person.label}.`,
		...(body.variant ? { variant: body.variant } : {}),
		...(body.page ? { page: body.page } : {}),
	});
	if (!answered.ok) return answered;
	const proposal = (await answered.json()) as Json;
	return json(
		{
			...proposal,
			next: `Saved as the draft's variant \`${String(proposal.variant)}\`, shown to no visitor. Open it in the editor to see it on the page, and submit the draft (\`POST /v0/slots/${a.key}/drafts/submit\`) to ask a person to launch it.`,
		},
		answered.status,
	);
}

/** The refusal a submitted draft is asked of a person with: no one launches a hand-made draft unasked. */
export const SLOT_EDIT_REVIEW: Refused["code"] = "slot_edit_review";

/** What submitting a draft is given: how a change request is asked, as every other is. */
export interface SubmitAsked {
	store: FlagStore;
	caller: Caller;
	via?: Via | undefined;
	key: string;
	body: unknown;
	now: () => number;
	/** The deployment's origin, the replayed launch's. */
	origin: string;
	escalation: Omit<
		Escalation,
		"operation" | "store" | "request" | "url" | "id" | "caller" | "via" | "now" | "anyone"
	>;
}

/**
 * `POST /v0/slots/{key}/drafts/submit`: the slot's draft asked to launch,
 * as a change request whoever asks (`anyone`), its evidence the variants'
 * props, checks and screenshots, its preview links made on the page its
 * checks rendered. 409 where it is not a draft, or the project asks no one.
 */
export async function submitDraft(a: SubmitAsked): Promise<Response> {
	personOf(a.caller, a.via);
	const parsed = v.safeParse(SlotDraftSubmit, a.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a submission");
	const body = parsed.output;
	const current = await slotExperimentOf(a.store, a.key);
	if (!current) throw notFound(`the slot \`${a.key}\` has no draft: save one first`);
	if (current.status !== "draft") {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "slot_experiment_running",
			detail: `The slot \`${a.key}\`'s experiment is ${current.status}, not a draft: nothing to submit.`,
		});
	}
	const { experiment } = current.read;
	// The page its checks rendered, where one did: the request's preview links are made on it.
	let page: string | null = null;
	for (const one of await variantsOf(a.store, experiment, current.read.flag, a.now())) {
		if (!one.checks) continue;
		const record = await checksRecord(a.store, one.checks.id, a.now());
		page ??= record?.page ?? null;
	}
	const launch = body.acknowledge_unrendered ? { acknowledge_unrendered: true } : {};
	const path = `/v0/experiments/${experiment.id}/launch`;
	const url = new URL(path, a.origin);
	const request = new Request(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(page ? { [EVIDENCE_HEADER]: encodeURIComponent(JSON.stringify({ page })) } : {}),
			// The person's note, as an agent's intent is said: the request's reason.
			...(body.note ? { [INTENT_HEADER]: encodeURIComponent(body.note) } : {}),
		},
		body: JSON.stringify(launch),
	});
	const refused: Refused = {
		code: SLOT_EDIT_REVIEW,
		status: 403,
		detail: `The slot \`${a.key}\`'s draft was edited by hand in the props editor, and a hand-made draft is launched only once a person approves it, whoever submits it.`,
	};
	const asked = await escalate(
		{
			...a.escalation,
			operation: "launchExperiment",
			store: a.store,
			request,
			url,
			id: String(experiment.id),
			caller: a.caller,
			...(a.via ? { via: a.via } : {}),
			now: a.now,
			anyone: true,
		},
		new PolicyRefusal(refused, a.now()),
	);
	if (asked instanceof Response) return asked;
	throw new ApiError(409, {
		type: "invalid_request",
		code: "approvals_off",
		detail: `Not submitted: this project asks no person to approve changes (\`agent_writes.approvals\` is off, or agents' writes are), so a draft is launched by a person holding \`experiment:write\`, from its experiment's page (${experiment.id}).`,
		extra: { experiment_id: experiment.id },
	});
}

// --- Asking the agent --------------------------------------------------------------

/** A request as the API answers it: times as ISO 8601, and until when a claim is held. */
export function requestJsonOf(one: SlotRequest) {
	return {
		...one,
		asked_at: new Date(one.asked_at).toISOString(),
		claimed_at: iso(one.claimed_at),
		claim_until: one.claimed_at === null ? null : iso(one.claimed_at + SLOT_CLAIM_MS),
		finished_at: iso(one.finished_at),
	};
}

/** The project's queue, or 501 where its store keeps none. */
function queueOf(store: FlagStore): (op: SlotRequestsOp) => Promise<SlotRequestsAnswer> {
	if (!store.slotRequests) throw notConfigured("this deployment keeps no requests to agents");
	return store.slotRequests.bind(store);
}

/** A queue's refusal as the API's: 404, 409 or 429. */
function refusedError(answer: SlotRequestsAnswer): asserts answer is SlotRequest {
	if (answer && "refused" in answer) {
		const status = answer.refused === "not_found" ? 404 : answer.refused === "too_many" ? 429 : 409;
		throw new ApiError(status, {
			type:
				status === 404 ? "invalid_request" : status === 429 ? "throttled_error" : "invalid_request",
			code: `request_${answer.refused}`,
			detail: answer.detail,
		});
	}
	if (!answer || Array.isArray(answer)) throw notFound("there is no such request");
}

/** The most a request's props take, as JSON: a variant's own cap (B1). */
const PROPS_BYTES = 8 * 1024;

/** `POST /v0/slots/requests`: a person's request of the developer's agent, kept until one claims it. */
export async function askAgent(a: {
	store: FlagStore;
	caller: Caller;
	via?: Via | undefined;
	body: unknown;
	now: number;
}): Promise<Response> {
	const person = personOf(a.caller, a.via);
	const parsed = v.safeParse(SlotRequestAsk, a.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a request to the agent");
	const body = parsed.output;
	const queue = queueOf(a.store);
	if (!slotEntry(await deployedCatalogue(a.store), body.slot)) {
		throw notFound(`the deployed catalogue has no slot \`${body.slot}\``);
	}
	const page = body.page === undefined ? null : pageOf(body.page).href;
	if (body.props && new TextEncoder().encode(JSON.stringify(body.props)).length > PROPS_BYTES) {
		throw invalid(
			"invalid_value",
			`a request's props are at most ${PROPS_BYTES} bytes as JSON`,
			"props",
		);
	}
	const made = await queue({
		op: "ask",
		request: {
			id: `sr_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
			slot: body.slot,
			page,
			variant: body.variant ?? null,
			props: body.props ?? null,
			note: body.note,
			status: "open",
			asked_by: person,
			asked_at: a.now,
			claimed_by: null,
			claimed_at: null,
			link: null,
			answer: null,
			finished_at: null,
		},
	});
	refusedError(made);
	return json(
		{
			...requestJsonOf(made),
			next: "Kept for the developer's agent: any agent session reads it (MCP `slots` with `view: \"requests\"`), claims it and answers it with a pull request. It waits here, in the app's Slots page, until one does.",
		},
		201,
	);
}

const STATUSES: readonly SlotRequestStatus[] = ["open", "claimed", "done", "declined"];

/** `GET /v0/slots/requests`: the queue, newest first, by status and slot where asked. */
export async function listRequests(a: {
	store: FlagStore;
	url: URL;
	now: number;
}): Promise<Response> {
	const queue = queueOf(a.store);
	const status = a.url.searchParams.get("status") ?? undefined;
	if (status !== undefined && !STATUSES.includes(status as SlotRequestStatus)) {
		throw invalid("invalid_value", `a status is one of ${STATUSES.join(", ")}`, "status");
	}
	const slot = a.url.searchParams.get("slot") ?? undefined;
	const listed = (await queue({
		op: "list",
		status: status as SlotRequestStatus | undefined,
		slot,
		limit: 100,
		now: a.now,
	})) as SlotRequest[];
	const all = (await queue({ op: "list", limit: 1000, now: a.now })) as SlotRequest[];
	return json({
		results: listed.map(requestJsonOf),
		open: all.filter((one) => one.status === "open" || one.status === "claimed").length,
	});
}

/** `POST /v0/slots/requests/{id}`: a request claimed, done with its link, declined with why, or released. */
export async function actOnRequest(a: {
	store: FlagStore;
	caller: Caller;
	id: string;
	body: unknown;
	now: number;
}): Promise<Response> {
	const parsed = v.safeParse(SlotRequestAction, a.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "an action on a request");
	const body = parsed.output;
	const queue = queueOf(a.store);
	const by = { id: a.caller.id, label: a.caller.label };
	let answer: SlotRequestsAnswer;
	switch (body.action) {
		case "claim":
			answer = await queue({ op: "claim", id: a.id, by, now: a.now });
			break;
		case "release":
			answer = await queue({ op: "release", id: a.id, by, now: a.now });
			break;
		case "done":
			if (!body.link) {
				throw invalid(
					"missing_field",
					"a request done names the pull request or commit that answers it (`link`)",
					"link",
				);
			}
			answer = await queue({
				op: "finish",
				id: a.id,
				by,
				status: "done",
				link: body.link,
				answer: body.answer ?? null,
				now: a.now,
			});
			break;
		case "decline":
			if (!body.answer) {
				throw invalid("missing_field", "a request declined says why (`answer`)", "answer");
			}
			answer = await queue({
				op: "finish",
				id: a.id,
				by,
				status: "declined",
				link: null,
				answer: body.answer,
				now: a.now,
			});
			break;
	}
	refusedError(answer);
	return json(requestJsonOf(answer));
}
