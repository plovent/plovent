/**
 * A recording's timeline over MCP (API.md §5.8, §9): `recording` with
 * `view: "timeline"`, which was `recording_timeline` and still answers by
 * that name, built from the API's contract and answered by the API with the caller's
 * token. Offered to a token that may watch recordings, the `agent`
 * template's among them, and only where the deployment records; it only
 * reads. Its answer is checked by the official client against its output
 * schema, and its refusals are tool errors a model can act on.
 */

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
	type ApiEnv,
	type ApiOptions,
	handleApi,
	MemoryTokenStore,
	type Recordings,
} from "@plovent/api";
import { describe, expect, it } from "vitest";
import { compressBlock, type RecordingStore } from "../../replay/src/index.ts";
import { recordingBlockKey } from "../../schema/src/index.ts";
import { handleMcp, MODERN, tools } from "./index.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const URL_ = "https://example.com/v0/mcp";
const NOW = Date.parse("2026-10-01T12:00:00Z");
const T0 = NOW - 3_600_000;
const SESSION = "0199a1b2-0000-7000-8000-0000000000b1";
const iso = (at: number) => new Date(at).toISOString();

type Json = Record<string, unknown>;

/** A deployment that records one session: its block in R2, and its rows as the engine would answer them. */
async function deployment(records = true) {
	const key = recordingBlockKey("30d", "test", SESSION, T0, T0 + 60_000, "b".repeat(32));
	const lines = [
		{ type: 4, timestamp: T0, data: { href: "https://shop.example/" } },
		// What the recorder masked: its own classes, nothing more.
		{
			type: 5,
			timestamp: T0,
			data: {
				tag: "$session_options",
				payload: {
					sessionRecordingOptions: { maskTextClass: "ph-mask", blockClass: "ph-no-capture" },
				},
			},
		},
		{
			type: 6,
			timestamp: T0 + 10_000,
			data: {
				plugin: "rrweb/network@1",
				payload: {
					requests: [
						{
							name: "https://shop.example/api/cart",
							method: "POST",
							initiatorType: "fetch",
							responseStatus: 503,
							responseHeaders: { "cf-ray": "8f2a3b4c5d6e7f80-AMS" },
							timestamp: T0 + 10_000,
						},
					],
				},
			},
		},
	]
		.map((event) => `${JSON.stringify(["w1", event])}\n`)
		.join("");
	const bytes = await compressBlock(lines);
	const store: RecordingStore = {
		put: async () => {},
		get: async (asked) => (asked === key ? bytes : null),
		list: async (prefix) => (key.startsWith(prefix) ? [{ key, uploaded: T0 + 65_000 }] : []),
		delete: async () => {},
	};
	const recordings: Recordings = { store, rows: { emit: async () => {} }, hide: async () => ({}) };
	const options: ApiOptions = {
		tokens: new MemoryTokenStore(),
		now: () => NOW,
		// What R2 SQL answers the two reads: the session's events, and its console lines.
		engine: {
			run: async (plan) => ({
				rows: plan.sql.includes("console_logs")
					? [{ timestamp: iso(T0 + 9_000), level: "error", message: '"cart failed"' }]
					: [
							{
								event_id: "e1",
								event: "$pageview",
								timestamp: iso(T0),
								url: "https://shop.example/",
								elements_chain: null,
								properties: JSON.stringify({ title: "Shop" }),
							},
						],
			}),
		},
		...(records ? { recordings } : {}),
	};
	const api = async (request: Request) =>
		(await handleApi(request, ENV, options)) ?? new Response(null, { status: 404 });
	const connect = async (scopes: string[]) => {
		const issued = await api(
			new Request("https://example.com/v0/tokens", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify({ label: "mcp", scopes }),
			}),
		);
		const { token } = (await issued.json()) as { token: string };
		const transport = new StreamableHTTPClientTransport(new URL(URL_), {
			fetch: (url, init) => handleMcp(new Request(url, init), { api }),
			requestInit: { headers: { authorization: `Bearer ${token}` } },
		});
		const client = new Client(
			{ name: "plovent-tests", version: "1.0.0" },
			{ versionNegotiation: { mode: { pin: MODERN } } },
		);
		await client.connect(transport);
		return client;
	};
	return { connect };
}

const textOf = (result: Json) =>
	((result.content as Array<{ text?: string }> | undefined) ?? []).map((one) => one.text).join("");

