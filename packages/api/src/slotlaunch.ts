/**
 * A slot experiment's launch, and what its change request carries (API.md
 * §5.52, the internal plan's B3 and B6): each test variant's checks,
 * kept by the id its value names (`proposals.ts`). A variant whose checks
 * failed is never launched, by anyone; one with none, or whose props
 * changed since they were checked, not by a limited credential; and a
 * change request asking a person to launch one carries its checks, its
 * screenshots, its props and the proposer's rationale and cites.
 *
 * A variant's render runs apart from its proposal, its checks `pending`
 * meanwhile: a limited credential's launch waits for them, and a request
 * already made carries them once they are settled (`refreshSlotEvidence`).
 * Checks pending past their deadline are settled as not rendered by
 * whoever reads them first (`checksRecord`).
 */

import {
	type CheckStatus,
	type EvidenceChange,
	type EvidenceCheck,
	type EvidenceScreenshot,
	type Experiment as ExperimentRule,
	type ExperimentRead,
	type FlagStore,
	type RequestEvidence,
	ruleOf,
	type SlotChecksRecord,
	settledByDeadline,
	slotOfRule,
	specHash,
	type StoredFlag,
} from "@plovent/flags";
import { ApiError } from "./errors.ts";

type Json = Record<string, unknown>;

/**
 * A variant's checks by their id, a pending record past its deadline
 * settled first as not rendered (and any request on its experiment told).
 */
export async function checksRecord(
	store: FlagStore,
	id: string,
	now: number,
): Promise<SlotChecksRecord | null> {
	if (!store.slotChecks) return null;
	const record = (await store.slotChecks({ op: "get", id })) as SlotChecksRecord | null;
	if (!record) return null;
	const settled = settledByDeadline(record, now);
	if (!settled) return record;
	const kept = (await store.slotChecks({
		op: "settle",
		record: settled,
	})) as SlotChecksRecord | null;
	if (kept === null) return settled;
	if (kept.settled_at === now && kept.experiment_id !== null) {
		await refreshSlotEvidence(store, kept.experiment_id, now).catch(() => 0);
	}
	return kept;
}

/**
 * What a variant's checks are kept against: its props, and the images it
 * lists where it lists any, so a variant whose props or images changed
 * since is checked no more. A variant with no images hashes its props
 * alone, as checks kept before images did.
 */
export function checksHashOf(value: { props?: unknown; assets?: unknown }): string {
	return Array.isArray(value.assets) && value.assets.length > 0
		? specHash({ props: value.props, assets: value.assets })
		: specHash(value.props);
}

/** A test variant of a slot experiment, its value, and its checks where kept. */
export interface JudgedVariant {
	variant: string;
	value: Json;
	record: SlotChecksRecord | null;
	/** `checked`, `unchecked` (none kept), or `changed` (its props or images since). */
	state: "checked" | "unchecked" | "changed";
}

/** A variant's value judged against the checks it names. */
export async function judgeVariant(
	store: FlagStore,
	variant: string,
	given: unknown,
	now: number,
): Promise<JudgedVariant> {
	const value = (typeof given === "object" && given !== null ? given : {}) as Json;
	const id = typeof value.checks === "string" ? value.checks : null;
	const record = id ? await checksRecord(store, id, now) : null;
	const state = !record
		? "unchecked"
		: record.props_hash !== checksHashOf(value) ||
			  record.slot !== value.slot ||
			  record.v !== value.v ||
			  record.schema !== value.schema
			? "changed"
			: "checked";
	return { variant, value, record, state };
}

/** Each test variant of a slot experiment, its value, and its checks where kept. */
export async function slotVariantChecks(
	store: FlagStore,
	read: ExperimentRead,
	now: number,
): Promise<JudgedVariant[]> {
	const rule = ruleOf(read.experiment, read.flag ?? undefined);
	if (read.experiment.type !== "slot" || !rule) return [];
	const control = read.experiment.baseline ?? "control";
	return Promise.all(
		rule.variants
			.filter((one) => one.key !== control)
			.map((one) => judgeVariant(store, one.key, one.value, now)),
	);
}

/** Whether a variant's page was rendered, and its slot shown and measured: its `render` check passed. */
export const renderPassed = (record: SlotChecksRecord): boolean =>
	record.checks.some((check) => check.id === "render" && check.status === "pass");

/** Whether an image the project keeps is there, by its id: none given, none is asked. */
export type AssetExists = (id: string) => Promise<boolean>;

