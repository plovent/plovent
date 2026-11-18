/**
 * The props editor's requests to the developer's agent (the internal plan
 * plan's B7, API.md §5.67): what a person asked of a slot that its props
 * cannot say — a new layout, a prop the schema lacks, a component — kept for
 * whichever agent session reads the queue next (`list_slot_requests`,
 * `claim_slot_request`, the MCP server's `slots`). A request is the person's
 * note and where they were: the slot, the page, the variant they had open
 * and its props. It ends in a pull request, whose link the agent leaves on
 * it, or is declined with a reason; nothing here changes the site.
 *
 * One agent works on a request at a time: a claim is held two hours, and a
 * claim not finished by then is anyone's again, so a session that ended
 * leaves nothing stuck. A project keeps at most `SLOT_REQUESTS_OPEN` open
 * at once, and each for `SLOT_REQUESTS_KEPT_MS` from when it was asked.
 */

type Json = Record<string, unknown>;

/** Where a request stands. */
export type SlotRequestStatus = "open" | "claimed" | "done" | "declined";

export const SLOT_REQUEST_STATUSES: readonly SlotRequestStatus[] = [
	"open",
	"claimed",
	"done",
	"declined",
];

/** Who asked, claimed or finished one. */
export interface SlotRequestPrincipal {
	id: string;
	label: string;
}

/** A request, as kept. */
export interface SlotRequest {
	/** `sr_` and 24 hex characters. */
	id: string;
	slot: string;
	/** The site's page it was asked on, a whole URL; null where none was said. */
	page: string | null;
	/** The variant open in the editor, and its props then; null for the control. */
	variant: string | null;
	props: Json | null;
	/** What the person asked, in their words. */
	note: string;
	status: SlotRequestStatus;
	asked_by: SlotRequestPrincipal;
	asked_at: number;
	claimed_by: SlotRequestPrincipal | null;
	claimed_at: number | null;
	/** The pull request or commit that answered it, where it was done. */
	link: string | null;
	/** The agent's last word on it: what it did, or why it declined. */
	answer: string | null;
	finished_at: number | null;
}

/** What a store is asked of the queue. */
export type SlotRequestsOp =
	| { op: "ask"; request: SlotRequest }
	| { op: "get"; id: string; now: number }
	| {
			op: "list";
			status?: SlotRequestStatus | undefined;
			slot?: string | undefined;
			limit: number;
			now: number;
	  }
	| { op: "claim"; id: string; by: SlotRequestPrincipal; now: number }
	| {
			op: "finish";
			id: string;
			by: SlotRequestPrincipal;
			status: "done" | "declined";
			link: string | null;
			answer: string | null;
			now: number;
	  }
	| { op: "release"; id: string; by: SlotRequestPrincipal; now: number };

/** Why the queue refused: none such, too many open, or another's claim. */
export interface SlotRequestRefusal {
	refused: "not_found" | "too_many" | "claimed" | "not_claimed" | "finished";
	detail: string;
}

export type SlotRequestsAnswer = SlotRequest | SlotRequest[] | SlotRequestRefusal | null;

/** Open requests a project keeps at once. */
export const SLOT_REQUESTS_OPEN = 200;
/** How long a request is kept from when it was asked. */
export const SLOT_REQUESTS_KEPT_MS = 90 * 86_400_000;
/** How long a claim is held unfinished before the request is anyone's again. */
export const SLOT_CLAIM_MS = 2 * 3_600_000;
/** The most a list answers. */
export const SLOT_REQUESTS_LISTED = 100;

/** The rows a queue keeps its requests in: by id, each whole. */
export interface SlotRequestRows {
	get(id: string): SlotRequest | null;
	put(request: SlotRequest): void;
	all(): SlotRequest[];
	delete(id: string): void;
}

/** A request as it stands at `now`: a claim held past its time is open again. */
export function standing(request: SlotRequest, now: number): SlotRequest {
	if (request.status !== "claimed" || (request.claimed_at ?? 0) + SLOT_CLAIM_MS > now) {
		return request;
	}
	return { ...request, status: "open", claimed_by: null, claimed_at: null };
}

const refusal = (refused: SlotRequestRefusal["refused"], detail: string): SlotRequestRefusal => ({
	refused,
	detail,
});

