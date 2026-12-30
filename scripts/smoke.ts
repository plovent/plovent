/**
 * A deployment's quick checks: a few requests that say whether a version
 * answers at all, reading nobody's data and writing nothing. `pnpm
 * check:deployment --quick` runs them, and `scripts/deploy.ts` runs them
 * against a version before it takes traffic.
 *
 * - **Which version answers**, of either Worker, where the caller says which
 *   one should (`override`, or `expect`): each names the version that
 *   answered in a response header, `x-plovent-version`, to anyone — the
 *   deployment's Worker at `GET /_plovent/version`, the auth Worker on its
 *   OAuth metadata, a path the deployment's Worker already hands it at its
 *   own address. Without it a check that passed says nothing of the version
 *   asked for: while a deploy reaches every location, the version before it
 *   answers, and passes.
 * - **The deployment's Worker** (`apps/edge-self`): its OpenAPI document; `/v0`
 *   and `/v0/mcp` asking for a token. With an API token that may read the
 *   deployment's health (`project:read` on every project): `GET /v0`, and
 *   `GET /v0/health`, whose `version` says which version answered; and where
 *   `GET /v0` names a project's SDK token, `/flags` for a visitor nobody is.
 * - **The auth Worker** (`apps/auth`): its OAuth metadata, its key set, and
 *   the sign-in page.
 *
 * A version override sends every request to the version it names, where that
 * version is in the deployment, at 0% or more: a version can be checked
 * before it takes any traffic. A version takes up to a minute to reach every
 * location after a deploy (follow-ups, 2026-10-14: `/v0` answered 404 `error
 * code: 1042` for a minute), so `untilPassing` asks again until every check
 * passes or the wait runs out.
 */

/** One check: what it asked, whether it got what it should, and what it got. */
export interface Check {
	name: string;
	ok: boolean;
	detail: string;
}

export interface QuickOptions {
	/** Which Worker: the deployment's (`api`) or the auth Worker. */
	kind: "api" | "auth";
	/** Where it is reached. */
	url: string;
	/** A token that may read the deployment's health: `project:read`, on every project. */
	apiToken?: string;
	/** Products expected to be usable, including their bindings. */
	products?: readonly string[];
	/** The Worker, by name, and the version every request is sent to. */
	override?: { worker: string; version: string };
	/** The version that should answer with no override: the one a deploy has just given the traffic. */
	expect?: string;
	fetch?: typeof fetch;
}

/** The response header either Worker names the version that answered in: absent without its version binding. */
export const VERSION_HEADER = "x-plovent-version";

/**
 * Where each Worker says so: the deployment's at a path of its own
 * (`versionAnswer` in apps/edge-self/src/version.ts), the auth Worker on its
 * OAuth metadata (apps/auth/src/index.ts), which reaches it at the
 * deployment's address too.
 */
export const VERSION_PATHS = {
	api: "/_plovent/version",
	auth: "/.well-known/oauth-authorization-server/api/auth",
} as const;

/** The header that sends a request to one version of a Worker: a dictionary, the version a string. */
export function overrideHeader(worker: string, version: string): Record<string, string> {
	return { "cloudflare-workers-version-overrides": `${worker}="${version}"` };
}

