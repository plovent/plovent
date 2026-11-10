/**
 * Who made what, through the API (API.md §5.51): a caller noted on its
 * writes, by id and label, off the request's path, and not again within the
 * hour unless its label changed; never on a read. `GET /v0/principals`
 * answers each id asked with its label in the order asked, an unknown one as
 * itself, `ADMIN_TOKEN` always; seeds itself once from the activity record,
 * so what was made before reads as its maker; and refuses what is not a list
 * of ids. Over a real `LibraryDO` on `node:sqlite`. The directory itself is
 * `packages/library/src/principals.test.ts`.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";
import { forgetNoted, NOTE_AGAIN_MS } from "./principals.ts";

function project() {
	const pending: Promise<unknown>[] = [];
	const p = libraryProject(nodeSql(), {
		at: "2026-11-10T12:00:00Z",
		waitUntil: (promise) => void pending.push(promise),
	});
	/** What was handed to `waitUntil`, done. */
	const settled = async () => {
		await Promise.all(pending.splice(0));
	};
	/** A token's id, as discovery says it. */
	const idOf = async (token: string) =>
		((await p.call("GET", "/v0", undefined, token)).body.token as Json).id as string;
	return { ...p, settled, idOf };
}

const INSIGHT = { name: "Signups", question: { kind: "trend", series: [{ event: "signup" }] } };

beforeEach(() => forgetNoted());

describe("GET /v0/principals", () => {
	it("names who wrote, in the order asked: a token by its label, ADMIN_TOKEN, an unknown id as itself", async () => {
		const p = project();
		const writer = await p.issue(["insight:write", "insight:read"]);
		const writerId = await p.idOf(writer);
		const made = await p.call("POST", "/v0/insights", INSIGHT, writer);
		expect(made.status).toBe(201);
		expect(made.body.created_by).toBe(writerId);
		await p.settled();
		const named = await p.call(
			"GET",
			`/v0/principals?ids=tok_nobody,${writerId}&ids=admin,${writerId}`,
		);
		expect(named.status).toBe(200);
		expect(named.body).toEqual({
			principals: [
				{ id: "tok_nobody", label: "tok_nobody", known: false },
				{ id: writerId, label: "test", known: true },
				{ id: "admin", label: "ADMIN_TOKEN", known: true },
			],
		});
	});

	it("is read with any token, and never notes a reader", async () => {
		const p = project();
		const reader = await p.issue(["query:read"]);
		const readerId = await p.idOf(reader);
		await p.call("GET", "/v0/insights", undefined, reader);
		await p.settled();
		const named = await p.call("GET", `/v0/principals?ids=${readerId}`, undefined, reader);
		expect(named.status).toBe(200);
		expect(named.body).toEqual({ principals: [{ id: readerId, label: readerId, known: false }] });
	});

	it("seeds itself once from the activity record: who changed flags before it was", async () => {
		const p = project();
		await p.flags.recordActivity({
			at: Date.parse("2026-11-01T09:00:00Z"),
			scope: "FeatureFlag",
			item_id: "7",
			item_key: "checkout",
			activity: "created",
			note: {
				principal: { id: "oauth:ana", label: "Ana Silva" },
				template: "full_access",
				limited: false,
				via: "api",
			},
			before: null,
			after: null,
			before_version: null,
			after_version: null,
			experiment_id: null,
		});
		const named = await p.call("GET", "/v0/principals?ids=oauth:ana");
		expect(named.body).toEqual({
			principals: [{ id: "oauth:ana", label: "Ana Silva", known: true }],
		});
		// Seeded: the record is not read again for an id the directory lacks.
		const activity = vi.spyOn(p.flags, "activity");
		await p.call("GET", "/v0/principals?ids=oauth:ben");
		expect(activity).not.toHaveBeenCalled();
		expect(p.work.principals.lookup(["oauth:ana"]).seeded).toBe(true);
	});

	it("refuses no ids, too many, an overlong one, and anything but `ids`", async () => {
		const p = project();
		const refused = async (path: string) => {
			const answer = await p.call("GET", path);
			expect(answer.status).toBe(400);
			return answer.body;
		};
		expect(await refused("/v0/principals")).toMatchObject({ code: "missing_field", attr: "ids" });
		expect(await refused("/v0/principals?ids=,")).toMatchObject({ code: "missing_field" });
		const many = Array.from({ length: 101 }, (_, i) => `tok_${i}`).join(",");
		expect(await refused(`/v0/principals?ids=${many}`)).toMatchObject({
			code: "invalid_value",
			attr: "ids",
		});
		expect(await refused(`/v0/principals?ids=${"x".repeat(201)}`)).toMatchObject({
			code: "invalid_value",
		});
		expect(await refused("/v0/principals?ids=admin&id=admin")).toMatchObject({
			code: "unknown_field",
		});
	});
});

describe("noting who writes", () => {
	it("notes a principal once an hour a location, sooner where its label changed", async () => {
		const p = project();
		const noted = vi.spyOn(p.library, "notePrincipal");
		await p.call("POST", "/v0/insights", INSIGHT);
		await p.call("POST", "/v0/insights", INSIGHT);
		await p.settled();
		expect(noted).toHaveBeenCalledTimes(1);
		expect(noted).toHaveBeenLastCalledWith("admin", "ADMIN_TOKEN", p.now());
		p.later(NOTE_AGAIN_MS);
		await p.call("POST", "/v0/insights", INSIGHT);
		await p.settled();
		expect(noted).toHaveBeenCalledTimes(2);
	});

	it("never fails the write where the note fails, and tries again on the next", async () => {
		const p = project();
		const noted = vi
			.spyOn(p.library, "notePrincipal")
			.mockRejectedValueOnce(new Error("object restarting"));
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		expect((await p.call("POST", "/v0/insights", INSIGHT)).status).toBe(201);
		await p.settled();
		expect(error).toHaveBeenCalledWith("principal not noted", "object restarting");
		await p.call("POST", "/v0/insights", INSIGHT);
		await p.settled();
		expect(noted).toHaveBeenCalledTimes(2);
		expect(p.work.principals.lookup(["admin"]).principals).toHaveLength(1);
		error.mockRestore();
	});
});
