/**
 * The app's changes, asked of the API as the person signed in: what a person
 * does from the issue, flag, insight and dashboard pages, alone.
 *
 * - `PATCH /v0/error_tracking/issues/{id}`: an issue's status or severity,
 *   and nothing else of it (no name, description, merge or split).
 * - `POST /v0/error_tracking/issues/{id}/diagnosis`: an issue diagnosed again.
 * - `POST /v0/flags/{key}/enable` and `…/disable`: a flag turned on or off,
 *   with a version it expects and a reason where the page sends them.
 * - `POST /v0/cohorts`, `PATCH` and `DELETE /v0/cohorts/{id}`, and
 *   `POST /v0/cohorts/{id}/persons` and `…/persons/remove`: a cohort made,
 *   renamed, redefined or deleted, and a static one's people, with
 *   `cohort:write`.
 * - `POST /v0/persons/erase`: a person erased, with `person:write`, which
 *   only a cap holding everything holds (`capOf`), confirmed on the page.
 * - A flag made (`POST /v0/flags`), changed (`PATCH`), deleted (`DELETE`),
 *   its rollout set (`…/rollout`) and its guardrails (`…/guardrails`); an
 *   experiment made, launched, paused, resumed, widened, ended or shipped,
 *   and its guardrails, and changed, deleted, reset, copied, archived or
 *   brought back, and its shared metrics and holdouts made, changed or
 *   deleted; a change put back (`/v0/activity/{id}/revert`); and
 *   a change request approved or denied (`/v0/approvals/{id}/…`), with
 *   `feature_flag:write` or `experiment:write`. Each with the fields
 *   `APP_CHANGES` names, and no others.
 * - `POST /v0/insights` and `PATCH /v0/insights/{id}`: an insight saved,
 *   renamed, its question changed, or deleted; `POST /v0/dashboards` and
 *   `PATCH /v0/dashboards/{id}`: a dashboard made or duplicated, renamed,
 *   described, filtered, its tiles arranged, or deleted;
 *   `…/create_insight_tile`, `…/create_text_tile`, `…/update_text_tile` and
 *   `…/delete_tile`: an insight or a note put on one, a note changed, a
 *   tile taken off.
 * - A token of its own for each call: five minutes long, its audience `/v0`,
 *   `purpose: "app_change"`, carrying of `error_tracking:write`,
 *   `feature_flag:write`, `experiment:write`, `cohort:write`, `person:write`,
 *   `insight:write`, `dashboard:write` and `full_access` what the person
 *   holds, and their projects. The API takes it on these routes alone
 *   (`apps/edge-self/src/app-page.ts`), as the person: held to the
 *   project's agent policy unless their role has full access, as an
 *   assistant they signed in is, so a change the policy holds is asked of a
 *   person who may approve it (a change request, 202).
 * - From the app's page alone, as proxy secrets are (`proxy-secrets.ts`):
 *   same-origin by what the browser says, the deployment's own `Origin`, a
 *   JSON body, a person set up, and one signed in as an API token only
 *   while it lasts.
 */

import { APP_CHANGES, callAt } from "@plovent/api/app-calls";
import { type Auth, BASE_PATH, tokenFinder } from "./auth.ts";
import type { Env } from "./env.ts";
import { notSetUp } from "./owner-link.ts";
import { parseProjects } from "./projects.ts";
import { capOf, DECIDE, EDIT_PROPS, FULL } from "./scopes.ts";
import { recheckSignedIn, signedInTokenOf } from "./token-sign-in.ts";

const TOKEN_SECONDS = 300;
/** A change's body, at most: a flag's rules, an experiment's metrics or an insight's SQL, as a question's is. */
const MAX_BODY = 64 * 1024;

/** What a change's token may carry, each only where the person holds it. */
export const CHANGE_SCOPES = [
	"error_tracking:write",
	"feature_flag:write",
	FULL,
	// Cohorts made, changed and deleted, and a static one's people (FLAGS.md §5).
	"cohort:write",
	// A person erased (API.md §7.4): only a cap holding everything holds it (`capOf`).
	"person:write",
	// Experiments made and run (API.md §5.39).
	"experiment:write",
	// Insights saved and dashboards kept (API.md §5.28).
	"insight:write",
	"dashboard:write",
	// A change request decided by an approver, and commented on by whoever reads the record (§5.45).
	DECIDE,
	"activity_log:read",
	// A slot's props edited by hand in the props editor, as drafts a person approves (§5.67).
	EDIT_PROPS,
	// Local development counted or left out: the project's test account filters (§5.16).
	"project:write",
] as const;

/** The change a route under `/v0` is, by its path (`@plovent/api/app-calls`): undefined where it is none. */
const changeAt = (route: string) => APP_CHANGES.find((change) => change.path.test(route));

/**
 * Whether a call is one of the app's changes: its path, by any method but
 * `GET`, which the app's reads answer (an issue's diagnosis is both).
 */
export const isChangeCall = (method: string, route: string) =>
	method !== "GET" && method !== "HEAD" && changeAt(route) !== undefined;

/** The audience the token is for: the API, as the app's reads' is. */
export const changeAudience = (env: Pick<Env, "MCP_RESOURCE">) =>
	new URL("/v0", env.MCP_RESOURCE).toString();

