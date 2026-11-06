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
import {
	API_SCOPES,
	APP_WRITES,
	FULL,
	OFFLINE,
	oauthScopes,
	parseScopes,
	WRITES,
} from "./scopes.ts";
import { notSetUp, recoveryLinkMadeOf, SET_UP, setUp, waysIn } from "./owner-link.ts";
import { mailerOf } from "./notify.ts";
import { recoveringOf } from "./recovery.ts";
import { recheckSignedIn, signedInTokenOf } from "./token-sign-in.ts";

const DESCRIBED: Record<string, string> = {
	...Object.fromEntries(API_SCOPES.map((scope) => [scope, DESCRIPTIONS[scope]])),
	[FULL]:
		"Full access: what it changes of flags and experiments, and of whom they reach, skips this project's rollout limits and automatic guardrail rollback, and it may approve change requests. Leave it unticked for an agent",
	[OFFLINE]: "Stay connected: renew access without signing in again",
};

/**
 * What `/setup` describes besides: the app's own writes, which a cap may
 * hold and consent never shows, as no assistant is granted them.
 */
const SETUP_DESCRIBED: Record<string, string> = {
	...DESCRIBED,
	...Object.fromEntries(
		APP_WRITES.map((scope) => [
			scope,
			`${DESCRIPTIONS[scope]}. In the app only, never granted to an assistant: with both, issuing and revoking the project's proxy secrets`,
		]),
	),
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

/**
 * The shell every page shares, dressed as the app (`apps/app`): its colours
 * and type are Kumo's, from the app's stylesheet (`index.ts`). Kumo turns
 * dark by the app's `data-mode`, set by script, and some of these pages run
 * none, so the dark colours are Kumo's own, copied under the system's
 * preference.
 */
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
		// The app's stylesheet, for its colours and type (`index.ts`), and each page's own.
		"style-src": "'self' 'unsafe-inline'",
		"img-src": "'self' https: data:",
		"form-action": "'self'",
		"frame-ancestors": "'none'",
		"base-uri": "'none'",
		...options.directives,
	};
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · Plovent</title><meta name="plovent-page">
<style>
:root{color-scheme:light dark;--bg:var(--color-kumo-canvas,#f7f7f8);--card:var(--color-kumo-base,#fff);--line:var(--color-kumo-line,#d9d9de);--hair:var(--color-kumo-hairline,#e7e7ea);--fg:var(--text-color-kumo-default,#262626);--strong:var(--text-color-kumo-strong,#111);--muted:var(--text-color-kumo-subtle,#6b6b70);--brand:var(--color-kumo-brand,#0051c3);--brand-hover:var(--color-kumo-brand-hover,#003d93);--focus:var(--color-kumo-focus,#0051c3);--danger:var(--text-color-kumo-danger,#c5221f);--control:var(--color-kumo-control,#fff);--fill:var(--color-kumo-fill-hover,#f0f0f2);--link:var(--text-color-kumo-link,var(--brand));--warn-bg:var(--color-kumo-warning-tint,#fff4e5);--warn:var(--text-color-kumo-warning,#8a4b00);--ease:cubic-bezier(.23,1,.32,1)}
@media (prefers-color-scheme:dark){:root{--bg:oklch(10% 0 0);--card:oklch(17% 0 0);--line:oklch(32% 0 0);--hair:oklch(26.9% 0 0);--fg:oklch(97% 0 0);--strong:oklch(98.5% 0 0);--muted:oklch(70.8% 0 0);--brand:oklch(51.948% .2324 260);--brand-hover:oklch(48.8% .243 264.376);--focus:oklch(93.5% 0 0);--danger:oklch(70.4% .191 22.216);--control:oklch(21% .006 285.885);--fill:oklch(37.1% 0 0);--link:oklch(70.7% .165 254.624);--warn-bg:oklch(35.3% .079 65/.37);--warn:oklch(75% .183 55.934)}}
*{box-sizing:border-box}
body{margin:0;min-height:100svh;background:var(--bg);color:var(--fg);font:14px/1.5 var(--font-sans,ui-sans-serif,system-ui,sans-serif);-webkit-font-smoothing:antialiased;padding:max(48px,12svh) 16px 48px}
main{max-width:380px;margin:0 auto}main.wide{max-width:720px}
.brand{display:flex;align-items:center;gap:10px;margin:0 0 28px;color:var(--strong);font-weight:600;font-size:15px;text-decoration:none;width:max-content}.brand img{width:28px;height:28px}
h1{font-size:20px;line-height:1.3;font-weight:600;letter-spacing:-.01em;color:var(--strong);margin:0 0 4px}
p.lead{color:var(--muted);margin:0 0 20px}
form,section,.card{background:var(--card);border:1px solid var(--hair);border-radius:12px;padding:20px;margin:0 0 12px;box-shadow:0 1px 2px rgb(0 0 0/.04)}
.card form{background:none;border:0;border-radius:0;padding:0;margin:0;box-shadow:none}
strong{color:var(--strong);font-weight:600}
label{display:block;font-size:13px;font-weight:500;color:var(--strong);margin:14px 0 6px}label:first-of-type{margin-top:0}
input[type=email],input[type=password],input[type=text]{display:block;width:100%;height:36px;padding:0 10px;border:1px solid var(--line);border-radius:8px;background:var(--control);color:inherit;font:inherit;transition:border-color .15s,box-shadow .15s}
input:focus-visible{outline:none;border-color:var(--focus);box-shadow:0 0 0 3px color-mix(in oklab,var(--focus) 22%,transparent)}
button{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:36px;padding:0 14px;margin-top:16px;font:inherit;font-weight:500;border-radius:8px;border:1px solid transparent;background:var(--brand);color:#fff;cursor:pointer;transition:background-color .15s,border-color .15s,transform .16s var(--ease)}
button:active{transform:scale(.97)}button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
button.secondary{background:var(--card);color:var(--strong);border-color:var(--line)}
button.danger{background:transparent;color:var(--danger);border-color:color-mix(in oklab,var(--danger) 40%,transparent)}
@media (hover:hover){button:hover{background:var(--brand-hover)}button.secondary:hover{background:var(--fill)}button.danger:hover{background:color-mix(in oklab,var(--danger) 8%,transparent)}}
.full,.card form button{width:100%}
.or{display:flex;align-items:center;gap:12px;margin:16px 0 0;color:var(--muted);font-size:12px}.or::before,.or::after{content:"";flex:1;height:1px;background:var(--hair)}
details{margin:16px 0 0}summary{cursor:pointer;color:var(--muted);font-size:13px;width:max-content;list-style:none}summary::-webkit-details-marker{display:none}details[open] summary,summary:hover{color:var(--strong)}details form{margin-top:12px}
a{color:var(--link)}
.scope{display:flex;gap:.6rem;align-items:flex-start;margin:.5rem 0}.scope small{display:block;color:var(--muted)}
pre{white-space:pre-wrap;word-break:break-word;font-size:12px;margin:.25rem 0}blockquote{margin:.25rem 0;padding-left:.75rem;border-left:3px solid var(--line)}
table.changes{width:100%;border-collapse:collapse;font-size:13px}table.changes td,table.changes th{border-top:1px solid var(--hair);padding:.3rem;vertical-align:top;text-align:left}
.notice{background:var(--warn-bg);color:var(--warn);border-radius:10px;padding:10px 12px;margin:0 0 12px;font-size:13px}
.sep{height:1px;background:var(--hair);margin:20px -20px}
.row{display:flex;gap:8px;align-items:center;justify-content:space-between;margin-top:16px}.row form{background:none;border:0;padding:0;margin:0;box-shadow:none}.row button{margin:0}
[hidden]{display:none!important}a.button{display:inline-flex;align-items:center;height:36px;padding:0 14px;border-radius:8px;background:var(--brand);color:#fff;text-decoration:none;font-weight:500;transition:background-color .15s,transform .16s var(--ease)}a.button:active{transform:scale(.97)}a.button.secondary{background:var(--card);color:var(--strong);border:1px solid var(--line)}
@media (hover:hover){a.button:hover{background:var(--brand-hover)}a.button.secondary:hover{background:var(--fill)}}
.scopes{line-height:1.9;margin:8px 0 0}
.error{color:var(--danger);min-height:1.5em;font-size:13px;margin:8px 0 0}.muted{color:var(--muted);font-size:13px;margin:4px 0 0}code{font-family:var(--font-mono,ui-monospace,monospace);font-size:.85em}
</style>${options.head?.(nonce) ?? ""}</head><body><main${options.wide ? ` class="wide"` : ""}><a class="brand" href="/"><img src="/mark.png" alt="">Plovent</a>${body}<p class="error" id="error" role="alert"></p></main>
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
const go = (data, fallback = "/") => { location.href = data.url || data.redirect_uri || data.redirectTo || fallback; };
const b64u = { buf: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
  str: (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "") };
`;

/**
 * The sign-in page's script. A sign-in that one of this Worker's own pages
 * sent here goes back to it after (`next`): an approval page, the
 * recordings' (`recordings.ts`) or one of the app's (`app.ts`), and nothing
 * else, so the parameter sends no one off the site. Otherwise, the app.
 */
const signInScript = `
const next = (() => { const n = new URLSearchParams(location.search).get("next"); return n && /^\\/(approve\\?request=[0-9]+&project=[A-Za-z0-9_.%-]+|recordings(\\/[A-Za-z0-9-]{1,70})?(\\?project=[A-Za-z0-9_.%-]+)?|([A-Za-z0-9_-]+(\\/[A-Za-z0-9_-]+)*)?(\\?[A-Za-z0-9_.%=&-]*)?)$/.test(n) ? n : null; })();
const on = (id, fn) => document.getElementById(id)?.addEventListener("submit", async (e) => { e.preventDefault(); try { await fn(new FormData(e.target)); } catch (err) { fail(err); } });
on("password", async (f) => go(await call("/sign-in/email", { email: f.get("email"), password: f.get("password") }), next || undefined));
on("token", async (f) => go(await call("/sign-in/api-token", { token: f.get("token") }), next || undefined));
on("email-link", async (f) => { await call("/sign-in/email-link", { email: f.get("email") }); document.getElementById("link-sent").hidden = false; });
on("recover", async (f) => { await call("/sign-in/recovery-code", { email: f.get("email"), code: f.get("code") }); location.href = "/account"; });
on("access", async () => go(await call("/sign-in/social", { provider: "${ACCESS_PROVIDER}", callbackURL: next || "/" })));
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
		? `<form id="access"><button class="secondary">Continue with Cloudflare Access</button></form>`
		: "";
	return page(
		"Sign in",
		`<h1>Sign in</h1><p class="lead">${escape(new URL(env.AUTH_URL).host)}</p>
<div class="card"><form id="password"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username webauthn" required>
<label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" required><button>Sign in</button></form>
<div class="or">or</div>
<form id="passkey"><button class="secondary">Sign in with a passkey</button></form>
${access}</div>
<details><summary>Sign in with an API token</summary>
<form id="token"><label for="t">API token</label><input id="t" name="token" type="password" autocomplete="off" required><p class="muted">Checked, never stored. You can grant only what it holds, while it lasts. Not <code>ADMIN_TOKEN</code>.</p><button class="secondary full">Sign in with the token</button></form></details>
<details><summary>Lost your passkey or password?</summary>${
			mailerOf(env)
				? `<form id="email-link"><label for="le">Email</label><input id="le" name="email" type="email" autocomplete="username" required><p class="muted">We'll email you a link that signs you in once. Then add a passkey, or set a new password.</p><button class="secondary full">Email me a sign-in link</button></form>
<p id="link-sent" class="notice" role="status" hidden>If that's an account here, a link is on its way. It works for fifteen minutes.</p>
<div class="or">or</div>`
				: ""
		}
<form id="recover"><label for="re">Email</label><input id="re" name="email" type="email" autocomplete="username" required><label for="rc">Recovery code</label><input id="rc" name="code" type="text" autocomplete="one-time-code" spellcheck="false" required><p class="muted">If you made recovery codes, each signs in once.${mailerOf(env) ? "" : " Lost them too? Whoever runs this deployment can make you a recovery link."}</p><button class="secondary full">Sign in with the code</button></form></details>`,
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
	// No assistant is let in by someone who can't sign in again yet (`notSetUp`).
	if (await notSetUp(await auth.$context, session.user))
		return Response.redirect(new URL(SET_UP, url).toString(), 302);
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

/**
 * What a page still asks before the person may go on (`setUp`): a way in.
 * A passkey's or a password's script says it is done; the notice goes, and
 * Open Plovent shows.
 */
const READY = `
const done = () => { document.getElementById("no-way-in")?.remove(); document.getElementById("open")?.removeAttribute("hidden"); };`;

/** Adding a passkey, from a form `#add-passkey`: the account page's, and the welcome page's. */
const ADD_PASSKEY = `
document.getElementById("add-passkey").addEventListener("submit", async (e) => { e.preventDefault(); try {
  const o = await call("/passkey/generate-register-options", null, "GET");
  const c = await navigator.credentials.create({ publicKey: { ...o, challenge: b64u.buf(o.challenge), user: { ...o.user, id: b64u.buf(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map((x) => ({ ...x, id: b64u.buf(x.id) })) } });
  const r = c.response;
  await call("/passkey/verify-registration", { response: { id: c.id, rawId: b64u.str(c.rawId), type: c.type,
    authenticatorAttachment: c.authenticatorAttachment || undefined, response: { clientDataJSON: b64u.str(r.clientDataJSON),
    attestationObject: b64u.str(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] } } });
  document.querySelector("#add-passkey .muted").textContent = "Passkey added.";
  done(); } catch (err) { fail(err); } });`;

/**
 * A password, from a form `#set-password`: the welcome page's, and the
 * account page's, for a person without one, or replacing the one they
 * forgot, signed in to recover (`recovery.ts`).
 */
const passwordForm = (replace = false) =>
	`<form id="set-password"><strong>Password</strong>${replace ? `<p class="muted">You signed in to recover: replace the password you forgot. Your other sessions are signed out.</p>` : ""}<label for="pw">New password, 12 characters or more</label><input id="pw" name="password" type="password" autocomplete="new-password" minlength="12" required><button class="secondary">${replace ? "Replace password" : "Set password"}</button></form>`;
const SET_PASSWORD_FORM = passwordForm();
const SET_PASSWORD = `
document.getElementById("set-password").addEventListener("submit", async (e) => { e.preventDefault(); try {
  const r = await call("/password", { password: new FormData(e.target).get("password") });
  e.target.replaceChildren(Object.assign(document.createElement("p"), { textContent: r.replaced ? "Password replaced. Your other sessions are signed out." : "Password set." }));
  done();
} catch (err) { fail(err); } });`;

/**
 * Recovery codes, from a form `#recovery-codes`: the welcome page's, and the
 * account page's. Made at once, shown once, to copy or download; made again,
 * the old are spent.
 */
const recoveryForm = (left: number) =>
	`<form id="recovery-codes"><strong>Recovery codes</strong><p class="muted">${left === 0 ? "None yet. Each signs you in once if you lose your passkey or password." : left === 1 ? "One left." : `${left} left, each signing in once.`}</p><button class="secondary">${left === 0 ? "Make recovery codes" : "Make new codes"}</button></form>
<div id="codes" hidden><p class="notice" role="status">Save these now, somewhere apart from this device. They're shown only once.</p><pre id="code-list"></pre><div class="row"><button type="button" id="copy-codes" class="secondary">Copy</button><button type="button" id="save-codes" class="secondary">Download</button></div></div>`;
const RECOVERY_CODES = `
document.getElementById("recovery-codes").addEventListener("submit", async (e) => { e.preventDefault(); try {
  const { codes } = await call("/recovery-codes", {});
  const text = codes.join("\\n");
  document.getElementById("code-list").textContent = text;
  document.getElementById("codes").hidden = false;
  document.querySelector("#recovery-codes .muted").textContent = codes.length + " made just now. Making new ones spends these.";
  document.querySelector("#recovery-codes button").textContent = "Make new codes";
  document.getElementById("copy-codes").onclick = () => navigator.clipboard.writeText(text);
  document.getElementById("save-codes").onclick = () => {
    const a = Object.assign(document.createElement("a"), { download: "plovent-recovery-codes-" + location.host + ".txt",
      href: URL.createObjectURL(new Blob(["Plovent recovery codes for " + location.host + "\\n\\n" + text + "\\n"], { type: "text/plain" })) });
    a.click(); URL.revokeObjectURL(a.href); };
  } catch (err) { fail(err); } });`;

/**
 * Where the owner's link lands (`owner-link.ts`): its code, from the
 * fragment, spent at once and wiped from the address once the Worker has
 * answered, signing them in; then a passkey or a password, as the link signs
 * in once, and on to the app. A link opened without its fragment, as some
 * apps open links, says so rather than that it was used; one the Worker
 * never answered keeps its code, to try again.
 */
export function welcome(): Response {
	return page(
		"Welcome",
		`<div id="signing-in"><h1>Signing you in</h1></div>
<div id="spent" hidden><h1>This link has been used or has expired</h1><p class="lead">Each link signs in once, within fifteen minutes. <a href="/sign-in">Sign in</a>, or open the dashboard again from the install.</p></div>
<div id="no-code" hidden><h1>This link arrived without its code</h1><p class="lead">Whatever opened it dropped the part after the #. Paste the whole link into your browser's address bar.</p></div>
<div id="unanswered" hidden><h1>Couldn't sign you in</h1><p class="lead">The link wasn't used, so it still works.</p><div class="row"><span></span><button id="again">Try again</button></div></div>
<div id="welcome" hidden><h1>Welcome, <span id="name"></span></h1><p class="lead">This link worked once. Add a passkey or a password to sign in again, then go on. Recovery codes sign you in if you ever lose both.</p>
<div class="card"><form id="add-passkey"><strong>Passkey</strong><p class="muted">Sign in with your device.</p><button>Add a passkey</button></form>
<div class="sep"></div>${passwordForm()}<div class="sep"></div>${recoveryForm(0)}</div>
<div class="row"><span></span><a id="open" class="button" href="/" hidden>Open Plovent</a></div></div>`,
		`
const code = location.hash.slice(1);
const show = (id) => { for (const part of ["signing-in", "spent", "no-code", "unanswered", "welcome"]) document.getElementById(part).hidden = part !== id; };
document.getElementById("again").addEventListener("click", () => location.reload());
(async () => {
  if (!code) return show("no-code");
  let r;
  try {
    r = await fetch("${BASE_PATH}/sign-in/owner-link", { method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ code }) });
  } catch { return show("unanswered"); }
  if (r.status >= 500) return show("unanswered");
  history.replaceState(null, "", location.pathname);
  if (!r.ok) return show("spent");
  const { user } = await r.json();
  document.getElementById("name").textContent = user.name;
  show("welcome");
})();
${READY}
${ADD_PASSKEY}
${SET_PASSWORD}
${RECOVERY_CODES}`,
	);
}

export async function account(request: Request, auth: Auth): Promise<Response> {
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) return Response.redirect(new URL("/sign-in", request.url).toString(), 302);
	const scopes = parseScopes((session.user as { scopes?: string }).scopes).filter(
		(s) => s !== OFFLINE,
	);
	const projects = parseProjects((session.user as { projects?: unknown }).projects);
	// People signed in as a token sign in again with it; anyone else, by their own ways in.
	const asToken = signedInTokenOf(session.user.email) !== null;
	const context = await auth.$context;
	const ways = asToken ? null : await waysIn(context, session.user.id);
	const notSet = ways !== null && !setUp(ways);
	// Signed in to recover (`recovery.ts`): the password forgotten may be replaced.
	const marker = ways?.password
		? await context.internalAdapter.findVerificationValue(recoveringOf(session.session.id))
		: null;
	const recovering = marker !== null && new Date(marker.expiresAt).getTime() > Date.now();
	// A recovery link made for the account in the last thirty days (`owner-link.ts`).
	const linked = ways
		? await context.internalAdapter.findVerificationValue(recoveryLinkMadeOf(session.user.id))
		: null;
	const linkedAt =
		linked && new Date(linked.expiresAt).getTime() > Date.now()
			? new Intl.DateTimeFormat("en", {
					dateStyle: "medium",
					timeStyle: "short",
					timeZone: "UTC",
				}).format(new Date(linked.value))
			: null;
	const { name, email } = session.user;
	const passkeys = ways?.passkeys ?? 0;
	const password = !ways?.password
		? SET_PASSWORD_FORM
		: recovering
			? passwordForm(true)
			: `<strong>Password</strong><p class="muted">Set.</p>`;
	return page(
		"Account",
		`<h1>${escape(name)}</h1><p class="lead">${name === email ? "Your account" : escape(email)}</p>
${
	notSet
		? `<p id="no-way-in" class="notice" role="status">You can't sign in again yet. Add a passkey or a password to go on.</p>`
		: ""
}${
			linkedAt
				? `<p id="recovery-link-made" class="notice">A recovery link was made for this account on ${linkedAt} UTC. If you didn't ask for one, tell whoever runs this deployment.</p>`
				: ""
		}
${
	ways
		? `<div class="card"><form id="add-passkey"><strong>Passkey</strong><p class="muted">${passkeys === 0 ? "Sign in with your device." : passkeys === 1 ? "One added." : `${passkeys} added.`}</p><button class="secondary">Add a passkey</button></form>
<div class="sep"></div>${password}${ways.access ? "" : `<div class="sep"></div>${recoveryForm(ways.recoveryCodes)}`}</div>`
		: `<form id="add-passkey"><strong>Passkey</strong><p class="muted">Sign in with your device.</p><button class="secondary">Add a passkey</button></form>`
}
<div class="card"><strong>Acts on</strong><p class="muted">${escape(describeProjects(projects))}</p>
<details><summary>May grant ${scopes.length === 1 ? "one scope" : `${scopes.length} scopes`}</summary><p class="muted scopes">${scopes.map((s) => `<code>${escape(s)}</code>`).join(" ") || "nothing"}</p></details></div>
<div class="row"><a id="open" class="button secondary" href="/"${notSet ? " hidden" : ""}>Open Plovent</a><form id="sign-out"><button class="danger">Sign out</button></form></div>`,
		`
${READY}
${ADD_PASSKEY}
${ways && (!ways.password || recovering) ? SET_PASSWORD : ""}
${ways && !ways.access ? RECOVERY_CODES : ""}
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
	const boxes = [...API_SCOPES, FULL, ...APP_WRITES]
		.map(
			(
				scope,
			) => `<label class="scope"><input type="checkbox" name="scopes" value="${scope}" ${presets.viewer.includes(scope) ? "checked" : ""}>
<span><code>${scope}</code><small>${escape(SETUP_DESCRIBED[scope] ?? "")}</small></span></label>`,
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
