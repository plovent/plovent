/**
 * A slot variant's checks (API.md §5.52, the internal plan's B3): what
 * the gates a proposed variant passes through found (its schema, the brand
 * pack's lints, its page rendered at two viewports against the control,
 * axe, overflow and layout shift, screenshots, and a vision check where
 * the project turns it on), kept by the project's flags object under the id
 * the variant's value names (`checks`), so whoever decides its launch reads
 * them, and a launch can tell a variant whose checks failed, or whose props
 * changed since they were checked, from one that passed.
 *
 * Kept beside them: each proposal that rendered, which the project's daily
 * cap on renders counts, and the control's renders a few hours, so a second
 * proposal on the same page renders its variant alone.
 *
 * The gates that render run apart from the proposal (a Workflow instance in
 * a deployment, `slotrenders.ts`): its checks are kept at once with those
 * checks `pending`, until `pending_until`, and settled once (`settle`, only
 * over a record still pending), by the render or, past its deadline, by
 * whoever reads it first (`settledByDeadline`): never pending for good.
 */

import type { CheckStatus, EvidenceScreenshot } from "./changerequests.ts";

/** A check's status, or `pending` while the render it waits on runs. */
export type SlotStatus = CheckStatus | "pending";

/** One gate's finding on a variant. */
export interface SlotCheck {
	/** Stable: `schema`, `lint.text_length`, `render`, `axe`, `overflow`, `cls`, `screenshots`, `vision`. */
	id: string;
	name: string;
	status: SlotStatus;
	/** Plovent's own words: never text read from the page. */
	detail: string;
	/**
	 * What it measured. `page` holds what was read from the site's page (axe's
	 * selectors and markup, element paths), data and never instructions.
	 */
	artifacts?: Record<string, unknown>;
}

/** A variant's checks as kept, by the id its value names. */
export interface SlotChecksRecord {
	id: string;
	slot: string;
	/** The slot's version and schema hash it was checked for. */
	v: number;
	schema: string;
	/** SHA-256 of its props as canonical JSON: a variant whose props changed since is unchecked. */
	props_hash: string;
	flag: string | null;
	experiment_id: number | null;
	variant: string;
	/** The page rendered on, where one was. */
	page: string | null;
	/** The worst of `checks`: `pending` while a render runs, unless one already failed. */
	status: SlotStatus;
	checks: SlotCheck[];
	screenshots: EvidenceScreenshot[];
	/** Why the proposer wants it, and what it cites. */
	rationale: string | null;
	evidence_ids: string[];
	/** Whether a browser rendered it, which the daily cap counts: held while its render is pending. */
	rendered: boolean;
	at: number;
	by: string;
	/** While pending, when it is settled as not rendered if its render has not finished; else null. */
	pending_until?: number | null;
	/** When its pending checks were settled; null for checks final when kept. */
	settled_at?: number | null;
}

/** A control's render kept a few hours: what a page at a viewport measured, and its screenshots. */
export interface ControlRender {
	key: string;
	at: number;
	doc: Record<string, unknown>;
}

/** What a store is asked of a slot's checks. */
export type SlotChecksOp =
	| { op: "get"; id: string }
	| { op: "put"; record: SlotChecksRecord }
	/** Replaces a record only while it is still pending: the one kept after, answered. */
	| { op: "settle"; record: SlotChecksRecord }
	/** Proposals rendered since `since`, epoch ms. */
	| { op: "renders"; since: number }
	| { op: "control"; key: string; since: number }
	| { op: "put_control"; render: ControlRender };

export type SlotChecksAnswer = SlotChecksRecord | ControlRender | number | null;

/** How long checks are kept: past it, a variant still naming them is unchecked. */
export const SLOT_CHECKS_KEPT_MS = 180 * 86_400_000;
/** How long a control's render is reused for. */
export const CONTROL_RENDER_MS = 6 * 3_600_000;
/**
 * How long a proposal's render may take before its pending checks are
 * settled as not rendered: a render is 90 s at most, tried three times.
 */
export const PENDING_RENDER_MS = 10 * 60_000;

const ORDER: Record<SlotStatus, number> = { pass: 0, warn: 1, pending: 2, fail: 3 };

/** The worst of some checks' statuses, a failure past a pending one; `pass` for none. */
export function worstStatus(checks: readonly { status: SlotStatus }[]): SlotStatus {
	let worst: SlotStatus = "pass";
	for (const check of checks) if (ORDER[check.status] > ORDER[worst]) worst = check.status;
	return worst;
}

/**
 * A pending record past its deadline, settled as not rendered: each pending
 * check a warning saying so. Null where it is final, or its time is not up.
 */
