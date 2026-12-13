// AI visibility (API.md §5.72) through the API: a provider's key sealed with
// ENCRYPTION_KEY bound to the project and the provider and never said back;
// a person's to give, never the agent template's; each engine the
// provider's own; prompts kept in the library within `ai_visibility_prompts`,
// an agent's marked so; the day's cap full access's to set; a run now
// started by the ad reads' Workflow with the project's own hosts, brand and
// market; and `ai_visibility` asked of the checks' table by DuckDB, the
// site's cited pages beside the sessions assistants sent them. The state is
// the real one over `node:sqlite`; no answer engine is called.

import { randomBytes } from "node:crypto";
import type { QueryEngine, QueryPlan } from "@plovent/query";
import { secretBox } from "@plovent/secrets";
import {
	aiChecksTableName,
	type AiCredential,
	aiSealedFor,
	AiVisibility,
	type AiVisibilityReadParams,
} from "@plovent/warehouse/visibility";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { duckRows, hasDuckDb } from "../../query/src/engines.fixture.ts";
import type { AiVisibilityStore } from "./aivisibility.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

const NOW = "2026-12-14T12:00:00Z";
const KEY = "sk-ant-0123456789abcdef";

function storeOf(ai: AiVisibility): AiVisibilityStore {
	return {
		status: async () => ai.status(),
		connect: async (input, sealed) => ai.connect(input, sealed),
		update: async (provider, change, sealed) => ai.update(provider, change, sealed),
		remove: async (provider) => ai.remove(provider),
		runNow: async (config, by) => ai.runNow(config, by),
	} as AiVisibilityStore;
}

const cite = (url: string, position: number, own: boolean) => ({
	url,
	host: new URL(url).hostname,
	position,
	own,
});

/** The checks' table, as the run writes it. */
const CHECKS = [
	{
		date: "2026-12-13",
		checked_at: "2026-12-13 06:01:00",
		prompt_id: "p1",
		prompt: "best analytics",
		engine: "claude-web-search",
		model: "claude-opus-5-5",
		cited: true,
		own_best_position: 2,
		brand_named: true,
		citations: JSON.stringify([
			cite("https://review.example/x", 1, false),
			cite("https://example.com/pricing", 2, true),
		]),
		error: null,
		cost_usd: 0.08,
	},
	{
		date: "2026-12-14",
		checked_at: "2026-12-14 06:01:00",
		prompt_id: "p1",
		prompt: "best analytics",
		engine: "claude-web-search",
		model: "claude-opus-5-5",
		cited: false,
		own_best_position: null,
		brand_named: false,
		citations: JSON.stringify([cite("https://review.example/x", 1, false)]),
		error: null,
		cost_usd: 0.08,
	},
];

const sqlValue = (value: unknown) =>
	value === null
		? "NULL"
		: typeof value === "number" || typeof value === "boolean"
			? String(value)
			: `'${String(value).replaceAll("'", "''")}'`;

const checksTable = () => {
	const columns = Object.keys(CHECKS[0] ?? {});
	const rows = CHECKS.map(
		(row) => `(${columns.map((c) => sqlValue((row as Record<string, unknown>)[c])).join(", ")})`,
	);
	return `(SELECT * REPLACE (CAST(own_best_position AS BIGINT) AS own_best_position, CAST(error AS VARCHAR) AS error) FROM (VALUES ${rows.join(", ")}) AS t(${columns.join(", ")}))`;
};

/** DuckDB over the checks' table; the sessions assistants sent, by page, as the events would say. */
function engine(): QueryEngine {
	return {
		run: async (plan: QueryPlan) => {
			if (plan.sql.includes("entry_path"))
				return {
					rows: [{ entry_host: "www.example.com", entry_path: "/pricing", sessions: 3, views: 5 }],
				};
			return {
				rows: duckRows(
					plan.sql.replaceAll(`warehouse.${aiChecksTableName("test")}`, checksTable()),
				),
			};
		},
	};
}

async function setup() {
	const box = await secretBox(randomBytes(32).toString("base64"));
	const started: AiVisibilityReadParams[] = [];
	const ai = new AiVisibility(
		nodeSql(),
		"test",
		{ start: async (params) => void started.push(params as AiVisibilityReadParams) },
		() => Date.parse(NOW),
	);
	const p = libraryProject(nodeSql(), {
		at: NOW,
		engine: engine(),
		aiVisibility: { store: storeOf(ai), box, namespace: "warehouse" },
	});
	const settings = async (change: Json, token?: string) =>
		p.call("PATCH", "/v0/project/settings", change, ...(token ? [token] : []));
	return { ...p, ai, box, started, settings };
}