/** How a variant about to be served is judged. */
export interface ServeJudged {
	/** A limited credential's write: only a variant checked, rendered and passing goes live. */
	limited: boolean;
	now: number;
	/** A launch: a person launching a variant not rendered says so (`acknowledge_unrendered`). */
	launch?: boolean;
	acknowledgeUnrendered?: boolean;
	/** Each image the variant lists, still the project's. */
	assetExists?: AssetExists | undefined;
}

/**
 * Why a variant is not served, or null where it may be: its checks failed,
 * or an image it lists is gone, whoever asks; for a limited credential, it
 * was never checked, its props or images changed since, its render is
 * pending, or its page was not rendered (whatever the reason); for a
 * person's launch, its page not rendered unless they say they know.
 */
export async function holdOf(one: JudgedVariant, asked: ServeJudged): Promise<string | null> {
	if (one.state === "checked" && one.record?.status === "fail") {
		const failed = one.record.checks.filter((check) => check.status === "fail");
		return `its checks failed (${failed.map((check) => check.id).join(", ")})`;
	}
	if (asked.assetExists && Array.isArray(one.value.assets)) {
		for (const asset of one.value.assets) {
			const id = (asset as Json | null)?.id;
			if (typeof id === "string" && !(await asked.assetExists(id))) {
				return `its image \`${id}\` is not one the project keeps: upload it again (\`put_asset\`) and propose it again`;
			}
		}
	}
	const slot = one.record?.slot ?? (typeof one.value.slot === "string" ? one.value.slot : "{key}");
	const pending = one.record?.status === "pending";
	const unrendered = one.state === "checked" && one.record !== null && !renderPassed(one.record);
	if (asked.limited) {
		if (one.state === "unchecked") {
			return "it was never checked: propose it (`POST /v0/slots/{key}/proposals`)";
		}
		if (one.state === "changed") {
			return "its props or images changed since it was checked: propose it again";
		}
		if (pending) {
			return `its checks are pending, its page still being rendered: read \`GET /v0/slots/${slot}\` until its \`checks.status\` is final, then launch`;
		}
		if (unrendered) {
			return "its page was not rendered against the control (its `render` check did not pass), so nothing showed how it looks: propose it again on one of the slot's pages once rendering can run, or ask a person to launch it";
		}
		return null;
	}
	if (asked.launch && !asked.acknowledgeUnrendered && (pending || unrendered)) {
		return pending
			? `its checks are pending, its page still being rendered: wait until \`GET /v0/slots/${slot}\` says they are final, or launch with \`acknowledge_unrendered: true\``
			: "its page was not rendered against the control (its `render` check did not pass): launch with `acknowledge_unrendered: true` to launch it unseen";
	}
	return null;
}

