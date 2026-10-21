/**
 * The pages a person sees while an MCP client asks for access: signing in,
 * consenting, their account, and making accounts. Plain HTML from the Worker,
 * each with a nonce for its one script, framed by nothing (the consent page
 * above all), cached by nothing, and sending no referrer: the query carries
 * the signed authorization request.
 */

import { ACCESS_PROVIDER, accessConfigured, type Auth, BASE_PATH, tokenFinder } from "./auth.ts";
import type { Env } from "./env.ts";
import { describeProjects, parseProjects } from "./projects.ts";
import { DESCRIPTIONS, PRESETS } from "@plovent/api/scopes";
import { API_SCOPES, FULL, OFFLINE, oauthScopes, parseScopes, WRITES } from "./scopes.ts";
import { recheckSignedIn } from "./token-sign-in.ts";

const DESCRIBED: Record<string, string> = {
	...Object.fromEntries(API_SCOPES.map((scope) => [scope, DESCRIPTIONS[scope]])),
	[FULL]:
		"Full access: what it changes of flags and experiments, and of whom they reach, skips this project's rollout limits and automatic guardrail rollback, and it may approve change requests. Leave it unticked for an agent",
	[OFFLINE]: "Stay connected: renew access without signing in again",
};

/**
 * What consent ticks unasked: the `agent` template (API.md §3.2), which is
 * what an assistant is for here: the viewer's reads, error tracking,
 * recordings (since 2026-10-16, to diagnose a visit; never what a recording
 * masks), the project's settings and the record of changes; changing
 * flags, experiments and annotations within the project's limits; writing
 * about events and properties, the project's skills and destinations, each
 * skill and each destination that would send anew waiting for a person's
 * approval (since 2026-10-21); and staying connected. Reads of the
 * rest of people's data (rows of events and people, survey answers, logs,
 * traces, prompts, SQL) are shown unticked: each goes to the assistant only
 * where the person ticks it. Full access is offered only to a person whose
 * own role has it, and never ticked unasked.
 */
const TICKED = new Set<string>([...PRESETS.agent, OFFLINE]);

/**
 * The writes on the `agent` template, shown first: flags, experiments,
 * annotations, insights and alerts, event and property definitions, skills
 * and destinations. The rest OAuth offers — surveys, early access features
 * and cohorts — are shown after them, never ticked unasked.
 */
const AGENT_WRITES = new Set<string>(PRESETS.agent);

/**
 * The scopes the deployment's MCP endpoint says it supports now, its
 * protected resource metadata's `scopes_supported` (RFC 9728), which leaves
 * out those only a parked product asks for (API.md §3.12, §9). Null where
 * it cannot be read: nothing is then left out, and the API refuses a parked
 * product's routes whatever a token holds.
 */
async function supportedScopes(env: Env): Promise<ReadonlySet<string> | null> {
	try {
		const resource = new URL(env.MCP_RESOURCE);
		const path = `/.well-known/oauth-protected-resource${resource.pathname.replace(/\/$/, "")}`;
		const response = await env.API.fetch(new URL(path, resource));
		if (!response.ok) return null;
		const { scopes_supported: scopes } = (await response.json()) as { scopes_supported?: unknown };
		return Array.isArray(scopes)
			? new Set(scopes.filter((scope): scope is string => typeof scope === "string"))
			: null;
	} catch {
		return null;
	}
}

