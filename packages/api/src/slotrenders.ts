/**
 * A proposed slot variant's render, apart from its proposal (API.md §5.52,
 * the internal plan's B3): gates 3 to 6 (`renderGates`) take up to a
 * minute and a half, longer than many MCP clients and HTTP callers wait, so
 * the proposal answers at once with those checks `pending`, and the render
 * runs as a job: a Workflow instance in a deployment (`SLOT_RENDERS`, one a
 * proposal, named by its checks' id and deadline), whose steps are retried where they
 * fail and whose state outlives the request.
 *
 * Two steps. `render` renders the page, tried three times where the browser
 * could not be opened, the last try's failure kept as a warning; a render
 * whose checks are no longer pending (settled past their deadline), or that
 * would not finish before it, renders nothing. `keep` settles the record,
 * only over one still pending, so a late render never overwrites what a
 * reader settled at the deadline, and tells the requests waiting on its
 * experiment (`refreshSlotEvidence`).
 */

import {
	type CheckStatus,
	type EvidenceScreenshot,
	type FlagStore,
	type SlotCheck,
	type SlotChecksRecord,
	worstStatus,
} from "@plovent/flags";
import type { StepConfig } from "./issuediagnosis.ts";
import {
	GATE_LIMITS,
	renderGates,
	type SlotCheckSettings,
	type SlotGateOptions,
} from "./slotgates.ts";
import { refreshSlotEvidence } from "./slotlaunch.ts";

/** What a render job is started with: plain data, kept by the Workflow as its params. */
export interface SlotRenderParams {
	project: string;
	/** The checks' id, the variant's value names it: the instance's name too. */
	id: string;
	slot: string;
	catalogue: number;
	flag: string;
	variant: string;
	control: string;
	/**
	 * The spec hash of the variant's value, as a site's slot element says the
	 * value it shows (`data-spec`): what its render checks it showed. Absent
	 * for a job started before it was kept.
	 */
	spec?: string | null;
	page: string;
	hosts: string[];
	settings: SlotCheckSettings;
	/** The deployment's own origin, which a rendered page never reaches. */
	deployment: string | null;
	/** When its checks are settled as not rendered, epoch ms. */
	deadline: number;
}

/** What a render job is given by the deployment. */
export interface SlotRenderKit {
	store: FlagStore;
	gates: SlotGateOptions;
	previewKey?: (() => Promise<Uint8Array>) | undefined;
	now(): number;
}

/** How the API starts a render job: a Workflow instance in a deployment, a test's queue in tests. */
export interface SlotRenders {
	start(params: SlotRenderParams): Promise<void>;
}

/** A Workflow's `step.do`, its callback given the attempt (1 the first). */
export interface RenderSteps {
	do<T>(
		name: string,
		config: StepConfig,
		run: (ctx: { attempt: number }) => Promise<T>,
	): Promise<T>;
}

/** How many times the render is tried where the browser could not be opened. */
export const RENDER_ATTEMPTS = 3;

/** The render's step: a render is 90 s at most, so 4 minutes a try is a hung one. */
export const RENDER_STEP: StepConfig = {
	retries: { limit: RENDER_ATTEMPTS - 1, delay: "15 seconds", backoff: "exponential" },
	timeout: "4 minutes",
};

/** What the render came to, as a step keeps it. */
export interface RenderOutcome {
	checks: SlotCheck[];
	screenshots: EvidenceScreenshot[];
	rendered: boolean;
}

/** The render's checks where it did not run, saying why. */
const notRendered = (detail: string): RenderOutcome => ({
	checks: [
		{
			id: "render",
			name: "Rendered at two viewports",
			status: "warn",
			detail: `Not rendered: ${detail}. The layout, axe, layout shift and screenshot gates did not run.`,
		},
	],
	screenshots: [],
	rendered: false,
});

/** The record as it is kept: null where it is gone, or no longer pending. */
async function pendingRecord(
	store: FlagStore,
	id: string,
	deadline?: number,
): Promise<SlotChecksRecord | null> {
	const record = store.slotChecks
		? ((await store.slotChecks({ op: "get", id })) as SlotChecksRecord | null)
		: null;
	if (record?.status !== "pending") return null;
	// A job's own proposal only: a variant proposed again unchanged keeps its id (`checksKept`), and
	// the render of the proposal before is not the one now pending, whose deadline is its own.
	return deadline === undefined || record.pending_until === deadline ? record : null;
}

/**
 * The record settled with what the render came to: its pending checks in
 * place of the render's, kept only over one still pending, and the requests
 * waiting on its experiment told. Answers what is kept.
 */
export async function settleRender(
	kit: Pick<SlotRenderKit, "store" | "now">,
	id: string,
	outcome: RenderOutcome,
	deadline?: number,
): Promise<SlotChecksRecord | null> {
	const { store } = kit;
	const record = await pendingRecord(store, id, deadline);
	if (!record || !store.slotChecks) return null;
	const now = kit.now();
	const checks = [
		...record.checks.filter((check) => check.status !== "pending"),
		...outcome.checks,
	];
	const settled: SlotChecksRecord = {
		...record,
		checks,
		status: worstStatus(checks),
		screenshots: outcome.screenshots,
		rendered: outcome.rendered,
		pending_until: null,
		settled_at: now,
	};
	const kept = (await store.slotChecks({
		op: "settle",
		record: settled,
	})) as SlotChecksRecord | null;
	if (kept?.settled_at === now && kept.experiment_id !== null) {
		await refreshSlotEvidence(store, kept.experiment_id, now);
	}
	return kept;
}

/** One proposal's render, as a Workflow instance runs it (`SLOT_RENDERS`). */
export async function runSlotRender(
	steps: RenderSteps,
	kit: SlotRenderKit,
	params: SlotRenderParams,
): Promise<void> {
	const budget = kit.gates.limits?.budgetMs ?? GATE_LIMITS.budgetMs;
	let outcome: RenderOutcome | null;
	try {
		outcome = await steps.do("render", RENDER_STEP, async ({ attempt }) => {
			if (!(await pendingRecord(kit.store, params.id, params.deadline))) return null;
			if (kit.now() + budget > params.deadline) {
				return notRendered("its time ran out before a browser was free to render it");
			}
			const found = await renderGates({
				project: params.project,
				store: kit.store,
				slot: params.slot,
				catalogue: params.catalogue,
				flag: params.flag,
				variant: params.variant,
				control: params.control,
				spec: params.spec ?? null,
				page: params.page,
				hosts: params.hosts,
				settings: params.settings,
				previewKey: kit.previewKey,
				deployment: params.deployment,
				gates: kit.gates,
				now: () => kit.now(),
			});
			// A browser not opened (Browser Run busy, its limit reached) is tried again.
			if (found.retry && attempt < RENDER_ATTEMPTS) throw new Error(found.retry);
			return { checks: found.checks, screenshots: found.screenshots, rendered: found.rendered };
		});
	} catch (error) {
		outcome = notRendered(
			`the render failed ${RENDER_ATTEMPTS} times (${error instanceof Error ? error.message.slice(0, 200) : "error"})`,
		);
	}
	if (outcome === null) return;
	const settled = outcome;
	await steps.do(
		"keep",
		{ retries: { limit: 5, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" },
		async () => {
			const kept = await settleRender(kit, params.id, settled, params.deadline);
			return kept ? (kept.status as CheckStatus | "pending") : null;
		},
	);
}
