/**
 * Sets up Cloudflare Access as a way to sign in to a deployment's auth Worker
 * (API.md §9), for a self-hosted deployment:
 * - an Access for SaaS OIDC application whose redirect URL is the Worker's
 *   callback, passing on IdP groups (which the Worker turns into scopes with
 *   `ACCESS_GROUP_SCOPES`, and projects with `ACCESS_GROUP_PROJECTS`), and
 *   issuing refresh tokens (with which the Worker asks Access again at every
 *   refresh of its own);
 * - a reusable policy saying who may sign in, by email or email domain;
 * - One-time PIN as a login method, if the account has none: Access emails a
 *   code, so it needs nothing else set up;
 * - and the application's discovery URL, client id and secret on the Worker,
 *   as its secrets `ACCESS_DISCOVERY_URL`, `ACCESS_CLIENT_ID` and
 *   `ACCESS_CLIENT_SECRET`.
 *
 * Then it checks that Access publishes the application's OIDC configuration,
 * and that the Worker sends people to it. Run again, it changes only what
 * differs: to change who may sign in, run it with the new list. It never
 * prints a secret.
 *
 *   node --experimental-strip-types scripts/setup-access.ts \
 *     --allow-email you@example.com [--allow-email ...] [--allow-domain example.com ...] \
 *     [--config apps/auth/wrangler.jsonc] [--token-file <file>] [--recreate | --remove] [--dry-run]
 *
 * with CLOUDFLARE_ACCOUNT_ID in the environment or in .env, and a Cloudflare
 * API token, from --token-file or CLOUDFLARE_API_TOKEN, holding on that
 * account "Access: Apps and Policies Write" and "Access: Organizations,
 * Identity Providers, and Groups Read" (Write, if it has no login method
 * yet). Wrangler puts the secrets, signed in as it always is.
 *
 * - `--recreate` replaces the application, which changes its client id. It is
 *   the only way to a new secret: Access returns an application's client
 *   secret once, when it is made, and its API has no way to read or rotate it
 *   after (Cloudflare's API schema, read 2026-09-28).
 * - `--remove` deletes the application and the policy, and the three secrets
 *   from the Worker. The organization and its login methods stay.
 * - `--dry-run` reads everything and says what it would change.
 *
 * What it cannot do is turn Zero Trust on. That is once per account, in the
 * dashboard: a team name, and a plan (Free covers 50 people).
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { accountId } from "./r2-sql-direct.ts";

/** The auth Worker's name for Access (`apps/auth/src/auth.ts`), and so its callback's. */
export const PROVIDER = "cloudflare-access";
export const SECRETS = [
	"ACCESS_DISCOVERY_URL",
	"ACCESS_CLIENT_ID",
	"ACCESS_CLIENT_SECRET",
] as const;

/**
 * What the Worker asks Access for (`auth.ts`), which the application must
 * allow: `groups` too, since a person's scopes follow their IdP groups.
 */
const SCOPES = ["openid", "email", "profile", "groups"];
/**
 * The Worker sends a PKCE challenge, and its secret too; and it keeps
 * Access's refresh token, to ask Access again at each refresh of its own.
 */
const GRANTS = ["authorization_code_with_pkce", "refresh_tokens"];
/**
 * As long as the Worker's own refresh tokens last (Better Auth's default).
 * Access's session length, set for the organization, bounds it anyway.
 */
const REFRESH_LIFETIME = "30d";

/** A policy's fields besides who it lets in, kept as they are when that changes. */
const POLICY_KEPT = [
	"approval_groups",
	"approval_required",
	"exclude",
	"isolation_required",
	"mfa_config",
	"purpose_justification_prompt",
	"purpose_justification_required",
	"require",
	"session_duration",
] as const;

// ---------------------------------------------------------------------------
// Cloudflare's API, as far as Access goes.

type Rule = { email: { email: string } } | { email_domain: { domain: string } } | object;

interface Policy {
	id: string;
	name: string;
	decision: string;
	include: Rule[];
	[field: string]: unknown;
}

interface App {
	id: string;
	name: string;
	type: string;
	saas_app?: {
		auth_type?: string;
		client_id?: string;
		client_secret?: string;
		redirect_uris?: string[];
		grant_types?: string[];
		scopes?: string[];
	};
	policies?: Array<{ id: string }>;
}

