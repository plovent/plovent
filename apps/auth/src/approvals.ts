/**
 * The approval page (API.md §5.45): where a person, signed in here, approves
 * or denies what an agent asked of them, a change the project's agent policy
 * would not let the agent make alone. An MCP client shows the page as a URL
 * elicitation; any other agent shows its user the link.
 *
 * The page asks the deployment's API as the person, never as the agent: for
 * each call it makes them a token of its own, signed with the keys the JWKS
 * publishes, five minutes long, for `/v0/approvals` alone (its audience) and
 * `purpose: "approval"`, carrying no more than the person may grant of the
 * writes an approval needs. The API decides whether they may: an approval
 * needs the write scope of what it changes, in the request's project, and is
 * made once, while the object is as the agent asked against.
 *
 * The URL holds the request's id and project, nothing of the person, and is
 * no credential: whoever opens it must be signed in, and is shown who asked
 * for what before deciding. A decision is posted from the page itself, its
 * origin checked, with the session's cookie. A person signed in as an API
 * token decides only while the token lasts (`recheckSignedIn`).
 */

import { type Auth, BASE_PATH, tokenFinder } from "./auth.ts";
import type { Env } from "./env.ts";
import { escape, page } from "./pages.ts";
import { SET_UP, notSetUp } from "./owner-link.ts";
import { parseProjects } from "./projects.ts";
import { capOf, DECIDE, FULL } from "./scopes.ts";
import { recheckSignedIn, signedInTokenOf } from "./token-sign-in.ts";

/**
 * What an approval's token may carry: the writes an approval needs — a
 * flag's, an experiment's, and a survey's, an early access feature's, a
 * cohort's, a skill's or a destination's for theirs — reading the record, and full access, which deciding
 * a request needs (API.md §5.45); or the approver's own, which decides any
 * request without them: each only where the person may grant it. The API
 * checks the one the request needs.
 */
const APPROVAL_SCOPES = [
	DECIDE,
	"feature_flag:write",
	"experiment:write",
	"survey:write",
	"early_access_feature:write",
	"cohort:write",
	"llm_skill:write",
	"hog_function:write",
	"activity_log:read",
	FULL,
];

/** What a request would make, by the call it is: what the page names it. */
const MADE: Readonly<Record<string, string>> = {
	createFlag: "the flag",
	createExperiment: "the experiment",
	createWebExperiment: "the web experiment",
	createSurvey: "the survey",
	createFeature: "the early access feature",
	createSkill: "the skill",
	duplicateSkill: "the skill",
	createHogFunction: "the destination",
	createAlertDestination: "a destination",
};

/**
 * Where a destination's request would send, as its body names it: each
 * URL's host, never its path, which may hold a webhook's secret, and each
 * email address, wherever in the body they are — its inputs, its code, an
 * alert destination's `webhook_url` and `email_addresses`.
 */
