// Share links and embeds (API.md §5.47), through the API, in workerd: the
// project's real LibraryDO, its FlagsDO keeping the activity record, the
// TokenDO metering a link's hour, and a stand-in engine that counts what it
// is asked. PostHog's `posthog/api/test/test_sharing.py` at `0899a94` is what
// the token's lifecycle, its passwords and its 404s follow; the rest is what
// a public link must never do here: show SQL or rows, compute on demand, or
// outrun its rates.

import { env } from "cloudflare:workers";
import { objectFlagStore } from "@plovent/flags";
import { objectLibrary } from "@plovent/library";
import { MemoryQueryCache, type QueryEngine, type QueryPlan } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { memoryEndpointCache } from "./endpoints.ts";
import { hashPassword, passwordMatches, type ShareLimiter } from "./sharing.ts";
import { objectTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const START = Date.parse("2026-10-21T12:00:00Z");
const TREND = { kind: "trend", series: [{ event: "$pageview" }], window: { from: "-7d" } };

type Json = Record<string, unknown>;

interface Answer {
	status: number;
	body: Json;
	text: string;
	headers: Headers;
}

let projects = 0;

/** A project of its own, its clock, its engine's runs, and a location's copies and rates. */
function setup(vars: Partial<ApiEnv> = {}) {
	const project = `share${++projects}x${Math.random().toString(36).slice(2, 8)}`;
	let now = START;
	const runs: QueryPlan[] = [];
	const failing: { error: Error | null } = { error: null };
	const engine: QueryEngine = {
		run: async (plan) => {
			runs.push(plan);
			if (failing.error) throw failing.error;
			return { rows: [], scanned_bytes: 1_000, files_scanned: 1 };
		},
	};
	// Workers Rate Limiting stands in as a count a minute, by key.
	const counts = new Map<string, number>();
	const shareLimiter: ShareLimiter = {
		take: async (key, limit) => {
			const minute = `${key}@${Math.floor(now / 60_000)}`;
			const count = (counts.get(minute) ?? 0) + 1;
			counts.set(minute, count);
			return count <= limit;
		},
		address: (request) => request.headers.get("cf-connecting-ip"),
	};
	const library = objectLibrary(env.LIBRARY, project);
	const flags = objectFlagStore(env.FLAGS, project);
	const apiEnv: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: project, ...vars };
	/** One location: its query cache and its copies of what links show. */
	const location = () => ({
		cache: new MemoryQueryCache(() => now),
		shareCache: memoryEndpointCache(() => now),
	});
	const here = location();
	const options: ApiOptions = {
		tokens: objectTokenStore(env.TOKENS),
		flags,
		library,
		engine,
		shareLimiter,
		now: () => now,
		...here,
	};
	const call = async (
		method: string,
		path: string,
		init: {
			body?: unknown;
			token?: string | null;
			headers?: Record<string, string>;
			at?: Partial<ApiOptions>;
		} = {},
	): Promise<Answer> => {
		const token = init.token === undefined ? ADMIN : init.token;
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: {
					...(token ? { authorization: `Bearer ${token}` } : {}),
					"content-type": "application/json",
					...init.headers,
				},
				...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
			}),
			apiEnv,
			{ ...options, ...init.at },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return {
			status: response.status,
			body: text ? (JSON.parse(text) as Json) : {},
			text,
			headers: response.headers,
		};
	};
	/** What a link shows, asked as anyone asks it: no token of the API's. */
	const view = (token: string, init: Parameters<typeof call>[2] = {}) =>
		call("GET", `/v0/shared/${token}`, { token: null, ...init });
	const insight = async (fields: Json = {}) => {
		const made = await call("POST", "/v0/insights", {
			body: { name: "Pageviews", question: TREND, ...fields },
		});
		expect(made.status, made.text).toBe(201);
		return made.body as { id: number; short_id: string };
	};
	const share = async (path: string, body: Json = { enabled: true }) => {
		const changed = await call("PATCH", `${path}/sharing`, { body });
		expect(changed.status, changed.text).toBe(200);
		return changed.body as { access_token: string; url: string; enabled: boolean };
	};
	/** A token holding only these scopes: limited, unless it has full access. */
	const issue = async (scopes: string[], fullAccess = false) => {
		const made = await call("POST", "/v0/tokens", {
			body: { label: "test", scopes, ...(fullAccess ? { full_access: true } : {}) },
		});
		expect(made.status, made.text).toBe(201);
		return made.body.token as string;
	};
	return {
		project,
		call,
		view,
		insight,
		share,
		issue,
		runs,
		failing,
		library,
		flags,
		location,
		later: (ms: number) => {
			now += ms;
		},
	};
}