describe("an answer engine's key", () => {
	it("is sealed to the project and the provider, never said back, and turns its engines on", async () => {
		const t = await setup();
		const given = await t.call("POST", "/v0/ai_visibility/engines/anthropic", {
			credentials: { api_key: KEY },
		});
		expect(given.status, JSON.stringify(given.body)).toBe(200);
		expect(given.body.provider).toMatchObject({
			provider: "anthropic",
			label: "Anthropic",
			engines: ["claude-web-search"],
			credential: { kind: "api_key", hint: `…${KEY.slice(-4)}` },
			status: "active",
		});
		const sealed = t.ai.state.sealed("anthropic") as string;
		expect(await t.box.open<AiCredential>(sealed, aiSealedFor("test", "anthropic"))).toEqual({
			api_key: KEY,
		});
		const status = await t.call("GET", "/v0/ai_visibility");
		expect(JSON.stringify([given.body, status.body])).not.toContain(KEY);
		expect(status.body).toMatchObject({
			status: "no_prompts",
			settings: { prompts: 25, daily_usd: 1, brand: null, country: "US", language: "en" },
			today: { spent_usd: 0, calls: 0 },
		});
		expect(String(status.body.notice)).toContain("billed to that provider account");
		const engines = status.body.engines as Json[];
		expect(engines.filter((one) => one.on).map((one) => one.engine)).toEqual(["claude-web-search"]);
	});

	it("is a person's to give: refused the agent template and a reader", async () => {
		const t = await setup();
		const agent = await t.issue(["agent", "project:write"]);
		const body = { credentials: { api_key: KEY } };
		expect(await t.call("POST", "/v0/ai_visibility/engines/openai", body, agent)).toMatchObject({
			status: 403,
			body: { code: "agent_ai_visibility" },
		});
		const reader = await t.issue(["project:read"]);
		expect((await t.call("POST", "/v0/ai_visibility/engines/openai", body, reader)).status).toBe(
			403,
		);
	});

	it("asks only its provider's engines, takes the provider's kind of key, and a model only where one is taken", async () => {
		const t = await setup();
		const refused = async (provider: string, body: Json) =>
			(await t.call("POST", `/v0/ai_visibility/engines/${provider}`, body)).body;
		expect(
			await refused("openai", { credentials: { api_key: KEY }, engines: ["chatgpt-app"] }),
		).toMatchObject({ code: "invalid_value", attr: "engines" });
		expect(await refused("dataforseo", { credentials: { api_key: KEY } })).toMatchObject({
			attr: "credentials",
		});
		expect(
			await refused("perplexity", { credentials: { api_key: KEY }, model: "sonar-pro" }),
		).toMatchObject({ attr: "model" });
		expect((await t.call("POST", "/v0/ai_visibility/engines/nope", {})).status).toBe(404);
		const dfs = await t.call("POST", "/v0/ai_visibility/engines/dataforseo", {
			credentials: { login: "owner@example.com", password: "secret-password" },
			engines: ["google-ai-overview", "chatgpt-app"],
		});
		expect(dfs.body.provider).toMatchObject({
			engines: ["chatgpt-app", "google-ai-overview"],
			credential: { kind: "login", hint: "owner@example.com" },
		});
		expect(JSON.stringify(dfs.body)).not.toContain("secret-password");
	});

	it("paused or removed, asks its engines no more", async () => {
		const t = await setup();
		await t.call("POST", "/v0/ai_visibility/engines/perplexity", { credentials: { api_key: KEY } });
		await t.call("PATCH", "/v0/ai_visibility/engines/perplexity", { paused: true });
		expect(t.ai.enginesOn()).toEqual([]);
		await t.call("PATCH", "/v0/ai_visibility/engines/perplexity", { paused: false });
		expect(t.ai.enginesOn()).toEqual(["perplexity-api"]);
		expect((await t.call("DELETE", "/v0/ai_visibility/engines/perplexity")).status).toBe(200);
		expect(t.ai.enginesOn()).toEqual([]);
		expect((await t.call("DELETE", "/v0/ai_visibility/engines/perplexity")).status).toBe(404);
	});
});

describe("the prompts", () => {
	it("are kept within `ai_visibility_prompts`, an agent's marked so, archived and brought back within it", async () => {
		const t = await setup();
		expect((await t.settings({ ai_visibility_prompts: 2 })).status).toBe(200);
		const agent = await t.issue(["project:write"]);
		const one = await t.call("POST", "/v0/ai_visibility/prompts", { text: "best analytics tool" });
		expect(one.status).toBe(201);
		const two = await t.call(
			"POST",
			"/v0/ai_visibility/prompts",
			{ text: "cookieless analytics" },
			agent,
		);
		expect(two.body.prompt).toMatchObject({ agent_made: true, archived: false });
		const three = await t.call("POST", "/v0/ai_visibility/prompts", { text: "third" });
		expect(three).toMatchObject({ status: 409, body: { code: "too_many_prompts" } });
		const id = (one.body.prompt as Json).id as string;
		await t.call("PATCH", `/v0/ai_visibility/prompts/${id}`, { archived: true }, agent);
		const listed = await t.call("GET", "/v0/ai_visibility/prompts");
		expect(listed.body).toMatchObject({ active: 1, cap: 2 });
		expect(
			(await t.call("GET", "/v0/ai_visibility/prompts?archived=true")).body.results,
		).toHaveLength(2);
		expect(
			(await t.call("POST", "/v0/ai_visibility/prompts", { text: "  BEST  cookieless Analytics " }))
				.status,
		).toBe(201);
		expect(
			await t.call("PATCH", `/v0/ai_visibility/prompts/${id}`, { archived: false }),
		).toMatchObject({ status: 409, body: { code: "too_many_prompts" } });
		expect((await t.call("POST", "/v0/ai_visibility/prompts", { text: "x" })).status).toBe(400);
	});
});