export function sendsTo(body: unknown): { hosts: string[]; addresses: string[] } {
	const text = JSON.stringify(body ?? null);
	const hosts = new Set<string>();
	for (const [url] of text.matchAll(/https?:\/\/[^\s"'\\/?#]+/gi)) {
		try {
			hosts.add(new URL(url).host);
		} catch {
			// Not a URL after all: nothing to name.
		}
	}
	const addresses = new Set(
		[...text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)].map(([one]) =>
			one.toLowerCase(),
		),
	);
	return { hosts: [...hosts].sort(), addresses: [...addresses].sort() };
}

/** The page's summary of where a destination's request sends: the person's to check before anything else. */
function sendsToHtml(r: { scope: string; operation?: string; body: unknown }): string {
	if (r.scope !== "Destination") return "";
	const { hosts, addresses } = sendsTo(r.body);
	const list = (items: string[]) =>
		items.length > 0 ? items.map((one) => `<code>${escape(one)}</code>`).join(", ") : "none named";
	return `<section><strong>Where it sends</strong><p>Hosts: ${list(hosts)}<br>Email addresses: ${list(addresses)}</p><p class="muted">As its body names them; a value in braces, <code>{event.properties.x}</code>, is filled from each event it hears.</p></section>`;
}

/** What owns a flag a request changes, by its link's kind: what the page says it goes through. */
const OWNERS: Readonly<Record<string, string>> = {
	survey: "its survey",
	early_access_feature: "its early access feature",
};

/** What a request changes, by its scope: what the page names it. */
const CHANGES: Readonly<Record<string, string>> = {
	FeatureFlag: "the flag",
	Experiment: "the experiment",
	Cohort: "the cohort",
	Skill: "the skill",
	Destination: "the destination",
	Insight: "the insight",
	Dashboard: "the dashboard",
	Alert: "the alert",
};

/**
 * What a request asks, in words: to make something, to change a flag
 * through what owns it, or to change a flag, an experiment, a cohort, a
 * skill, a destination, an insight, a dashboard or an alert.
 */
export function asksTo(r: {
	scope: string;
	item_id?: string | null;
	item_key: string;
	operation: string;
	links?: { owner?: string } | null;
}): { heading: string; what: string; making: boolean } {
	const what = CHANGES[r.scope] ?? "the experiment";
	const made = MADE[r.operation];
	if ((r.item_id === null || r.item_id === undefined) && made) {
		return { heading: `asks to make ${made} ${r.item_key}`, what: made, making: true };
	}
	const owner = OWNERS[r.links?.owner?.split("/")[0] ?? ""];
	return {
		heading: `asks to change ${what} ${r.item_key}${owner ? `, through ${owner}` : ""}`,
		what,
		making: false,
	};
}
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TOKEN_SECONDS = 300;

/** The audience an approval's token is for: the API's change requests, where the MCP endpoint is. */
export const approvalAudience = (env: Pick<Env, "MCP_RESOURCE">) =>
	new URL("/v0/approvals", env.MCP_RESOURCE).toString();

type User = { id: string; name: string; email: string; scopes?: string; projects?: unknown };

/** Whether the person is still signed in: as an API token, only while the API still has it. */
async function recheck(env: Env, auth: Auth, user: User) {
	return recheckSignedIn(await auth.$context, user, env.TOKENS ? tokenFinder(env.TOKENS) : null);
}

/**
 * A token for the person, for their approval's calls alone: what an approval
 * needs, and what this request's call needs again (`needs`, as the API says
 * it), each only where the person may grant it.
 */
async function approvalToken(
	env: Env,
	auth: Auth,
	user: User,
	needs: readonly string[] = [],
): Promise<string> {
	const may = new Set(capOf(user.scopes));
	const projects = parseProjects(user.projects);
	const now = Math.floor(Date.now() / 1000);
	const signedInAs = signedInTokenOf(user.email);
	const { token } = await auth.api.signJWT({
		body: {
			payload: {
				sub: user.id,
				iss: `${env.AUTH_URL}${BASE_PATH}`,
				aud: approvalAudience(env),
				iat: now,
				exp: now + TOKEN_SECONDS,
				purpose: "approval",
				name: user.name,
				// Signed in as an API token: its id, so the API holds what they decide as the token's.
				...(signedInAs === null ? {} : { signed_in_as: signedInAs }),
				scope: [...new Set([...APPROVAL_SCOPES, ...needs])]
					.filter((scope) => may.has(scope))
					.join(" "),
				...(projects === null ? {} : { projects }),
			},
		},
	});
	return token;
}

/** The API, asked as the person, in the request's project. */
async function askApi(
	env: Env,
	token: string,
	project: string,
	path: string,
	init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await env.API.fetch(`https://api.internal${path}`, {
		...init,
		headers: {
			authorization: `Bearer ${token}`,
			"x-plovent-project": project,
			"content-type": "application/json",
		},
	});
	const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	return { status: response.status, body };
}

/** The page's query: the request and its project, checked. */
function asked(url: URL): { id: number; project: string } | null {
	const id = Number(url.searchParams.get("request"));
	const project = url.searchParams.get("project") ?? "";
	if (!Number.isSafeInteger(id) || id <= 0 || !PROJECT.test(project)) return null;
	return { id, project };
}

const pretty = (value: unknown) => escape(JSON.stringify(value, null, 2));

/** A preview's changes, field by field. */
function changesTable(answer: Record<string, unknown> | undefined): string {
	const changes = (answer?.changes as { field: string; before: unknown; after: unknown }[]) ?? [];
	if (changes.length === 0) return "";
	return `<table class="changes"><thead><tr><th>Field</th><th>Now</th><th>Approved</th></tr></thead><tbody>${changes
		.map(
			(change) =>
				`<tr><td><code>${escape(change.field)}</code></td><td><pre>${pretty(change.before)}</pre></td><td><pre>${pretty(change.after)}</pre></td></tr>`,
		)
		.join("")}</tbody></table>`;
}

/** What approving it would reach, where the dry run says. */
function reachOf(answer: Record<string, unknown> | undefined): string {
	const reach = answer?.reach as
		| { before?: number; after?: number; total?: number; method?: string; detail?: string }
		| undefined;
	if (reach && typeof reach.after !== "number" && typeof reach.detail === "string") {
		return `<p class="muted">Whom it would reach: ${escape(reach.detail)}</p>`;
	}
	if (!reach || typeof reach.after !== "number") return "";
	const of = typeof reach.total === "number" ? ` of ${reach.total.toLocaleString("en")}` : "";
	return `<p><strong>About ${reach.after.toLocaleString("en")} people${of}</strong> would get it, from about ${(reach.before ?? 0).toLocaleString("en")} now.${reach.method ? ` <small class="muted">${escape(reach.method)}</small>` : ""}</p>`;
}

/** A request's evidence, as the API shows it (API.md §5.45): what the page reads of it. */
interface Evidence {
	diff: {
		against: string;
		changes: { path: string; op: string; before?: unknown; after?: unknown }[];
		truncated: boolean;
	} | null;
	checks: { name: string; status: string; detail: string | null; source: string }[];
	previews: { variant: string; url: string; expires_at: string }[];
	screenshots: { viewport: string; arm: string; variant: string | null; url: string | null }[];
	cites: string[];
}

/**
 * What a request carries for whoever decides it: its checks, its preview
 * links, its screenshots' links, what it cites, and its diff where no dry run
 * says what approving would change. Nothing where it carries none.
 */
export function evidenceHtml(evidence: Evidence | null | undefined, dryRun: boolean): string {
	if (!evidence) return "";
	const sections: string[] = [];
	if (evidence.checks.length > 0) {
		sections.push(
			`<section><strong>Checks</strong><ul>${evidence.checks
				.map(
					(check) =>
						`<li><code>${escape(check.status)}</code> ${escape(check.name)}${check.source === "requester" ? ' <small class="muted">(the agent says it ran this)</small>' : ""}${check.detail ? `: ${escape(check.detail)}` : ""}</li>`,
				)
				.join("")}</ul></section>`,
		);
	}
	const https = (url: string) => /^https?:\/\//i.test(url);
	if (evidence.previews.length > 0) {
		sections.push(
			`<section><strong>See it on the site</strong><ul>${evidence.previews
				.filter((one) => https(one.url))
				.map(
					(one) =>
						`<li><a href="${escape(one.url)}" target="_blank" rel="noopener noreferrer">${escape(one.variant)}</a> <small class="muted">until ${escape(one.expires_at)}</small></li>`,
				)
				.join("")}</ul></section>`,
		);
	}
	const shots = evidence.screenshots.filter((one) => one.url && https(one.url));
	if (shots.length > 0) {
		sections.push(
			`<section><strong>Screenshots</strong><ul>${shots
				.map(
					(one) =>
						`<li><a href="${escape(one.url ?? "")}" target="_blank" rel="noopener noreferrer">${escape(one.arm === "variant" && one.variant ? one.variant : one.arm)}, ${escape(one.viewport)}</a></li>`,
				)
				.join("")}</ul></section>`,
		);
	}
	if (evidence.cites.length > 0) {
		sections.push(
			`<section><strong>What it cites</strong> <small class="muted">(the agent's)</small><ul>${evidence.cites
				.map((one) => `<li><code>${escape(one)}</code></li>`)
				.join("")}</ul></section>`,
		);
	}
	if (!dryRun && evidence.diff && evidence.diff.changes.length > 0) {
		sections.push(
			`<section><strong>What it changes</strong><table class="changes"><thead><tr><th>Field</th><th>Now</th><th>Asked</th></tr></thead><tbody>${evidence.diff.changes
				.map(
					(change) =>
						`<tr><td><code>${escape(change.path || "/")}</code></td><td><pre>${change.op === "add" ? "" : pretty(change.before)}</pre></td><td><pre>${change.op === "remove" ? "" : pretty(change.after)}</pre></td></tr>`,
				)
				.join(
					"",
				)}</tbody></table>${evidence.diff.truncated ? '<p class="muted">More changes than shown.</p>' : ""}</section>`,
		);
	}
	return sections.join("\n");
}

/** What was said of a request, oldest first: each its author's words. */
function commentsHtml(
	comments: { at: string; by: { label: string }; text: string }[] | undefined,
): string {
	if (!comments || comments.length === 0) return "";
	return `<section><strong>Comments</strong>${comments
		.map(
			(one) =>
				`<p><strong>${escape(one.by.label)}</strong> <small class="muted">${escape(one.at)}</small></p><blockquote>${escape(one.text)}</blockquote>`,
		)
		.join("")}</section>`;
}

/** `GET /approve?request=…&project=…`: the request, for the person signed in to decide. */
export async function approvalPage(request: Request, env: Env, auth: Auth): Promise<Response> {
	const url = new URL(request.url);
	const wanted = asked(url);
	if (!wanted) {
		return page(
			"No such request",
			`<h1>No such request</h1><p class="lead">This link names no change request.</p>`,
		);
	}
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) {
		const next = `/approve?${new URLSearchParams({ request: String(wanted.id), project: wanted.project })}`;
		return Response.redirect(
			new URL(`/sign-in?${new URLSearchParams({ next })}`, url).toString(),
			302,
		);
	}
	// Held at their account until they can sign in again, and get back in (`notSetUp`).
	if (await notSetUp(await auth.$context, session.user)) {
		return Response.redirect(new URL(SET_UP, url).toString(), 302);
	}
	const signedIn = await recheck(env, auth, session.user as User);
	if (signedIn === "gone") {
		const next = `/approve?${new URLSearchParams({ request: String(wanted.id), project: wanted.project })}`;
		return Response.redirect(
			new URL(`/sign-in?${new URLSearchParams({ next })}`, url).toString(),
			302,
		);
	}
	if (signedIn === "unknown") {
		const shown = page(
			"Try again shortly",
			`<h1>Try again shortly</h1><p class="lead">The API token you signed in with could not be checked just now.</p>`,
		);
		return new Response(shown.body, { status: 503, headers: shown.headers });
	}
	const token = await approvalToken(env, auth, session.user as User);
	const read = await askApi(env, token, wanted.project, `/v0/approvals/${wanted.id}?preview=true`);
	if (read.status !== 200) {
		const detail =
			typeof read.body.detail === "string" ? read.body.detail : `the API answered ${read.status}`;
		return page(
			"Not available",
			`<h1>This request is not yours to see</h1><p class="lead">${escape(detail)}</p><p class="muted">Signed in as ${escape(session.user.name)}.</p>`,
		);
	}
	const r = read.body as Record<string, unknown> & {
		id: number;
		status: string;
		item_id?: string | null;
		item_key: string;
		links?: { owner?: string } | null;
		scope: string;
		operation: string;
		method: string;
		path: string;
		body: unknown;
		reason: string | null;
		refused: { code: string; detail: string };
		principal: { label: string };
		client: string | null;
		expires_at: string;
		decided_by: { label: string } | null;
		preview?: { available: boolean; answer?: Record<string, unknown>; detail?: unknown };
		evidence?: Evidence | null;
		comments?: { at: string; by: { label: string }; text: string }[];
		may_decide?: boolean;
		may_decide_detail?: string | null;
	};
	const { heading, what, making } = asksTo(r);
	// Waiting, and theirs to decide: the API says why not, where they may not (who asked, their role).
	const waiting = r.status === "pending" && r.may_decide !== false;
	const held =
		r.status === "pending" && r.may_decide === false && r.may_decide_detail
			? `<p class="lead">${escape(r.may_decide_detail)}</p>`
			: "";
	const preview = r.preview?.available
		? `<section><strong>If you approve it now</strong>${reachOf(r.preview.answer)}${changesTable(r.preview.answer)}${
				r.preview.answer?.exposure
					? `<p class="muted">Exposure: ${escape(r.preview.answer.exposure)}</p>`
					: ""
			}</section>`
		: r.preview?.detail
			? `<p class="muted">${escape(r.preview.detail)}</p>`
			: "";
	const decided =
		r.status === "pending"
			? ""
			: `<p class="lead">This request is <strong>${escape(r.status)}</strong>${r.decided_by ? ` (by ${escape(r.decided_by.label)})` : ""}: there is nothing to decide.</p>`;
	return page(
		"Approve a change",
		`<h1>${escape(r.principal.label)} ${escape(heading)}</h1>
<p class="lead">This project lets agents make changes like this only with a person's approval. ${escape(r.refused.detail)}</p>
${decided}
${held}
${sendsToHtml(r)}
<section><strong>What it asks</strong><p><code>${escape(r.method)} ${escape(r.path)}</code></p><pre>${pretty(r.body)}</pre>
${r.reason ? `<p><strong>Its reason, as it gave it</strong> <small class="muted">(the agent's words, not Plovent's)</small></p><blockquote>${escape(r.reason)}</blockquote>` : ""}
<p class="muted">Asked${r.client ? ` through ${escape(r.client)}` : ""}; it waits until ${escape(r.expires_at)}.</p></section>
${preview}
${evidenceHtml(r.evidence, Boolean(r.preview?.available))}
${commentsHtml(r.comments)}
${
	waiting
		? `<form id="decide"><label for="note">A note, kept with your decision</label><input id="note" name="note" type="text" maxlength="2000" autocomplete="off">
<button>Approve</button> <button type="button" id="deny" class="danger">Deny</button></form>`
		: ""
}
<p class="muted">Signed in as ${escape(session.user.name)}. Approving makes ${making ? `${what} as you, recorded as yours` : `the change as you, recorded as yours, and only if ${what} is still as it was when the agent asked`}.</p>`,
		waiting
			? `
const form = document.getElementById("decide");
const decide = async (decision) => {
  const r = await fetch("/approve", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ request: ${JSON.stringify(wanted.id)}, project: ${JSON.stringify(wanted.project)}, decision, note: new FormData(form).get("note") || undefined }) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.detail || data.message || "That did not work (" + r.status + ")");
  form.remove();
  const said = document.getElementById("error");
  said.textContent = decision === "approve" ? "Approved, and made." : "Denied.";
  // What the call answered, to its approver alone and this once: the request shows no one
  // a share's password or its link again (API.md §5.45), so they are shown here, as text.
  const made = decision === "approve" && data.answer && typeof data.answer === "object" ? data.answer : {};
  const once = [["The password it made, shown this once", made.password], ["The link", made.url]];
  for (const [label, value] of once.reverse()) {
    if (typeof value !== "string" || value === "") continue;
    const line = document.createElement("p");
    const text = document.createElement("code");
    text.textContent = value;
    line.append(label + ": ", text);
    said.after(line);
  }
};
form.addEventListener("submit", async (e) => { e.preventDefault(); try { await decide("approve"); } catch (err) { fail(err); } });
document.getElementById("deny").addEventListener("click", async () => { try { await decide("deny"); } catch (err) { fail(err); } });`
			: "",
	);
}

