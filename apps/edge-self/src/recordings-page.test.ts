/**
 * The recordings pages' token, as the API takes it (API.md §9): only the
 * auth Worker's, made for `/v0/recordings` with `purpose: "recordings"`, and
 * then reading recordings alone, whatever else it claims; never an access
 * token or the approval page's. Checked with a real key pair, and through
 * the API itself for what the person it names may ask.
 */

import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { handleApi } from "@plovent/api";
import type { OAuthResource } from "@plovent/mcp";
import { forRecordingsPage, recordingsViewerOf } from "./recordings-page.ts";

const ISSUER = "https://auth.example.test/api/auth";
const RESOURCE = "https://plovent.example.test/v0/mcp";
const RECORDINGS = "https://plovent.example.test/v0/recordings";

const keys = await generateKeyPair("ES256", { extractable: true });
const other = await generateKeyPair("ES256", { extractable: true });
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "ES256" };

const oauth: OAuthResource = {
	resource: RESOURCE,
	issuer: ISSUER,
	keys: async () => ({ keys: [jwk] }),
	scopes: [],
};

async function token(
	claims: JWTPayload,
	{ audience = RECORDINGS, issuer = ISSUER, key = keys.privateKey, seconds = 300 } = {},
): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	return new SignJWT(claims)
		.setProtectedHeader({ alg: "ES256", kid: "k1" })
		.setSubject("u1")
		.setIssuer(issuer)
		.setAudience(audience)
		.setIssuedAt(now - 10)
		.setExpirationTime(now + seconds)
		.sign(key);
}

const asked = (bearer: string) =>
	new Request("https://plovent.example.test/v0/recordings/s1/snapshots", {
		headers: { authorization: `Bearer ${bearer}` },
	});

const PAGE = { purpose: "recordings", name: "Grace", scope: "session_recording:read" };

describe("the recordings pages' token", () => {
	it("is a person reading recordings, limited, in their projects", async () => {
		const viewer = await recordingsViewerOf(
			asked(await token({ ...PAGE, projects: ["shop", 7] })),
			oauth,
		);
		expect(viewer).toEqual({
			id: "oauth:u1",
			label: "Grace",
			scopes: ["session_recording:read"],
			template: "custom",
			limited: true,
			projects: ["shop"],
		});
	});

	it("reads recordings alone, whatever else it claims", async () => {
		const claimed = await token({
			...PAGE,
			scope: "session_recording:read query:read feature_flag:write full_access",
		});
		expect((await recordingsViewerOf(asked(claimed), oauth))?.scopes).toEqual([
			"session_recording:read",
		]);
		const none = await token({ ...PAGE, scope: "query:read" });
		expect((await recordingsViewerOf(asked(none), oauth))?.scopes).toEqual([]);
	});

	it("is no other token: an access token, the approval page's, or one not the auth Worker's", async () => {
		const refused = [
			await token({ scope: "session_recording:read" }, { audience: RESOURCE }),
			await token({ ...PAGE, purpose: "approval" }),
			await token(
				{ ...PAGE, purpose: "approval" },
				{ audience: "https://plovent.example.test/v0/approvals" },
			),
			await token({ scope: "session_recording:read" }),
			await token(PAGE, { issuer: "https://elsewhere.example.test/api/auth" }),
			await token(PAGE, { key: other.privateKey }),
			await token(PAGE, { seconds: -60 }),
			"phx_not_a_jwt",
		];
		for (const bearer of refused) expect(await recordingsViewerOf(asked(bearer), oauth)).toBeNull();
		expect(await recordingsViewerOf(new Request(RECORDINGS), oauth)).toBeNull();
	});

	it("is taken on a recording's routes and the recordings question, and nowhere else", () => {
		for (const path of [
			"/v0/recordings/s1",
			"/v0/recordings/s1/snapshots",
			"/v0/recordings/s1/timeline",
			"/v0/query",
		]) {
			expect(forRecordingsPage(path), path).toBe(true);
		}
		for (const path of [
			"/v0/recordings",
			"/v0/flags",
			"/v0/approvals/1",
			"/v0/mcp",
			"/v0/query/x",
			"/v0/sql",
		]) {
			expect(forRecordingsPage(path), path).toBe(false);
		}
	});

	it("may ask the API no question but the recordings one", async () => {
		const caller = await recordingsViewerOf(asked(await token(PAGE)), oauth);
		const ask = async (question: Record<string, unknown>) =>
			(await handleApi(
				new Request("https://plovent.example.test/v0/query", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(question),
				}),
				{ ADMIN_TOKEN: "admin-for-tests", PROJECT_ID: "p1" },
				{ caller: caller ?? undefined },
			)) as Response;
		for (const question of [
			{ kind: "events" },
			{ kind: "trend", series: [{ event: "$pageview" }] },
			{ kind: "persons" },
		]) {
			const answer = await ask(question);
			expect(answer.status, question.kind).toBe(403);
			expect(((await answer.json()) as { code: string }).code).toBe("missing_scope");
		}
		// Its own question passes the scope check: this deployment, which records nothing, says so.
		const recordings = await ask({ kind: "recordings" });
		expect(recordings.status).not.toBe(403);
	});
});