describe("a share link's token", () => {
	it("is made on the first write, shown to the owner with its link, and stops when off", async () => {
		const { call, view, insight } = setup();
		const { id } = await insight();
		const before = await call("GET", `/v0/insights/${id}/sharing`);
		expect(before.body).toMatchObject({
			enabled: false,
			access_token: null,
			url: null,
			password_required: false,
			share_passwords: [],
		});
		const on = await call("PATCH", `/v0/insights/${id}/sharing`, { body: { enabled: true } });
		const token = on.body.access_token as string;
		expect(token).toMatch(/^[A-Za-z0-9_-]{30}$/);
		expect(on.body.url).toBe(`https://example.com/v0/shared/${token}`);
		expect((await view(token)).status).toBe(200);

		await call("PATCH", `/v0/insights/${id}/sharing`, { body: { enabled: false } });
		const off = await view(token);
		expect(off.status).toBe(404);
		// Turned on again, the same link works again, as PostHog's does.
		const again = await call("PATCH", `/v0/insights/${id}/sharing`, { body: { enabled: true } });
		expect(again.body.access_token).toBe(token);
		expect((await view(token)).status).toBe(200);
	});

	it("is replaced by a refresh, the old one 404 at once as an unknown one is", async () => {
		const { call, view, insight } = setup();
		const { id } = await insight();
		const { access_token: old } = (
			await call("PATCH", `/v0/insights/${id}/sharing`, { body: { enabled: true } })
		).body as { access_token: string };
		const refreshed = await call("POST", `/v0/insights/${id}/sharing/refresh`);
		expect(refreshed.status).toBe(200);
		const fresh = refreshed.body.access_token as string;
		expect(fresh).not.toBe(old);
		expect(refreshed.body.enabled).toBe(true);
		expect((await view(fresh)).status).toBe(200);

		// Rotated, off, unknown and malformed: the same answer, saying nothing of which.
		await call("PATCH", `/v0/insights/${(await insight()).id}/sharing`, {
			body: { enabled: false },
		});
		const answers = await Promise.all([
			view(old),
			view("A".repeat(30)),
			view("not a token at all"),
		]);
		for (const answer of answers) {
			expect(answer.status).toBe(404);
			expect(answer.body).toEqual({
				type: "invalid_request",
				code: "not_found",
				detail: "There is nothing shared at this link.",
			});
			expect(answer.headers.get("cache-control")).toBe("no-store");
		}
	});

	it("is seen off within the minute a location keeps it, everywhere", async () => {
		const { call, view, insight, location, later } = setup();
		const { id } = await insight();
		const { access_token: token } = (
			await call("PATCH", `/v0/insights/${id}/sharing`, { body: { enabled: true } })
		).body as { access_token: string };
		const elsewhere = location();
		expect((await view(token, { at: elsewhere })).status).toBe(200);
		await call("PATCH", `/v0/insights/${id}/sharing`, { body: { enabled: false } });
		// Here at once; elsewhere, from its copy, until its minute is up.
		expect((await view(token)).status).toBe(404);
		expect((await view(token, { at: elsewhere })).status).toBe(200);
		later(61_000);
		expect((await view(token, { at: elsewhere })).status).toBe(404);
	});

	it("dies with what it shares, and stays dead when that is brought back", async () => {
		const { call, view, insight } = setup();
		const { id } = await insight();
		const { access_token: token } = (
			await call("PATCH", `/v0/insights/${id}/sharing`, { body: { enabled: true } })
		).body as { access_token: string };
		await call("PATCH", `/v0/insights/${id}`, { body: { deleted: true } });
		expect((await view(token)).status).toBe(404);
		await call("PATCH", `/v0/insights/${id}`, { body: { deleted: false } });
		expect((await view(token)).status).toBe(404);
		expect((await call("GET", `/v0/insights/${id}/sharing`)).body.enabled).toBe(false);

		const board = (await call("POST", "/v0/dashboards", { body: { name: "Board" } })).body;
		const { access_token: boardToken } = (
			await call("PATCH", `/v0/dashboards/${board.id}/sharing`, { body: { enabled: true } })
		).body as { access_token: string };
		await call("PATCH", `/v0/dashboards/${board.id}`, { body: { deleted: true } });
		expect((await view(boardToken)).status).toBe(404);
		// Deleted, it cannot be shared: 404, as its read.
		const refused = await call("PATCH", `/v0/dashboards/${board.id}/sharing`, {
			body: { enabled: true },
		});
		expect(refused.status).toBe(404);
	});

	it("keeps each change in the activity record, never the token whole", async () => {
		const { call, insight } = setup();
		const { id, short_id } = await insight();
		const path = `/v0/insights/${id}/sharing`;
		const token = (await call("PATCH", path, { body: { enabled: true } })).body
			.access_token as string;
		// Nothing changed is recorded nowhere.
		await call("PATCH", path, { body: { enabled: true } });
		await call("PATCH", path, { body: { settings: { legend: true, detailed: true } } });
		const fresh = (await call("POST", `${path}/refresh`)).body.access_token as string;
		await call("PATCH", path, { body: { enabled: false } });
		const listed = await call("GET", "/v0/activity?scope=Insight");
		expect(listed.status, listed.text).toBe(200);
		const entries = listed.body.entries as Json[];
		expect(entries.map((entry) => [entry.activity, entry.exposure])).toEqual([
			["sharing_disabled", "decrease"],
			["access_token_refreshed", "decrease"],
			["sharing_updated", "increase"],
			["sharing_enabled", "increase"],
		]);
		expect(entries[0]).toMatchObject({
			scope: "Insight",
			item_id: String(id),
			item_key: short_id,
			principal: { id: "admin" },
			reversible: false,
		});
		const whole = await call("GET", `/v0/activity/${entries[1]?.id}`);
		expect(whole.body.before).toMatchObject({ access_token_suffix: token.slice(-6) });
		expect(whole.body.after).toMatchObject({ access_token_suffix: fresh.slice(-6) });
		expect(whole.body.changes).toEqual([
			{ field: "access_token_suffix", before: token.slice(-6), after: fresh.slice(-6) },
		]);
		const record = JSON.stringify(entries) + whole.text;
		expect(record).not.toContain(token);
		expect(record).not.toContain(fresh);
		// Never put back: changed by changing it.
		const revert = await call("POST", `/v0/activity/${entries[0]?.id}/revert`, { body: {} });
		expect(revert.status).toBe(409);
	});
});

