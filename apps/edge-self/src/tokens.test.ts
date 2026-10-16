/**
 * The `Tokens` entrypoint's answer (API.md §9), over a token object held in
 * memory: a live token's grants, never its hash, and nothing for one
 * revoked, expired or asked for any other way.
 */

import { MemoryTokenStore } from "@plovent/api";
import { describe, expect, it } from "vitest";
import { tokenCheck } from "./tokens.ts";

const NOW = Date.parse("2026-10-16T12:00:00Z");

async function store() {
	const tokens = new MemoryTokenStore();
	const issue = (id: string, fields: Record<string, unknown> = {}) =>
		tokens.issue(
			{
				id,
				hash: `hash-of-${id}`,
				label: id,
				scopes: ["query:read"],
				mask: "prc_…abcd",
				created_by: "admin",
				expires_at: null,
				projects: ["shop"],
				template: "custom",
				limited: true,
				...fields,
			},
			NOW,
		);
	await issue("tok_aa01");
	await issue("tok_aa02", { expires_at: NOW + 1000 });
	await issue("tok_aa03");
	await tokens.revoke("tok_aa03");
	return tokens;
}

const ask = async (
	path: string,
	tokens: MemoryTokenStore | undefined,
	init: RequestInit = {},
	now = NOW,
) => {
	const response = await tokenCheck(
		new Request(`https://tokens.internal${path}`, init),
		tokens,
		"default",
		now,
	);
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

describe("the Tokens entrypoint", () => {
	it("answers a live token's grants by its id, never its hash", async () => {
		const tokens = await store();
		const { status, body } = await ask("/tok_aa01", tokens);
		expect(status).toBe(200);
		expect(body).toEqual({
			id: "tok_aa01",
			label: "tok_aa01",
			scopes: ["query:read"],
			projects: ["shop"],
			limited: true,
		});
		expect(JSON.stringify(body)).not.toContain("hash");
	});

	it("answers nothing for a token revoked, expired, or never issued", async () => {
		const tokens = await store();
		expect((await ask("/tok_aa03", tokens)).status).toBe(404);
		expect((await ask("/tok_aa02", tokens, {}, NOW + 1000)).status).toBe(404);
		expect((await ask("/tok_ffff", tokens)).status).toBe(404);
	});

	it("answers nothing asked any other way: another method, a name that is no token's, no object", async () => {
		const tokens = await store();
		expect((await ask("/tok_aa01", tokens, { method: "POST" })).status).toBe(404);
		expect((await ask("/admin", tokens)).status).toBe(404);
		expect((await ask("/tok_aa01/x", tokens)).status).toBe(404);
		expect((await ask("/tok_aa01", undefined)).status).toBe(404);
	});
});
