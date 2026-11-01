import { describe, expect, it } from "vitest";
import { handleCopies } from "./copies.ts";

const TOKEN = "erasure-token";
const HOUR = 3_600_000;
const T0 = Date.parse("2026-10-30T00:00:00Z");

/** The rollup's object, as far as a report reaches it: what it was asked. */
function watched() {
	const calls: Array<[string, unknown]> = [];
	return {
		calls,
		store: {
			markCountsDirty: async (hours: number[]) => void calls.push(["dirty", hours]),
			rewindReconciliation: async (from: number) => void calls.push(["rewind", from]),
		},
	};
}

const report = (body: unknown, token = TOKEN, method = "POST") =>
	new Request("https://deployment.test/_plovent/copies", {
		method,
		headers: { authorization: `Bearer ${token}` },
		...(method === "POST" ? { body: JSON.stringify(body) } : {}),
	});

describe("the daily job's report of the hours it took copies from", () => {
	it("has the counts check those hours again, and reconciliation from the first", async () => {
		const { store, calls } = watched();
		const response = await handleCopies(report({ hours: [T0 + 5 * HOUR, T0, T0 + 5 * HOUR] }), {
			token: TOKEN,
			store,
		});
		expect(response?.status).toBe(200);
		expect(await response?.json()).toEqual({ hours: 2, rewound_to: "2026-10-30T00:00:00.000Z" });
		expect(calls).toEqual([
			["dirty", [T0, T0 + 5 * HOUR]],
			["rewind", T0],
		]);
	});

	it("is not there without the token or the rollup", async () => {
		const { store } = watched();
		expect((await handleCopies(report({ hours: [T0] }), { store }))?.status).toBe(404);
		expect((await handleCopies(report({ hours: [T0] }), { token: TOKEN }))?.status).toBe(404);
	});

	it("refuses another token, another method, and hours that aren't hours", async () => {
		const { store, calls } = watched();
		const options = { token: TOKEN, store };
		expect((await handleCopies(report({ hours: [T0] }, "other"), options))?.status).toBe(401);
		expect((await handleCopies(report(null, TOKEN, "GET"), options))?.status).toBe(405);
		for (const hours of [[], [T0 + 1], ["2026-10-30T00:00:00Z"], Array(745).fill(T0), undefined]) {
			expect((await handleCopies(report({ hours }), options))?.status).toBe(400);
		}
		expect(calls).toEqual([]);
	});

	it("leaves any other path alone", async () => {
		const request = new Request("https://deployment.test/_plovent/erase/done", { method: "POST" });
		expect(await handleCopies(request, { token: TOKEN })).toBeNull();
	});
});
