// Search Console connections (API.md §5.72), through the API: a pasted
// property brought to Search Console's form, tested with `GET /sites`, a near
// miss or an unverified property refused with what to give instead, one the
// service account is not yet a user of kept needing setup, the key sealed
// with ENCRYPTION_KEY bound to the project and the connection and never said
// back, read at once and daily, a person's to connect (`project:write`, never
// the agent template), disconnected with its tables kept, and its tables in
// SQL's schema under PostHog's names. The connections are the real ones over
// `node:sqlite`; Google is a stand-in.

import { randomBytes } from "node:crypto";
import { secretBox } from "@plovent/secrets";
import {
	type SearchCredential,
	SearchConsoles,
	type SearchReadParams,
	searchSealedFor,
} from "@plovent/warehouse/search";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Answer, fakeFetch, serviceAccount } from "../../warehouse/src/ads/fakes.fixture.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import type { SearchDeps, SearchStore } from "./searchconsole.ts";
import { MemoryTokenStore } from "./tokens.ts";

type Json = Record<string, unknown>;

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-12-13T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "shop", PROJECT_TOKEN: "phc_shop" };

/** The connections' work, asked as their stub is: what `objectSearchConsole` answers in a deployment. */
function storeOf(consoles: SearchConsoles): SearchStore {
	return {
		list: async () => consoles.state.connections(),
		get: async (id) => consoles.state.connection(id),
		byProperty: async (property) => consoles.state.byProperty(property),
		sealed: async (id) => consoles.state.sealed(id),
		runs: async (id, limit) => consoles.state.runs(id, limit),
		tables: async () => [...consoles.state.tablesMade()],
		connect: async (input, sealed, test) => consoles.connect(input, sealed, test),
		recordTest: async (id, test) => consoles.recordTest(id, test),
		update: async (id, change, sealed) => consoles.update(id, change, sealed),
		remove: async (id) => consoles.remove(id),
		syncNow: async (id, by) => consoles.syncNow(id, by),
	} as SearchStore;
}

type Site = { siteUrl: string; permissionLevel: string };

/** A stand-in Google: its token endpoint and `GET /sites`. */
function fakeGoogle(sites: () => Site[] | Answer) {
	return fakeFetch((request) => {
		if (request.url === "https://oauth2.googleapis.com/token")
			return { body: { access_token: "ya29.token", expires_in: 3599 } };
		if (request.url === "https://searchconsole.googleapis.com/webmasters/v3/sites") {
			const answer = sites();
			return Array.isArray(answer) ? { body: { siteEntry: answer } } : answer;
		}
		return { status: 404, body: { error: { code: 404 } } };
	});
}

const restricted = (siteUrl: string): Site => ({ siteUrl, permissionLevel: "siteRestrictedUser" });

async function setup(google: SearchDeps["fetch"], options: { boxed?: boolean } = {}) {
	const tokens = new MemoryTokenStore();
	const box = options.boxed === false ? null : await secretBox(randomBytes(32).toString("base64"));
	const started: SearchReadParams[] = [];
	let n = 0;
	const consoles = new SearchConsoles(
		nodeSql(),
		"shop",
		{ start: async (params) => void started.push(params) },
		() => NOW,
		() => `0000000${++n}`,
	);
	const searchConsole: SearchDeps = {
		store: storeOf(consoles),
		box,
		fetch: google,
		namespace: "warehouse",
	};
	const call = async (method: string, path: string, token: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{ tokens, now: () => NOW, searchConsole },
		);
		if (!response) throw new Error("not an API path");
		const text = await response.text();
		return { status: response.status, text, body: (text ? JSON.parse(text) : {}) as Json };
	};
	const issue = async (scopes: string[]) =>
		(await call("POST", "/v0/tokens", ADMIN, { label: "t", scopes })).body.token as string;
	return { consoles, started, call, issue, box };
}

const connectBody = async (property: string, key?: SearchCredential) => ({
	property,
	credentials: { service_account: JSON.stringify(key ?? (await serviceAccount()).key) },
});