describe("what a link shows", () => {
	it("is the insight's answer from the cache, never its SQL, who made it, or its question unless detailed", async () => {
		const { view, insight, share } = setup();
		const { id, short_id } = await insight({ description: "Every page seen" });
		const { access_token: token } = await share(`/v0/insights/${id}`);
		const shown = await view(token);
		expect(shown.status, shown.text).toBe(200);
		expect(shown.body).toMatchObject({
			kind: "insight",
			settings: {},
			insight: {
				short_id,
				name: "Pageviews",
				description: "Every page seen",
				question: { kind: "trend" },
				answer: { kind: "trend", meta: { timezone: "UTC" } },
			},
		});
		const answer = (shown.body.insight as Json).answer as Json;
		expect(Object.keys(answer).sort()).toEqual(["kind", "meta", "results"]);
		expect(Object.keys(answer.meta as Json).sort()).toEqual(["computed_at", "timezone", "window"]);
		for (const leak of [
			'"sql"',
			"SELECT",
			"scanned_bytes",
			"estimate",
			"created_by",
			"last_modified_by",
			"dashboard_tiles",
			'"id"',
			ADMIN,
		]) {
			expect(shown.text, leak).not.toContain(leak);
		}
		// Its question as it runs, only where the owner asks for details.
		await share(`/v0/insights/${id}`, { settings: { detailed: true, hideExtraDetails: true } });
		const detailed = await view(token);
		expect((detailed.body.insight as Json).question).toMatchObject({
			kind: "trend",
			series: [{ event: "$pageview" }],
		});
		expect(detailed.text).not.toContain("last_modified_at");
		expect(detailed.text).not.toContain('"sql"');
	});

	it("never shares an SQL insight, alone or as a tile, and never quotes its query", async () => {
		const { call, view, library, share } = setup();
		const sql = await library.createInsight({
			name: "Raw",
			derived_name: null,
			description: null,
			question: { v: 1, kind: "sql", query: "SELECT distinct_id, properties FROM events" },
			display: null,
			favorited: false,
			tags: [],
			actions: [],
			by: "admin",
			now: START,
		});
		const refused = await call("PATCH", `/v0/insights/${sql.id}/sharing`, {
			body: { enabled: true },
		});
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({ code: "invalid_value", attr: "enabled" });

		const board = (await call("POST", "/v0/dashboards", { body: { name: "Board" } })).body;
		await call("POST", `/v0/dashboards/${board.id}/create_insight_tile`, {
			body: { insight: sql.short_id },
		});
		const { access_token: token } = await share(`/v0/dashboards/${board.id}`, {
			enabled: true,
			settings: { detailed: true },
		});
		const shown = await view(token);
		expect(shown.status, shown.text).toBe(200);
		const tile = ((shown.body.dashboard as Json).tiles as Json[])[0] as Json;
		expect(tile.insight).toMatchObject({
			question: { kind: "sql" },
			error: { code: "not_shared" },
		});
		expect(shown.text).not.toContain("SELECT");
		expect(shown.text).not.toContain("distinct_id");
	});

	it("answers a dashboard's tiles in reading order, its filters laid over each, texts as written", async () => {
		const { call, view, insight, share, runs } = setup();
		const first = await insight({ name: "First" });
		const second = await insight({ name: "Second" });
		const hidden = await insight({ name: "Hidden" });
		const board = (
			await call("POST", "/v0/dashboards", {
				body: { name: "Board", description: "The week", filters: { window: { from: "-30d" } } },
			})
		).body as { id: number };
		const tile = (body: Json) =>
			call("POST", `/v0/dashboards/${board.id}/create_insight_tile`, { body });
		await tile({ insight: first.short_id, layouts: { sm: { x: 0, y: 0, w: 6, h: 5 } } });
		await call("POST", `/v0/dashboards/${board.id}/create_text_tile`, {
			body: { body: "# Notes", layouts: { sm: { x: 6, y: 0, w: 6, h: 5 } } },
		});
		await tile({ insight: second.short_id, layouts: { sm: { x: 0, y: 5, w: 12, h: 5 } } });
		await tile({ insight: hidden.short_id, layouts: { sm: { x: 0, y: 10, w: 12, h: 5 } } });
		// An insight deleted hides its tile: the link shows it no more.
		await call("PATCH", `/v0/insights/${hidden.id}`, { body: { deleted: true } });

		const { access_token: token } = await share(`/v0/dashboards/${board.id}`, {
			enabled: true,
			settings: { detailed: true },
		});
		const shown = await view(token);
		expect(shown.status, shown.text).toBe(200);
		const dashboard = shown.body.dashboard as Json;
		expect(dashboard).toMatchObject({
			name: "Board",
			description: "The week",
			filters: { window: { from: "-30d" } },
		});
		const tiles = dashboard.tiles as Json[];
		expect(
			tiles.map((one) => [one.order, (one.insight as Json | undefined)?.name ?? one.text]),
		).toEqual([
			[0, "First"],
			[1, { body: "# Notes" }],
			[2, "Second"],
		]);
		for (const one of [tiles[0], tiles[2]] as Json[]) {
			const shownInsight = one.insight as Json;
			expect(shownInsight.answer).toMatchObject({ kind: "trend" });
			// The dashboard's window over the insight's own.
			expect(shownInsight.question).toMatchObject({ window: { from: "-30d" } });
		}
		expect(runs.length).toBeGreaterThan(0);
		expect(shown.text).not.toContain("Hidden");
		expect(shown.text).not.toContain(hidden.short_id);
	});

	it("is computed once, then answered from the cache, whatever the link is sent", async () => {
		const { call, view, insight, share, runs, later } = setup();
		const { id } = await insight();
		const { access_token: token } = await share(`/v0/insights/${id}`);
		const computed = ((await view(token)).body.insight as { answer: { meta: Json } }).answer.meta
			.computed_at;
		const asked = runs.length;
		expect(asked).toBeGreaterThan(0);
		later(30_000);
		for (const query of ["", "?refresh=true", "?filters_override=%7B%7D&dry_run=true"]) {
			const again = await call("GET", `/v0/shared/${token}${query}`, {
				token: null,
				headers: { "cache-control": "no-cache" },
			});
			expect(again.status).toBe(200);
			expect(((again.body.insight as Json).answer as Json).meta).toMatchObject({
				computed_at: computed,
			});
		}
		expect(runs.length).toBe(asked);
		// The owner's own answer shares the link's cached one.
		const owner = await call("GET", `/v0/insights/${id}/answer`);
		expect((owner.body.answer as Json).meta).toMatchObject({ cached: true });
		expect(runs.length).toBe(asked);
		// Past the cache's own freshness, the next view asks again: as the cache says, not the link.
		later(10 * 60_000);
		await view(token);
		expect(runs.length).toBeGreaterThan(asked);
	});

	it("says a tile could not be answered, never why: an engine's error can quote the query", async () => {
		const { view, insight, share, failing } = setup();
		const { id } = await insight();
		const { access_token: token } = await share(`/v0/insights/${id}`);
		failing.error = new Error("Basin refused: SELECT secret_column FROM events");
		const shown = await view(token);
		expect(shown.status).toBe(200);
		expect((shown.body.insight as Json).error).toEqual({
			code: "unavailable",
			detail: "This could not be answered.",
		});
		expect(shown.text).not.toContain("secret_column");
	});

	it("is held to its hour, each link its own, apart from any token's", async () => {
		const { call, view, insight, share } = setup({
			QUERY_MAX_BYTES: 1_000,
			SHARE_HOURLY_BYTES: 1_500,
		});
		const one = await insight({ name: "One" });
		const other = await insight({ name: "Other", question: { ...TREND, window: { from: "-1d" } } });
		const { access_token: token } = await share(`/v0/insights/${one.id}`);
		// Each question taken at its whole budget, unpriced: the first fits the link's hour, then none.
		expect((await view(token)).body.insight).toHaveProperty("answer");
		await call("PATCH", `/v0/insights/${one.id}`, {
			body: { question: { ...TREND, window: { from: "-2d" } } },
		});
		const spent = await view(token);
		expect((spent.body.insight as Json).error).toMatchObject({ code: "throttled" });
		// Another link's hour is its own.
		const { access_token: otherToken } = await share(`/v0/insights/${other.id}`);
		expect((await view(otherToken)).body.insight).toHaveProperty("answer");
	});

	it("takes headers fit to embed: readable anywhere, unindexed, unchanged as 304", async () => {
		const { view, insight, share } = setup();
		const { id } = await insight();
		const { access_token: token } = await share(`/v0/insights/${id}`);
		const shown = await view(token);
		expect(shown.headers.get("access-control-allow-origin")).toBe("*");
		expect(shown.headers.get("x-robots-tag")).toBe("noindex, nofollow");
		expect(shown.headers.get("content-security-policy")).toBe("frame-ancestors *");
		expect(shown.headers.get("referrer-policy")).toBe("no-referrer");
		expect(shown.headers.get("cache-control")).toBe("private, no-cache");
		const etag = shown.headers.get("etag") as string;
		expect(etag).toMatch(/^W\/"/);
		const unchanged = await view(token, { headers: { "if-none-match": etag } });
		expect(unchanged.status).toBe(304);
	});
});

describe("a link's rates", () => {
	it("hold one address, then one link, a minute in each location", async () => {
		const { view, insight, share, later } = setup({
			SHARE_CLIENT_RATE_LIMIT: 3,
			SHARE_RATE_LIMIT: 5,
		});
		const { id } = await insight();
		const { access_token: token } = await share(`/v0/insights/${id}`);
		const from = (address: string) => view(token, { headers: { "cf-connecting-ip": address } });
		for (let i = 0; i < 3; i++) expect((await from("198.51.100.1")).status).toBe(200);
		const over = await from("198.51.100.1");
		expect(over.status).toBe(429);
		expect(over.body).toMatchObject({ type: "throttled_error", code: "rate_limited" });
		expect(over.headers.get("retry-after")).toBe("60");
		// Another address, until the link's own limit: five in all, the refused one not counted.
		expect((await from("198.51.100.2")).status).toBe(200);
		expect((await from("198.51.100.2")).status).toBe(200);
		expect((await from("198.51.100.3")).status).toBe(429);
		later(60_000);
		expect((await from("198.51.100.1")).status).toBe(200);
	});

	it("count unknown tokens too: guessing is held to the address's rate", async () => {
		const { view } = setup({ SHARE_CLIENT_RATE_LIMIT: 2 });
		const guess = () => view("B".repeat(30), { headers: { "cf-connecting-ip": "203.0.113.9" } });
		expect((await guess()).status).toBe(404);
		expect((await guess()).status).toBe(404);
		expect((await guess()).status).toBe(429);
	});
});

describe("a link's password", () => {
	it("is kept as a hash Django's way, and matched only by itself", async () => {
		const hash = await hashPassword("correct horse");
		expect(hash).toMatch(/^pbkdf2_sha256\$100000\$[A-Za-z0-9_-]+\$[A-Za-z0-9+/=]+$/);
		expect(await passwordMatches("correct horse", hash)).toBe(true);
		expect(await passwordMatches("correct horsE", hash)).toBe(false);
		expect(await passwordMatches("correct horse", "md5$x$y")).toBe(false);
	});

	it("is refused until the link asks for one, and short ones always, as PostHog refuses them", async () => {
		const { call, insight, share } = setup();
		const { id } = await insight();
		await share(`/v0/insights/${id}`);
		const early = await call("POST", `/v0/insights/${id}/sharing/passwords`, {
			body: { raw_password: "long enough" },
		});
		expect(early.status).toBe(400);
		expect(early.body).toMatchObject({
			detail: "Password protection must be enabled before creating passwords",
		});
		await share(`/v0/insights/${id}`, { password_required: true });
		const short = await call("POST", `/v0/insights/${id}/sharing/passwords`, {
			body: { raw_password: "short" },
		});
		expect(short.body).toMatchObject({ detail: "Password must be at least 8 characters long." });
		const made = await call("POST", `/v0/insights/${id}/sharing/passwords`, {
			body: { note: "for the board" },
		});
		expect(made.status).toBe(201);
		expect(made.body).toMatchObject({ id: 1, note: "for the board", created_by: "admin" });
		expect(made.body.password).toMatch(/^[A-Za-z0-9_-]{22}$/);
		const read = await call("GET", `/v0/insights/${id}/sharing`);
		expect(read.body.share_passwords).toEqual([
			expect.objectContaining({ id: 1, note: "for the board", is_active: true }),
		]);
		expect(read.text).not.toContain(made.body.password as string);
		expect(read.text).not.toContain("pbkdf2");
	});

	it("unlocks the link for its share token, which its removal, a rotation or the link off ends", async () => {
		const { call, view, insight, share } = setup();
		const { id } = await insight();
		const path = `/v0/insights/${id}`;
		const { access_token: token } = await share(path, {
			enabled: true,
			password_required: true,
			settings: { theme: "dark" },
		});
		const password = (
			await call("POST", `${path}/sharing/passwords`, { body: { raw_password: "open sesame" } })
		).body as { id: number; password: string };

		const locked = await view(token);
		expect(locked.status).toBe(401);
		expect(locked.body).toMatchObject({
			code: "password_required",
			extra: { settings: { theme: "dark" } },
		});
		expect(locked.text).not.toContain("Pageviews");

		const unlock = (body: unknown, from = "192.0.2.1") =>
			call("POST", `/v0/shared/${token}`, {
				token: null,
				body,
				headers: { "cf-connecting-ip": from },
			});
		const wrong = await unlock({ password: "close sesame" });
		expect(wrong.status).toBe(401);
		expect(wrong.body).toMatchObject({ code: "incorrect_password", detail: "Incorrect password" });
		const right = await unlock({ password: "open sesame" });
		expect(right.status).toBe(200);
		const session = right.body.share_token as string;
		expect(right.headers.get("cache-control")).toBe("no-store");

		const opened = await view(token, { headers: { authorization: `Bearer ${session}` } });
		expect(opened.status).toBe(200);
		expect((opened.body.insight as Json).name).toBe("Pageviews");
		// An API token is no share token.
		expect((await view(token, { token: ADMIN })).status).toBe(401);

		const removed = await call("DELETE", `${path}/sharing/passwords/${password.id}`);
		expect(removed.status, removed.text).toBe(204);
		expect((await view(token, { headers: { authorization: `Bearer ${session}` } })).status).toBe(
			401,
		);
		expect((await call("DELETE", `${path}/sharing/passwords/${password.id}`)).status).toBe(404);

		const next = (
			await call("POST", `${path}/sharing/passwords`, { body: { raw_password: "open sesame" } })
		).body as { id: number };
		const again = (await unlock({ password: "open sesame" })).body.share_token as string;
		expect((await view(token, { headers: { authorization: `Bearer ${again}` } })).status).toBe(200);
		const rotated = (await call("POST", `${path}/sharing/refresh`)).body.access_token as string;
		expect((await view(rotated, { headers: { authorization: `Bearer ${again}` } })).status).toBe(
			401,
		);
		expect(next.id).toBeGreaterThan(password.id);
	});

	it("takes ten wrong guesses a minute on a link, then 429, a right one still let in", async () => {
		const { call, insight, share, later } = setup();
		const { id } = await insight();
		const path = `/v0/insights/${id}`;
		const { access_token: token } = await share(path, { enabled: true, password_required: true });
		await call("POST", `${path}/sharing/passwords`, { body: { raw_password: "open sesame" } });
		const unlock = (password: string, i: number) =>
			call("POST", `/v0/shared/${token}`, {
				token: null,
				body: { password },
				headers: { "cf-connecting-ip": `192.0.2.${i}` },
			});
		for (let i = 0; i < 10; i++) expect((await unlock("guess", i)).status).toBe(401);
		const throttled = await unlock("guess", 10);
		expect(throttled.status).toBe(429);
		expect(throttled.body).toMatchObject({
			detail: "Too many attempts on this link. Wait a minute and try again.",
		});
		expect((await unlock("open sesame", 11)).status).toBe(200);
		later(60_000);
		expect((await unlock("guess", 12)).status).toBe(401);
	});

	it("is asked of no link that needs none", async () => {
		const { call, insight, share } = setup();
		const { id } = await insight();
		const { access_token: token } = await share(`/v0/insights/${id}`);
		const unlock = await call("POST", `/v0/shared/${token}`, {
			token: null,
			body: { password: "anything at all" },
		});
		expect(unlock.status).toBe(400);
		expect(unlock.body).toMatchObject({ code: "no_password" });
	});

	it("is read no further than a body may be: an unlock is asked with no credential", async () => {
		// A body with no end and no `Content-Length`, counted as it is read.
		let read = 0;
		const chunk = new Uint8Array(16 * 1024).fill(0x20);
		const endless = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					read += chunk.byteLength;
					controller.enqueue(chunk);
				},
			},
			{ highWaterMark: 0 },
		);
		const response = await handleApi(
			new Request("https://example.com/v0/shared/no-such-token-at-all", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: endless,
				duplex: "half",
			} as RequestInit),
			{ ADMIN_TOKEN: "admin-secret-for-tests", PROJECT_ID: "test" },
		);
		expect(response?.status).toBe(413);
		expect(await response?.json()).toMatchObject({ code: "too_large" });
		// 64 KiB a body, and the chunk that passed it: nothing after.
		expect(read).toBeLessThanOrEqual(64 * 1024 + chunk.byteLength);
	});
});

