/**
 * The prompts' read tool (API.md §5.42, §9): `prompts`, and one by `name`
 * (the tool `prompt` was, which still answers by its name), built
 * from the API's contract and answered by the API with the caller's token.
 * Offered only to a token holding `llm_prompt:read`, and only where the
 * deployment keeps prompts; neither writes. Each answer is checked by the
 * official client against its tool's output schema.
 */

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type ApiEnv, type ApiOptions, handleApi, MemoryTokenStore } from "@plovent/api";
import { describe, expect, it } from "vitest";
import { libraryProject } from "../../api/src/library.fixture.ts";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { handleMcp, MODERN, tools } from "./index.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const URL_ = "https://example.com/v0/mcp";

function deployment(withLibrary = true) {
	const options: ApiOptions = {
		tokens: new MemoryTokenStore(),
		now: () => Date.parse("2026-10-07T12:00:00Z"),
		...(withLibrary ? { library: libraryProject(nodeSql()).library } : {}),
	};
	const api = async (request: Request) =>
		(await handleApi(request, ENV, options)) ?? new Response(null, { status: 404 });
	const write = async (method: string, path: string, body: unknown) => {
		const response = await api(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};
	const connect = async (scopes: string[]) => {
		const { body } = await write("POST", "/v0/tokens", { label: "mcp", scopes });
		const transport = new StreamableHTTPClientTransport(new URL(URL_), {
			fetch: (url, init) => handleMcp(new Request(url, init), { api }),
			requestInit: { headers: { authorization: `Bearer ${body.token as string}` } },
		});
		const client = new Client(
			{ name: "plovent-tests", version: "1.0.0" },
			{ versionNegotiation: { mode: { pin: MODERN } } },
		);
		await client.connect(transport);
		return client;
	};
	return { write, connect };
}

describe("the prompts' tools", () => {
	it("list and read the project's prompts, by label, with their references spliced in", async () => {
		const { write, connect } = deployment();
		expect(
			(await write("POST", "/v0/prompts", { name: "guardrails", prompt: "Never lie." })).status,
		).toBe(201);
		expect(
			(
				await write("POST", "/v0/prompts", {
					name: "agent",
					prompt: "# Role\nHelp.\n@@@prompt:name=guardrails|version=1@@@",
					config: { model: "gpt-4o-mini" },
				})
			).status,
		).toBe(201);
		expect((await write("PUT", "/v0/prompts/agent/labels/production", { version: 1 })).status).toBe(
			201,
		);
		const client = await connect(["llm_prompt:read"]);
		expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["prompts"]),
		);
		const listed = await client.callTool({ name: "prompts", arguments: { content: "none" } });
		expect(listed.isError).toBe(false);
		expect(listed.structuredContent).toMatchObject({
			prompts: [
				{
					name: "agent",
					outline: [{ level: 1, text: "Role" }],
					all_labels: [{ name: "production", version: 1 }],
				},
				{ name: "guardrails" },
			],
			count: 2,
			has_more: false,
		});
		const one = await client.callTool({
			name: "prompts",
			arguments: { name: "agent", label: "production" },
		});
		expect(one.isError).toBe(false);
		expect(one.structuredContent).toMatchObject({
			name: "agent",
			label: "production",
			prompt: "# Role\nHelp.\nNever lie.",
			config: { model: "gpt-4o-mini" },
			resolved_references: [{ name: "guardrails", version: 1, label: null }],
		});
		const raw = await client.callTool({
			name: "prompt",
			arguments: { name: "agent", resolve: false },
		});
		expect((raw.structuredContent as { prompt: string }).prompt).toContain("@@@prompt:");
		// `prompt`, the tool one prompt was, still answers by its name.
		const old = await client.callTool({
			name: "prompt",
			arguments: { name: "agent", label: "production" },
		});
		expect(old.structuredContent).toEqual(one.structuredContent);
		const missing = await client.callTool({ name: "prompt", arguments: { name: "nope" } });
		expect(missing.isError).toBe(true);
		await client.close();
	});

	it("are offered only to a token holding `llm_prompt:read`, where the deployment keeps prompts, and never write", async () => {
		const reading = await deployment().connect(["query:read"]);
		expect((await reading.listTools()).tools.map((tool) => tool.name)).not.toContain("prompts");
		await reading.close();
		const unkept = await deployment(false).connect(["llm_prompt:read"]);
		expect((await unkept.listTools()).tools.map((tool) => tool.name)).not.toContain("prompts");
		await unkept.close();
		const prompts = tools().find((one) => one.name === "prompts");
		expect(prompts?.scopes).toEqual(["llm_prompt:read"]);
		expect(prompts?.writes).toBeUndefined();
		expect(prompts?.request({ name: "support prompt", version: 2 })).toEqual({
			method: "GET",
			path: "/v0/prompts/support%20prompt",
			query: [["version", "2"]],
		});
		// Without a name, the list: its `label` picks the version each is shown at.
		expect(prompts?.request({ label: "production" })).toEqual({
			method: "GET",
			path: "/v0/prompts",
			query: [["label", "production"]],
		});
		expect(prompts?.request({ name: "" })).toEqual({ refused: "name the prompt: `name`" });
	});
});
