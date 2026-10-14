import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { hashOf, maskOf, newSecret, newTokenId, objectTokenStore, type TokenDO } from "./tokens.ts";

const NOW = Date.parse("2026-09-24T12:00:00Z");
const HOUR = 3_600_000;

async function fresh(label = "t", expires_at: number | null = null) {
	const secret = newSecret();
	const hash = await hashOf(secret);
	const token = {
		id: newTokenId(),
		hash,
		label,
		scopes: ["query:read" as const],
		mask: maskOf(secret),
		created_by: "admin",
		expires_at,
		projects: ["site", "docs"],
		template: "agent",
		limited: true,
	};
	return { secret, hash, token };
}

describe("the token object", () => {
	it("keeps a hash, never the token, and finds it by that hash", async () => {
		const store = objectTokenStore(env.TOKENS);
		const { secret, hash, token } = await fresh();
		const issued = await store.issue(token, NOW);
		expect(JSON.stringify(issued)).not.toContain(secret);
		expect(await store.verify(hash, NOW)).toMatchObject({
			id: token.id,
			scopes: ["query:read"],
			projects: ["site", "docs"],
			template: "agent",
			limited: true,
		});
		expect(await store.verify(await hashOf(`${secret}x`), NOW)).toBeNull();
	});

	it("writes when a token was last used at most once an hour", async () => {
		const store = objectTokenStore(env.TOKENS);
		const { hash, token } = await fresh();
		await store.issue(token, NOW);
		expect((await store.verify(hash, NOW + 1_000))?.last_used_at).toBe(NOW + 1_000);
		expect((await store.verify(hash, NOW + 2_000))?.last_used_at).toBe(NOW + 1_000);
		expect((await store.verify(hash, NOW + 1_000 + HOUR))?.last_used_at).toBe(NOW + 1_000 + HOUR);
	});

	it("forgets a revoked token, and an expired one stops verifying", async () => {
		const store = objectTokenStore(env.TOKENS);
		const kept = await fresh("kept", NOW + HOUR);
		const gone = await fresh("gone");
		await store.issue(kept.token, NOW);
		await store.issue(gone.token, NOW);
		expect(await store.revoke(gone.token.id)).toEqual({ hash: gone.hash });
		expect(await store.revoke(gone.token.id)).toBeNull();
		expect(await store.verify(gone.hash, NOW)).toBeNull();
		expect(await store.verify(kept.hash, NOW + HOUR - 1)).not.toBeNull();
		expect(await store.verify(kept.hash, NOW + HOUR)).toBeNull();
		expect((await store.list()).map((t) => t.label)).toContain("kept");
		expect((await store.list()).map((t) => t.label)).not.toContain("gone");
	});

	it("gives an object made before tokens had projects the column, its tokens none", async () => {
		const stub = env.TOKENS.getByName("before-projects");
		const { hash, token } = await fresh("old");
		await runInDurableObject(stub, (_instance: TokenDO, state) => {
			state.storage.sql.exec(`CREATE TABLE tokens (
				id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL, scopes TEXT NOT NULL,
				mask TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL,
				last_used_at INTEGER, expires_at INTEGER)`);
			state.storage.sql.exec(
				"INSERT INTO tokens VALUES (?, ?, 'old', '[\"query:read\"]', 'prc_…x', ?, 'admin', NULL, NULL)",
				token.id,
				hash,
				NOW,
			);
		});
		const verified = await stub.verify(hash, NOW);
		expect(verified?.label).toBe("old");
		expect(verified && "projects" in verified).toBe(false);
		// Made before templates too: limited, the safe reading of a choice never made.
		expect(verified).toMatchObject({ template: "custom", limited: true });
		const next = await fresh("new");
		expect((await stub.issue(next.token, NOW)).projects).toEqual(["site", "docs"]);
		const projects = new Map((await stub.list()).map((t) => [t.label, t.projects ?? null]));
		expect(projects).toEqual(
			new Map([
				["new", ["site", "docs"]],
				["old", null],
			]),
		);
	});

	it("keeps each token's template and limits; one kept before them reads as its scopes say", async () => {
		const store = objectTokenStore(env.TOKENS);
		const full = await fresh("full");
		await store.issue({ ...full.token, template: "editor", limited: false }, NOW);
		expect(await store.verify(full.hash, NOW)).toMatchObject({
			template: "editor",
			limited: false,
		});

		const stub = env.TOKENS.getByName("before-templates");
		const admin = await fresh("admin's");
		const other = await fresh("other");
		await runInDurableObject(stub, (_instance: TokenDO, state) => {
			state.storage.sql.exec(`CREATE TABLE tokens (
				id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL, scopes TEXT NOT NULL,
				mask TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL,
				last_used_at INTEGER, expires_at INTEGER, projects TEXT)`);
			for (const [made, scopes] of [
				[admin, '["*"]'],
				[other, '["feature_flag:write"]'],
			] as const) {
				state.storage.sql.exec(
					"INSERT INTO tokens VALUES (?, ?, ?, ?, 'prc_…x', ?, 'admin', NULL, NULL, NULL)",
					made.token.id,
					made.hash,
					made.token.label,
					scopes,
					NOW,
				);
			}
		});
		expect(await stub.verify(admin.hash, NOW)).toMatchObject({ template: "admin", limited: false });
		expect(await stub.verify(other.hash, NOW)).toMatchObject({ template: "custom", limited: true });
	});

	it("adds up what a token read, hour by hour, and forgets hours two days gone", async () => {
		const store = objectTokenStore(env.TOKENS);
		const id = newTokenId();
		const hour = Math.floor(NOW / HOUR) * HOUR;
		await store.charge(id, hour, 1000);
		await store.charge(id, hour, 234.4);
		await store.charge(id, hour + HOUR, 5);
		expect(await store.used(id, hour)).toBe(1234);
		expect(await store.used(id, hour + HOUR)).toBe(5);
		expect(await store.used(newTokenId(), hour)).toBe(0);
		await store.charge(id, hour + 49 * HOUR, 1);
		expect(await store.used(id, hour)).toBe(0);
	});
});