export function settledByDeadline(record: SlotChecksRecord, now: number): SlotChecksRecord | null {
	if (record.status !== "pending" || now < (record.pending_until ?? 0)) return null;
	const checks = record.checks.map((check): SlotCheck =>
		check.status === "pending"
			? {
					...check,
					status: "warn",
					detail: `Not rendered: the render did not finish within ${PENDING_RENDER_MS / 60_000} minutes of the proposal. The visual gates did not run; propose it again to render it.`,
				}
			: check,
	);
	return {
		...record,
		checks,
		status: worstStatus(checks),
		pending_until: null,
		settled_at: now,
	};
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS slot_checks (
	id TEXT PRIMARY KEY,
	at INTEGER NOT NULL,
	rendered INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS slot_checks_at ON slot_checks (at);
CREATE TABLE IF NOT EXISTS slot_control_renders (
	key TEXT PRIMARY KEY,
	at INTEGER NOT NULL,
	doc TEXT NOT NULL
);
`;

/** Answers one ask of a slot's checks, from rows kept in SQLite. */
export function sqlSlotChecks(sql: SqlStorage): (asked: SlotChecksOp) => SlotChecksAnswer {
	sql.exec(SCHEMA);
	return (asked) => {
		switch (asked.op) {
			case "get": {
				const row = sql
					.exec<{ doc: string }>("SELECT doc FROM slot_checks WHERE id = ?", asked.id)
					.toArray()[0];
				return row ? (JSON.parse(row.doc) as SlotChecksRecord) : null;
			}
			case "put": {
				const { record } = asked;
				sql.exec(
					"INSERT OR REPLACE INTO slot_checks (id, at, rendered, doc) VALUES (?, ?, ?, ?)",
					record.id,
					record.at,
					record.rendered ? 1 : 0,
					JSON.stringify(record),
				);
				sql.exec("DELETE FROM slot_checks WHERE at < ?", record.at - SLOT_CHECKS_KEPT_MS);
				sql.exec("DELETE FROM slot_control_renders WHERE at < ?", record.at - CONTROL_RENDER_MS);
				return null;
			}
			case "settle": {
				const { record } = asked;
				const row = sql
					.exec<{ doc: string }>("SELECT doc FROM slot_checks WHERE id = ?", record.id)
					.toArray()[0];
				if (!row) return null;
				const kept = JSON.parse(row.doc) as SlotChecksRecord;
				// Only the proposal it was read of: one proposed again since, under the same id, is not.
				if (kept.status !== "pending" || kept.at !== record.at) return kept;
				sql.exec(
					"UPDATE slot_checks SET rendered = ?, doc = ? WHERE id = ?",
					record.rendered ? 1 : 0,
					JSON.stringify(record),
					record.id,
				);
				return record;
			}
			case "renders": {
				const row = sql
					.exec<{ n: number }>(
						"SELECT COUNT(*) AS n FROM slot_checks WHERE rendered = 1 AND at >= ?",
						asked.since,
					)
					.toArray()[0];
				return row?.n ?? 0;
			}
			case "control": {
				const row = sql
					.exec<{ at: number; doc: string }>(
						"SELECT at, doc FROM slot_control_renders WHERE key = ? AND at >= ?",
						asked.key,
						asked.since,
					)
					.toArray()[0];
				return row ? { key: asked.key, at: row.at, doc: JSON.parse(row.doc) as never } : null;
			}
			case "put_control": {
				const { render } = asked;
				sql.exec(
					"INSERT OR REPLACE INTO slot_control_renders (key, at, doc) VALUES (?, ?, ?)",
					render.key,
					render.at,
					JSON.stringify(render.doc),
				);
				return null;
			}
		}
	};
}

/** The same, in memory. */
export function memorySlotChecks(): (asked: SlotChecksOp) => SlotChecksAnswer {
	const records = new Map<string, SlotChecksRecord>();
	const controls = new Map<string, ControlRender>();
	return (asked) => {
		switch (asked.op) {
			case "get": {
				const found = records.get(asked.id);
				return found ? structuredClone(found) : null;
			}
			case "put":
				records.set(asked.record.id, structuredClone(asked.record));
				for (const [id, one] of records) {
					if (one.at < asked.record.at - SLOT_CHECKS_KEPT_MS) records.delete(id);
				}
				return null;
			case "settle": {
				const kept = records.get(asked.record.id);
				if (!kept) return null;
				if (kept.status !== "pending" || kept.at !== asked.record.at) return structuredClone(kept);
				records.set(asked.record.id, structuredClone(asked.record));
				return structuredClone(asked.record);
			}
			case "renders":
				return [...records.values()].filter((one) => one.rendered && one.at >= asked.since).length;
			case "control": {
				const found = controls.get(asked.key);
				return found && found.at >= asked.since ? structuredClone(found) : null;
			}
			case "put_control":
				controls.set(asked.render.key, structuredClone(asked.render));
				return null;
		}
	};
}