// PostHog's own cases of test_sharing.py, as this API answers them.
describe("PostHog's sharing cases", () => {
	it("test_gets_sharing_config, and test_does_not_change_token_when_toggling_enabled_state", async () => {
		const { call } = setup();
		const board = (await call("POST", "/v0/dashboards", { body: { name: "example" } })).body;
		const path = `/v0/dashboards/${board.id}/sharing`;
		expect((await call("GET", path)).body).toEqual({
			created_at: null,
			enabled: false,
			access_token: null,
			url: null,
			settings: null,
			password_required: false,
			share_passwords: [],
		});
		const initial = (await call("PATCH", path, { body: { enabled: true } })).body;
		expect((await call("GET", path)).body).toMatchObject({
			access_token: initial.access_token,
			created_at: "2026-10-21T12:00:00.000Z",
			enabled: true,
			settings: null,
		});
		expect((await call("PATCH", path, { body: { enabled: false } })).body).toMatchObject({
			access_token: initial.access_token,
			enabled: false,
		});
	});

	it("test_null_settings_are_accepted, test_empty_settings_get_defaults, test_settings_preserved_on_token_rotation", async () => {
		const { call, insight } = setup();
		const path = `/v0/insights/${(await insight()).id}/sharing`;
		expect(
			(await call("PATCH", path, { body: { enabled: true, settings: null } })).body.settings,
		).toBeNull();
		expect((await call("PATCH", path, { body: { settings: {} } })).body.settings).toEqual({});
		await call("PATCH", path, { body: { settings: { whitelabel: true, legend: false } } });
		expect((await call("POST", `${path}/refresh`)).body.settings).toEqual({
			whitelabel: true,
			legend: false,
		});
	});

	it("test_invalid_settings_type_rejected", async () => {
		const { call, insight } = setup();
		const path = `/v0/insights/${(await insight()).id}/sharing`;
		const refused = await call("PATCH", path, {
			body: { enabled: true, settings: "invalid string" },
		});
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({ detail: "Invalid settings format", attr: "settings" });
	});

	it("test_shared_dashboard_omits_authorship_of_dashboard_and_tiles", async () => {
		const { call, view, insight, share } = setup();
		const board = (await call("POST", "/v0/dashboards", { body: { name: "dash" } })).body;
		await call("POST", `/v0/dashboards/${board.id}/create_insight_tile`, {
			body: { insight: (await insight({ name: "Event count" })).short_id },
		});
		await call("POST", `/v0/dashboards/${board.id}/create_text_tile`, {
			body: { body: "Read me" },
		});
		const { access_token: token } = await share(`/v0/dashboards/${board.id}`);
		const shown = await view(token);
		expect(shown.status).toBe(200);
		expect(shown.text).toContain("Read me");
		for (const authorship of ["created_by", "last_modified_by", "created_at", "admin"])
			expect(shown.text, authorship).not.toContain(authorship);
	});
});