describe("connecting a Search Console property", () => {
	it("brings a pasted name to Search Console's form, tests it, seals its key, never says it back, and reads it at once", async () => {
		const google = fakeGoogle(() => [restricted("sc-domain:example.com")]);
		const t = await setup(google.fetch);
		const { key } = await serviceAccount();
		const made = await t.call("POST", "/v0/search_console", ADMIN, {
			...(await connectBody("'SC-DOMAIN:Example.com/'", key)),
			search_types: ["image", "web", "image"],
		});
		expect(made.status).toBe(201);
		const connection = made.body.connection as Json;
		expect(connection).toMatchObject({
			property: "sc-domain:example.com",
			search_types: ["web", "image"],
			permission: "siteRestrictedUser",
			status: "active",
			credential: { kind: "service_account", hint: key.client_email, cloud_project: "acme-ads" },
		});
		expect(made.body.test).toMatchObject({ ok: true });
		// A token for Search Console's read-only scope, then one call.
		expect(google.requests.map((r) => new URL(r.url).host)).toEqual([
			"oauth2.googleapis.com",
			"searchconsole.googleapis.com",
		]);
		for (const text of [
			made.text,
			(await t.call("GET", "/v0/search_console", ADMIN)).text,
			(await t.call("GET", `/v0/search_console/${connection.id}`, ADMIN)).text,
		]) {
			expect(text).not.toContain("PRIVATE KEY");
			expect(text).not.toContain(key.private_key.slice(40, 80));
		}
		const sealed = t.consoles.state.sealed(String(connection.id)) as string;
		const opened = await t.box?.open<SearchCredential>(
			sealed,
			searchSealedFor("shop", String(connection.id)),
		);
		expect(opened).toMatchObject({ client_email: key.client_email });
		await expect(
			t.box?.open(sealed, searchSealedFor("other", String(connection.id))),
		).rejects.toThrow();
		expect(t.started).toEqual([
			{
				project: "shop",
				account: connection.id,
				run: expect.stringMatching(/^scr_/),
				source: "search_console",
			},
		]);
	});

	it("refuses Search Console's own address, a near miss of a listed property, and an unverified one, saying what to give", async () => {
		let sites: Site[] = [restricted("https://plotlens.ai/")];
		const google = fakeGoogle(() => sites);
		const t = await setup(google.fetch);
		const ui = await t.call(
			"POST",
			"/v0/search_console",
			ADMIN,
			await connectBody("https://search.google.com/search-console/performance"),
		);
		expect(ui).toMatchObject({
			status: 400,
			body: { code: "search_console_url", attr: "property" },
		});
		expect(google.requests).toHaveLength(0);
		const bare = await t.call(
			"POST",
			"/v0/search_console",
			ADMIN,
			await connectBody("plotlens.ai"),
		);
		expect(bare).toMatchObject({ status: 400, body: { code: "property_not_listed" } });
		expect(String(bare.body.detail)).toContain("`https://plotlens.ai/`");
		sites = [{ siteUrl: "https://plotlens.ai/", permissionLevel: "siteUnverifiedUser" }];
		const unverified = await t.call(
			"POST",
			"/v0/search_console",
			ADMIN,
			await connectBody("https://plotlens.ai"),
		);
		expect(unverified).toMatchObject({ status: 400, body: { code: "property_unverified" } });
		expect(t.consoles.state.connections()).toEqual([]);
	});

	it("keeps one the service account is not yet a user of, needing setup, with exactly what to do", async () => {
		const t = await setup(fakeGoogle(() => [restricted("https://other.example/")]).fetch);
		const { key } = await serviceAccount();
		const made = await t.call(
			"POST",
			"/v0/search_console",
			ADMIN,
			await connectBody("https://example.com/", key),
		);
		expect(made.status).toBe(201);
		expect(made.body.connection).toMatchObject({
			status: "needs_setup",
			setup: { code: "property_not_shared" },
		});
		expect(String((made.body.test as { problem: { fix: string } }).problem.fix)).toContain(
			`Add user: ${key.client_email}, permission Restricted`,
		);
		expect(t.started).toEqual([]);
	});

	it("refuses the same property twice and a key that is none", async () => {
		const t = await setup(fakeGoogle(() => [restricted("https://example.com/")]).fetch);
		expect(
			(await t.call("POST", "/v0/search_console", ADMIN, await connectBody("https://example.com/")))
				.status,
		).toBe(201);
		expect(
			(await t.call("POST", "/v0/search_console", ADMIN, await connectBody("https://example.com")))
				.status,
		).toBe(409);
		const wrong = await t.call("POST", "/v0/search_console", ADMIN, {
			property: "https://example.com/",
			credentials: { service_account: "{}" },
		});
		expect(wrong.body).toMatchObject({ code: "invalid_credentials" });
		const untested = await t.call("POST", "/v0/search_console", ADMIN, {
			...(await connectBody("example.com")),
			test: false,
		});
		expect(untested.body).toMatchObject({ code: "property_form", attr: "property" });
	});

	it("is a person's: `project:write`, never the agent template, whatever was added to it", async () => {
		const t = await setup(fakeGoogle(() => [restricted("https://example.com/")]).fetch);
		const reader = await t.issue(["project:read", "query:read"]);
		expect(
			(
				await t.call(
					"POST",
					"/v0/search_console",
					reader,
					await connectBody("https://example.com/"),
				)
			).body,
		).toMatchObject({ code: "missing_scope" });
		expect((await t.call("GET", "/v0/search_console", reader)).status).toBe(200);
		const agent = await t.issue(["agent", "project:write"]);
		const refused = await t.call(
			"POST",
			"/v0/search_console",
			agent,
			await connectBody("https://example.com/"),
		);
		expect(refused).toMatchObject({ status: 403, body: { code: "agent_search_console" } });
	});

	it("says it is not set up without the key keys are sealed with, or without the object", async () => {
		const t = await setup(fakeGoogle(() => []).fetch, { boxed: false });
		const made = await t.call(
			"POST",
			"/v0/search_console",
			ADMIN,
			await connectBody("https://example.com/"),
		);
		expect(made).toMatchObject({ status: 404, body: { code: "not_configured" } });
		expect(String(made.body.detail)).toContain("ENCRYPTION_KEY");
		const unbound = await handleApi(
			new Request("https://example.com/v0/search_console", {
				headers: { authorization: `Bearer ${ADMIN}` },
			}),
			ENV,
			{ tokens: new MemoryTokenStore(), now: () => NOW },
		);
		expect(unbound?.status).toBe(404);
	});
});

