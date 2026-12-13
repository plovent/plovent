/**
 * A day of AI visibility checks end to end, as its Workflow runs it: the
 * project's state over `node:sqlite`, the engines stood in for (no
 * provider is ever called), the checks written to an in-memory Iceberg
 * catalog and read back by DuckDB. Prompts are asked least recently
 * checked first; the day's cap reached makes no more calls; an engine
 * turned off mid-run is asked no more; a provider refused for good is
 * asked no more by the run; a step tried again makes no call twice; each
 * check is written once.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RestCatalog } from "@plovent/iceberg";
import { MemoryCatalog, MemoryStore } from "../../../iceberg/src/testing.ts";
import { nodeSql } from "../../../destinations/src/sql.fixture.ts";
import { duckRows, hasIceberg, scanSql, tablesOnDisk } from "../iceberg.fixture.ts";
import type { AdSteps } from "../ads/read.ts";
import { AiVisibility } from "./object.ts";
import { type AiReadDeps, runAiVisibility } from "./read.ts";
import { aiChecksTableName } from "./tables.ts";
import type { AiVisibilityConfig, AiVisibilityReadParams } from "./types.ts";

const work = mkdtempSync(join(tmpdir(), "ai-visibility-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-14T07:00:00Z");

function steps(kept = new Map<string, unknown>()) {
	const ran: string[] = [];
	const s: AdSteps = {
		do: async <T>(name: string, run: () => Promise<T>) => {
			if (kept.has(name)) return kept.get(name) as T;
			ran.push(name);
			const value = await run();
			kept.set(name, value);
			return value;
		},
		sleep: async () => {},
	};
	return { steps: s, ran, kept };
}

const config = (prompts: string[], daily_usd = 1): AiVisibilityConfig => ({
	prompts: prompts.map((text, i) => ({ id: `p${i + 1}`, text })),
	hosts: ["example.com"],
	brand: "Examplely",
	market: { country: "US", language: "en" },
	daily_usd,
});

/** A stand-in Perplexity and OpenAI: each answer citing the site, each call costing what is set. */
function engines(cost = 0.01) {
	const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
	let hook: (n: number) => void = () => {};
	const fetch: AiReadDeps["fetch"] = async (url, init) => {
		const body = JSON.parse(init?.body as string) as Record<string, unknown>;
		sent.push({ url, body });
		hook(sent.length);
		if (url.includes("perplexity")) {
			return Response.json({
				status: "completed",
				model: "perplexity/sonar",
				output: [
					{
						type: "search_results",
						results: [
							{ id: 1, url: "https://review.example/best" },
							{ id: 2, url: "https://example.com/pricing?utm_source=perplexity" },
						],
					},
					{
						type: "message",
						content: [{ type: "output_text", text: "Examplely is good [2], others too [1]." }],
					},
				],
				usage: { cost: { total_cost: cost } },
			});
		}
		return Response.json({
			model: "gpt-6-luna",
			status: "completed",
			output: [
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "Try another tool.",
							annotations: [{ type: "url_citation", url: "https://other.example/x" }],
						},
					],
				},
			],
			usage: { input_tokens: 0, output_tokens: 0 },
		});
	};
	return { fetch, sent, onCall: (f: (n: number) => void) => (hook = f) };
}

async function setup(prompts: string[], daily_usd = 1) {
	const store = new MemoryStore();
	const memory = new MemoryCatalog({}, store);
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
	const started: AiVisibilityReadParams[] = [];
	let now = NOW;
	const ai = new AiVisibility(
		nodeSql(),
		"proj-1",
		{ start: async (params) => void started.push(params as AiVisibilityReadParams) },
		() => now,
	);
	ai.connect(
		{
			provider: "perplexity",
			credential: { kind: "api_key", hint: "…1234" },
			engines: [],
			model: null,
			by: "owner",
		},
		"sealed-perplexity",
	);
	const deps = (fetch: AiReadDeps["fetch"]): AiReadDeps => ({
		object: {
			startRun: async (run) => ai.startRun(run),
			gate: async (run, engine) => ai.gate(run, engine),
			record: async (run, check, halt) => ai.record(run, check, halt),
			pending: async (limit) => ai.pending(limit),
			written: async (run, ids) => ai.written(run, ids),
			finishRun: async (run, outcome) => ai.finishRun(run, outcome),
		},
		credential: async (provider, sealed) => {
			expect(sealed).toBe(`sealed-${provider}`);
			return { api_key: `key-${provider}` };
		},
		fetch,
		now: () => now,
		wait: async () => {},
		target: () => ({ catalog, store, namespace: "warehouse", project: "proj-1" }),
	});
	const table = (columns: string, order: string) => {
		const root = tablesOnDisk(memory, store, join(work, crypto.randomUUID())).get(
			aiChecksTableName("proj-1"),
		);
		return root ? duckRows(`SELECT ${columns} FROM ${scanSql(root)} ORDER BY ${order}`) : [];
	};
	const tick = await ai.tick(config(prompts, daily_usd));
	return { ai, started, deps, table, tick, setNow: (ms: number) => (now = ms) };
}

