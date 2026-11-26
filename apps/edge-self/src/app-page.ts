/**
 * The person's side of the deployment, at this Worker's own address: the app
 * (`apps/app`), signing in, the account, approvals and recordings, each the
 * auth Worker's, through its binding (`forAuthWorker`), so a person and their
 * assistant see one address, its cookies and passkeys its own.
 *
 * The app's own calls: the auth Worker signs a person in and, for each call the app makes, a token for
 * these routes alone, five minutes long, `purpose: "app"`, its audience
 * `/v0`, carrying the person's reads. It opens discovery (`GET /v0`), the
 * questions (`POST /v0/query`), and reading flags, experiments, their shared
 * metrics and holdouts, event names,
 * annotations, the bot audit, people and cohorts, property names, SQL
 * (`POST /v0/sql`), saved insights, their answers, and dashboards, and who
 * made what (`GET /v0/principals`) (`APP_READS`),
 * and nothing else, whatever else it claims.
 * No access token opens these as the person's, as with the recordings pages'
 * (`recordings-page.ts`).
 *
 * The app's changes: an issue's status, severity and diagnosis; a flag
 * turned on or off, made, changed, deleted or rolled out; an experiment
 * through its lifecycle, archived, copied and brought back, and its shared
 * metrics and holdouts; guardrails; a change put back and a change request
 * decided; cohorts and a static one's people; a person erased; and an
 * insight saved, changed or deleted, and a dashboard made, duplicated,
 * renamed, filtered, arranged, its tiles filtered on their own, or deleted, its insight and text tiles added,
 * a text changed and a tile taken off (`APP_CHANGES`), with a
 * token of their own, `purpose: "app_change"`, its audience `/v0`, carrying
 * the person's `error_tracking:write`, `feature_flag:write`,
 * `experiment:write`, `cohort:write`, `person:write`, `insight:write` and
 * `dashboard:write` where they hold them, and
 * full access where their role has it: without it, the project's agent
 * policy holds them as it does an assistant they signed in (`appChangerOf`).
 *
 * The project's proxy secrets (API.md §8), listed,
 * issued and revoked at `/v0/tokens` with a token of their own, `purpose:
 * "proxy_secrets"`, its audience `/v0/tokens`, made only for a person whose
 * own scopes hold `token:write` and `project:write`, which the API takes
 * for proxy secrets alone (`proxySecretKeeperOf`).
 */

import type { Caller } from "@plovent/api";
import {
	APP_CHANGES,
	APP_PROXY_SECRETS,
	APP_READS,
	callAt,
	routeUnderV0,
} from "@plovent/api/app-calls";
import { FULL_ACCESS, READ_SCOPES } from "@plovent/api/scopes";
import { looksLikeJwt, type OAuthResource, verifyAccessToken } from "@plovent/mcp";

/**
 * What the app reads besides: flags and experiments, each, and a flag's
 * changes. Never `/v0/flags/local`, a site's server's feed, its carry key in it.
 */
/** The routes the app changes things on, by their method (`@plovent/api/app-calls`). */
export const forAppChange = (method: string, pathname: string): boolean => {
	const route = routeUnderV0(pathname);
	return route !== null && callAt(APP_CHANGES, method, route) !== undefined;
};

/** What the app's changes' token may carry, as the auth Worker makes it (`apps/auth/src/changes.ts`). */
const CHANGE_SCOPES = [
	"error_tracking:write",
	"feature_flag:write",
	// Cohorts and a static one's people; a person erased, confirmed on the page.
	"cohort:write",
	"person:write",
	// Experiments made and run.
	"experiment:write",
	// Insights saved and dashboards kept.
	"insight:write",
	"dashboard:write",
	// A change request decided by an approver, and commented on by whoever reads the record (§5.45).
	"change_request:write",
	"activity_log:read",
	// A slot's props edited by hand in the props editor, as drafts a person approves (§5.67).
	"slot_draft:write",
] as const;

