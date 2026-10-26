/**
 * Cloudflare itself, for the sign-in flow: its OAuth clients (Authorization
 * Code with PKCE, the client's secret sent by HTTP Basic) and the API calls
 * that say who signed in and what each of their accounts holds. Checked
 * against Cloudflare's docs on 2026-10-22: fundamentals/oauth, the
 * accounts, memberships and Workers scripts references.
 *
 * Installing runs in a Durable Object of its own (installer/installs.ts),
 * once a preflight here has found the account can hold a deployment.
 */

import {
	type Cloudflare,
	CloudflareError,
	type Grant,
	mayMakeTokens,
	NeedsWorkersPaid,
} from "./cloudflare.ts";
import { DEPLOYMENT_TAG, type Install } from "./install.ts";
import type { SignIn } from "./installer/grant.ts";
import { DASH, TokenError, tokensFrom } from "./installer/oauth.ts";
import { releaseAt } from "./installer/release.ts";
import { ApiError, rest } from "./installer/rest.ts";
import type { Account, Deployment, Location, Person } from "./journey.ts";
import { randomToken } from "./seal.ts";

const API = "https://api.cloudflare.com/client/v4";

/** Cloudflare's v4 envelope. */
interface Envelope<T> {
	success: boolean;
	result: T;
	errors?: { code: number; message: string }[];
}

type Fetch = typeof fetch;

/** An install's Durable Object, as the site's Worker reaches it (installer/installs.ts). */
interface InstallStub {
	start(input: {
		id: string;
		accountId: string;
		name: string;
		location: Location;
		release: string;
		signIn: SignIn;
	}): Promise<void>;
	progress(accountId: string): Promise<Install | null>;
	carryOn(accountId: string, signIn: SignIn & { mayMakeTokens: boolean }): Promise<boolean>;
	revealAdminToken(accountId: string): Promise<string | null>;
}

/** The installs' namespace, and where the release they install is published. */
export interface Installer {
	namespace: { idFromName(name: string): unknown; get(id: unknown): InstallStub };
	release: string;
}

/** What of a grant an install holds: not what it may do, which its steps find out. */
const signInOf = ({ token, expiresAt, refreshToken }: Grant): SignIn => ({
	token,
	expiresAt,
	...(refreshToken ? { refreshToken } : {}),
});

/** Streams, sinks and pipelines an account may hold, each (Basin's limits). */
const PIPELINES_LIMIT = 20;