/** The refusal of variants held: 409 `slot_checks_failed`, each named with why. */
function heldError(held: readonly { variant: string; reason: string }[], what: string): ApiError {
	return new ApiError(409, {
		type: "invalid_request",
		code: "slot_checks_failed",
		detail: `${what}: ${held.map((one) => `the variant \`${one.variant}\`: ${one.reason}`).join("; ")}. A slot variant whose checks failed never goes live; change its props and propose it again.`,
		extra: { variants: held },
	});
}

/**
 * A slot experiment's launch, before the policy: refused, 409
 * `slot_checks_failed`, where a variant's checks failed or an image it
 * lists is gone; for a limited credential, where a variant has none, its
 * render is still pending or did not render, or its props or images
 * changed since; and for a person's launch, where a variant's page was not
 * rendered, unless they acknowledge it. A resume or a ship judges its
 * variants the same, `only` those it serves more of.
 */
export async function checkSlotLaunch(
	store: FlagStore,
	id: number,
	asked: ServeJudged & { only?: readonly string[] },
): Promise<void> {
	const read = await store.experiments({ op: "get", id });
	if (!read || read.experiment.type !== "slot") return;
	const held: { variant: string; reason: string }[] = [];
	for (const one of await slotVariantChecks(store, read, asked.now)) {
		if (asked.only && !asked.only.includes(one.variant)) continue;
		const reason = await holdOf(one, asked);
		if (reason) held.push({ variant: one.variant, reason });
	}
	if (held.length > 0) throw heldError(held, asked.launch ? "Not launched" : "Not served");
}

/**
 * An experiment write's variants, where it is a launched slot experiment's
 * (running or paused, not ended): each test variant whose value it changes,
 * or adds, judged as a launch judges it, so a live variant is never swapped
 * for props whose checks failed, by anyone, nor for props unchecked or
 * unrendered by a limited credential. 409 `slot_checks_failed`.
 */
export async function checkSlotVariantWrite(
	store: FlagStore,
	read: ExperimentRead,
	variants: readonly Json[],
	asked: ServeJudged,
): Promise<void> {
	const { experiment } = read;
	if (experiment.type !== "slot" || experiment.start_date === null || experiment.end_date !== null)
		return;
	const rule = ruleOf(experiment, read.flag ?? undefined);
	const control = experiment.baseline ?? "control";
	const held: { variant: string; reason: string }[] = [];
	for (const variant of variants) {
		const key = typeof variant.key === "string" ? variant.key : null;
		if (key === null || key === control || variant.value === undefined) continue;
		const old = rule?.variants.find((one) => one.key === key);
		if (old && specHash(old.value) === specHash(variant.value)) continue;
		const reason = await holdOf(await judgeVariant(store, key, variant.value, asked.now), {
			...asked,
			launch: false,
		});
		if (reason) held.push({ variant: key, reason });
	}
	if (held.length > 0) throw heldError(held, "Not changed");
}

/** A flag as served: whether it is on, and its rules. */
type Served = Pick<StoredFlag, "active" | "filters"> & { id?: number; key?: string };

const serves = (flag: Served | null, rule: ExperimentRule | undefined): boolean =>
	flag !== null && flag.active && rule !== undefined && !rule.paused && rule.rollout_percentage > 0;

/**
 * A flag write judged where it serves a slot experiment's variants more
 * than they were (§5.52): turned on, its rule unpaused or widened, a
 * variant's share raised, or its value changed. A slot rule is its slot
 * experiment's, on that experiment's flag: a draft's variants go live only
 * by its launch, which reads their checks, so a write serving them first is
 * refused, 409 `slot_experiment_draft`; a launched one's variants served more
 * are judged as its launch judges them (`holdOf`), 409 `slot_checks_failed`.
 */
export async function checkSlotServing(
	store: FlagStore,
	before: (Served & { id: number }) | null,
	after: Served,
	asked: ServeJudged,
): Promise<void> {
	const held: { variant: string; reason: string }[] = [];
	for (const rule of after.filters.rules) {
		if (rule.rule_type !== "experiment") continue;
		const slot = slotOfRule(rule);
		if (slot === null || !serves(after, rule)) continue;
		const read = await store.experiments({ op: "get", id: rule.experiment_id });
		const experiment = read?.experiment;
		if (
			!experiment ||
			// A router's routes serve the slot's checked variants too (§5.62), judged alike.
			(experiment.type !== "slot" && experiment.type !== "router") ||
			before === null ||
			experiment.feature_flag_id !== before.id
		) {
			throw new ApiError(409, {
				type: "invalid_request",
				code: "slot_rule_not_experiments",
				detail: `A rule naming the slot \`${slot}\` serves a slot experiment's variants, and only that experiment's own flag carries it: write the slot experiment (\`POST /v0/slots/${slot}/proposals\`) and launch it.`,
			});
		}
		if (experiment.start_date === null) {
			throw new ApiError(409, {
				type: "invalid_request",
				code: "slot_experiment_draft",
				detail: `The flag \`${after.key ?? before.key ?? ""}\` carries the slot experiment ${experiment.id}'s variants, a draft: they go live by its launch (\`POST /v0/experiments/${experiment.id}/launch\`), which reads their checks, never by turning its flag on or rolling it out.`,
				extra: { experiment_id: experiment.id, slot },
			});
		}
		const was = before.filters.rules.find(
			(one): one is ExperimentRule => one.id === rule.id && one.rule_type === "experiment",
		);
		const wasServed = serves(before, was);
		const control = experiment.baseline ?? "control";
		for (const variant of rule.variants) {
			if (variant.key === control) continue;
			const old = was?.variants.find((one) => one.key === variant.key);
			const more =
				!wasServed ||
				!old ||
				rule.rollout_percentage > (was?.rollout_percentage ?? 0) ||
				variant.weight > old.weight ||
				specHash(variant.value) !== specHash(old.value);
			if (!more) continue;
			const reason = await holdOf(
				await judgeVariant(store, variant.key, variant.value, asked.now),
				{ ...asked, launch: false },
			);
			if (reason) held.push({ variant: variant.key, reason });
		}
	}
	if (held.length > 0) throw heldError(held, "Not served");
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
		pending_until:
			typeof record.pending_until === "number"
				? new Date(record.pending_until).toISOString()
				: null,
		settled_at:
			typeof record.settled_at === "number" ? new Date(record.settled_at).toISOString() : null,
	};
}

