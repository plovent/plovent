/**
 * A write that would take one of the flags object's documents past what one
 * row of a Durable Object holds, answered over HTTP: 400 `limit_exceeded`,
 * `attr` the document's largest field and `detail` both sizes, the document
 * as it was. Each way the API answers a store's refusal: the flags API's (a
 * survey, the project's settings), saved experiments', and evaluations'
 * documents' (a scorer). Each document is filled to the edge through the
 * store first, past what one request's body could bring, and then grown a
 * little by a request.
 */

import {
	type EvaluationDoc,
	type EvaluationDocKind,
	type EvaluationDocWrite,
	MemoryFlagStore,
} from "@plovent/flags";
import { SQL_LIMITS } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };

type Json = Record<string, unknown>;

/** The flags object, counting each write of an evaluations' document. */
class CountingFlagStore extends MemoryFlagStore {
	writes = 0;

	override async putEvaluationDoc(
		kind: EvaluationDocKind,
		doc: EvaluationDoc,
		write?: EvaluationDocWrite,
	) {
		this.writes++;
		return super.putEvaluationDoc(kind, doc, write);
	}
}

function project() {
	const flags = new CountingFlagStore();
	const tokens = new MemoryTokenStore();
	const call = async (method: string, path: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{ tokens, flags, now: () => Date.parse("2026-10-07T12:00:00Z") },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
	};
	return { flags, call };
}

/** A store's refusal's words, either shape. */
function detailOf(written: unknown): string | null {
	if (typeof written !== "object" || written === null || !("refused" in written)) return null;
	const refused = (written as { refused: { problems?: { detail: string }[]; detail?: string } })
		.refused;
	return refused.problems?.[0]?.detail ?? refused.detail ?? null;
}

/**
 * A document filled to the edge of what one row holds: `write(n)` writes a
 * field of `n` one-byte characters through the store, and `from` of them is
 * past the edge; the refusal's own count says where the edge is.
 */
async function toTheEdge(write: (n: number) => Promise<unknown>, from = 2_100_000) {
	const past = detailOf(await write(from));
	if (past === null) throw new Error(`${from} characters were not refused`);
	const held = Number(/this one would hold (\d+),/.exec(past)?.[1]);
	expect(detailOf(await write(from - (held - SQL_LIMITS.rowBytes)))).toBeNull();
}

/** The answer a request past the row gets. */
const refusedFor = (attr: string) => ({
	status: 400,
	body: {
		type: "validation_error",
		code: "limit_exceeded",
		attr,
		detail: expect.stringMatching(
			/^.+ holds at most 2000000 bytes, what one row of its Durable Object holds; this one would hold 200\d{4}, \d+ of them in `.+`\.$/,
		),
	},
});

describe("a document past what one row holds, over HTTP", () => {
	it("is a 400 for the project's settings, which keep what they had", async () => {
		const p = project();
		await toTheEdge((n) =>
			p.flags.changeProjectSettings({ test_account_filters: ["a".repeat(n)] }, 1),
		);
		expect(await p.call("PATCH", "/v0/project/settings", { surveys_opt_in: true })).toEqual(
			refusedFor("test_account_filters"),
		);
		expect(await p.flags.projectSettings()).not.toHaveProperty("surveys_opt_in");
	});

	it("is a 400 for a survey, which keeps what it had", async () => {
		const p = project();
		const made = await p.call("POST", "/v0/surveys", {
			name: "Feedback",
			type: "popover",
			questions: [{ type: "open", question: "Why?" }],
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as string;
		await toTheEdge((n) => p.flags.updateSurvey(id, { description: "d".repeat(n) }, "admin", 1));
		expect(await p.call("PATCH", `/v0/surveys/${id}`, { name: "Feedback, renamed" })).toEqual(
			refusedFor("description"),
		);
		expect((await p.flags.getSurvey(id))?.name).toBe("Feedback");
	});

	it("is a 400 for a saved experiment, which keeps what it had", async () => {
		const p = project();
		const made = await p.call("POST", "/v0/experiments", {
			name: "Checkout",
			feature_flag_key: "checkout",
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		await toTheEdge((n) =>
			p.flags.experiments({ op: "update", id, fields: { description: "d".repeat(n) }, now: 1 }),
		);
		expect(await p.call("PATCH", `/v0/experiments/${id}`, { name: "Checkout, renamed" })).toEqual(
			refusedFor("description"),
		);
		const kept = await p.flags.experiments({ op: "get", id });
		expect(kept?.experiment.name).toBe("Checkout");
	});

	it("is a 400 for a scorer, changed or given a new version, and no version is left behind", async () => {
		const p = project();
		const made = await p.call("POST", "/v0/score_definitions", {
			name: "Quality",
			kind: "boolean",
			config: { true_label: "Good", false_label: "Bad" },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as string;
		const kept = await p.flags.evaluationDoc("score_definition", id);
		if (!kept) throw new Error("no scorer");
		await toTheEdge((n) =>
			p.flags.putEvaluationDoc("score_definition", { ...kept, description: "d".repeat(n) }),
		);
		// Refused for its size, it is not tried again: one write.
		const writes = p.flags.writes;
		expect(
			await p.call("PATCH", `/v0/score_definitions/${id}`, { name: "Quality, renamed" }),
		).toEqual(refusedFor("description"));
		expect(p.flags.writes - writes).toBe(1);
		expect(
			await p.call("POST", `/v0/score_definitions/${id}/new_version`, {
				config: { true_label: "Good, and longer", false_label: "Bad" },
			}),
		).toEqual(refusedFor("description"));
		const versions = await p.flags.evaluationDocs("score_definition_version");
		expect(versions.filter((version) => version.definition_id === id)).toHaveLength(1);
		expect((await p.flags.evaluationDoc("score_definition", id))?.name).toBe("Quality");
	});
});
