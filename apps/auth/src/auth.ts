/**
 * The deployment's authorization server, for MCP clients that sign people in
 * with OAuth (API.md §9): Better Auth and its MCP plugin, on D1.
 *
 * Three ways to sign in, each ending in the same consent:
 * - an account: email and password, and passkeys once added;
 * - Cloudflare Access, as an OIDC provider, when it is set up;
 * - a Plovent API token (`token-sign-in.ts`).
 *
 * Whatever the way in, a person may grant no more than their `scopes` say,
 * and `customAccessTokenClaims` holds every token issued to that, refreshes
 * included: the consent page is not the only guard. Their `projects`, where
 * the deployment has several, go into every token as its `projects` claim:
 * those they act on, or `["*"]` for every one (API.md §3.2); and a person
 * who acts on none is issued no token.
 *
 * Tokens are JWTs bound to the MCP endpoint (`MCP_RESOURCE`) and signed with a
 * key the JWKS publishes; the MCP endpoint checks them without asking this
 * Worker anything but the key set.
 *
 * Clients register by Client ID Metadata Document, as MCP 2026-07-28 asks;
 * Dynamic Client Registration, which it deprecated, only when switched on.
 *
 * Every request from the internet is rate limited by the address Cloudflare
 * saw it from (`cf-connecting-ip`), its count kept in D1 so that every
 * isolate counts the same: signing in at `/sign-in/*` three times in ten
 * seconds an address and path, Better Auth's own, and registering a client
 * ten times an hour.
 * A request without that header comes through a service binding, from the
 * deployment's own Worker, and is not limited.
 */

import { cimd } from "@better-auth/cimd";
import { getCurrentAuthContext } from "@better-auth/core/context";
import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { genericOAuth, jwt } from "better-auth/plugins";
import { ownerLink } from "./owner-link.ts";
import { ACCESS_PROVIDER, accessConfigured, onAccessSignIn, recheckAccess } from "./access.ts";
import type { Env } from "./env.ts";
import { fetchClientMetadataResource } from "./network.ts";
import { parseProjects } from "./projects.ts";
import { API_SCOPES, parseScopes, SCOPES } from "./scopes.ts";
import {
	recheckSignedIn,
	refusalOf,
	type TokenFinder,
	type TokenFound,
	tokenSignIn,
} from "./token-sign-in.ts";

export const BASE_PATH = "/api/auth";
export { ACCESS_PROVIDER, accessConfigured };

/** Asks the deployment's API what a token is: `GET /v0`, with it. */
export function tokenChecker(env: Pick<Env, "API">) {
	return async (token: string): Promise<TokenFound | null> => {
		const response = await env.API.fetch("https://api.internal/v0", {
			headers: { authorization: `Bearer ${token}` },
		});
		if (response.status !== 200) return null;
		const root = (await response.json()) as {
			project?: { id?: string };
			token?: {
				id: string;
				label: string;
				scopes: string[];
				projects?: string[];
				limited?: boolean;
			};
		};
		return root.token
			? {
					id: root.token.id,
					label: root.token.label,
					scopes: root.token.scopes,
					...(root.token.projects ? { projects: root.token.projects } : {}),
					...(root.project?.id ? { project: root.project.id } : {}),
					// Limited unless the API says otherwise (API.md §3.2).
					limited: root.token.limited !== false,
				}
			: null;
	};
}

/**
 * Asks the deployment's API whether a token is still live, by its id: its
 * `Tokens` entrypoint, `GET /<id>`. Null where it was revoked or has expired;
 * thrown where the API could not say.
 */
export function tokenFinder(tokens: Fetcher): TokenFinder {
	return async (id) => {
		const response = await tokens.fetch(`https://tokens.internal/${encodeURIComponent(id)}`);
		if (response.status === 404) return null;
		if (!response.ok) throw new Error(`the API answered ${response.status} for a token`);
		const token = (await response.json()) as {
			id: string;
			label: string;
			scopes: string[];
			projects?: string[];
			limited?: boolean;
		};
		return {
			id: token.id,
			label: token.label,
			scopes: token.scopes,
			...(token.projects ? { projects: token.projects } : {}),
			limited: token.limited !== false,
		};
	};
}

/**
 * How many times an address may register a client in an hour (Dynamic Client
 * Registration): each is a row kept for good, and an MCP client registers
 * once, or once each time it loses what it was given.
 */
export const REGISTRATIONS_PER_HOUR = 10;