describe("a recording's timeline", () => {
	const tool = tools().find((one) => one.name === "recording");

	it("takes a recording by its session id, and how many entries, nothing else", () => {
		expect(tool?.scopes).toEqual(["session_recording:read"]);
		expect(tool?.retired).toMatchObject({ recording_timeline: { view: "timeline" } });
		expect(tool?.inputSchema).toMatchObject({
			type: "object",
			required: ["id"],
			additionalProperties: false,
			properties: {
				view: { enum: ["summary", "timeline", "cloudflare"] },
				id: { type: "string" },
				limit: { type: "integer", minimum: 1, maximum: 1000 },
			},
		});
		expect(Object.keys(tool?.inputSchema.properties as Json).sort()).toEqual([
			"id",
			"limit",
			"view",
		]);
		expect(tool?.request({ id: SESSION, view: "timeline", limit: 50 })).toEqual({
			method: "GET",
			path: `/v0/recordings/${SESSION}/timeline`,
			query: [["limit", "50"]],
		});
		expect(tool?.request({ id: SESSION })).toEqual({
			method: "GET",
			path: `/v0/recordings/${SESSION}`,
			query: [],
		});
		// The summary takes no `limit`: each view only its own arguments.
		expect(tool?.request({ id: SESSION, limit: 5 })).toEqual({
			refused: '`view: "summary"` takes no `limit`: it takes `id`',
		});
		expect(tool?.request({ view: "timeline" })).toEqual({
			refused: '`view: "timeline"` needs `id`',
		});
		// Its answer's schema: the entries, and where a person watches it.
		const answer = ((tool?.outputSchema.anyOf ?? []) as Json[]).find(
			(one) => (one.properties as Json | undefined)?.entries,
		) as { properties: Json };
		expect(Object.keys(answer.properties)).toEqual(
			expect.arrayContaining(["entries", "player_url", "truncated", "omitted", "partial"]),
		);
	});

	it("answers on the agent template, what happened in order, as its schema says", async () => {
		const client = await (await deployment()).connect(["agent"]);
		const { tools } = await client.listTools();
		const listed = tools.find((one) => one.name === "recording");
		expect(listed?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
		expect(tools.map((one) => one.name)).not.toContain("recording_timeline");
		const result = (await client.callTool({
			name: "recording",
			arguments: { id: SESSION, view: "timeline" },
		})) as Json;
		expect(result.isError).toBe(false);
		const answer = result.structuredContent as { entries: Json[] };
		expect(answer.entries).toEqual([
			{ offset: "0:00", time: iso(T0), kind: "page", url: "https://shop.example/", title: "Shop" },
			{
				offset: "0:09",
				time: iso(T0 + 9_000),
				kind: "console",
				level: "error",
				message: '"cart failed"',
			},
			{
				offset: "0:10",
				time: iso(T0 + 10_000),
				kind: "network",
				status: 503,
				method: "POST",
				url: "https://shop.example/api/cart",
				ray_id: "8f2a3b4c5d6e7f80-AMS",
			},
			{ offset: "1:00", time: iso(T0 + 60_000), kind: "left", url: "https://shop.example/" },
		]);
		expect(textOf(result)).toBe(JSON.stringify(answer));
		// Its old name, as a skill or a client's cached list may still call it: the same answer.
		const old = (await client.callTool({
			name: "recording_timeline",
			arguments: { id: SESSION },
		})) as Json;
		expect(old.structuredContent).toEqual(answer);
	});

	it("says what the API refused, and what it was not asked", async () => {
		const client = await (await deployment()).connect(["session_recording:read"]);
		const unnamed = (await client.callTool({ name: "recording_timeline", arguments: {} })) as Json;
		expect([unnamed.isError, textOf(unnamed)]).toEqual([true, '`view: "timeline"` needs `id`']);
		const over = (await client.callTool({
			name: "recording_timeline",
			arguments: { id: SESSION, limit: 5000 },
		})) as Json;
		expect(over.isError).toBe(true);
		expect(JSON.parse(textOf(over))).toMatchObject({ code: "invalid_value", attr: "limit" });
		const missing = (await client.callTool({
			name: "recording_timeline",
			arguments: { id: "0199a1b2-0000-7000-8000-0000000000ff" },
		})) as Json;
		expect(missing.isError).toBe(true);
		expect(textOf(missing)).toContain("Recording not found");
	});

	it("is not offered to a token that may not watch recordings, nor where nothing records", async () => {
		const counts = await (await deployment()).connect(["query:read", "event:read"]);
		expect((await counts.listTools()).tools.map((one) => one.name)).not.toContain("recording");
		await expect(
			counts.callTool({ name: "recording_timeline", arguments: { id: SESSION } }),
		).rejects.toThrow(/Unknown tool/);
		const unrecorded = await (await deployment(false)).connect(["agent"]);
		expect((await unrecorded.listTools()).tools.map((one) => one.name)).not.toContain("recording");
	});
});