export class CloudflareError extends Error {
	status: number;
	codes: number[];
	constructor(status: number, errors: Array<{ code: number; message: string }>, what: string) {
		super(`${what}: ${status} ${errors.map((e) => `${e.code} ${e.message}`).join("; ")}`);
		this.status = status;
		this.codes = errors.map((e) => e.code);
	}
}

export interface Cloudflare {
	get<T>(path: string): Promise<T>;
	list<T>(path: string): Promise<T[]>;
	post<T>(path: string, body: unknown): Promise<T>;
	put<T>(path: string, body: unknown): Promise<T>;
	delete(path: string): Promise<void>;
}

/** The account's Access API, as `token`. */
export function cloudflare(account: string, token: string, fetcher = fetch): Cloudflare {
	const base = `https://api.cloudflare.com/client/v4/accounts/${account}/access`;
	async function call<T>(method: string, path: string, body?: unknown) {
		const response = await fetcher(`${base}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const answer = (await response.json().catch(() => null)) as {
			success?: boolean;
			errors?: Array<{ code: number; message: string }>;
			result: T;
			result_info?: { total_pages?: number };
		} | null;
		if (!response.ok || !answer?.success)
			throw new CloudflareError(response.status, answer?.errors ?? [], `${method} ${path}`);
		return answer;
	}
	return {
		get: async (path) => (await call("GET", path)).result as never,
		async list<T>(path: string) {
			const all: T[] = [];
			for (let page = 1; ; page++) {
				const answer = await call<T[]>("GET", `${path}?page=${page}&per_page=50`);
				all.push(...(answer.result ?? []));
				const pages = answer.result_info?.total_pages;
				if (pages === undefined ? (answer.result ?? []).length < 50 : page >= pages) return all;
			}
		},
		post: async (path, body) => (await call("POST", path, body)).result as never,
		put: async (path, body) => (await call("PUT", path, body)).result as never,
		delete: async (path) => {
			await call("DELETE", path);
		},
	};
}

// ---------------------------------------------------------------------------
// What is set up.

export interface Options {
	/** The auth Worker's name, and its origin. */
	worker: string;
	authUrl: string;
	/** Who may sign in. Neither given leaves an existing policy as it is. */
	emails: string[];
	domains: string[];
	recreate?: boolean;
	remove?: boolean;
	dryRun?: boolean;
}

export interface Io {
	cf: Cloudflare;
	/** For Access's discovery document, and the Worker's sign-in. */
	fetch: typeof fetch;
	/** The Worker's secrets: their names, and a change to some (`null` deletes). */
	secrets: {
		names(): Promise<string[]>;
		put(values: Record<string, string | null>): Promise<void>;
	};
	log(line: string): void;
	wait(ms: number): Promise<void>;
}

/** A reason to stop that is the operator's to fix, said as it is. */
export class Refusal extends Error {}

const NO_ZERO_TRUST =
	"This account has no Zero Trust organization yet. Turn it on once in the dashboard " +
	"(https://one.dash.cloudflare.com: choose a team name, and a plan; Free covers 50 people), " +
	"then run this again.";

export const callbackOf = (authUrl: string) => `${authUrl}/api/auth/callback/${PROVIDER}`;
export const policyNameOf = (worker: string) => `plovent: ${worker}`;
export const appNameOf = (authUrl: string) => `plovent (${new URL(authUrl).host})`;
export const issuerOf = (authDomain: string, clientId: string) =>
	`https://${authDomain}/cdn-cgi/access/sso/oidc/${clientId}`;

/** Who a policy lets in, as the flags say it. */
export function rulesOf(emails: string[], domains: string[]): Rule[] {
	return [
		...emails.map((email) => ({ email: { email } })),
		...domains.map((domain) => ({ email_domain: { domain } })),
	];
}

const said = (rule: Rule) =>
	"email" in rule
		? (rule as { email: { email: string } }).email.email
		: "email_domain" in rule
			? `anyone @${(rule as { email_domain: { domain: string } }).email_domain.domain}`
			: JSON.stringify(rule);
const sameRules = (a: Rule[], b: Rule[]) =>
	JSON.stringify(a.map(said).sort()) === JSON.stringify(b.map(said).sort());

/** A reusable policy letting `include` in, keeping an existing one's other settings. */
export function policyBody(name: string, include: Rule[], existing?: Policy) {
	const kept = Object.fromEntries(
		POLICY_KEPT.filter((key) => existing?.[key] !== undefined).map((key) => [key, existing?.[key]]),
	);
	return { ...kept, name, decision: "allow", include };
}

/** The Access for SaaS application: OIDC, back to the callback, behind the policy. */
export function appBody(name: string, callback: string, policyId: string) {
	return {
		name,
		type: "saas",
		// A tile would lead nowhere: people arrive from the sign-in page.
		app_launcher_visible: false,
		saas_app: {
			auth_type: "oidc",
			redirect_uris: [callback],
			grant_types: GRANTS,
			scopes: SCOPES,
			refresh_token_options: { lifetime: REFRESH_LIFETIME },
		},
		policies: [{ id: policyId, precedence: 1 }],
	};
}

/** How an application differs from what this sets up, if it does. */
function drift(app: App, policyId: string | undefined): string[] {
	const saas = app.saas_app ?? {};
	return [
		...GRANTS.filter((g) => !saas.grant_types?.includes(g)).map((g) => `its grant types lack ${g}`),
		...SCOPES.filter((s) => !saas.scopes?.includes(s)).map((s) => `it does not offer ${s}`),
		...(policyId && app.policies?.some((p) => p.id === policyId)
			? []
			: ["the policy is not on it"]),
	];
}

/** The Access application the Worker sends people to, by its authorization URL: or why none. */
async function workerSendsTo(authUrl: string, fetcher: typeof fetch): Promise<URL | string> {
	try {
		const response = await fetcher(`${authUrl}/api/auth/sign-in/social`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: authUrl },
			body: JSON.stringify({ provider: PROVIDER, callbackURL: "/account" }),
		});
		const body = (await response.json().catch(() => ({}))) as { url?: string; message?: string };
		if (response.ok && body.url) return new URL(body.url);
		return `it answered ${response.status}${body.message ? `: ${body.message}` : ""}`;
	} catch (error) {
		return `it could not be reached: ${(error as Error).message}`;
	}
}

/** Tries `check` until it is true, for a minute: a new application, or secret, takes a moment. */
async function eventually(io: Io, check: () => Promise<boolean>): Promise<boolean> {
	for (let attempt = 0; attempt < 12; attempt++) {
		if (await check()) return true;
		await io.wait(5_000);
	}
	return check();
}

export async function setUpAccess(options: Options, io: Io): Promise<void> {
	const { cf, log } = io;
	const dry = options.dryRun === true;
	/** A change: said, and made unless this is a dry run. */
	async function change<T>(what: string, make: () => Promise<T>): Promise<T | undefined> {
		log(`${dry ? "would " : ""}${what}`);
		return dry ? undefined : make();
	}
	const callback = callbackOf(options.authUrl);
	const policyName = policyNameOf(options.worker);

	const organization = await cf
		.get<{ auth_domain?: string } | null>("/organizations")
		.catch((error: unknown) => {
			if (error instanceof CloudflareError && error.status === 404) return null;
			throw error;
		});
	if (!organization?.auth_domain) throw new Refusal(NO_ZERO_TRUST);
	const authDomain = organization.auth_domain;
	log(`Zero Trust organization: ${authDomain}`);

	const apps = (await cf.list<App>("/apps")).filter(
		(app) =>
			app.type === "saas" &&
			app.saas_app?.auth_type === "oidc" &&
			(app.saas_app.redirect_uris ?? []).includes(callback),
	);
	const policy = (await cf.list<Policy>("/policies")).find((p) => p.name === policyName);

	if (options.remove) {
		for (const app of apps) {
			await change(`delete the application "${app.name}"`, () => cf.delete(`/apps/${app.id}`));
		}
		if (policy)
			await change(`delete the policy "${policy.name}"`, () => cf.delete(`/policies/${policy.id}`));
		const present = new Set(await io.secrets.names());
		const held = SECRETS.filter((name) => present.has(name));
		if (held.length > 0)
			await change(`delete ${held.join(", ")} from ${options.worker}`, () =>
				io.secrets.put(Object.fromEntries(held.map((name) => [name, null]))),
			);
		if (apps.length === 0 && !policy && held.length === 0) log("nothing to remove");
		log("left as they are: the Zero Trust organization, and its login methods");
		return;
	}

	// Everything that stops this is found before anything changes.
	if (apps.length > 1)
		throw new Refusal(
			`${apps.length} Access applications send people back to ${callback}: ` +
				`${apps.map((a) => `"${a.name}" (${a.id})`).join(", ")}. ` +
				"Run with --remove, then again, to start from one.",
		);
	const include = rulesOf(options.emails, options.domains);
	if (!policy && include.length === 0)
		throw new Refusal("Say who may sign in: --allow-email or --allow-domain, as often as needed.");
	const kept = options.recreate ? undefined : apps[0];
	if (kept) {
		const differs = drift(kept, policy?.id);
		if (differs.length > 0)
			throw new Refusal(
				`The application "${kept.name}" is not as this sets it up: ${differs.join("; ")}. ` +
					"Run with --recreate to replace it (its client id changes).",
			);
		const to = await workerSendsTo(options.authUrl, io.fetch);
		const at = typeof to === "string" ? null : to.searchParams.get("client_id");
		if (at !== kept.saas_app?.client_id)
			throw new Refusal(
				`${options.worker} is ${at ? `set up for another application (client id ${at})` : `not set up for Access (${to})`}, ` +
					"and Access returns an application's secret only when it is made. " +
					"Run with --recreate to replace the application (its client id changes).",
			);
	} else {
		// Before making anything whose secret is shown once: can wrangler reach the Worker?
		await io.secrets.names();
	}

	const methods = await cf.list<{ name: string }>("/identity_providers");
	if (methods.length === 0)
		await change("add One-time PIN as a login method: Access emails a code to the address", () =>
			cf.post("/identity_providers", { name: "One-time PIN", type: "onetimepin", config: {} }),
		);
	else log(`login methods: ${methods.map((m) => m.name).join(", ")}`);

	let policyId: string;
	if (!policy) {
		const made = await change(
			`create the policy "${policyName}", letting in ${include.map(said).join(", ")}`,
			() => cf.post<Policy>("/policies", policyBody(policyName, include)),
		);
		policyId = made?.id ?? "(the new policy)";
	} else {
		policyId = policy.id;
		if (include.length > 0 && !sameRules(policy.include, include))
			await change(
				`let in ${include.map(said).join(", ")} (was ${policy.include.map(said).join(", ")})`,
				() => cf.put(`/policies/${policy.id}`, policyBody(policyName, include, policy)),
			);
		else log(`policy "${policyName}" lets in ${policy.include.map(said).join(", ")}`);
	}

	if (kept) {
		log(`application "${kept.name}": client id ${kept.saas_app?.client_id}`);
		log(`${options.worker} sends people to it. Sign in at ${options.authUrl}/sign-in`);
		return;
	}
	const old = apps[0];
	if (old)
		await change(
			`delete the application "${old.name}" (client id ${old.saas_app?.client_id}), to replace it`,
			() => cf.delete(`/apps/${old.id}`),
		);
	const made = await change(
		`create the Access for SaaS application "${appNameOf(options.authUrl)}", OIDC, back to ${callback}`,
		() => cf.post<App>("/apps", appBody(appNameOf(options.authUrl), callback, policyId)),
	);
	if (!made) {
		log(`would put ${SECRETS.join(", ")} on ${options.worker}`);
		return;
	}
	const clientId = made.saas_app?.client_id;
	const secret = made.saas_app?.client_secret;
	if (!clientId || !secret)
		throw new Error(`Access made the application ${made.id} but returned no client id or secret`);
	const issuer = issuerOf(authDomain, clientId);
	try {
		await io.secrets.put({
			ACCESS_DISCOVERY_URL: `${issuer}/.well-known/openid-configuration`,
			ACCESS_CLIENT_ID: clientId,
			ACCESS_CLIENT_SECRET: secret,
		});
	} catch (error) {
		// Its secret is gone with this process: take the application back, so a
		// second run starts clean.
		await cf.delete(`/apps/${made.id}`);
		throw new Refusal(
			`Wrangler could not put the secrets on ${options.worker} (${(error as Error).message}). ` +
				"The application was deleted again; run this again once wrangler can.",
		);
	}
	log(`application "${made.name}": client id ${clientId}`);
	log(`put ${SECRETS.join(", ")} on ${options.worker}`);

	const published = await eventually(io, async () => {
		const response = await io.fetch(`${issuer}/.well-known/openid-configuration`).catch(() => null);
		const document = (await response?.json().catch(() => null)) as { issuer?: string } | null;
		return response?.ok === true && document?.issuer === issuer;
	});
	if (!published)
		throw new Error(`Access does not publish ${issuer}/.well-known/openid-configuration`);
	log(`Access publishes its OIDC configuration: ${issuer}`);
	let last: URL | string = "";
	const sent = await eventually(io, async () => {
		last = await workerSendsTo(options.authUrl, io.fetch);
		return typeof last !== "string" && last.searchParams.get("client_id") === clientId;
	});
	if (!sent) throw new Error(`${options.worker} does not send people to Access: ${String(last)}`);
	log(`${options.worker} sends people to it. Sign in at ${options.authUrl}/sign-in`);
}

// ---------------------------------------------------------------------------
// From the command line.

/** JSON with comments and trailing commas, as wrangler reads it. */
export function parseJsonc(text: string): unknown {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			let end = i + 1;
			while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
			out += text.slice(i, end + 1);
			i = end;
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			i = end < 0 ? text.length : end + 1;
		} else if (c === ",") {
			let next = i + 1;
			while (/\s/.test(text[next] ?? "")) next++;
			// A comma before a closing bracket, comments aside, is trailing.
			const rest = text.slice(next).replace(/^(\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/, "");
			if (rest[0] !== "}" && rest[0] !== "]") out += c;
		} else out += c;
	}
	return JSON.parse(out);
}