/**
 * A person's template, by what their token carries (API.md §3.2): full
 * access; the approver's, deciding requests and writing nothing; the
 * marketer's, editing slots' props and writing nothing else (§5.67); a
 * limited person who decides requests or edits props besides other writes,
 * `custom`; else the limited `agent`'s.
 */
export function personTemplate(scopes: readonly string[], full: boolean): string {
	if (full) return "full_access";
	const writes = scopes.filter((scope) => scope.endsWith(":write"));
	if (writes.length === 1 && writes[0] === "slot_draft:write") return "marketer";
	if (scopes.includes("slot_draft:write")) return "custom";
	if (!scopes.includes("change_request:write")) return "agent";
	return scopes.some((scope) => scope.endsWith(":write") && scope !== "change_request:write")
		? "custom"
		: "approver";
}

/** The routes the app calls: discovery, the questions, and its reads (`@plovent/api/app-calls`). */
export const forApp = (method: string, pathname: string): boolean => {
	const route = routeUnderV0(pathname);
	return route !== null && callAt(APP_READS, method, route) !== undefined;
};

/**
 * The routes the app manages the project's proxy secrets on (API.md §8):
 * listing and issuing them, and revoking one by its id.
 */
export const forProxySecrets = (method: string, pathname: string): boolean => {
	const route = routeUnderV0(pathname);
	return route !== null && callAt(APP_PROXY_SECRETS, method, route) !== undefined;
};

/** The auth Worker's own pages and routes. */
const AUTH_PAGES = new Set([
	"/sign-in",
	"/consent",
	"/account",
	"/setup",
	"/approve",
	"/welcome",
	"/recordings",
	"/api/auth",
	"/mark.png",
]);
const AUTH_PREFIXES = [
	"/api/auth/",
	"/recordings/",
	"/.well-known/oauth-authorization-server",
	// The app's files, and the player's.
	"/_app/",
	"/assets/",
];

