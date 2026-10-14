/**
 * Writes the D1 schema Better Auth needs, from the options the Worker runs
 * with, so the two cannot differ: the next of `migrations/`, applied with
 * `wrangler d1 migrations apply`. Planned against a SQLite database that has
 * every migration before it, so it holds only what they lack, and a
 * deployment that applied them gets the rest; nothing is written when they
 * lack nothing.
 *
 *   node --experimental-strip-types scripts/migrations.ts
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { getMigrations } from "better-auth/db/migration";
import { authOptions } from "../src/auth.ts";
import type { Env } from "../src/env.ts";

const dir = new URL("../migrations/", import.meta.url);
const applied = readdirSync(dir)
	.filter((file) => /^\d{4}_\w+\.sql$/.test(file))
	.sort();
const db = new DatabaseSync(":memory:");
for (const file of applied) db.exec(readFileSync(new URL(file, dir), "utf8"));

const env = {
	AUTH_DB: db,
	AUTH_URL: "https://auth.example.com",
	MCP_RESOURCE: "https://example.com/mcp",
	BETTER_AUTH_SECRET: "x".repeat(32),
	API: { fetch: async () => new Response(null, { status: 401 }) },
	// Every plugin in, so that its tables are too.
	ACCESS_DISCOVERY_URL:
		"https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/x/.well-known/openid-configuration",
	ACCESS_CLIENT_ID: "x",
	ACCESS_CLIENT_SECRET: "x",
	ALLOW_DYNAMIC_REGISTRATION: "true",
} as unknown as Env;

const { compileMigrations } = await getMigrations(authOptions(env) as never);
const sql = (await compileMigrations()).trim();
if (sql === "") {
	console.log(`the schema is current: ${applied.join(", ")}`);
} else {
	const next = `${String(applied.length + 1).padStart(4, "0")}_better_auth.sql`;
	writeFileSync(
		new URL(next, dir),
		`-- Better Auth's schema for the auth Worker, written by scripts/migrations.ts.\n${sql}\n`,
	);
	console.log(`${next}: ${sql.split(";").filter((s) => s.trim()).length} statements`);
}
