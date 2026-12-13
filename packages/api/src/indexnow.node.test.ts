/**
 * IndexNow through the API (API.md §5.72): the `indexnow` setting, its key
 * made the first time it is turned on and kept, off and on again; and
 * `GET /v0/indexnow`, its key files on the project's own hosts and the
 * site audit's last posts, a 403 said as the key file not reachable yet.
 */

import { MemoryFlagStore } from "@plovent/flags";
import type { IndexNowState } from "@plovent/warehouse/audit";
import { describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const NOW = Date.parse("2026-12-14T08:00:00Z");

type Json = Record<string, unknown>;

function project(state?: IndexNowState) {
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const call = async (method: string, path: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{
				tokens,
				flags,
				now: () => NOW,
				...(state
					? {
							siteAudit: {
								store: {
									runs: async () => [],
									tables: async () => [],
									indexNow: async () => state,
								},
								namespace: "warehouse",
							},
						}
					: {}),
			},
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	return { call, flags };
}

const KEY_FORM = /^[0-9a-f]{32}$/u;

describe("the indexnow setting", () => {
	it("makes the key the first time it is turned on, and keeps it, off and on again", async () => {
		const { call, flags } = project();
		expect((await call("GET", "/v0/project/settings")).body).toMatchObject({
			indexnow: false,
			indexnow_key: null,
		});
		const on = (await call("PATCH", "/v0/project/settings", { indexnow: true })).body;
		expect(on.indexnow).toBe(true);
		expect(String(on.indexnow_key)).toMatch(KEY_FORM);
		const off = (await call("PATCH", "/v0/project/settings", { indexnow: false })).body;
		expect(off).toMatchObject({ indexnow: false, indexnow_key: on.indexnow_key });
		const again = (await call("PATCH", "/v0/project/settings", { indexnow: true })).body;
		expect(again.indexnow_key).toBe(on.indexnow_key);
		expect((await flags.projectSettings()).indexnow_key).toBe(on.indexnow_key);
		// Read only: never sent.
		expect(
			(await call("PATCH", "/v0/project/settings", { indexnow_key: "0".repeat(32) })).status,
		).toBe(400);
	});
});

describe("GET /v0/indexnow", () => {
	it("says where the key files are and the site audit's last posts", async () => {
		const post = {
			at: NOW,
			day: "2026-12-14",
			run: "aud_1",
			host: "www.example.com",
			count: 3,
			status: 403,
			outcome: "key_not_valid" as const,
			message: "The key file isn't reachable yet: …",
			key_location: "https://www.example.com/x.txt",
			retried: true,
		};
		const { call } = project({ baseline_day: "2026-12-13", pending: 3, posts: [post] });
		expect((await call("GET", "/v0/indexnow")).body).toMatchObject({
			status: "off",
			indexnow: false,
			key: null,
			key_files: [],
		});
		await call("PATCH", "/v0/project/settings", {
			indexnow: true,
			site_hosts: ["www.example.com", "blog.example.com"],
		});
		const answer = (await call("GET", "/v0/indexnow")).body;
		const key = String(answer.key);
		expect(answer).toMatchObject({
			status: "on",
			detail: null,
			indexnow: true,
			key_files: [`https://www.example.com/${key}.txt`, `https://blog.example.com/${key}.txt`],
			hosts: ["www.example.com", "blog.example.com"],
			baseline_day: "2026-12-13",
			pending: 3,
			last_post: { ...post, at: "2026-12-14T08:00:00.000Z" },
		});
	});

	it("says what is missing: no site audit, or no host of the project's own", async () => {
		const none = project();
		await none.call("PATCH", "/v0/project/settings", { indexnow: true });
		expect((await none.call("GET", "/v0/indexnow")).body).toMatchObject({
			status: "not_configured",
			posts: [],
		});
		const hostless = project({ baseline_day: null, pending: 0, posts: [] });
		await hostless.call("PATCH", "/v0/project/settings", { indexnow: true });
		expect((await hostless.call("GET", "/v0/indexnow")).body).toMatchObject({
			status: "no_site_hosts",
			key_files: [],
		});
	});
});
