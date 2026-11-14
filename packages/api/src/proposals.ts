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
 * answer is the draft, the checks and a preview link of the variant.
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
	PREVIEW_PARAMETER,
	previewKeyFor,
	ruleOf,
	type SlotChecksRecord,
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
import { SlotProposalRequest } from "./proposalschema.ts";
import { createExperiment, type ExperimentsAsked, updateExperiment } from "./savedexperiments.ts";
import {
	type GatesAsked,
	runGates,
	screenshotKey,
	type SlotCheckSettings,
	type SlotGateOptions,
} from "./slotgates.ts";
import { deployedCatalogue, problemsError, slotOfExperiment } from "./slots.ts";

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
	// Gate 1, before anything is written: the slot's schema and locked props.
	const id = `chk_${crypto.randomUUID().replaceAll("-", "")}`;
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
	const current = await slotExperimentOf(a.store, entry.key);
	if (current && current.status !== "draft") {
		throw conflict(
			`The slot \`${entry.key}\` has an experiment ${current.status} (${current.read.experiment.id}, \`${current.read.experiment.name}\`): a proposal adds to a draft. End it first, or propose once it has ended.`,
		);
	}
	let written: Json;
	let variant: string;
	if (current) {
		const { experiment, flag } = current.read;
		const rule = ruleOf(experiment, flag ?? undefined);
		const kept = (rule?.variants ?? []).filter((one) => one.key !== "control");
		variant = body.variant ?? nextKey(kept.map((one) => one.key));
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
		written = await through(a, updateExperiment, "PATCH", String(experiment.id), {
			variants: [
				{ key: "control", rollout_percentage: shares[0] },
				...others.map((one, i) => sendOf(one, shares[i + 1] as number)),
				{
					key: variant,
					rollout_percentage: shares.at(-1),
					props: body.props,
					...(body.assets ? { assets: body.assets } : {}),
					checks: id,
				},
			],
		});
	} else {
		variant = body.variant ?? "variant_1";
		written = await through(a, createExperiment, "POST", "", {
			name: body.name ?? `Slot ${entry.key}`,
			type: "slot",
			slot: entry.key,
			feature_flag_key: await flagKeyFor(a.store, entry.key),
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{
					key: variant,
					rollout_percentage: 50,
					props: body.props,
					...(body.assets ? { assets: body.assets } : {}),
					checks: id,
				},
			],
		});
	}
	const experimentId = Number(written.id);
	const read = await a.store.experiments({ op: "get", id: experimentId });
	if (!read) throw notFound(`the slot's draft ${experimentId} is gone`);
	const flagKey = read.experiment.feature_flag_key;
	const gatesAsked: GatesAsked = {
		project: a.project,
		store: a.store,
		slot: entry,
		catalogue: catalogue.id,
		props: body.props as Json,
		flag: flagKey,
		variant,
		control: "control",
		page: body.page ?? null,
		settings: asked.settings,
		hosts: asked.hosts,
		previewKey: asked.previewKey,
		deployment: a.url.origin,
		gates: asked.gates,
		now: a.now,
	};
	const found = await runGates(gatesAsked);
	const record: SlotChecksRecord = {
		id,
		slot: entry.key,
		v: entry.version,
		schema: entry.schema_hash,
		props_hash: specHash(body.props),
		flag: flagKey,
		experiment_id: experimentId,
		variant,
		page: found.page,
		status: worstStatus(found.checks),
		checks: found.checks,
		screenshots: found.screenshots,
		rationale: body.rationale,
		evidence_ids: body.evidence_ids ?? [],
		rendered: found.rendered,
		at: a.now(),
		by: a.by,
	};
	await a.store.slotChecks({ op: "put", record });
	const preview = await previewLink(asked, flagKey, variant, found.page);
	return json(
		{
			experiment: written,
			variant,
			value: valueOf(read.flag, read.experiment, variant),
			checks: checksJson(record),
			preview_url: preview,
			next:
				record.status === "fail"
					? "A check failed: change the props and propose again under the same `variant` to replace it. A variant whose checks failed is never launched."
					: "Launch the draft (`POST /v0/experiments/{id}/launch`) once its variants are ready: a limited credential's launch of generated variants waits for a person where the project says, as a change request carrying these checks.",
		},
		201,
	);
}

/** A variant's checks as answered. */
export function checksJson(record: SlotChecksRecord) {
	return {
		id: record.id,
		status: record.status,
		checks: record.checks,
		screenshots: record.screenshots,
		page: record.page,
		rendered: record.rendered,
		rationale: record.rationale,
		evidence_ids: record.evidence_ids,
		checked_at: new Date(record.at).toISOString(),
	};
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