describe("the settings", () => {
	it("let full access alone set the day's cap, within 0 to 1,000", async () => {
		const t = await setup();
		const limited = await t.issue(["project:write"]);
		expect(await t.settings({ ai_visibility_daily_usd: 5 }, limited)).toMatchObject({
			status: 403,
			body: { code: "agent_no_limits", attr: "ai_visibility_daily_usd" },
		});
		expect((await t.settings({ ai_visibility_daily_usd: 1001 })).status).toBe(400);
		expect((await t.settings({ ai_visibility_country: "gb" })).status).toBe(400);
		const set = await t.settings({
			ai_visibility_daily_usd: 2.5,
			ai_visibility_brand: "Examplely",
			ai_visibility_country: "GB",
			ai_visibility_language: "de",
		});
		expect(set.body).toMatchObject({
			ai_visibility_daily_usd: 2.5,
			ai_visibility_brand: "Examplely",
			ai_visibility_country: "GB",
			ai_visibility_language: "de",
		});
		// A brand name, the market and the prompts' cap are a limited credential's to set.
		expect((await t.settings({ ai_visibility_brand: null }, limited)).status).toBe(200);
	});
});

describe("a run now", () => {
	it("needs a prompt and a key, then starts the Workflow with the project's own hosts, brand and market", async () => {
		const t = await setup();
		expect(await t.call("POST", "/v0/ai_visibility/run")).toMatchObject({
			status: 409,
			body: { code: "run_no_prompts" },
		});
		await t.call("POST", "/v0/ai_visibility/prompts", { text: "best analytics tool" });
		expect((await t.call("POST", "/v0/ai_visibility/run")).body.code).toBe("run_no_engines");
		await t.call("POST", "/v0/ai_visibility/engines/openai", { credentials: { api_key: KEY } });
		await t.settings({ site_hosts: ["www.example.com"], ai_visibility_brand: "Examplely" });
		const run = await t.call("POST", "/v0/ai_visibility/run");
		expect(run.status, JSON.stringify(run.body)).toBe(202);
		expect(t.started[0]).toMatchObject({ source: "ai_visibility", account: "ai_visibility" });
		expect(t.ai.state.config()).toMatchObject({
			prompts: [{ text: "best analytics tool" }],
			hosts: ["www.example.com"],
			brand: "Examplely",
			market: { country: "US", language: "en" },
			daily_usd: 1,
		});
		expect((await t.call("POST", "/v0/ai_visibility/run")).body.code).toBe("run_running");
	});
});

describe.skipIf(!hasDuckDb())("ai_visibility, asked of the checks' table", () => {
	it("says when no check is written yet", async () => {
		const t = await setup();
		const answer = await t.call("POST", "/v0/query", { kind: "ai_visibility" });
		expect(answer.body.results).toMatchObject({ status: "no_checks", engines: [] });
		expect(String((answer.body.results as Json).detail)).toContain("No answer engine's key");
	});

	it("answers each engine's rate, the domains cited and the site's pages beside the sessions assistants sent", async () => {
		const t = await setup();
		t.ai.written("none", []);
		const answer = await t.call("POST", "/v0/query", {
			kind: "ai_visibility",
			window: { from: "-7d" },
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const results = answer.body.results as Json;
		expect(results).toMatchObject({
			status: "ok",
			table: "ai_visibility_checks",
			totals: { checks: 2, answered: 2, cited: 1, citation_rate: 0.5 },
			engines: [{ engine: "claude-web-search", label: "Claude with web search", mean_position: 2 }],
			domains: [{ host: "review.example", answers: 2 }],
			pages: [
				{
					url: "https://example.com/pricing",
					path: "/pricing",
					answers: 1,
					ai_sessions: 3,
				},
			],
		});
		expect(
			(await t.call("POST", "/v0/query", { kind: "ai_visibility", engine: "gemini-app" })).body
				.results,
		).toMatchObject({ status: "no_checks", totals: { checks: 0 } });
	});
});