describe("the day's run", () => {
	it("starts once a day from 06:00 UTC, by the ad reads' Workflow told it is AI visibility's", async () => {
		const { started, tick, ai } = await setup(["best analytics"]);
		expect("started" in tick && tick.started?.trigger).toBe("daily");
		expect(started[0]).toMatchObject({ source: "ai_visibility", account: "ai_visibility" });
		expect(await ai.tick(config(["best analytics"]))).toMatchObject({ reason: "running" });
	});

	it("does not start before a key is given, nor without a prompt", async () => {
		const ai = new AiVisibility(nodeSql(), "proj-2", { start: async () => {} }, () => NOW);
		expect(await ai.tick(config(["q"]))).toMatchObject({ reason: "no_engines" });
		expect(await ai.tick(config([]))).toMatchObject({ reason: "no_prompts" });
	});
});

describe("a run", () => {
	it("sends only the prompt and the market, and judges each answer by the site's hosts and brand", async () => {
		const { deps, started, ai } = await setup(["best analytics"]);
		const net = engines(0.006);
		await runAiVisibility(steps().steps, deps(net.fetch), started[0] as AiVisibilityReadParams);
		expect(net.sent).toHaveLength(1);
		expect(JSON.stringify(net.sent[0]?.body)).not.toContain("example.com");
		expect(JSON.stringify(net.sent[0]?.body)).not.toContain("Examplely");
		expect(ai.status().today).toMatchObject({ spent_usd: 0.006, calls: 1 });
		expect(ai.state.run(started[0]?.run ?? "")).toMatchObject({
			status: "completed",
			checks: 1,
			written: 1,
		});
	});

	it("asks prompts least recently checked first, so a run stopped early is taken up where it left off", async () => {
		// Two cents a call against a cap of three: the second call is the day's last.
		const { deps, started, ai, setNow } = await setup(["one", "two", "three"], 0.03);
		const net = engines(0.02);
		await runAiVisibility(steps().steps, deps(net.fetch), started[0] as AiVisibilityReadParams);
		expect(net.sent.map((call) => call.body.input)).toEqual(["one", "two"]);
		expect(ai.state.run(started[0]?.run ?? "")).toMatchObject({
			status: "stopped",
			stopped: "budget",
		});

		setNow(NOW + 86_400_000);
		const tick = await ai.tick(config(["one", "two", "three"], 0.03));
		expect("started" in tick && tick.started).toBeTruthy();
		const next = engines(0.02);
		await runAiVisibility(steps().steps, deps(next.fetch), {
			...(started[1] as AiVisibilityReadParams),
		});
		expect(next.sent.map((call) => call.body.input)).toEqual(["three", "one"]);
	});

	it("with the day's spending at its cap, makes no call", async () => {
		const { deps, started, ai } = await setup(["one"], 0);
		const net = engines();
		await runAiVisibility(steps().steps, deps(net.fetch), started[0] as AiVisibilityReadParams);
		expect(net.sent).toHaveLength(0);
		expect(ai.state.run(started[0]?.run ?? "")).toMatchObject({ stopped: "budget", checks: 0 });
	});

	it("asks an engine turned off mid-run no more, before its next call", async () => {
		const { deps, started, ai } = await setup(["one", "two", "three"]);
		const net = engines();
		net.onCall((n) => {
			if (n === 1) ai.update("perplexity", { paused: true });
		});
		await runAiVisibility(steps().steps, deps(net.fetch), started[0] as AiVisibilityReadParams);
		expect(net.sent).toHaveLength(1);
		expect(ai.state.run(started[0]?.run ?? "")).toMatchObject({
			status: "stopped",
			stopped: "no_engines",
			checks: 1,
		});
	});

	it("asks a provider whose key is refused no more, and its connection says what to do", async () => {
		const { deps, started, ai } = await setup(["one", "two"]);
		let calls = 0;
		const refused: AiReadDeps["fetch"] = async () => {
			calls++;
			return Response.json({ error: { message: "invalid key" } }, { status: 401 });
		};
		await runAiVisibility(steps().steps, deps(refused), started[0] as AiVisibilityReadParams);
		expect(calls).toBe(1);
		expect(ai.state.provider("perplexity")?.problem?.code).toBe("key_refused");
		expect(ai.state.run(started[0]?.run ?? "")).toMatchObject({ halted: ["perplexity"] });
	});

	it("tried again after a step was kept makes no call twice, and writes each check once", async () => {
		const { deps, started, table } = await setup(["one", "two"]);
		const net = engines();
		const kept = new Map<string, unknown>();
		const first = steps(kept);
		// The run dies before its write: its calls' steps are kept.
		const failing = {
			...first.steps,
			do: async <T>(name: string, run: () => Promise<T>) => {
				if (name === "write") throw new Error("evicted");
				return first.steps.do(name, run);
			},
		};
		await expect(
			runAiVisibility(failing, deps(net.fetch), started[0] as AiVisibilityReadParams),
		).rejects.toThrow("evicted");
		await runAiVisibility(steps(kept).steps, deps(net.fetch), started[0] as AiVisibilityReadParams);
		expect(net.sent).toHaveLength(2);
		if (!hasIceberg) return;
		expect(
			table(
				"prompt, engine, cited, own_best_position, brand_named, citations, cost_source",
				"prompt",
			),
		).toEqual([
			{
				prompt: "one",
				engine: "perplexity-api",
				cited: true,
				own_best_position: 1,
				brand_named: true,
				citations: JSON.stringify([
					{ url: "https://example.com/pricing", host: "example.com", position: 1, own: true },
					{
						url: "https://review.example/best",
						host: "review.example",
						position: 2,
						own: false,
					},
				]),
				cost_source: "reported",
			},
			expect.objectContaining({ prompt: "two", cited: true }),
		]);
	});
});
