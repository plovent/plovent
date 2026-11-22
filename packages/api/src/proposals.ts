/**
 * A slot variant proposed (API.md §5.52, the internal plan's B3, tier
 * 1: props, no deploy): `POST /v0/slots/{key}/proposals`, the MCP server's
 * `propose_variant`. An agent reads the slot (`GET /v0/slots/{key}`: its
 * schema, the brand pack, its live variants) and sends props with its
 * rationale; the props pass the slot's schema and locked props first (gate
 * 1, B1's validator), else nothing is written; then they become a test
 * variant of the slot's draft experiment, made where it has none (one
 * experiment a slot), the variant's value naming the checks' id; then the
 * gates run (`slotgates.ts`) and their checks are kept under that id, so
 * the draft carries them, and whoever decides its launch reads them. The
 * answer is the draft, the checks and a preview link of the variant, at
 * once: the gates that render run apart from the request (`slotrenders.ts`),
 * their checks `pending` until they settle, which `GET /v0/slots/{key}`
 * answers.
 *
 * Every write here is an experiment's create or change through its own
 * route's code, so the agent policy holds it as it holds those, unchanged.
 * A slot experiment's launch then reads the checks (`checkSlotLaunch`): a
 * variant whose checks failed is never launched, by anyone; one with no
 * checks, or whose props changed since they were checked, is not launched
 * by a limited credential; and a limited credential's launch of a slot
 * experiment is a launch of variants an agent generated, which waits for a
 * person where the project says (`generatedLaunch`, on unless set), asked
 * as a change request carrying the checks, the screenshots, the props
 * against the control, the rationale and preview links (`slotEvidence`).
 */

