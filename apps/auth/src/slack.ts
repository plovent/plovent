/** Channel-scoped Slack installation. The callback goes through the same
 * session, project, scope and token checks as adding a channel by hand. */
import { SignJWT, jwtVerify } from "jose";
import type { Auth } from "./auth.ts";
import { change, changesOf } from "./changes.ts";
import type { Env } from "./env.ts";
import { parseProjects, PROJECT } from "./projects.ts";

const COOKIE = "__Host-plovent-slack";
const attrs = "Path=/; Secure; HttpOnly; SameSite=Lax";
const failure = (message: string, status = 400) =>
	new Response(message, {
		status,
		headers: {
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"content-type": "text/plain; charset=utf-8",
		},
	});
export async function slack(request: Request, env: Env, auth: Auth) {
	const url = new URL(request.url);
	const origin = new URL(env.AUTH_URL).origin;
	if (!env.SLACK_CLIENT_ID) return failure("Slack is not configured.", 404);
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) return failure("Sign in and connect Slack again.", 401);
	const key = new TextEncoder().encode("plovent:slack:" + env.BETTER_AUTH_SECRET);
	const audience = origin + "/slack/callback";
	if (url.pathname === "/slack/install") {
		if (
			request.method !== "POST" ||
			request.headers.get("origin") !== origin ||
			!request.headers.get("content-type")?.startsWith("application/json")
		)
			return failure("Start from the alert page.", 403);
		const scopes = changesOf(session.user as { scopes?: string });
		if (
			!scopes.includes("full_access") ||
			!scopes.includes("alert:write") ||
			!scopes.includes("hog_function:write")
		)
			return failure("You need permission to add alert destinations.", 403);
		const alert = url.searchParams.get("alert");
		const project = url.searchParams.get("project");
		if (
			!alert ||
			!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(alert) ||
			!project ||
			!PROJECT.test(project) ||
			project === "*"
		)
			return failure("Choose a project and alert.");
		const projects = parseProjects((session.user as { projects?: unknown }).projects);
		if (projects && !projects.includes("*") && !projects.includes(project))
			return failure("Select an authorized project.", 403);
		const state = crypto.randomUUID();
		const cookie = await new SignJWT({ state, project, alert, sid: session.session.id })
			.setProtectedHeader({ alg: "HS256" })
			.setAudience(audience)
			.setSubject(session.user.id)
			.setExpirationTime("10m")
			.sign(key);
		const params = new URLSearchParams({
			client_id: env.SLACK_CLIENT_ID,
			scope: "incoming-webhook",
			redirect_uri: audience,
			state,
		});
		return Response.json(
			{ url: "https://slack.com/oauth/v2/authorize?" + params.toString() },
			{
				headers: {
					"set-cookie": COOKIE + "=" + cookie + "; " + attrs + "; Max-Age=600",
					"cache-control": "no-store",
				},
			},
		);
	}
	if (request.method !== "GET") return failure("Invalid Slack callback.", 405);
	const token = request.headers
		.get("cookie")
		?.split(/;\s*/)
		.find((v) => v.startsWith(COOKIE + "="))
		?.slice(COOKIE.length + 1);
	const verified = token
		? await jwtVerify(token, key, {
				algorithms: ["HS256"],
				audience,
				subject: session.user.id,
			}).catch(() => null)
		: null;
	const { alert, project, state, sid } = verified?.payload ?? {};
	if (
		typeof alert !== "string" ||
		typeof project !== "string" ||
		sid !== session.session.id ||
		!state ||
		state !== url.searchParams.get("state")
	)
		return failure("This connection expired. Start again from the alert.", 403);
	const code = url.searchParams.get("code");
	if (!code) return failure("Slack did not authorize a channel. Return to the alert to try again.");
	const route = "/alerts/" + alert + "/destinations";
	const response = await change(
		new Request(origin + "/v0" + route, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin,
				cookie: request.headers.get("cookie") ?? "",
				"x-plovent-project": project,
			},
			body: JSON.stringify({ type: "slack" }),
		}),
		env,
		auth,
		route,
		code,
	);
	if (response.status !== 201)
		return failure(
			"Slack was not added. Check permissions, existing channels and Slack app settings, then try again.",
			response.status >= 400 ? response.status : 400,
		);
	return new Response(null, {
		status: 303,
		headers: {
			location: origin + "/alerts/" + alert + "?" + new URLSearchParams({ project }).toString(),
			"set-cookie": COOKIE + "=; " + attrs + "; Max-Age=0",
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
		},
	});
}
