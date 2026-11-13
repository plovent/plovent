/**
 * The deployment's authorization server, for MCP clients that sign people in
 * with OAuth (API.md §9): Better Auth and its MCP plugin, on D1.
 *
 * Three ways to sign in, each ending in the same consent:
 * - an account: email and password, and passkeys once added;
 * - Cloudflare Access, as an OIDC provider, when it is set up: then the one
 *   way in for an account it let in, twelve hours a session (`access.ts`);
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
import { type AccessDiscovery, accessDiscovery, accessProfile } from "./access-discovery.ts";
import { ownerLink } from "./owner-link.ts";
import {
	ACCESS_PROVIDER,
	accessConfigured,
	onAccessSignIn,
	onSessionKept,
	onSessionMade,
	recheckAccess,
	throughAccessOnly,
} from "./access.ts";
import type { Env } from "./env.ts";
import { fetchClientMetadataResource } from "./network.ts";
import { mailerOf } from "./notify.ts";
import { parseProjects } from "./projects.ts";
import { API_SCOPES, capOf, SCOPES } from "./scopes.ts";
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

/**
 * Better Auth's options for this deployment: the Worker's, and the migrations'.
 * `discovery` is Access's discovery document as the request found it
 * (`access-discovery.ts`): null where Access could not be asked, which leaves
 * Access out; left out, Better Auth asks Access for it itself. `ctx` is the
 * request's, where there is one: what an endpoint does after it has answered
 * is kept alive by its `waitUntil` (`owner-link.ts`).
 */
export function authOptions(
	env: Env,
	discovery?: AccessDiscovery | null,
	ctx?: Pick<ExecutionContext, "waitUntil">,
) {
	const access = accessConfigured(env) && discovery !== null;
	const find = env.TOKENS ? tokenFinder(env.TOKENS) : null;
	return {
		appName: "plovent",
		baseURL: env.AUTH_URL,
		basePath: BASE_PATH,
		secret: env.BETTER_AUTH_SECRET,
		database: env.AUTH_DB,
		emailAndPassword: { enabled: true, disableSignUp: true },
		// Better Auth's own, not this Worker's to offer: unlinked from Access, someone it let in
		// would be asked of it no more at a refresh (`recheckAccess`), their scopes theirs for good.
		disabledPaths: ["/unlink-account"],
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
			// An account Access let in signs in through Access alone, and its sessions last
			// twelve hours from sign-in, never longer for being used (`access.ts`).
			session: {
				create: { before: async (session, ctx) => onSessionMade(env, session, ctx) },
				update: { before: async (session, ctx) => onSessionKept(env, session, ctx) },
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
									...(discovery
										? {
												authorizationUrl: discovery.authorization_endpoint,
												tokenUrl: discovery.token_endpoint,
												userInfoUrl: discovery.userinfo_endpoint,
												endSessionEndpoint: discovery.end_session_endpoint,
												getUserInfo: accessProfile(discovery, env.ACCESS_CLIENT_ID as string),
												// The person, as OIDC names them: what Better Auth keys their account by from discovery.
												accountSubject: ({ profile }: { profile: { sub?: unknown } }) =>
													String(profile.sub ?? ""),
											}
										: { discoveryUrl: env.ACCESS_DISCOVERY_URL as string }),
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
			// While Access is set up, whether or not it can be asked just now.
			...(accessConfigured(env) ? [throughAccessOnly()] : []),
			tokenSignIn(tokenChecker(env), find),
			ownerLink(
				tokenChecker(env),
				env.AUTH_URL,
				mailerOf(env),
				ctx ? (work) => ctx.waitUntil(work) : undefined,
				accessConfigured(env),
			),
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
					const allowed = new Set(capOf((current as { scopes?: unknown } | null)?.scopes));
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

export const createAuth = (
	env: Env,
	discovery?: AccessDiscovery | null,
	ctx?: Pick<ExecutionContext, "waitUntil">,
) => betterAuth(authOptions(env, discovery, ctx));
export type Auth = ReturnType<typeof createAuth>;

/**
 * The request's Better Auth, built for it alone. One kept for the isolate
 * shared its database client between requests, and Kysely serialises a
 * SQLite dialect's queries, D1's among them, behind one lock: a request that
 * ended holding it, its query's I/O never settling once its request was
 * gone, left every later request in that isolate waiting, for good (seen
 * 2026-11-05 as sign-in, `get-session` and the app's calls hanging at random).
 * So nothing a request waits on is another request's. With Access set up, the
 * build reads Access's discovery document as the isolate keeps it, as data
 * (`authForRequest`); one Access could not be asked for leaves Access out.
 *
 * The request waits for its build (`ctx`), even where it answers without it,
 * so its own I/O settles before it ends.
 */
export function authFor(
	env: Env,
	ctx?: Pick<ExecutionContext, "waitUntil">,
	discovery?: AccessDiscovery | null,
): Auth {
	const auth = createAuth(env, discovery, ctx);
	ctx?.waitUntil(
		auth.$context.then(
			() => undefined,
			() => undefined,
		),
	);
	return auth;
}
/** The request's Better Auth, Access's discovery document read as the isolate keeps it. */
export async function authForRequest(
	env: Env,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Auth> {
	const discovery = accessConfigured(env)
		? await accessDiscovery(env.ACCESS_DISCOVERY_URL as string)
		: undefined;
	return authFor(env, ctx, discovery);
}
export { API_SCOPES };