import {
	type ExperimentRead,
	experimentStatus,
	type FlagStore,
	mintPreview,
	PENDING_RENDER_MS,
	PREVIEW_PARAMETER,
	previewKeyFor,
	ruleOf,
	type SlotChecksRecord,
	type SlotEntry,
	slotEntry,
	slotValueOf,
	slotValueProblems,
	specHash,
	type StoredExperiment,
	type StoredFlag,
	worstStatus,
} from "@plovent/flags";
import * as v from "valibot";
import { ApiError, conflict, invalid, json, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { citesCheck } from "./opportunities.ts";
import { SlotProposalRequest } from "./proposalschema.ts";
import {
	createExperiment,
	type ExperimentsAsked,
	proposeCandidate,
	updateExperiment,
} from "./savedexperiments.ts";
import {
	inlineGates,
	pageRefusal,
	screenshotKey,
	type SlotCheckSettings,
	type SlotGateOptions,
} from "./slotgates.ts";
import { checksHashOf, checksJson } from "./slotlaunch.ts";
import { type SlotRenders, settleRender } from "./slotrenders.ts";
import { deployedCatalogue, problemsError, slotOfExperiment, slotVariants } from "./slots.ts";

type Json = Record<string, unknown>;

/** What a proposal is made with. */
export interface ProposeAsked {
	/** The experiments' own routes' context: their writes, their policy. */
	experiments: ExperimentsAsked;
	/** The slot's key, from the path. */
	key: string;
	body: unknown;
	settings: SlotCheckSettings;
	gates: SlotGateOptions;
	hosts: () => Promise<Set<string>>;
	previewKey?: (() => Promise<Uint8Array>) | undefined;
	/** Where the render runs apart from the request: none, and the render warns. */
	renders?: SlotRenders | undefined;
}

/** The slot's experiment not ended, where it has one: its read, and where it stands. */
export async function slotExperimentOf(
	store: FlagStore,
	slot: string,
): Promise<{ read: ExperimentRead; status: string } | null> {
	const [listed, { flags }] = await Promise.all([store.experiments({ op: "list" }), store.list()]);
	const byId = new Map(flags.map((flag) => [flag.id, flag]));
	for (const experiment of listed.experiments) {
		if (experiment.type !== "slot" || experiment.deleted || experiment.end_date !== null) continue;
		const flag =
			experiment.feature_flag_id === null ? undefined : byId.get(experiment.feature_flag_id);
		const rule = ruleOf(experiment, flag);
		if (slotOfExperiment(rule) !== slot) continue;
		const read = await store.experiments({ op: "get", id: experiment.id });
		if (!read) continue;
		return { read, status: experimentStatus(experiment, rule) };
	}
	return null;
}

/** A variant key no other variant has: `variant_1`, `variant_2`… */
function nextKey(taken: readonly string[]): string {
	for (let n = 1; ; n++) if (!taken.includes(`variant_${n}`)) return `variant_${n}`;
}

/** Shares adding up to 100 among `n`, the control taking what does not divide. */
function evenShares(n: number): number[] {
	const each = Math.floor(100 / n);
	return Array.from({ length: n }, (_, i) => (i === 0 ? 100 - each * (n - 1) : each));
}

/** A flag key for a slot's new experiment that no flag has. */
async function flagKeyFor(store: FlagStore, slot: string): Promise<string> {
	const base = `slot-${slot.replace(/[^A-Za-z0-9_-]/gu, "-")}`.slice(0, 380);
	for (let n = 1; n <= 50; n++) {
		const key = n === 1 ? base : `${base}-${n}`;
		if (!(await store.get(key))) return key;
	}
	throw conflict(`no free flag key for the slot \`${slot}\`'s experiment`);
}

/** A write through an experiment route's own code, its JSON read back. */
async function through(
	a: ExperimentsAsked,
	handler: (a: ExperimentsAsked) => Promise<Response>,
	method: string,
	id: string,
	body: Json,
): Promise<Json> {
	const request = new Request(a.url, {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const answered = await handler({ ...a, id, request });
	return (await answered.json()) as Json;
}

/** The value a variant of a slot experiment has, read back from its flag's rule. */
function valueOf(
	flag: StoredFlag | null,
	experiment: StoredExperiment,
	variant: string,
): Json | null {
	const rule = ruleOf(experiment, flag ?? undefined);
	const value = rule?.variants.find((one) => one.key === variant)?.value;
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Json)
		: null;
}

/**
 * The checks' id the slot's draft's `variant` holds, where the proposal
 * leaves its value as it is: the same props and assets, under the slot as
 * deployed. Its value then names the same id, so it is the same value, and
 * a site's build, which renders each live variant of a prerendered page's
 * slots, has its fragment: proposed again after the build, as a render that
 * found none says to, it is rendered again, never made a new variant the
 * build has never seen. Null where the props or assets changed, or the
 * variant is not the draft's.
 */
async function checksKept(
	store: FlagStore,
	entry: Pick<SlotEntry, "key" | "version" | "schema_hash">,
	variant: string,
	body: { props: unknown; assets?: unknown },
): Promise<string | null> {
	const current = await slotExperimentOf(store, entry.key);
	if (!current) return null;
	const held = valueOf(current.read.flag, current.read.experiment, variant);
	if (!held || typeof held.checks !== "string") return null;
	const again = slotValueOf(entry, { props: body.props, assets: body.assets, checks: held.checks });
	const same = (value: Json) =>
		specHash({ ...value, brand: null }) === specHash({ ...again, brand: null });
	return same(held) ? held.checks : null;
}

/** How many times a proposal reads the slot's draft again where another write changed it meanwhile. */
const WRITE_ATTEMPTS = 4;

/**
 * The slot's draft as it is now, and the write adding the proposed variant
 * to it: a change sent with the draft's version read, so a change made since
 * is a conflict (409), or the draft made where there is none, which the
 * flags object refuses (409) where another was made meanwhile.
 */
async function writeDraft(
	a: ExperimentsAsked,
	slot: string,
	body: v.InferOutput<typeof SlotProposalRequest>,
	id: string,
): Promise<{ variant: string; write: () => Promise<Json> }> {
	const current = await slotExperimentOf(a.store, slot);
	const optimizer = current?.read.experiment.bandit?.optimizer;
	if (current && optimizer && (current.status === "running" || current.status === "paused")) {
		// A running optimizer takes it as a candidate (§5.59's optimizer): no one's share until it is
		// added (`add_arm`), never a key a live or dropped arm had.
		const { experiment, flag } = current.read;
		const rule = ruleOf(experiment, flag ?? undefined);
		const taken = (rule?.variants ?? []).map((one) => one.key);
		const variant = body.variant ?? nextKey(taken);
		return {
			variant,
			write: async () => {
				const [made] =
					(await slotVariants(
						a.store,
						slot,
						[
							{
								key: variant,
								props: body.props,
								...(body.assets ? { assets: body.assets } : {}),
								checks: id,
							},
						],
						true,
					)) ?? [];
				return proposeCandidate(
					{ ...a, id: String(experiment.id) },
					variant,
					(made?.value ?? {}) as Json,
					experiment.version,
				);
			},
		};
	}
	if (current && current.status !== "draft") {
		throw conflict(
			`The slot \`${slot}\` has an experiment ${current.status} (${current.read.experiment.id}, \`${current.read.experiment.name}\`): a proposal adds to a draft. End it first, or propose once it has ended.`,
		);
	}
	const proposed = (key: string, share: number | undefined): Json => ({
		key,
		rollout_percentage: share,
		props: body.props,
		...(body.assets ? { assets: body.assets } : {}),
		checks: id,
	});
	if (!current) {
		const variant = body.variant ?? "variant_1";
		return {
			variant,
			write: async () =>
				through(a, createExperiment, "POST", "", {
					name: body.name ?? `Slot ${slot}`,
					type: "slot",
					slot,
					feature_flag_key: await flagKeyFor(a.store, slot),
					variants: [{ key: "control", rollout_percentage: 50 }, proposed(variant, 50)],
				}),
		};
	}
	const { experiment, flag } = current.read;
	const rule = ruleOf(experiment, flag ?? undefined);
	const kept = (rule?.variants ?? []).filter((one) => one.key !== "control");
	const variant = body.variant ?? nextKey(kept.map((one) => one.key));
	const others = kept.filter((one) => one.key !== variant);
	if (others.length + 2 > 20) {
		throw invalid(
			"limit_exceeded",
			"The slot's draft has 20 variants, the most an experiment has: end it, or propose again under one of its variants' keys to replace it.",
			"variant",
		);
	}
	const shares = evenShares(others.length + 2);
	const sendOf = (one: (typeof kept)[number], share: number): Json => {
		const held = one.value as Json;
		return {
			key: one.key,
			rollout_percentage: share,
			props: held.props,
			...(Array.isArray(held.assets) && held.assets.length > 0 ? { assets: held.assets } : {}),
			...(typeof held.brand === "string" ? { brand: held.brand } : {}),
			...(typeof held.checks === "string" ? { checks: held.checks } : {}),
		};
	};
	return {
		variant,
		write: () =>
			through(a, updateExperiment, "PATCH", String(experiment.id), {
				version: experiment.version,
				variants: [
					{ key: "control", rollout_percentage: shares[0] },
					...others.map((one, i) => sendOf(one, shares[i + 1] as number)),
					proposed(variant, shares.at(-1)),
				],
			}),
	};
}

/** `POST /v0/slots/{key}/proposals`: a variant proposed, written to the slot's draft, and gated. */
export async function proposeVariant(asked: ProposeAsked): Promise<Response> {
	const a = asked.experiments;
	const parsed = v.safeParse(SlotProposalRequest, asked.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a proposal");
	const body = parsed.output;
	const catalogue = await deployedCatalogue(a.store);
	const entry = slotEntry(catalogue, asked.key);
	if (!catalogue || !entry) {
		throw notFound(
			`the deployed catalogue has no slot \`${asked.key}\`: deploy the build that declares it first`,
		);
	}
	if (!a.store.slotChecks) {
		throw new ApiError(501, {
			type: "server_error",
			code: "not_configured",
			detail: "this deployment keeps no slot checks",
		});
	}
	// Gate 1, before anything is written: the slot's schema and locked props. A variant proposed
	// again unchanged keeps its checks' id, so its value, and its spec hash, stay what they were:
	// a prerendered page's fragment of it, built since, is still the one it shows (§5.52).
	const id =
		(body.variant ? await checksKept(a.store, entry, body.variant, body) : null) ??
		`chk_${crypto.randomUUID().replaceAll("-", "")}`;
	const value = slotValueOf(entry, {
		props: body.props,
		assets: body.assets,
		checks: id,
	});
	const problems = slotValueProblems(value, entry.key, entry, "proposal", false).map((one) => ({
		...one,
		attr: one.attr.replace(/^proposal\.?/u, ""),
	}));
	if (problems.length > 0) throw problemsError(problems);
	// The page it is rendered on is one of the slot's, so what is measured is the slot's.
	const refusedPage = body.page ? pageRefusal(body.page, entry) : null;
	if (refusedPage) throw invalid("invalid_value", refusedPage, "page");
	// Written over the draft as it was read, its version sent: a proposal made meanwhile is read
	// again and kept beside this one, never dropped; a draft made meanwhile is added to.
	let written: Json | null = null;
	let variant = "";
	for (let attempt = 1; written === null; attempt++) {
		const draft = await writeDraft(a, entry.key, body, id);
		variant = draft.variant;
		try {
			written = await draft.write();
		} catch (error) {
			if (!(error instanceof ApiError) || error.status !== 409 || attempt >= WRITE_ATTEMPTS)
				throw error;
		}
	}
	const experimentId = Number(written.id);
	const read = await a.store.experiments({ op: "get", id: experimentId });
	if (!read) throw notFound(`the slot's draft ${experimentId} is gone`);
	const flagKey = read.experiment.feature_flag_key;
	const now = a.now();
	const found = await inlineGates({
		store: a.store,
		slot: entry,
		props: body.props as Json,
		page: body.page ?? null,
		settings: asked.settings,
		hosts: asked.hosts,
		previewKey: asked.previewKey,
		gates: asked.gates,
		jobs: asked.renders !== undefined,
		now: a.now,
	});
	// What it cites, each id read again (D1, §5.56): one Plovent never computed is said, never refused.
	const cites = await citesCheck(a.store, body.evidence_ids ?? []);
	if (cites) found.checks.push(cites);
	const pending = found.render !== null;
	const record: SlotChecksRecord = {
		id,
		slot: entry.key,
		v: entry.version,
		schema: entry.schema_hash,
		props_hash: checksHashOf(value),
		flag: flagKey,
		experiment_id: experimentId,
		variant,
		page: found.render?.page ?? null,
		status: worstStatus(found.checks),
		checks: found.checks,
		screenshots: [],
		rationale: body.rationale,
		evidence_ids: body.evidence_ids ?? [],
		// A render owed is counted against the day's at once, so a burst of proposals keeps to the cap.
		rendered: pending,
		at: now,
		by: a.by,
		pending_until: pending ? now + PENDING_RENDER_MS : null,
		settled_at: null,
	};
	await a.store.slotChecks({ op: "put", record });
	let answered = record;
	if (found.render && asked.renders) {
		try {
			await asked.renders.start({
				project: a.project,
				id,
				slot: entry.key,
				catalogue: catalogue.id,
				flag: flagKey,
				variant,
				control: "control",
				spec: (() => {
					const shown = valueOf(read.flag, read.experiment, variant);
					return shown ? specHash(shown) : null;
				})(),
				page: found.render.page,
				hosts: found.hosts,
				settings: asked.settings,
				deployment: a.url.origin,
				deadline: now + PENDING_RENDER_MS,
			});
		} catch (error) {
			answered =
				(await settleRender({ store: a.store, now: a.now }, id, {
					checks: [
						{
							id: "render",
							name: "Rendered at two viewports",
							status: "warn",
							detail: `Not rendered: its render could not be started (${error instanceof Error ? error.message.slice(0, 200) : "error"}). The layout, axe, layout shift and screenshot gates did not run.`,
						},
					],
					screenshots: [],
					rendered: false,
				})) ?? record;
		}
	}
	const preview = await previewLink(asked, flagKey, variant, answered.page);
	return json(
		{
			experiment: written,
			variant,
			value: valueOf(read.flag, read.experiment, variant),
			checks: checksJson(answered),
			preview_url: preview,
			next: nextOf(
				answered,
				entry.key,
				read.experiment.bandit?.optimizer !== undefined && read.experiment.start_date !== null,
			),
		},
		answered.status === "pending" ? 202 : 201,
	);
}

/** What the proposer does next, by where its checks stand. */
function nextOf(record: SlotChecksRecord, slot: string, candidate: boolean): string {
	if (record.status === "fail") {
		return "A check failed: change the props and propose again under the same `variant` to replace it. A variant whose checks failed is never launched.";
	}
	if (record.status === "pending") {
		return `Its page is being rendered against the control, a minute or so: read \`GET /v0/slots/${slot}\` (MCP: \`slots\` with \`key\`) every 15 s or so until this variant's \`checks.status\` is no longer \`pending\`, then read its checks. A limited credential's launch waits until they are final.`;
	}
	if (candidate) {
		return "A candidate of the running optimizer, shown to no one: add it (`POST /v0/experiments/{id}/add_arm`, MCP `update_experiment` `add_arm`) once its checks pass and the optimizer has room. A limited credential's add waits for a person where the project says, as a change request carrying these checks.";
	}
	return "Launch the draft (`POST /v0/experiments/{id}/launch`) once its variants are ready: a limited credential's launch of generated variants waits for a person where the project says, as a change request carrying these checks.";
}

/** A preview link of the variant on its page, an hour long, where one can be made. */
async function previewLink(
	asked: ProposeAsked,
	flag: string,
	variant: string,
	page: string | null,
): Promise<string | null> {
	if (!page || !asked.previewKey) return null;
	const a = asked.experiments;
	const key = await previewKeyFor(await asked.previewKey(), a.project);
	const url = new URL(page);
	url.searchParams.set(
		PREVIEW_PARAMETER,
		await mintPreview(key, { project: a.project, flag, variant, expiresAt: a.now() + 3_600_000 }),
	);
	return url.href;
}

/**
 * `GET /v0/slots/screenshots/{name}`: a PNG the gates kept, by its SHA-256,
 * from the project's own prefix alone, so another project's is never read.
 * Content-addressed, so it is kept a long while.
 */
export async function screenshotAnswer(
	project: string,
	name: string,
	gates: SlotGateOptions | undefined,
): Promise<Response> {
	const match = /^([0-9a-f]{64})\.png$/u.exec(name);
	if (!match?.[1]) throw notFound("no such screenshot: its name is its SHA-256 and `.png`");
	if (!gates?.screenshots) throw notFound("this deployment keeps no screenshots");
	const kept = await gates.screenshots.get(screenshotKey(project, match[1]));
	if (!kept) throw notFound("no such screenshot in this project");
	return new Response(kept.body as BodyInit, {
		headers: {
			"content-type": "image/png",
			"cache-control": "private, max-age=86400, immutable",
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'",
		},
	});
}