async function body(response: Response): Promise<Record<string, unknown> | null> {
	try {
		return (await response.json()) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/** The checks, once each. */
export async function quickChecks(options: QuickOptions): Promise<Check[]> {
	const fetcher = options.fetch ?? fetch;
	const base = options.url.replace(/\/+$/, "");
	const headers = options.override
		? overrideHeader(options.override.worker, options.override.version)
		: {};
	const ask = async (path: string, init: RequestInit = {}): Promise<Response | string> => {
		try {
			return await fetcher(base + path, {
				...init,
				headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
				redirect: "manual",
			});
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	};
	const checks: Check[] = [];
	const check = async (
		name: string,
		path: string,
		init: RequestInit,
		judge: (response: Response) => Promise<string | null>,
	) => {
		const response = await ask(path, init);
		if (typeof response === "string") {
			checks.push({ name, ok: false, detail: `no answer: ${response}` });
			return;
		}
		const wrong = await judge(response);
		checks.push({ name, ok: wrong === null, detail: wrong ?? `${response.status}` });
	};
	const status = (response: Response, want: number) =>
		response.status === want ? null : `answered ${response.status}, not ${want}`;

	// First, and whatever else passes: the rest say nothing of a version that did not answer them.
	const wanted = options.override?.version ?? options.expect;
	if (wanted !== undefined) {
		// The auth Worker's metadata may be cached for minutes: asked as nobody asked it before.
		const asked =
			options.kind === "auth"
				? `${VERSION_PATHS.auth}?version=${encodeURIComponent(wanted)}`
				: VERSION_PATHS.api;
		await check("the version that answers", asked, {}, async (r) => {
			const id = r.headers.get(VERSION_HEADER);
			if (r.status !== 200 || id === null)
				return `answered ${r.status} and does not say which version answered: not ${wanted} yet, or one without its version binding`;
			return id === wanted ? null : `version ${JSON.stringify(id)} answered, not ${wanted}`;
		});
	}

	if (options.kind === "auth") {
		await check(
			"its OAuth metadata",
			"/.well-known/oauth-authorization-server/api/auth",
			{},
			async (r) => {
				const wrong = status(r, 200);
				if (wrong) return wrong;
				const issuer = (await body(r))?.issuer;
				return typeof issuer === "string" && issuer.endsWith("/api/auth")
					? null
					: `its issuer is ${JSON.stringify(issuer)}`;
			},
		);
		await check("its key set", "/api/auth/jwks", {}, async (r) => {
			const wrong = status(r, 200);
			if (wrong) return wrong;
			return Array.isArray((await body(r))?.keys) ? null : "it lists no keys";
		});
		await check("its sign-in page", "/sign-in", {}, async (r) => {
			const wrong = status(r, 200);
			if (wrong) return wrong;
			return (await r.text()).includes("Sign in") ? null : "it is not the sign-in page";
		});
		return checks;
	}

	await check("the OpenAPI document", "/v0/openapi.json", {}, async (r) => {
		const wrong = status(r, 200);
		if (wrong) return wrong;
		return (await body(r))?.openapi === "3.1.0" ? null : "it is not OpenAPI 3.1";
	});
	await check("the API asks for a token", "/v0", {}, async (r) =>
		r.status === 401 && /bearer/i.test(r.headers.get("www-authenticate") ?? "")
			? null
			: `answered ${r.status}, not 401 with a Bearer challenge`,
	);
	await check(
		"the MCP endpoint asks for a token",
		"/v0/mcp",
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		},
		async (r) => status(r, 401),
	);
	if (!options.apiToken) return checks;

	const authorization = { authorization: `Bearer ${options.apiToken}` };
	let projectToken: string | null = null;
	await check("the API answers its token", "/v0", { headers: authorization }, async (r) => {
		const wrong = status(r, 200);
		if (wrong) return wrong;
		const info = await body(r);
		const features = info?.features as Record<string, unknown> | undefined;
		const missing = options.products?.filter((name) => features?.[name] !== true);
		if (missing?.length) return "Products unavailable: " + missing.join(", ");
		const projects = info?.projects;
		const first = Array.isArray(projects)
			? (projects[0] as { token?: unknown } | undefined)
			: undefined;
		if (typeof first?.token === "string") projectToken = first.token;
		return null;
	});
	await check("the deployment's health", "/v0/health", { headers: authorization }, async (r) => {
		const wrong = status(r, 200);
		if (wrong) return wrong;
		const health = await body(r);
		const version = (health?.version as { id?: unknown } | null | undefined)?.id;
		if (options.override && version !== options.override.version) {
			return `version ${JSON.stringify(version ?? null)} answered, not ${options.override.version}`;
		}
		return null;
	});
	const token = projectToken as string | null;
	if (token) {
		await check(
			"flags, for a visitor nobody is",
			// Where the SDKs are pointed: PostHog's routes live under `/posthog`
			// (`POSTHOG_PREFIX` in @plovent/edge), and `/flags` at the root is 404.
			"/posthog/flags/?v=2",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ token, distinct_id: "plovent-smoke-check" }),
			},
			async (r) => {
				const wrong = status(r, 200);
				if (wrong) return wrong;
				return (await body(r)) === null ? "its answer is not JSON" : null;
			},
		);
	}
	return checks;
}

/**
 * The checks, asked again until every one passes or `waitMs` has gone by:
 * the last round, and whether it passed.
 */
export async function untilPassing(
	run: () => Promise<Check[]>,
	options: {
		waitMs: number;
		everyMs?: number;
		now?: () => number;
		sleep?: (ms: number) => Promise<void>;
		log?: (line: string) => void;
	},
): Promise<{ ok: boolean; checks: Check[] }> {
	const now = options.now ?? Date.now;
	const sleep =
		options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
	const every = options.everyMs ?? 10_000;
	const until = now() + options.waitMs;
	for (let round = 1; ; round++) {
		const checks = await run();
		const failing = checks.filter((each) => !each.ok);
		if (failing.length === 0) return { ok: true, checks };
		if (now() + every > until) return { ok: false, checks };
		options.log?.(
			`  round ${round}: ${failing.map((each) => `${each.name} (${each.detail})`).join("; ")}; again in ${every / 1000} s`,
		);
		await sleep(every);
	}
}

/** The checks as lines a person reads. */
export function report(checks: readonly Check[]): string {
	return checks
		.map((each) => `${each.ok ? "OK  " : "FAIL"}  ${each.name}: ${each.detail}`)
		.join("\n");
}
