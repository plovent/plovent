import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
	memorySlotRequests,
	SLOT_CLAIM_MS,
	SLOT_REQUESTS_KEPT_MS,
	SLOT_REQUESTS_OPEN,
	type SlotRequest,
	type SlotRequestsAnswer,
	type SlotRequestsOp,
	sqlSlotRequests,
} from "./slotrequests.ts";

const NOW = Date.parse("2026-11-18T12:00:00Z");
const MARKETER = { id: "oauth:m", label: "Mia" };
const AGENT = { id: "tok_a", label: "Claude Code" };
const OTHER = { id: "tok_b", label: "Another session" };

/** SQLite as a Durable Object's `sql` is asked, over Node's own. */
function sqlOf(): SqlStorage {
	const db = new DatabaseSync(":memory:");
	return {
		exec: (query: string, ...bindings: unknown[]) => {
			const statements = query.split(";").filter((one) => one.trim() !== "");
			let rows: unknown[] = [];
			for (const statement of statements) {
				const prepared = db.prepare(statement);
				rows = statement.trim().toUpperCase().startsWith("SELECT")
					? prepared.all(...(bindings as never[]))
					: (prepared.run(...(bindings as never[])), []);
			}
			return { toArray: () => rows };
		},
	} as unknown as SqlStorage;
}

const request = (n: number, at = NOW): SlotRequest => ({
	id: `sr_${String(n).padStart(24, "0")}`,
	slot: "hero",
	page: "https://shop.example/",
	variant: "variant_1",
	props: { title: "Hello" },
	note: "Put the price next to the button",
	status: "open",
	asked_by: MARKETER,
	asked_at: at,
	claimed_by: null,
	claimed_at: null,
	link: null,
	answer: null,
	finished_at: null,
});

const refused = (answer: SlotRequestsAnswer) =>
	answer && "refused" in answer ? answer.refused : null;

for (const [name, make] of [
	["in SQLite", () => sqlSlotRequests(sqlOf())],
	["in memory", memorySlotRequests],
] as const) {
	describe(`the props editor's requests to the agent, ${name}`, () => {
		it("is asked, listed newest first, claimed by one agent and finished with its link", () => {
			const queue: (op: SlotRequestsOp) => SlotRequestsAnswer = make();
			queue({ op: "ask", request: request(1) });
			queue({ op: "ask", request: { ...request(2, NOW + 1000), slot: "pricing" } });
			const listed = queue({ op: "list", limit: 10, now: NOW + 2000 }) as SlotRequest[];
			expect(listed.map((one) => one.id)).toEqual([request(2).id, request(1).id]);
			expect(
				(queue({ op: "list", slot: "hero", limit: 10, now: NOW }) as SlotRequest[]).length,
			).toBe(1);

			const id = request(1).id;
			const claimed = queue({ op: "claim", id, by: AGENT, now: NOW + 5000 }) as SlotRequest;
			expect(claimed).toMatchObject({ status: "claimed", claimed_by: AGENT });
			// Another session finds it claimed, and may not finish it.
			expect(refused(queue({ op: "claim", id, by: OTHER, now: NOW + 6000 }))).toBe("claimed");
			expect(
				refused(
					queue({
						op: "finish",
						id,
						by: OTHER,
						status: "done",
						link: null,
						answer: null,
						now: NOW,
					}),
				),
			).toBe("not_claimed");
			const done = queue({
				op: "finish",
				id,
				by: AGENT,
				status: "done",
				link: "https://github.com/acme/site/pull/12",
				answer: "Added a `price` prop",
				now: NOW + 9000,
			}) as SlotRequest;
			expect(done).toMatchObject({
				status: "done",
				link: "https://github.com/acme/site/pull/12",
				finished_at: NOW + 9000,
			});
			expect(refused(queue({ op: "claim", id, by: AGENT, now: NOW + 10_000 }))).toBe("finished");
			expect(
				(queue({ op: "list", status: "open", limit: 10, now: NOW + 10_000 }) as SlotRequest[]).map(
					(one) => one.id,
				),
			).toEqual([request(2).id]);
		});

		it("is anyone's again once a claim is held past its time, or released", () => {
			const queue = make();
			queue({ op: "ask", request: request(1) });
			const id = request(1).id;
			queue({ op: "claim", id, by: AGENT, now: NOW });
			expect(refused(queue({ op: "claim", id, by: OTHER, now: NOW + SLOT_CLAIM_MS - 1 }))).toBe(
				"claimed",
			);
			expect((queue({ op: "get", id, now: NOW + SLOT_CLAIM_MS }) as SlotRequest).status).toBe(
				"open",
			);
			expect(queue({ op: "claim", id, by: OTHER, now: NOW + SLOT_CLAIM_MS })).toMatchObject({
				claimed_by: OTHER,
			});
			expect(refused(queue({ op: "release", id, by: AGENT, now: NOW + SLOT_CLAIM_MS }))).toBe(
				"not_claimed",
			);
			expect(queue({ op: "release", id, by: OTHER, now: NOW + SLOT_CLAIM_MS })).toMatchObject({
				status: "open",
				claimed_by: null,
			});
		});

		it("keeps at most so many open, and forgets one past its time", () => {
			const queue = make();
			for (let n = 0; n < SLOT_REQUESTS_OPEN; n++) queue({ op: "ask", request: request(n) });
			expect(refused(queue({ op: "ask", request: request(SLOT_REQUESTS_OPEN) }))).toBe("too_many");
			// Each asked long ago is forgotten when another is asked past their time.
			const later = NOW + SLOT_REQUESTS_KEPT_MS + 1;
			expect(queue({ op: "ask", request: request(9999, later) })).toMatchObject({
				asked_at: later,
			});
			expect((queue({ op: "list", limit: 500, now: later }) as SlotRequest[]).length).toBe(1);
			expect(refused(queue({ op: "claim", id: "sr_none", by: AGENT, now: NOW }))).toBe("not_found");
		});
	});
}