type User = { id: string; name: string; email: string; scopes?: string; projects?: unknown };

/** Of the app's changes' scopes, those the person holds. */
export const changesOf = (user: Pick<User, "scopes">): string[] => {
	const held = new Set(capOf(user.scopes));
	return CHANGE_SCOPES.filter((scope) => held.has(scope));
};

const refusal = (status: number, code: string, detail: string, headers = {}) =>
	Response.json(
		{
			type: status === 401 ? "authentication_error" : "permission_denied",
			code,
			detail,
		},
		{ status, headers: { "cache-control": "no-store", ...headers } },
	);

/** A token for the person, for the app's changes alone. */
async function changeToken(env: Env, auth: Auth, user: User, scopes: string[]): Promise<string> {
	const projects = parseProjects(user.projects);
	const now = Math.floor(Date.now() / 1000);
	const signedInAs = signedInTokenOf(user.email);
	const { token } = await auth.api.signJWT({
		body: {
			payload: {
				sub: user.id,
				iss: `${env.AUTH_URL}${BASE_PATH}`,
				aud: changeAudience(env),
				iat: now,
				exp: now + TOKEN_SECONDS,
				purpose: "app_change",
				name: user.name,
				// Signed in as an API token: its id, so the API holds what they decide as the token's.
				...(signedInAs === null ? {} : { signed_in_as: signedInAs }),
				scope: scopes.join(" "),
				...(projects === null ? {} : { projects }),
			},
		},
	});
	return token;
}

/** One of the app's changes, asked of the API as the person. */
export async function change(
	request: Request,
	env: Env,
	auth: Auth,
	route: string,
): Promise<Response> {
	// By its method where a path has several (a cohort's PATCH and DELETE), else by its path alone.
	const asked = callAt(APP_CHANGES, request.method, route) ?? changeAt(route);
	if (!asked) return refusal(404, "not_found", "The app changes nothing here");
	if (request.method !== asked.method) {
		return new Response(null, { status: 405, headers: { allow: asked.method } });
	}
	// The page's own calls, not another site's: what the browser says of where they came from.
	const site = request.headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin") {
		return refusal(403, "refused", "Only the app's own page asks here");
	}
	// A change says the deployment's own origin, as the approval page's decision does.
	if (request.headers.get("origin") !== new URL(env.AUTH_URL).origin) {
		return refusal(403, "refused", "Only the app's own page makes changes");
	}
	if (!request.headers.get("content-type")?.startsWith("application/json")) {
		return refusal(415, "unsupported_media_type", "A change is asked for as JSON");
	}
	const text = await request.text();
	// An image's is longer: the props editor's upload (§5.67).
	if (text.length > (asked.maxBody ?? MAX_BODY)) {
		return refusal(413, "too_large", "That change is too long");
	}
	let parsed: unknown;
	try {
		parsed = text === "" ? {} : JSON.parse(text);
	} catch {
		return refusal(400, "invalid_json", "That is not JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return refusal(400, "invalid_value", "A change is a JSON object");
	}
	const others = Object.keys(parsed).filter((key) => !asked.fields.includes(key));
	if (others.length > 0) {
		return refusal(
			400,
			"invalid_value",
			`The app changes ${asked.fields.length ? asked.fields.map((f) => `\`${f}\``).join(" and ") : "nothing named"} here: not ${others
				.map((key) => `\`${key}\``)
				.join(", ")}`,
		);
	}
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) return refusal(401, "not_signed_in", "Sign in again");
	if (await notSetUp(await auth.$context, session.user)) {
		return refusal(
			403,
			"not_set_up",
			"Finish setting up your sign-in first, at /account: a passkey or a password",
		);
	}
	const user = session.user as User;
	const signedIn = await recheckSignedIn(
		await auth.$context,
		user,
		env.TOKENS ? tokenFinder(env.TOKENS) : null,
	);
	if (signedIn === "gone") {
		return refusal(
			401,
			"not_signed_in",
			"The API token you signed in with was revoked or has expired: sign in again",
		);
	}
	if (signedIn === "unknown") {
		return refusal(
			503,
			"temporarily_unavailable",
			"The API token you signed in with could not be checked: try again shortly",
			{ "retry-after": "5" },
		);
	}
	// What the person holds goes; the API says whether this change needs more (403 `missing_scope`).
	const headers = new Headers({
		authorization: `Bearer ${await changeToken(env, auth, user, changesOf(user))}`,
		"content-type": "application/json",
	});
	const project = request.headers.get("x-plovent-project");
	if (project) headers.set("x-plovent-project", project);
	const answer = await env.API.fetch(`https://api.internal/v0${route}`, {
		method: asked.method,
		headers,
		body: JSON.stringify(parsed),
	});
	// The API's answer, its body and type, and nothing it would set on another origin.
	return new Response(answer.body, {
		status: answer.status,
		headers: {
			"content-type": answer.headers.get("content-type") ?? "application/json",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			...(answer.headers.has("retry-after")
				? { "retry-after": answer.headers.get("retry-after") ?? "" }
				: {}),
		},
	});
}