/** What a slot experiment's change request carries of its variants (B6's evidence): checks, screenshots, props, rationale. */
export interface SlotEvidence {
	checks: EvidenceCheck[];
	screenshots: EvidenceScreenshot[];
	changes: EvidenceChange[];
	rationale: string | null;
	cites: string[];
	page: string | null;
}

const pointer = (...parts: string[]) =>
	parts.map((part) => `/${part.replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");

/** A slot experiment's evidence, its variants' checks; null for an experiment of another type. */
export async function slotEvidence(
	store: FlagStore,
	id: number,
	now: number,
): Promise<SlotEvidence | null> {
	const read = await store.experiments({ op: "get", id });
	if (!read || read.experiment.type !== "slot") return null;
	const found: SlotEvidence = {
		checks: [],
		screenshots: [],
		changes: [],
		rationale: null,
		cites: [],
		page: null,
	};
	const rationales: string[] = [];
	for (const one of await slotVariantChecks(store, read, now)) {
		const props = (one.value.props ?? {}) as Json;
		// The control's props are the code's own, which the deployment cannot read: each set prop is said.
		for (const [name, value] of Object.entries(props)) {
			found.changes.push({
				path: pointer("variants", one.variant, "props", name),
				op: "add",
				after: value,
			});
		}
		if (one.state !== "checked" || !one.record) {
			found.checks.push({
				id: `slot.${one.variant}.unchecked`,
				name: `${one.variant}: checks`,
				status: "warn",
				detail:
					one.state === "unchecked"
						? "Never checked: not proposed through `propose_variant`, so no gate ran on it."
						: "Its props changed since they were checked: what the checks say is of other props.",
				source: "plovent",
			});
			continue;
		}
		const record = one.record;
		for (const check of record.checks) {
			// A pending check is a warning to whoever decides now; the request is told once it settles.
			const pending = check.status === "pending";
			found.checks.push({
				id: `slot.${one.variant}.${check.id}`,
				name: `${one.variant}: ${check.name}`,
				status: pending ? "warn" : (check.status as CheckStatus),
				detail: pending
					? "Pending: the page is still being rendered; this request is updated once it is."
					: check.detail,
				source: "plovent",
			});
		}
		found.screenshots.push(...record.screenshots);
		if (record.rationale) rationales.push(`${one.variant}: ${record.rationale}`);
		found.cites.push(...record.evidence_ids);
		found.page ??= record.page;
	}
	found.rationale = rationales.length > 0 ? rationales.join("\n") : null;
	return found;
}

/** Where a slot's screenshots are served: those a request carries from its gates. */
const SLOT_SHOTS = "/v0/slots/screenshots/";
/** The most screenshots a request carries (`approvals.ts`' `MOST.screenshots`). */
const MOST_SHOTS = 16;

/**
 * A slot experiment's waiting change requests given its variants' checks
 * as they are now, once a render settled: the gates' checks and screenshots
 * in place of those they carried, the agent policy's and the requester's
 * own kept. A request decided is left as it was. Answers how many were told.
 */
export async function refreshSlotEvidence(
	store: FlagStore,
	experimentId: number,
	now: number,
): Promise<number> {
	if (!store.requests) return 0;
	const { requests } = await store.requests({
		op: "list",
		query: { status: "pending", scope: "Experiment", item_id: String(experimentId), limit: 20 },
		now,
	});
	if (requests.length === 0) return 0;
	const slot = await slotEvidence(store, experimentId, now);
	if (!slot) return 0;
	let told = 0;
	for (const request of requests) {
		const kept = request.evidence;
		if (!kept) continue;
		const gates = (check: { id: string; source: string }) =>
			check.source === "plovent" && check.id.startsWith("slot.");
		const evidence: RequestEvidence = {
			...kept,
			checks: [
				...kept.checks.filter((check) => check.source === "plovent" && !gates(check)),
				...slot.checks,
				...kept.checks.filter((check) => check.source !== "plovent"),
			],
			screenshots: [
				...slot.screenshots,
				...kept.screenshots.filter((shot) =>
					shot.source === undefined ? !shot.url?.startsWith(SLOT_SHOTS) : shot.source !== "plovent",
				),
			].slice(0, MOST_SHOTS),
		};
		await store.requests({ op: "evidence", id: request.id, evidence, now });
		told++;
	}
	return told;
}