describe("who may share", () => {
	it("needs the object's scope, and what its questions need, since the link shows their answers", async () => {
		const { call, insight, issue } = setup();
		const { id } = await insight();
		const reader = await issue(["insight:read"]);
		const refused = await call("GET", `/v0/insights/${id}/sharing`, { token: reader });
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ code: "missing_scope", extra: { scope: "query:read" } });
		const writer = await issue(["insight:read", "query:read"]);
		const notWriter = await call("PATCH", `/v0/insights/${id}/sharing`, {
			token: writer,
			body: { enabled: true },
		});
		expect(notWriter.body).toMatchObject({
			code: "missing_scope",
			extra: { scope: "insight:write" },
		});
		const editor = await issue(["insight:write", "query:read"], true);
		const made = await call("PATCH", `/v0/insights/${id}/sharing`, {
			token: editor,
			body: { enabled: true, settings: { noHeader: true, legend: true } },
		});
		expect(made.status, made.text).toBe(200);
		expect(made.body.settings).toEqual({ noHeader: true, legend: true });
		// PostHog's settings and nothing else: an unknown one refused, where PostHog drops it.
		const unknown = await call("PATCH", `/v0/insights/${id}/sharing`, {
			token: editor,
			body: { settings: { colour: "red" } },
		});
		expect(unknown.status).toBe(400);
		expect(unknown.body).toMatchObject({ attr: "settings.colour" });
	});
});