describe("a property once connected", () => {
	it("is tested again, read now once at a time, its search types and key changed, and disconnected with its tables kept", async () => {
		let sites: Site[] = [];
		const t = await setup(fakeGoogle(() => sites).fetch);
		const connection = (
			await t.call("POST", "/v0/search_console", ADMIN, await connectBody("https://example.com/"))
		).body.connection as Json;
		expect(connection).toMatchObject({ status: "needs_setup", setup: { code: "no_properties" } });
		sites = [restricted("https://example.com/")];
		const tested = await t.call("POST", `/v0/search_console/${connection.id}/test`, ADMIN);
		expect(tested.body).toMatchObject({
			test: { ok: true, permission: "siteRestrictedUser" },
			connection: { status: "active", setup: null },
		});
		const synced = await t.call("POST", `/v0/search_console/${connection.id}/sync`, ADMIN);
		expect(synced.status).toBe(202);
		expect(synced.body.run).toMatchObject({ trigger: "manual", sitemaps: true, status: "running" });
		const again = await t.call("POST", `/v0/search_console/${connection.id}/sync`, ADMIN);
		expect(again).toMatchObject({ status: 409, body: { code: "sync_running" } });
		const detail = await t.call("GET", `/v0/search_console/${connection.id}`, ADMIN);
		expect((detail.body.runs as Json[])[0]).toMatchObject({ trigger: "manual" });

		const { key } = await serviceAccount();
		const before = t.consoles.state.sealed(String(connection.id));
		const changed = await t.call("PATCH", `/v0/search_console/${connection.id}`, ADMIN, {
			credentials: { service_account: key },
			search_types: ["news"],
			paused: true,
		});
		expect(changed.body).toMatchObject({
			connection: {
				credential: { hint: key.client_email },
				search_types: ["web", "news"],
				status: "paused",
				next_read_at: null,
			},
			test: { ok: true },
		});
		expect(t.consoles.state.sealed(String(connection.id))).not.toBe(before);
		expect(
			(
				await t.call("PATCH", `/v0/search_console/${connection.id}`, ADMIN, {
					search_types: ["discover"],
				})
			).status,
		).toBe(400);

		t.consoles.tablesMade(["by_query"]);
		const removed = await t.call("DELETE", `/v0/search_console/${connection.id}`, ADMIN);
		expect(removed).toMatchObject({ status: 200, body: { connection: { id: connection.id } } });
		expect((await t.call("GET", `/v0/search_console/${connection.id}`, ADMIN)).status).toBe(404);
		// Its tables stay in SQL's schema: the rows are the project's to drop.
		const listed = await t.call("GET", "/v0/search_console", ADMIN);
		expect(listed.body).toMatchObject({
			results: [],
			tables: [{ name: "search_analytics_by_query" }],
		});
	});

	it("names its tables in SQL's schema under PostHog's names once a read made them", async () => {
		const t = await setup(fakeGoogle(() => []).fetch);
		t.consoles.tablesMade(["by_date", "by_query_page", "sitemaps"]);
		const listed = await t.call("GET", "/v0/search_console", ADMIN);
		expect((listed.body.tables as Json[]).map((one) => one.name)).toEqual([
			"search_analytics_by_date",
			"search_analytics_by_query_page",
			"search_sitemaps",
		]);
		const schema = await t.call("GET", "/v0/schema", ADMIN);
		expect(schema.text).toContain("search_analytics_by_query_page");
		expect(schema.text).toContain("search_sitemaps");
		expect(schema.text).not.toContain("search_analytics_by_device");
	});
});
