/**
 * The rollup's admin route, on a real Durable Object.
 *
 * Two things here are worth more than the rest: that an unconfigured
 * deployment does not advertise the route, and that moving the watermark
 * *forward* — the direction that loses events for ever — cannot happen by
 * accident.
 */

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleRollupAdmin, type RollupAdminEnv } from "../src/admin.ts";

const TOKEN = "rollup_admin_secret";
const URL_BASE = "https://example.com/_plovent/rollup";
const NOW = Date.parse("2026-09-21T20:00:00.000Z");
const HOUR = 3_600_000;

function admin(overrides: Partial<RollupAdminEnv> = {}): RollupAdminEnv {
	return { ROLLUP_CURSOR: env.ROLLUP_CURSOR, ROLLUP_ADMIN_TOKEN: TOKEN, ...overrides };
}

const get = (init: RequestInit = {}) =>
	new Request(URL_BASE, { headers: { authorization: `Bearer ${TOKEN}` }, ...init });

/**
 * There is one cursor object per deployment, by design, so these tests share
 * it. Each starts by putting it somewhere known — which needs `skip_forward`
 * when that is ahead of where the last test left it.
 */
async function startAt(when: number): Promise<void> {
	await handleRollupAdmin(post({ to: when, skip_forward: true }), admin());
}

const post = (body: unknown, token = TOKEN) =>
	new Request(URL_BASE, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});

describe("the rollup admin route", () => {
	it("is not a route at all when no admin token is configured", async () => {
		// 404, not 401: an unconfigured deployment should not advertise a door.
		const response = await handleRollupAdmin(get(), admin({ ROLLUP_ADMIN_TOKEN: undefined }));
		expect(response?.status).toBe(404);
	});

	it("leaves every other path alone", async () => {
		const other = new Request("https://example.com/e/", { method: "POST" });
		expect(await handleRollupAdmin(other, admin())).toBeNull();
	});

	it("refuses the wrong token, and the project token", async () => {
		expect((await handleRollupAdmin(post({ to: 0 }, "wrong"), admin()))?.status).toBe(401);
		// The project token ships in the page. It must not open this.
		expect((await handleRollupAdmin(post({ to: 0 }, "phc_public"), admin()))?.status).toBe(401);
		const bare = new Request(URL_BASE, { method: "POST", body: "{}" });
		expect((await handleRollupAdmin(bare, admin()))?.status).toBe(401);
	});

	it("refuses a token of the right length that differs by one character", async () => {
		// The tokens above are all a different length from this one, so they are
		// refused before a single character is compared.
		const near = `${TOKEN.slice(0, -1)}${TOKEN.at(-1) === "x" ? "y" : "x"}`;
		expect(near).toHaveLength(TOKEN.length);
		expect((await handleRollupAdmin(post({ to: 0 }, near), admin()))?.status).toBe(401);
	});

	it("reports where the rollup has got to", async () => {
		const response = await handleRollupAdmin(get(), admin());
		expect(response?.status).toBe(200);
		const body = (await response?.json()) as Record<string, unknown>;
		expect(body).toHaveProperty("watermark");
		expect(body).toHaveProperty("running");
	});

	it("moves the watermark back, and says what that means", async () => {
		await startAt(NOW);
		const response = await handleRollupAdmin(post({ to: NOW - 2 * HOUR }), admin());

		expect(response?.status).toBe(200);
		const body = (await response?.json()) as Record<string, unknown>;
		expect(body.moved).toBe(true);
		expect(body.to).toBe(NOW - 2 * HOUR);
		expect(body.direction).toBe("back");
		expect(String(body.note)).toContain("re-read");
	});

	it("refuses to skip forward unless told in so many words", async () => {
		await startAt(NOW - 2 * HOUR);

		const refused = await handleRollupAdmin(post({ to: NOW }), admin());
		expect(refused?.status).toBe(409);
		const body = (await refused?.json()) as Record<string, unknown>;
		expect(String(body.error)).toContain("skips events permanently");
		expect(body.skipping_ms).toBe(2 * HOUR);

		// And the watermark did not move on a refusal.
		const state = (await (await handleRollupAdmin(get(), admin()))?.json()) as Record<
			string,
			unknown
		>;
		expect(state.watermark).toBe(NOW - 2 * HOUR);
	});

	it("skips forward when that is what was asked", async () => {
		await startAt(NOW - 2 * HOUR);
		const response = await handleRollupAdmin(post({ to: NOW, skip_forward: true }), admin());

		expect(response?.status).toBe(200);
		const body = (await response?.json()) as Record<string, unknown>;
		expect(body.direction).toBe("forward");
		expect(String(body.note)).toContain("never be aggregated");
	});

	it("takes an RFC 3339 timestamp as readily as epoch milliseconds", async () => {
		await startAt(Date.parse("2026-09-25T00:00:00Z"));
		const response = await handleRollupAdmin(post({ to: "2026-09-20T00:00:00Z" }), admin());
		const body = (await response?.json()) as Record<string, unknown>;
		expect(body.to).toBe(Date.parse("2026-09-20T00:00:00Z"));
	});

	it("refuses a time it cannot make sense of", async () => {
		for (const to of ["not a date", null, -1, {}]) {
			const response = await handleRollupAdmin(post({ to }), admin());
			expect(response?.status).toBe(400);
		}
	});

	it("refuses a body that is not JSON", async () => {
		const bad = new Request(URL_BASE, {
			method: "POST",
			headers: { authorization: `Bearer ${TOKEN}` },
			body: "not json",
		});
		expect((await handleRollupAdmin(bad, admin()))?.status).toBe(400);
	});

	it("refuses a method it does not serve", async () => {
		const del = new Request(URL_BASE, {
			method: "DELETE",
			headers: { authorization: `Bearer ${TOKEN}` },
		});
		expect((await handleRollupAdmin(del, admin()))?.status).toBe(405);
	});

	it("shows what reconciliation has checked", async () => {
		const response = await handleRollupAdmin(
			new Request(`${URL_BASE}/reconcile`, { headers: { authorization: `Bearer ${TOKEN}` } }),
			admin(),
		);
		expect(response?.status).toBe(200);
		const body = (await response?.json()) as Record<string, unknown>;
		expect(body).toHaveProperty("checked_to");
		expect(body).toHaveProperty("mismatched_hours");
		// And how far the late index reaches: nowhere, before its first run.
		expect(body.late).toEqual({
			since: null,
			indexed_to: null,
			read_to: null,
			last_checked: null,
			cells: 0,
			recent: [],
		});
	});

	it("will not check again without R2 SQL to ask", async () => {
		const response = await handleRollupAdmin(
			new Request(`${URL_BASE}/reconcile`, {
				method: "POST",
				headers: { authorization: `Bearer ${TOKEN}` },
			}),
			admin(),
		);
		expect(response?.status).toBe(409);
	});

	it("keeps the reconcile path behind the same token", async () => {
		const response = await handleRollupAdmin(
			new Request(`${URL_BASE}/reconcile`, { headers: { authorization: "Bearer wrong" } }),
			admin(),
		);
		expect(response?.status).toBe(401);
	});

	it("refuses a time with no offset, which would be read as local", async () => {
		// The strict parser the query route uses: `Date.parse` reads this as
		// local time, which is UTC in a Worker and something else elsewhere.
		const response = await handleRollupAdmin(post({ to: "2026-09-20T00:00:00" }), admin());
		expect(response?.status).toBe(400);
	});
});
