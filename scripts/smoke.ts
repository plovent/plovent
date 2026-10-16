/**
 * A deployment's quick checks: a few requests that say whether a version
 * answers at all, reading nobody's data and writing nothing. `pnpm
 * check:deployment --quick` runs them, and `scripts/deploy.ts` runs them
 * against a version before it takes traffic.
 *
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
	/** The Worker, by name, and the version every request is sent to. */
	override?: { worker: string; version: string };
	fetch?: typeof fetch;
}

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
		const projects = (await body(r))?.projects;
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