export const escape = (text: unknown) =>
	String(text ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** What a page may add to the shell every page shares (`recordings.ts`'s do). */
export interface PageOptions {
	status?: number;
	/** A wider page than a form's, for a player or a table. */
	wide?: boolean;
	/** More of `<head>`, given the page's nonce: its own stylesheet and module script. */
	head?: (nonce: string) => string;
	/** CSP directives over the shell's own, by name. */
	directives?: Record<string, string>;
}

export function page(
	title: string,
	body: string,
	script = "",
	options: PageOptions = {},
): Response {
	const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	const directives: Record<string, string> = {
		"default-src": "'self'",
		"script-src": `'nonce-${nonce}'`,
		"style-src": "'unsafe-inline'",
		"img-src": "'self' https: data:",
		"form-action": "'self'",
		"frame-ancestors": "'none'",
		"base-uri": "'none'",
		...options.directives,
	};
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · plovent</title>
<style>
:root{color-scheme:light dark;--fg:#1b1f24;--muted:#5b6470;--line:#d5dae0;--bg:#fff;--accent:#2457d6;--danger:#b42318}
@media (prefers-color-scheme:dark){:root{--fg:#e6e9ee;--muted:#9aa4b0;--line:#343a42;--bg:#12151a;--accent:#7aa2ff;--danger:#ff8a80}}
body{font:16px/1.5 system-ui,sans-serif;color:var(--fg);background:var(--bg);margin:0;padding:24px 16px}
main{max-width:28rem;margin:0 auto}h1{font-size:1.4rem;margin:0 0 .25rem}p.lead{color:var(--muted);margin:0 0 1.5rem}
form,section{border:1px solid var(--line);border-radius:10px;padding:16px;margin:0 0 16px}
label{display:block;font-size:.9rem;margin:.5rem 0 .25rem}input[type=email],input[type=password],input[type=text]{width:100%;box-sizing:border-box;padding:.55rem .6rem;border:1px solid var(--line);border-radius:6px;background:transparent;color:inherit;font:inherit}
button{font:inherit;padding:.55rem .9rem;border-radius:6px;border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer;margin-top:.75rem}
button.secondary{background:transparent;color:var(--accent)}button.danger{border-color:var(--danger);background:transparent;color:var(--danger)}
.scope{display:flex;gap:.6rem;align-items:flex-start;margin:.5rem 0}.scope small{display:block;color:var(--muted)}
pre{white-space:pre-wrap;word-break:break-word;font-size:.8rem;margin:.25rem 0}blockquote{margin:.25rem 0;padding-left:.75rem;border-left:3px solid var(--line)}
table.changes{width:100%;border-collapse:collapse;font-size:.85rem}table.changes td,table.changes th{border-top:1px solid var(--line);padding:.3rem;vertical-align:top;text-align:left}
.error{color:var(--danger);min-height:1.5em}.muted{color:var(--muted);font-size:.9rem}code{font-size:.85em}
</style>${options.head?.(nonce) ?? ""}</head><body><main${options.wide ? ` class="wide"` : ""}>${body}<p class="error" id="error" role="alert"></p></main>
${script ? `<script nonce="${nonce}">${SHARED}${script}</script>` : ""}</body></html>`,
		{
			status: options.status ?? 200,
			headers: {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"x-frame-options": "DENY",
				"x-content-type-options": "nosniff",
				"content-security-policy": Object.entries(directives)
					.map(([name, value]) => `${name} ${value}`)
					.join("; "),
			},
		},
	);
}

/**
 * What every page's script shares: the signed authorization request, as the
 * OAuth provider's own client passes it on (only the signed parameters), a
 * POST to Better Auth, following where it says to go next, and WebAuthn's
 * JSON in and out.
 */
const SHARED = `
const signed = (() => { const p = new URLSearchParams(location.search); if (!p.has("sig")) return undefined;
  const names = new Set(p.getAll("ba_param")); const out = new URLSearchParams();
  for (const [k, v] of p) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v); return out.toString(); })();
const fail = (e) => { document.getElementById("error").textContent = e.message || String(e); };
async function call(path, body, method = "POST") {
  const r = await fetch("${BASE_PATH}" + path, method === "GET" ? { headers: { accept: "application/json" } } :
    { method, headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ ...body, ...(signed ? { oauth_query: signed } : {}) }) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || data.error_description || data.error || "That did not work (" + r.status + ")");
  return data;
}
const go = (data, fallback = "/account") => { location.href = data.url || data.redirect_uri || data.redirectTo || fallback; };
const b64u = { buf: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
  str: (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "") };
`;

/**
 * The sign-in page's script. A sign-in that one of this Worker's own pages
 * sent here goes back to it after (`next`): an approval page, or the
 * recordings' (`recordings.ts`), and nothing else, so the parameter sends no
 * one off the site.
 */
const signInScript = `
const next = (() => { const n = new URLSearchParams(location.search).get("next"); return n && /^\\/(approve\\?request=[0-9]+&project=[A-Za-z0-9_.%-]+|recordings(\\/[A-Za-z0-9-]{1,70})?(\\?project=[A-Za-z0-9_.%-]+)?)$/.test(n) ? n : null; })();
const on = (id, fn) => document.getElementById(id)?.addEventListener("submit", async (e) => { e.preventDefault(); try { await fn(new FormData(e.target)); } catch (err) { fail(err); } });
on("password", async (f) => go(await call("/sign-in/email", { email: f.get("email"), password: f.get("password") }), next || undefined));
on("token", async (f) => go(await call("/sign-in/api-token", { token: f.get("token") }), next || undefined));
on("access", async () => go(await call("/sign-in/social", { provider: "${ACCESS_PROVIDER}", callbackURL: next || "/account" })));
on("passkey", async () => {
  const o = await call("/passkey/generate-authenticate-options", null, "GET");
  const c = await navigator.credentials.get({ publicKey: { ...o, challenge: b64u.buf(o.challenge),
    allowCredentials: (o.allowCredentials || []).map((x) => ({ ...x, id: b64u.buf(x.id) })) } });
  const r = c.response;
  go(await call("/passkey/verify-authentication", { response: { id: c.id, rawId: b64u.str(c.rawId), type: c.type,
    authenticatorAttachment: c.authenticatorAttachment || undefined, response: { clientDataJSON: b64u.str(r.clientDataJSON),
    authenticatorData: b64u.str(r.authenticatorData), signature: b64u.str(r.signature), userHandle: r.userHandle ? b64u.str(r.userHandle) : undefined } } }));
});`;

export function signIn(env: Env): Response {
	const access = accessConfigured(env)
		? `<form id="access"><strong>Cloudflare Access</strong><p class="muted">Sign in with your organization's identity provider.</p><button>Continue with Cloudflare Access</button></form>`
		: "";
	return page(
		"Sign in",
		`<h1>Sign in</h1><p class="lead">to give an assistant access to this project's analytics.</p>
<form id="password"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username webauthn" required>
<label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" required><button>Sign in</button></form>
<form id="passkey"><strong>Passkey</strong><p class="muted">If you have added one to your account.</p><button class="secondary">Sign in with a passkey</button></form>
${access}
<form id="token"><strong>API token</strong><p class="muted">Sign in as a plovent API token: you can grant no more than it holds, for an hour at a time, and only while it lasts. It is checked, never stored. Not <code>ADMIN_TOKEN</code>: issue yourself a token with it.</p>
<label for="t">Token</label><input id="t" name="token" type="password" autocomplete="off" required><button class="secondary">Sign in with a token</button></form>`,
		signInScript,
	);
}

export async function consent(request: Request, env: Env, auth: Auth): Promise<Response> {
	const url = new URL(request.url);
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) return Response.redirect(new URL(`/sign-in${url.search}`, url).toString(), 302);
	// Signed in as an API token since revoked: their session went with it, so sign in again.
	const find = env.TOKENS ? tokenFinder(env.TOKENS) : null;
	if ((await recheckSignedIn(await auth.$context, session.user, find)) === "gone")
		return Response.redirect(new URL(`/sign-in${url.search}`, url).toString(), 302);
	const clientId = url.searchParams.get("client_id") ?? "";
	const client = (await auth.api
		.getOAuthClientPublic({ query: { client_id: clientId }, headers: request.headers })
		.catch(() => null)) as { client_name?: string; client_uri?: string } | null;
	if (!client)
		return page(
			"Unknown client",
			`<h1>Unknown client</h1><p class="lead">This request names no client this server knows.</p>`,
		);
	const allowed = new Set(parseScopes((session.user as { scopes?: string }).scopes));
	const requested = parseScopes(url.searchParams.get("scope"));
	// A parked product's scopes open nothing here: shown, and not grantable.
	const supported = await supportedScopes(env);
	const parked = (scope: string) =>
		supported !== null &&
		(API_SCOPES as readonly string[]).includes(scope) &&
		!supported.has(scope);
	// A client's id is the URL of its metadata document: its host is who is
	// asking. And whatever its name, the grant goes where `redirect_uri` says,
	// which is shown as it is: a page whose query was changed shows the
	// change, and its consent then fails the signature check.
	const from = clientId.startsWith("https://") ? new URL(clientId).host : clientId;
	const redirect = url.searchParams.get("redirect_uri") ?? "";
	let to = "an address this page cannot read";
	try {
		const host = new URL(redirect).hostname;
		to = ["127.0.0.1", "localhost", "[::1]"].includes(host)
			? "an app on this device"
			: new URL(redirect).host;
	} catch {
		// Shown as unreadable: the consent will fail anyway.
	}
	const row = (scope: string) => {
		const off = parked(scope);
		const may = allowed.has(scope) && !off;
		const state = !may ? "disabled" : TICKED.has(scope) ? "checked" : "";
		const why = off
			? " — this deployment parks it: offered where its PRODUCTS names the product"
			: may
				? ""
				: " — your sign-in may not grant this";
		return `<label class="scope"><input type="checkbox" name="scope" value="${escape(scope)}" ${state}>
<span><code>${escape(scope)}</code><small>${escape(DESCRIBED[scope])}${why}</small></span></label>`;
	};
	const shown = requested.filter((scope) => scope in DESCRIBED);
	const writing = (scope: string) => (WRITES as readonly string[]).includes(scope);
	const reads = shown.filter((scope) => !writing(scope) && scope !== FULL);
	// Full access only where the person's own role has it: otherwise not offered at all.
	const full = shown.includes(FULL) && allowed.has(FULL) ? row(FULL) : "";
	const people = reads
		.filter((scope) => !TICKED.has(scope))
		.map(row)
		.join("");
	const changes = shown
		.filter((scope) => writing(scope) && AGENT_WRITES.has(scope))
		.map(row)
		.join("");
	const owners = shown
		.filter((scope) => writing(scope) && !AGENT_WRITES.has(scope))
		.map(row)
		.join("");
	const rows =
		reads
			.filter((scope) => TICKED.has(scope))
			.map(row)
			.join("") +
		(changes
			? `<p><strong>Changes it may make</strong><br><small class="muted">On the agent template: flags and experiments, its own or those opened to it, widened a step at a time within this project's limits, rolled back by their guardrails, and every change recorded and reversible. Annotations add notes to charts. Insights and alerts watch this project's numbers. Descriptions, tags and verified marks on events and properties tell the next agent what they mean. A skill it writes for this project waits for a person with full access to approve it, and so does a destination it proposes, an alert's among them, or a change to where one sends; it may turn one off at once.</small></p>${changes}`
			: "") +
		(owners
			? `<p><strong>Surveys, early access features and cohorts</strong><br><small class="muted">Off unless you tick them. Held to this project's limits too: a change that widens whom their flags reach goes a step at a time where it has a percentage, and to a person to approve where it has none, such as launching a survey to everyone it targets, opening a feature to whoever opted in, or changing a cohort a running flag reads. Every change is recorded.</small></p>${owners}`
			: "") +
		(full
			? `<p><strong>Full access</strong><br><small class="muted">Off unless you tick it. With it, the assistant's changes to flags and experiments skip this project's limits and automatic rollback, as yours do.</small></p>${full}`
			: "") +
		(people
			? `<p><strong>People's data</strong><br><small class="muted">Rows of events and people, survey answers, logs, traces, prompts and SQL. Each goes to the assistant only if you tick it.</small></p>${people}`
			: "");
	const may = shown.some(writing)
		? "It can read, and make the changes you allow below."
		: "It can only read.";
	return page(
		"Allow access",
		`<h1>Allow ${escape(client.client_name ?? from)}?</h1>
<p class="lead">${escape(from)} asks to act as <strong>${escape(session.user.name)}</strong> on this project's analytics, and access goes to <strong>${escape(to)}</strong>. ${may}</p>
<form id="consent">${rows || `<p class="muted">It asks for nothing you can grant.</p>`}
<button>Allow</button> <button type="button" id="deny" class="danger">Deny</button></form>`,
		`
const form = document.getElementById("consent");
form.addEventListener("submit", async (e) => { e.preventDefault(); try {
  const scope = [...new FormData(form).getAll("scope")].join(" ");
  go(await call("/oauth2/consent", { accept: true, scope })); } catch (err) { fail(err); } });
document.getElementById("deny").addEventListener("click", async () => { try { go(await call("/oauth2/consent", { accept: false })); } catch (err) { fail(err); } });`,
	);
}

export async function account(request: Request, auth: Auth): Promise<Response> {
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) return Response.redirect(new URL("/sign-in", request.url).toString(), 302);
	const scopes = parseScopes((session.user as { scopes?: string }).scopes).filter(
		(s) => s !== OFFLINE,
	);
	const projects = parseProjects((session.user as { projects?: unknown }).projects);
	return page(
		"Account",
		`<h1>${escape(session.user.name)}</h1><p class="lead">${escape(session.user.email)}</p>
<section><strong>May grant</strong><p class="muted">${scopes.map((s) => `<code>${escape(s)}</code>`).join(", ") || "nothing"}</p></section>
<section><strong>Acts on</strong><p class="muted">${escape(describeProjects(projects))}</p></section>
<form id="add-passkey"><strong>Passkeys</strong><p class="muted">Sign in with your device instead of a password.</p><button class="secondary">Add a passkey</button></form>
<form id="sign-out"><button class="danger">Sign out</button></form>`,
		`
document.getElementById("add-passkey").addEventListener("submit", async (e) => { e.preventDefault(); try {
  const o = await call("/passkey/generate-register-options", null, "GET");
  const c = await navigator.credentials.create({ publicKey: { ...o, challenge: b64u.buf(o.challenge), user: { ...o.user, id: b64u.buf(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map((x) => ({ ...x, id: b64u.buf(x.id) })) } });
  const r = c.response;
  await call("/passkey/verify-registration", { response: { id: c.id, rawId: b64u.str(c.rawId), type: c.type,
    authenticatorAttachment: c.authenticatorAttachment || undefined, response: { clientDataJSON: b64u.str(r.clientDataJSON),
    attestationObject: b64u.str(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] } } });
  document.getElementById("error").textContent = "Passkey added."; } catch (err) { fail(err); } });
document.getElementById("sign-out").addEventListener("submit", async (e) => { e.preventDefault(); try { await call("/sign-out", {}); location.href = "/sign-in"; } catch (err) { fail(err); } });`,
	);
}

export function setup(): Response {
	// The presets that differ here: OAuth grants reads and its few writes, so `editor` and `admin`
	// give those, and full access (API.md §3.2).
	const presets = {
		viewer: oauthScopes(["viewer"]).scopes,
		analyst: oauthScopes(["analyst"]).scopes,
		agent: oauthScopes(["agent"]).scopes,
		editor: oauthScopes(["editor"]).scopes,
	};
	// The viewer's ticked to start: an account may grant people's data only where its maker says,
	// and full access only where it ticks it.
	const boxes = [...API_SCOPES, FULL]
		.map(
			(
				scope,
			) => `<label class="scope"><input type="checkbox" name="scopes" value="${scope}" ${presets.viewer.includes(scope) ? "checked" : ""}>
<span><code>${scope}</code><small>${escape(DESCRIBED[scope])}</small></span></label>`,
		)
		.join("");
	return page(
		"Make an account",
		`<h1>Make an account</h1><p class="lead">Accounts are made by whoever holds a token that may manage tokens, one with <code>token:write</code>. Not <code>ADMIN_TOKEN</code>, which is for emergencies: issue a token with it (<code>POST /v0/tokens</code>), and use that.</p>
<form id="make"><label for="admin">Token with <code>token:write</code></label><input id="admin" name="token" type="password" autocomplete="off" required>
<label for="name">Name</label><input id="name" name="name" type="text" required>
<label for="email">Email</label><input id="email" name="email" type="email" required>
<label for="pw">Password, at least 12 characters</label><input id="pw" name="password" type="password" autocomplete="new-password" minlength="12" required>
<label for="projects">Projects: blank for the one the token acts on, the default unless it is limited to others; ids separated by spaces, or <code>*</code> for every one</label><input id="projects" name="projects" type="text" autocomplete="off">
<p><strong>May grant</strong> <button type="button" class="secondary" data-preset="viewer">Viewer</button> <button type="button" class="secondary" data-preset="analyst">Analyst</button> <button type="button" class="secondary" data-preset="agent">Agent</button> <button type="button" class="secondary" data-preset="editor">Editor, full access</button></p>${boxes}<button>Make the account</button></form>`,
		`
const form = document.getElementById("make");
const PRESETS = ${JSON.stringify(presets)};
for (const button of document.querySelectorAll("[data-preset]")) button.addEventListener("click", () => {
  const scopes = PRESETS[button.dataset.preset];
  for (const box of form.querySelectorAll('input[name="scopes"]')) box.checked = scopes.includes(box.value);
});
form.addEventListener("submit", async (e) => { e.preventDefault(); const f = new FormData(form); try {
  const made = await call("/accounts", { token: f.get("token"), name: f.get("name"), email: f.get("email"), password: f.get("password"), scopes: f.getAll("scopes"), ...(String(f.get("projects") || "").trim() ? { projects: String(f.get("projects")).trim().split(" ").filter(Boolean) } : {}) });
  form.reset(); document.getElementById("error").textContent = "Made " + made.user.email + ". They can sign in now."; } catch (err) { fail(err); } });`,
	);
}