export function cloudflareApi(
	options: { clientId: string; clientSecret: string; installer?: Installer | undefined },
	fetcher: Fetch = fetch,
	now: () => number = Date.now,
): Cloudflare {
	const installs = (installId: string) => {
		const { installer } = options;
		if (!installer)
			throw new CloudflareError(
				"Installing from here isn't set up yet. Until it is, your coding agent or the docs can set Plovent up.",
			);
		return installer.namespace.get(installer.namespace.idFromName(installId));
	};
	const call = async <T>(token: string, path: string): Promise<T> => {
		const response = await fetcher(`${API}${path}`, {
			headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
		});
		const body = (await response.json().catch(() => null)) as Envelope<T> | null;
		if (!response.ok || !body?.success)
			throw new CloudflareError(
				body?.errors?.[0]?.message ?? `Cloudflare answered ${response.status} for ${path}`,
			);
		return body.result;
	};
	/** A call whose failure means "Cloudflare won't say", not an error to show. */
	const maybe = async <T>(token: string, path: string): Promise<T | null> =>
		call<T>(token, path).catch(() => null);

	const deploymentsOf = async (token: string, accountId: string): Promise<Deployment[]> => {
		const scripts = await maybe<{ id: string }[]>(
			token,
			`/accounts/${accountId}/workers/scripts?tags=${encodeURIComponent(`${DEPLOYMENT_TAG}:yes`)}`,
		);
		if (!scripts?.length) return [];
		const subdomain = await maybe<{ subdomain: string }>(
			token,
			`/accounts/${accountId}/workers/subdomain`,
		);
		return scripts.map((script) => ({
			name: script.id,
			url: subdomain
				? `https://${script.id}.${subdomain.subdomain}.workers.dev`
				: `https://dash.cloudflare.com/${accountId}/workers/services/view/${script.id}`,
		}));
	};

	return {
		authorizeUrl: ({ state, challenge, redirectUri, scopes }) =>
			`${DASH}/oauth2/auth?${new URLSearchParams({
				response_type: "code",
				client_id: options.clientId,
				redirect_uri: redirectUri,
				scope: scopes.join(" "),
				state,
				code_challenge: challenge,
				code_challenge_method: "S256",
			})}`,

		exchange: async ({ code, verifier, redirectUri }): Promise<Grant> => {
			try {
				return await tokensFrom(
					options,
					{
						grant_type: "authorization_code",
						code,
						redirect_uri: redirectUri,
						code_verifier: verifier,
					},
					fetcher,
					now(),
				);
			} catch (error) {
				if (error instanceof TokenError) throw new CloudflareError(error.message);
				throw error;
			}
		},

		person: async (token): Promise<Person> => {
			const user = await call<{ id: string; email: string }>(token, "/user");
			return { id: user.id, email: user.email };
		},

		accounts: async (token): Promise<Account[]> => {
			const [accounts, memberships] = await Promise.all([
				call<{ id: string; name: string }[]>(token, "/accounts?per_page=50"),
				maybe<{ account: { id: string }; roles?: string[] }[]>(token, "/memberships?per_page=50"),
			]);
			return Promise.all(
				accounts.map(async (account): Promise<Account> => {
					const deployments = await deploymentsOf(token, account.id);
					const roles = memberships?.find((one) => one.account.id === account.id)?.roles;
					return {
						id: account.id,
						name: account.name,
						// Cloudflare offers third-party clients no billing scope: the installer's
						// first step finds out, before it creates anything (NeedsWorkersPaid).
						plan: "unknown",
						// Unknown roles let the person through: the installer meets Cloudflare's own answer.
						canDeploy: roles === undefined || roles.some((role) => DEPLOYING_ROLE.test(role)),
						deployments,
					};
				}),
			);
		},

		install: async (grant, account, { name, location }) => {
			const id = randomToken();
			const stub = installs(id);
			const release = options.installer?.release ?? "";
			const { tables } = await releaseAt(release, fetcher).release();
			await preflight(rest(grant.token, account.id, fetcher), tables.length);
			await stub.start({
				id,
				accountId: account.id,
				name,
				location,
				release,
				signIn: signInOf(grant),
			});
			return id;
		},
		progress: async (_token, accountId, installId) => installs(installId).progress(accountId),
		carryOn: async (grant, accountId, installId) => {
			const signIn = { ...signInOf(grant), mayMakeTokens: mayMakeTokens(grant.scopes) };
			if (!(await installs(installId).carryOn(accountId, signIn)))
				throw new CloudflareError("There is no such install");
			return installId;
		},
		revealAdminToken: async (_token, accountId, installId) =>
			installs(installId).revealAdminToken(accountId),
	};
}

/**
 * Before anything is made: the account has a workers.dev subdomain, which
 * Workflows need; it has Workers Paid, which Basin needs, found from whether
 * Basin answers; and it has room for this deployment's streams, sinks and
 * pipelines, which only one deployment an account does.
 */
export async function preflight(api: ReturnType<typeof rest>, tables: number) {
	if (!(await api.find("/workers/subdomain")))
		throw new CloudflareError(
			"This account has no workers.dev subdomain yet: choose one in the dashboard (Workers & Pages), then install",
		);
	for (const kind of ["streams", "sinks", "pipelines"]) {
		let held: unknown[];
		try {
			held = await api.get<unknown[]>(`/pipelines/v1/${kind}?per_page=100`);
		} catch (error) {
			if (error instanceof ApiError && /paid|subscri|entitle|plan/iu.test(error.message))
				throw new NeedsWorkersPaid();
			throw error;
		}
		if (held.length + tables > PIPELINES_LIMIT)
			throw new CloudflareError(
				"This account has no room for another deployment's tables. One deployment serves several sites: add this one as a project of the deployment you have.",
			);
	}
}

/** Roles that may create Workers and buckets: the administrators, and Workers' own admin. */
const DEPLOYING_ROLE = /administrator|workers platform admin|workers admin/iu;
