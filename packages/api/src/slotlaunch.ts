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
	type ExperimentRead,
	type FlagStore,
	type RequestEvidence,
	ruleOf,
	type SlotChecksRecord,
	settledByDeadline,
	specHash,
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

/** Each test variant of a slot experiment, its value, and its checks where kept. */
export async function slotVariantChecks(
	store: FlagStore,
	read: ExperimentRead,
	now: number,
): Promise<
	{
		variant: string;
		value: Json;
		record: SlotChecksRecord | null;
		/** `checked`, `unchecked` (none kept), or `changed` (its props since). */
		state: "checked" | "unchecked" | "changed";
	}[]
> {
	const rule = ruleOf(read.experiment, read.flag ?? undefined);
	if (read.experiment.type !== "slot" || !rule) return [];
	const control = read.experiment.baseline ?? "control";
	return Promise.all(
		rule.variants
			.filter((one) => one.key !== control)
			.map(async (one) => {
				const value = (
					typeof one.value === "object" && one.value !== null ? one.value : {}
				) as Json;
				const id = typeof value.checks === "string" ? value.checks : null;
				const record = id ? await checksRecord(store, id, now) : null;
				const state = !record
					? "unchecked"
					: record.props_hash !== specHash(value.props) ||
						  record.slot !== value.slot ||
						  record.v !== value.v ||
						  record.schema !== value.schema
						? "changed"
						: "checked";
				return { variant: one.key, value, record, state } as const;
			}),
	);
}

/**
 * A slot experiment's launch, before the policy: refused, 409
 * `slot_checks_failed`, where a variant's checks failed; and for a limited
 * credential, where a variant has none, its render is still pending, or its
 * props changed since.
 */
export async function checkSlotLaunch(
	store: FlagStore,
	id: number,
	limited: boolean,
	now: number,
): Promise<void> {
	const read = await store.experiments({ op: "get", id });
	if (!read || read.experiment.type !== "slot") return;
	const held: { variant: string; reason: string }[] = [];
	for (const one of await slotVariantChecks(store, read, now)) {
		if (one.state === "checked" && one.record?.status === "fail") {
			const failed = one.record.checks.filter((check) => check.status === "fail");
			held.push({
				variant: one.variant,
				reason: `its checks failed (${failed.map((check) => check.id).join(", ")})`,
			});
		} else if (limited && one.state !== "checked") {
			held.push({
				variant: one.variant,
				reason:
					one.state === "unchecked"
						? "it was never checked: propose it (`POST /v0/slots/{key}/proposals`)"
						: "its props changed since it was checked: propose it again",
			});
		} else if (limited && one.record?.status === "pending") {
			held.push({
				variant: one.variant,
				reason: `its checks are pending, its page still being rendered: read \`GET /v0/slots/${one.record.slot}\` until its \`checks.status\` is final, then launch`,
			});
		}
	}
	if (held.length === 0) return;
	throw new ApiError(409, {
		type: "invalid_request",
		code: "slot_checks_failed",
		detail: `Not launched: ${held.map((one) => `the variant \`${one.variant}\`: ${one.reason}`).join("; ")}. A slot variant whose checks failed never goes live; change its props and propose it again.`,
		extra: { variants: held },
	});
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
				...kept.screenshots.filter((shot) => !shot.url?.startsWith(SLOT_SHOTS)),
			].slice(0, MOST_SHOTS),
		};
		await store.requests({ op: "evidence", id: request.id, evidence, now });
		told++;
	}
	return told;
}