/** The Worker a wrangler config names, and its `AUTH_URL`. */
export function workerOf(configText: string): { worker: string; authUrl: string } {
	const config = parseJsonc(configText) as { name?: string; vars?: { AUTH_URL?: string } };
	if (!config.name || !config.vars?.AUTH_URL)
		throw new Refusal("The wrangler config names no Worker, or sets no AUTH_URL in its vars.");
	return { worker: config.name, authUrl: config.vars.AUTH_URL.replace(/\/+$/, "") };
}

/** Wrangler, for the Worker's secrets: their names read, values given on stdin, never printed. */
function wranglerSecrets(config: string): Io["secrets"] {
	const wrangler = (args: string[], input?: string) => {
		const run = spawnSync("pnpm", ["exec", "wrangler", ...args, "--config", config], {
			input,
			encoding: "utf8",
		});
		if (run.status !== 0)
			throw new Error(
				`wrangler ${args.slice(0, 2).join(" ")}: ${(run.stderr || run.stdout).trim()}`,
			);
		return run.stdout;
	};
	return {
		names: async () =>
			(JSON.parse(wrangler(["secret", "list", "--format", "json"])) as Array<{ name: string }>).map(
				(s) => s.name,
			),
		put: async (values) => {
			wrangler(["secret", "bulk"], JSON.stringify(values));
		},
	};
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const all = (name: string) =>
		args.flatMap((a, i) => (a === `--${name}` && args[i + 1] ? [args[i + 1] as string] : []));
	const has = (name: string) => args.includes(`--${name}`);
	const config = all("config")[0] ?? "apps/auth/wrangler.jsonc";
	const tokenFile = all("token-file")[0];
	const token = tokenFile
		? readFileSync(tokenFile, "utf8").trim()
		: process.env.CLOUDFLARE_API_TOKEN;
	if (!token) {
		console.error(
			"usage: see the top of scripts/setup-access.ts\nno token: --token-file, or CLOUDFLARE_API_TOKEN",
		);
		process.exit(2);
	}
	try {
		await setUpAccess(
			{
				...workerOf(readFileSync(config, "utf8")),
				emails: all("allow-email"),
				domains: all("allow-domain"),
				recreate: has("recreate"),
				remove: has("remove"),
				dryRun: has("dry-run"),
			},
			{
				cf: cloudflare(accountId(), token),
				fetch,
				secrets: wranglerSecrets(config),
				log: (line) => console.log(line),
				wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
			},
		);
	} catch (error) {
		if (error instanceof Refusal) {
			console.error(error.message);
			process.exit(1);
		}
		// A token Cloudflare cannot read is a 400 (9106, 9109); one without the permission, a 403 (10000).
		const refused =
			error instanceof CloudflareError &&
			(error.status === 401 ||
				error.status === 403 ||
				error.codes.some((code) => [9106, 9109, 10000].includes(code)));
		if (refused) {
			console.error(
				`${error.message}\nThe token was refused. It needs, on this account: Access: Apps and Policies Write, ` +
					"and Access: Organizations, Identity Providers, and Groups Read (Write, to add a login method).",
			);
			process.exit(1);
		}
		throw error;
	}
}