/** Better Auth's options for this deployment: the Worker's, and the migrations'. */
export function authOptions(env: Env) {
	const access = accessConfigured(env);
	const find = env.TOKENS ? tokenFinder(env.TOKENS) : null;
	return {
		appName: "plovent",
		baseURL: env.AUTH_URL,
		basePath: BASE_PATH,
		secret: env.BETTER_AUTH_SECRET,
		database: env.AUTH_DB,
		emailAndPassword: { enabled: true, disableSignUp: true },
		// On wherever it runs (Better Auth turns it on only where NODE_ENV says production, which a
		// Worker's never does), counted in D1 rather than each isolate's memory, by Cloudflare's address.
		rateLimit: {
			enabled: true,
			storage: "database",
			customRules: {
				// No address: a service binding, the deployment's own Worker asking for the key set.
				"/**": (request, current) => (request.headers.has("cf-connecting-ip") ? current : false),
			},
		},
		advanced: {
			ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
			// The migrations own the schema. Better Auth's own check is one promise an isolate shares,
			// its D1 reads begun by whichever request came first: one that ended before it settled
			// left it pending for good, and every later request in the isolate waiting on it.
			database: { validateSchema: false },
		},
		user: {
			additionalFields: {
				// The most this person may grant, space-separated: never set by the person.
				scopes: { type: "string", required: false, input: false },
				// The projects they act on, space-separated, `*` for every one; none, the default. Never set by the person.
				projects: { type: "string", required: false, input: false },
			},
		},
		// Access vouches for the emails it lets in: an account with the same one
		// is the same person, and Access decides their scopes from then on.
		account: { accountLinking: { trustedProviders: access ? [ACCESS_PROVIDER] : [] } },
		databaseHooks: {
			user: {
				create: {
					// Someone Access lets in for the first time: nothing to grant until
					// their account is stored and `access.ts` reads their groups.
					// (Better Auth keeps a provider's profile from setting a field that
					// takes no input, `scopes` among them.) One-time PIN proves an
					// email and gives no name: the email stands in.
					before: async (user, ctx) =>
						ctx?.path === "/callback/:id" && ctx.params?.id === ACCESS_PROVIDER
							? { data: { ...user, name: user.name || user.email, scopes: "" } }
							: undefined,
				},
			},
			// Whenever Access vouches for someone at sign-in, their scopes follow
			// the groups it names.
			account: {
				create: { after: async (account, ctx) => onAccessSignIn(env, account, ctx) },
				update: { after: async (account, ctx) => onAccessSignIn(env, account, ctx) },
			},
		},
		plugins: [
			jwt(),
			passkey({
				rpID: new URL(env.AUTH_URL).hostname,
				rpName: "plovent",
				origin: env.AUTH_URL,
			}),
			...(access
				? [
						genericOAuth({
							config: [
								{
									providerId: ACCESS_PROVIDER,
									discoveryUrl: env.ACCESS_DISCOVERY_URL as string,
									clientId: env.ACCESS_CLIENT_ID as string,
									clientSecret: env.ACCESS_CLIENT_SECRET as string,
									// Groups, for scopes; and a refresh token, to ask again at every refresh.
									scopes: ["openid", "email", "profile", "groups", "offline_access"],
									pkce: true,
								},
							],
						}),
					]
				: []),
			tokenSignIn(tokenChecker(env), find),
			ownerLink(tokenChecker(env), env.AUTH_URL),
			mcp({
				loginPage: "/sign-in",
				consentPage: "/consent",
				resource: env.MCP_RESOURCE,
				scopes: [...SCOPES],
				accessTokenExpiresIn: 3600,
				allowDynamicClientRegistration: env.ALLOW_DYNAMIC_REGISTRATION === "true",
				allowUnauthenticatedClientRegistration: env.ALLOW_DYNAMIC_REGISTRATION === "true",
				// Anyone may register, so each address only so often: an MCP client needs it once.
				rateLimit: { register: { window: 3600, max: REGISTRATIONS_PER_HOUR } },
				// A refresh for someone Access let in asks Access again first.
				customTokenResponseFields: async ({ grantType, user }) => {
					if (grantType === "refresh_token" && user) await recheckAccess(env, user.id);
					return {};
				},
				customAccessTokenClaims: async ({ user, scopes }) => {
					// Their scopes as they are now: asking Access may just have changed them.
					const { context } = await getCurrentAuthContext();
					const current = user ? await context.internalAdapter.findUserById(user.id) : null;
					// Signed in as an API token: only while the API still has it, issue and refresh alike.
					if (current) {
						const recheck = await recheckSignedIn(context, current, find);
						if (recheck !== "live") throw refusalOf(recheck);
					}
					const allowed = new Set(parseScopes((current as { scopes?: unknown } | null)?.scopes));
					const beyond = (scopes as string[]).filter(
						(scope) => (SCOPES as readonly string[]).includes(scope) && !allowed.has(scope),
					);
					if (beyond.length > 0) {
						throw new APIError("FORBIDDEN", {
							message: `this person may not grant ${beyond.join(", ")}`,
						});
					}
					const projects = parseProjects((current as { projects?: unknown } | null)?.projects);
					if (projects === null) return {};
					if (projects.length === 0) {
						throw new APIError("FORBIDDEN", {
							message:
								"this person acts on no project: whoever runs this deployment can give them one",
						});
					}
					return { projects };
				},
			}),
			cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
		],
	} satisfies BetterAuthOptions;
}

export const createAuth = (env: Env) => betterAuth(authOptions(env));
export type Auth = ReturnType<typeof createAuth>;

const instances = new WeakMap<Env, Auth>();

/**
 * The Worker's one Better Auth, built on its first request and kept while
 * the isolate lives: workerd hands every request the same `env`. Building one
 * runs every plugin's setup, and with Access set up that fetches Access's
 * discovery document, which is then once, not on every request. A build
 * whose discovery failed has left Access out, so it is not kept.
 *
 * The request that builds it waits for the build (`ctx`), even where it
 * answers without it: I/O left pending when its request ends never settles,
 * and every request after would wait on it.
 */
export function authFor(env: Env, ctx?: Pick<ExecutionContext, "waitUntil">): Auth {
	const kept = instances.get(env);
	if (kept) return kept;
	const auth = createAuth(env);
	instances.set(env, auth);
	ctx?.waitUntil(
		auth.$context.then(
			() => undefined,
			() => undefined,
		),
	);
	if (accessConfigured(env)) {
		const drop = () => {
			if (instances.get(env) === auth) instances.delete(env);
		};
		void auth.$context.then((context) => {
			if (!context.socialProviders.some((provider) => provider.id === ACCESS_PROVIDER)) drop();
		}, drop);
	}
	return auth;
}
export { API_SCOPES };
