import type { MailEnv } from "./notify.ts";

/** What the auth Worker is given: `wrangler.jsonc`, and secrets. */
export interface Env extends MailEnv {
	/** Better Auth's tables: people, sessions, passkeys, OAuth clients and grants. */
	AUTH_DB: D1Database;
	/** This Worker's own origin, such as `https://auth.example.com`. */
	AUTH_URL: string;
	SLACK_CLIENT_ID?: string;
	/** The MCP endpoint every token is for, such as `https://example.com/v0/mcp`. */
	MCP_RESOURCE: string;
	/** Signs sessions and the queries handed between pages. `wrangler secret put BETTER_AUTH_SECRET`. */
	BETTER_AUTH_SECRET: string;
	/** This Worker's static files: the recordings player's, and the app's (`apps/app`). */
	ASSETS: Fetcher;
	/** The deployment's Worker, which knows its API tokens. */
	API: Fetcher;
	/** Which version this is, where bound: named on the OAuth metadata, for a deploy's checks (scripts/smoke.ts). */
	CF_VERSION_METADATA?: WorkerVersionMetadata;
	/**
	 * The deployment's Worker again, through its `Tokens` entrypoint: whether
	 * the API token a person signed in with is still live, asked by its id at
	 * consent, at each token issued and at each refresh (API.md §9). Without
	 * it no token sign-in can be rechecked, so none is let in.
	 */
	TOKENS?: Fetcher;
	/**
	 * Cloudflare Access for SaaS, as an OIDC provider: its configuration
	 * endpoint, and the client id and secret Access issued. All three, or none.
	 */
	ACCESS_DISCOVERY_URL?: string;
	ACCESS_CLIENT_ID?: string;
	ACCESS_CLIENT_SECRET?: string;
	/**
	 * What everyone Access lets in may grant, space-separated: scopes, or
	 * presets for the reads they cover (API.md §3.2); `offline_access`
	 * besides. Default `query:read`.
	 */
	ACCESS_SCOPES?: string;
	/**
	 * What each IdP group, as Access names it, adds, as JSON, scopes or
	 * presets: `{"analysts": "analyst", "support": "query:read person:read"}`.
	 */
	ACCESS_GROUP_SCOPES?: string;
	/**
	 * The projects everyone Access lets in acts on, in a deployment of several
	 * (API.md §3.2): ids, space-separated, or `*` for every one. Unless set,
	 * the default project alone where `ACCESS_GROUP_PROJECTS` is not set
	 * either, else none: only what their groups give them.
	 */
	ACCESS_PROJECTS?: string;
	/**
	 * What each IdP group, as Access names it, adds, as JSON:
	 * `{"shop-team": "shop", "agency": "shop blog"}`.
	 */
	ACCESS_GROUP_PROJECTS?: string;
	/**
	 * `"true"` admits clients through Dynamic Client Registration as well as
	 * Client ID Metadata Documents. MCP 2026-07-28 deprecated it; clients from
	 * before it may still need it.
	 */
	ALLOW_DYNAMIC_REGISTRATION?: string;
}