/** Answers one ask of the queue, over any rows. */
export function slotRequestsOver(
	rows: SlotRequestRows,
): (op: SlotRequestsOp) => SlotRequestsAnswer {
	const found = (id: string, now: number) => {
		const kept = rows.get(id);
		return kept ? standing(kept, now) : null;
	};
	return (op) => {
		switch (op.op) {
			case "ask": {
				const now = op.request.asked_at;
				for (const one of rows.all()) {
					if (one.asked_at < now - SLOT_REQUESTS_KEPT_MS) rows.delete(one.id);
				}
				const open = rows
					.all()
					.filter((one) => one.status === "open" || one.status === "claimed").length;
				if (open >= SLOT_REQUESTS_OPEN) {
					return refusal(
						"too_many",
						`the project has ${SLOT_REQUESTS_OPEN} requests to its agent open: finish or decline some first`,
					);
				}
				rows.put(op.request);
				return op.request;
			}
			case "get":
				return found(op.id, op.now);
			case "list": {
				const listed = rows
					.all()
					.map((one) => standing(one, op.now))
					.filter(
						(one) =>
							(op.status === undefined || one.status === op.status) &&
							(op.slot === undefined || one.slot === op.slot),
					)
					.sort((a, b) => b.asked_at - a.asked_at || (a.id < b.id ? 1 : -1));
				return listed.slice(0, Math.min(op.limit, SLOT_REQUESTS_LISTED));
			}
			case "claim": {
				const one = found(op.id, op.now);
				if (!one) return refusal("not_found", `there is no request ${op.id}`);
				if (one.status === "done" || one.status === "declined") {
					return refusal("finished", `request ${op.id} is ${one.status}`);
				}
				if (one.status === "claimed" && one.claimed_by?.id !== op.by.id) {
					return refusal(
						"claimed",
						`request ${op.id} is claimed by ${one.claimed_by?.label ?? "another"} until ${new Date((one.claimed_at ?? 0) + SLOT_CLAIM_MS).toISOString()}`,
					);
				}
				const claimed: SlotRequest = {
					...one,
					status: "claimed",
					claimed_by: op.by,
					claimed_at: op.now,
				};
				rows.put(claimed);
				return claimed;
			}
			case "finish": {
				const one = found(op.id, op.now);
				if (!one) return refusal("not_found", `there is no request ${op.id}`);
				if (one.status === "done" || one.status === "declined") {
					return refusal("finished", `request ${op.id} is ${one.status}`);
				}
				if (one.status !== "claimed" || one.claimed_by?.id !== op.by.id) {
					return refusal(
						"not_claimed",
						`request ${op.id} is not claimed by this credential: claim it first`,
					);
				}
				const finished: SlotRequest = {
					...one,
					status: op.status,
					link: op.link,
					answer: op.answer,
					finished_at: op.now,
				};
				rows.put(finished);
				return finished;
			}
			case "release": {
				const one = found(op.id, op.now);
				if (!one) return refusal("not_found", `there is no request ${op.id}`);
				if (one.status !== "claimed" || one.claimed_by?.id !== op.by.id) {
					return refusal("not_claimed", `request ${op.id} is not claimed by this credential`);
				}
				const released: SlotRequest = {
					...one,
					status: "open",
					claimed_by: null,
					claimed_at: null,
				};
				rows.put(released);
				return released;
			}
		}
	};
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS slot_requests (
	id TEXT PRIMARY KEY,
	asked_at INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS slot_requests_asked ON slot_requests (asked_at);
`;

/** The queue, in SQLite. */
export function sqlSlotRequests(sql: SqlStorage): (op: SlotRequestsOp) => SlotRequestsAnswer {
	sql.exec(SCHEMA);
	return slotRequestsOver({
		get: (id) => {
			const row = sql
				.exec<{ doc: string }>("SELECT doc FROM slot_requests WHERE id = ?", id)
				.toArray()[0];
			return row ? (JSON.parse(row.doc) as SlotRequest) : null;
		},
		put: (request) => {
			sql.exec(
				"INSERT OR REPLACE INTO slot_requests (id, asked_at, doc) VALUES (?, ?, ?)",
				request.id,
				request.asked_at,
				JSON.stringify(request),
			);
		},
		all: () =>
			sql
				.exec<{ doc: string }>("SELECT doc FROM slot_requests ORDER BY asked_at DESC")
				.toArray()
				.map((row) => JSON.parse(row.doc) as SlotRequest),
		delete: (id) => {
			sql.exec("DELETE FROM slot_requests WHERE id = ?", id);
		},
	});
}

/** The same, in memory. */
export function memorySlotRequests(): (op: SlotRequestsOp) => SlotRequestsAnswer {
	const kept = new Map<string, SlotRequest>();
	return slotRequestsOver({
		get: (id) => {
			const one = kept.get(id);
			return one ? structuredClone(one) : null;
		},
		put: (request) => {
			kept.set(request.id, structuredClone(request));
		},
		all: () => [...kept.values()].map((one) => structuredClone(one)),
		delete: (id) => {
			kept.delete(id);
		},
	});
}