/**
 * `POST /approve`: the page's decision, from the page itself, for the person
 * signed in. The API makes it, as them, and says what came of it.
 */
export async function decide(request: Request, env: Env, auth: Auth): Promise<Response> {
	const reply = (body: unknown, status: number) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json", "cache-control": "no-store" },
		});
	// A decision comes from the page, never from another site's form.
	if (request.headers.get("origin") !== new URL(env.AUTH_URL).origin) {
		return reply({ detail: "a decision comes from the approval page itself" }, 403);
	}
	if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) {
		return reply({ detail: "send the decision as JSON" }, 415);
	}
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) return reply({ detail: "sign in to decide a request" }, 401);
	if (await notSetUp(await auth.$context, session.user)) {
		return reply(
			{
				detail: "finish setting up your sign-in first, at /account: a passkey or a password",
			},
			403,
		);
	}
	const body = (await request.json().catch(() => null)) as {
		request?: unknown;
		project?: unknown;
		decision?: unknown;
		note?: unknown;
	} | null;
	const id = Number(body?.request);
	const project = typeof body?.project === "string" ? body.project : "";
	const decision = body?.decision;
	if (!Number.isSafeInteger(id) || id <= 0 || !PROJECT.test(project)) {
		return reply({ detail: "name the request and its project" }, 400);
	}
	if (decision !== "approve" && decision !== "deny") {
		return reply({ detail: "decide `approve` or `deny`" }, 400);
	}
	const note =
		typeof body?.note === "string" && body.note.trim() !== ""
			? body.note.slice(0, 2000)
			: undefined;
	const signedIn = await recheck(env, auth, session.user as User);
	if (signedIn === "gone") {
		return reply(
			{ detail: "the API token you signed in with was revoked or has expired: sign in again" },
			401,
		);
	}
	if (signedIn === "unknown") {
		return reply(
			{ detail: "the API token you signed in with could not be checked: try again shortly" },
			503,
		);
	}
	// What the request's call needs, read first: an alert's destination needs the alert's scopes too.
	const reading = await approvalToken(env, auth, session.user as User);
	const asked = await askApi(env, reading, project, `/v0/approvals/${id}`);
	const needs = Array.isArray(asked.body.needs)
		? asked.body.needs.filter((scope): scope is string => typeof scope === "string")
		: [];
	const token = await approvalToken(env, auth, session.user as User, needs);
	const answered = await askApi(env, token, project, `/v0/approvals/${id}/${decision}`, {
		method: "POST",
		body: JSON.stringify(note === undefined ? {} : { note }),
	});
	return reply(answered.body, answered.status);
}