/** A route of the app's: a path of plain names, as `apps/auth/src/app.ts` takes one. */
const APP_PATH = /^\/([A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*\/?)?$/;

/** A browser opening a page, as against a script, an SDK or `curl` asking. */
const opensPage = (headers: Headers) =>
	headers.get("sec-fetch-dest") === "document" ||
	(!headers.has("sec-fetch-dest") && (headers.get("accept") ?? "").includes("text/html"));

/**
 * Whether a request is the auth Worker's to answer: its pages and routes; the
 * app's calls, from its page, with the person's session and no token; and a
 * browser opening any of the app's routes, `/` among them. Anything else
 * asking `/` is told the deployment's health, as before, and an SDK, an
 * assistant or a token asks this Worker as ever.
 */
export function forAuthWorker(request: Request, pathname: string): boolean {
	if (AUTH_PAGES.has(pathname) || AUTH_PREFIXES.some((prefix) => pathname.startsWith(prefix)))
		return true;
	const { headers } = request;
	if (
		forApp(request.method, pathname) ||
		forProxySecrets(request.method, pathname) ||
		forAppChange(request.method, pathname)
	) {
		return (
			!headers.has("authorization") &&
			(headers.get("sec-fetch-site") === "same-origin" ||
				/better-auth\.session_token=/.test(headers.get("cookie") ?? ""))
		);
	}
	return (
		request.method === "GET" &&
		APP_PATH.test(pathname) &&
		pathname !== "/v0" &&
		!pathname.startsWith("/v0/") &&
		opensPage(headers)
	);
}

/** The audience the app's token is for: the API, beside the MCP endpoint. */
export const appAudience = (oauth: Pick<OAuthResource, "resource">): string =>
	new URL("/v0", oauth.resource).toString();

/** The audience the app's token for proxy secrets is for: the API's tokens. */
export const proxySecretsAudience = (oauth: Pick<OAuthResource, "resource">): string =>
	new URL("/v0/tokens", oauth.resource).toString();

/** What managing proxy secrets needs, as the API asks it of anyone (API.md §8). */
const PROXY_SECRET_SCOPES = ["token:write", "project:write"] as const;

/**
 * The person the app manages proxy secrets as, where its token verifies: a
 * token of its own, `purpose: "proxy_secrets"`, its audience `/v0/tokens`,
 * carrying at most `token:write` and `project:write`. The API takes it for
 * proxy secrets alone (`proxySecretsOnly`), listing, issuing and revoking
 * them, and refuses it anything else. Null for any other token.
 */
export async function proxySecretKeeperOf(
	request: Request,
	oauth: OAuthResource,
): Promise<Caller | null> {
	const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
	if (!bearer || !looksLikeJwt(bearer)) return null;
	const claims = await verifyAccessToken(bearer, {
		...oauth,
		resource: proxySecretsAudience(oauth),
	});
	if (!claims?.sub || claims.purpose !== "proxy_secrets") return null;
	const granted = (typeof claims.scope === "string" ? claims.scope : "").split(" ");
	return {
		id: `oauth:${claims.sub}`,
		label: typeof claims.name === "string" && claims.name !== "" ? claims.name : "a person",
		scopes: PROXY_SECRET_SCOPES.filter((scope) => granted.includes(scope)),
		template: "custom",
		limited: true,
		proxySecretsOnly: true,
		...(Array.isArray(claims.projects)
			? {
					projects: claims.projects.filter(
						(project): project is string => typeof project === "string",
					),
				}
			: {}),
	};
}

/**
 * The person the app asks as, where its token verifies: limited, and reading
 * alone. Null for any other token, which is then taken as the route takes any.
 */
export async function appViewerOf(request: Request, oauth: OAuthResource): Promise<Caller | null> {
	const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
	if (!bearer || !looksLikeJwt(bearer)) return null;
	const claims = await verifyAccessToken(bearer, { ...oauth, resource: appAudience(oauth) });
	if (!claims?.sub || claims.purpose !== "app") return null;
	const granted = (typeof claims.scope === "string" ? claims.scope : "").split(" ");
	return {
		id: `oauth:${claims.sub}`,
		label: typeof claims.name === "string" && claims.name !== "" ? claims.name : "a person",
		scopes: READ_SCOPES.filter((scope) => granted.includes(scope)),
		// It reads; it changes nothing, and so is held to every limit a change would be.
		template: "custom",
		limited: true,
		...(Array.isArray(claims.projects)
			? {
					projects: claims.projects.filter(
						(project): project is string => typeof project === "string",
					),
				}
			: {}),
	};
}

/**
 * The API token a person signed in to the app as, where the auth Worker's
 * token says (`signed_in_as`, the token's id): what they decide of change
 * requests is held as the token's own (API.md §5.45, `Caller.signedInAs`).
 * Nothing for anyone signed in another way.
 */
export const signedInAsOf = (claims: Record<string, unknown>): { signedInAs?: string } =>
	typeof claims.signed_in_as === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(claims.signed_in_as)
		? { signedInAs: claims.signed_in_as }
		: {};

/**
 * The person the app makes a change as, where its token verifies: of the
 * writes the app makes, those they hold; full access, and so no agent
 * policy, only where their role has it, as an assistant's grant is
 * (`packages/mcp/src/server.ts`). Null for any other token.
 */
export async function appChangerOf(request: Request, oauth: OAuthResource): Promise<Caller | null> {
	const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
	if (!bearer || !looksLikeJwt(bearer)) return null;
	const claims = await verifyAccessToken(bearer, { ...oauth, resource: appAudience(oauth) });
	if (!claims?.sub || claims.purpose !== "app_change") return null;
	const granted = (typeof claims.scope === "string" ? claims.scope : "").split(" ");
	const full = granted.includes(FULL_ACCESS);
	const scopes = CHANGE_SCOPES.filter((scope) => granted.includes(scope));
	return {
		id: `oauth:${claims.sub}`,
		label: typeof claims.name === "string" && claims.name !== "" ? claims.name : "a person",
		scopes,
		template: personTemplate(scopes, full),
		limited: !full,
		...signedInAsOf(claims),
		...(Array.isArray(claims.projects)
			? {
					projects: claims.projects.filter(
						(project): project is string => typeof project === "string",
					),
				}
			: {}),
	};
}
