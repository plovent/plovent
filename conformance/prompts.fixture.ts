/**
 * The deployment PostHog's SDKs fetch prompts from (API.md §5.42), for their
 * recording (`record-prompts.ts`) and its replay (`prompts.test.ts`):
 * Plovent's API over a project's real `LibraryDO` on `node:sqlite`, a
 * location's cache, and the prompts the SDKs' steps read, written through
 * the API on a clock of its own. A replay builds the same project, version
 * for version, that the SDKs were recorded against.
 */

import {
	type ApiEnv,
	type ApiOptions,
	handleApi,
	memoryEndpointCache,
	MemoryTokenStore,
} from "../packages/api/src/index.ts";
import { hashOf } from "../packages/api/src/tokens.ts";
import { nodeSql } from "../packages/destinations/src/sql.fixture.ts";
import { LibraryDO, objectLibrary, savepoints } from "../packages/library/src/index.ts";

/** The project's token, which the SDKs send as `?token=`. */
export const PROMPTS_PROJECT_TOKEN = "phc_conformance_prompts";

/** The tokens the SDKs hold in their personal-key slot: one that reads prompts, and one that may not. */
export const PROMPTS_KEYS = {
	reader: "prc_conformance_prompts_reader",
	noscope: "prc_conformance_prompts_noscope",
} as const;

const ADMIN = "admin-conformance-prompts";

/** What the steps read: a versioned, labeled, configured prompt; JSON; a reference; and enough to page. */
export const SUPPORT_V1 = "You are a helpful assistant for {{company}}.";
export const SUPPORT_V2 =
	"You are a helpful support assistant for {{company}}, on the {{tier}} plan.";
export const SUPPORT_CONFIG = { model: "gpt-4o-mini", temperature: 0.2 };
export const CHAT_MESSAGES = [
	{ role: "system", content: "Answer in one sentence." },
	{ role: "user", content: "{{question}}" },
];
export const GUARDRAILS = "Never share a customer's data.";
export const AGENT = "You are the support agent.\n@@@prompt:name=guardrails|label=production@@@";
export const BULK = 101;

/** A deployment with the scenario's prompts written: its requests answered as the Worker answers them. */
export async function promptsDeployment(): Promise<(request: Request) => Promise<Response>> {
	const sql = nodeSql();
	let now = Date.parse("2026-10-07T12:00:00Z");
	const env: ApiEnv = {
		ADMIN_TOKEN: ADMIN,
		PROJECT_ID: "conformance",
		PROJECT_TOKEN: PROMPTS_PROJECT_TOKEN,
	};
	const tokens = new MemoryTokenStore();
	for (const [role, scopes] of [
		["reader", ["llm_prompt:read"]],
		["noscope", ["query:read"]],
	] as const)
		await tokens.issue(
			{
				id: `tok_conformance_${role}`,
				hash: await hashOf(PROMPTS_KEYS[role]),
				label: role,
				scopes: [...scopes],
				mask: `prc_…${PROMPTS_KEYS[role].slice(-4)}`,
				created_by: "admin",
				expires_at: null,
				projects: ["*"],
				// Readers: the template's limits touch none of what they ask (API.md §3.2).
				template: "custom",
				limited: true,
			},
			now,
		);
	const object = new LibraryDO(
		{ storage: { sql, transactionSync: savepoints(sql) } } as never,
		{} as never,
	);
	const options: ApiOptions = {
		tokens,
		now: () => now,
		library: objectLibrary({ getByName: () => object } as never, "conformance"),
		promptCache: memoryEndpointCache(() => now),
	};
	const answer = async (request: Request): Promise<Response> =>
		(await handleApi(request, env, options)) ?? new Response(null, { status: 404 });
	const write = async (method: string, path: string, body: unknown) => {
		now += 1000;
		const response = await answer(
			new Request(`https://plovent.example${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
		if (response.status >= 300) throw new Error(`${method} ${path}: ${await response.text()}`);
	};
	await write("POST", "/v0/prompts", { name: "support-system-prompt", prompt: SUPPORT_V1 });
	await write("PATCH", "/v0/prompts/support-system-prompt", {
		prompt: SUPPORT_V2,
		config: SUPPORT_CONFIG,
		base_version: 1,
	});
	await write("PUT", "/v0/prompts/support-system-prompt/labels/production", { version: 1 });
	await write("PUT", "/v0/prompts/support-system-prompt/labels/staging", { version: 2 });
	await write("POST", "/v0/prompts", { name: "chat-messages", prompt: CHAT_MESSAGES });
	await write("POST", "/v0/prompts", { name: "guardrails", prompt: GUARDRAILS });
	await write("PUT", "/v0/prompts/guardrails/labels/production", { version: 1 });
	await write("POST", "/v0/prompts", { name: "agent", prompt: AGENT });
	await write("PUT", "/v0/prompts/agent/labels/production", { version: 1 });
	for (let i = 0; i < BULK; i++)
		await write("POST", "/v0/prompts", {
			name: `bulk-${String(i).padStart(3, "0")}`,
			prompt: `Bulk prompt ${i}.`,
		});
	return answer;
}
