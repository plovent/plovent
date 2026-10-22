/**
 * Cloudflare itself, for the sign-in flow: its OAuth clients (Authorization
 * Code with PKCE, the client's secret sent by HTTP Basic) and the API calls
 * that say who signed in and what each of their accounts holds. Checked
 * against Cloudflare's docs on 2026-10-22: fundamentals/oauth, the
 * accounts, memberships, subscriptions and Workers scripts references.
 *
 * Not built yet: the installer, which this answers with a CloudflareError.
 */

import { type Cloudflare, CloudflareError, type Grant } from "./cloudflare.ts";
import type { Account, Deployment, Person } from "./journey.ts";

const DASH = "https://dash.cloudflare.com";
const API = "https://api.cloudflare.com/client/v4";

/**
 * What the client asks for. Cloudflare's scope ids follow its API token
 * permissions; `account.read` and `user-details.read` are confirmed, the
 * rest inferred from the permission names. `GET /oauth/scopes` lists the
 * real ids: check these against it when the OAuth client is made.
 */
export const SCOPES = [
	"account.read",
	"user-details.read",
	"memberships.read",
	"billing.read",
	"workers-scripts.write",
	"workers-r2-storage.write",
	"d1.write",
	"queues.write",
	"pipelines.write",
	"containers.write",
] as const;

/** The tag plovent's installer gives a deployment's main Worker, which finds it again. */
export const DEPLOYMENT_TAG = "plovent:deployment";

/** Cloudflare's v4 envelope. */
interface Envelope<T> {
	success: boolean;
	result: T;
	errors?: { code: number; message: string }[];
}

type Fetch = typeof fetch;

export function cloudflareApi(
	options: { clientId: string; clientSecret: string },
	fetcher: Fetch = fetch,
	now: () => number = Date.now,
): Cloudflare {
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
		authorizeUrl: ({ state, challenge, redirectUri }) =>
			`${DASH}/oauth2/auth?${new URLSearchParams({
				response_type: "code",
				client_id: options.clientId,
				redirect_uri: redirectUri,
				scope: SCOPES.join(" "),
				state,
				code_challenge: challenge,
				code_challenge_method: "S256",
			})}`,

		exchange: async ({ code, verifier, redirectUri }): Promise<Grant> => {
			const response = await fetcher(`${DASH}/oauth2/token`, {
				method: "POST",
				headers: {
					Authorization: `Basic ${btoa(`${options.clientId}:${options.clientSecret}`)}`,
					"Content-Type": "application/x-www-form-urlencoded",
					Accept: "application/json",
				},
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code,
					redirect_uri: redirectUri,
					code_verifier: verifier,
				}),
			});
			const body = (await response.json().catch(() => null)) as {
				access_token?: string;
				expires_in?: number;
			} | null;
			if (!response.ok || !body?.access_token)
				throw new CloudflareError("Cloudflare didn't hand over a token");
			// An hour at most, whatever Cloudflare allows: the session holds no refresh token.
			const seconds = Math.min(body.expires_in ?? 3600, 3600);
			return { token: body.access_token, expiresAt: now() + seconds * 1000 };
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
					const [subscriptions, deployments] = await Promise.all([
						maybe<{ rate_plan?: { id?: string } }[]>(
							token,
							`/accounts/${account.id}/subscriptions`,
						),
						deploymentsOf(token, account.id),
					]);
					const roles = memberships?.find((one) => one.account.id === account.id)?.roles;
					return {
						id: account.id,
						name: account.name,
						plan: planOf(subscriptions),
						// Unknown roles let the person through: the installer meets Cloudflare's own answer.
						canDeploy: roles === undefined || roles.some((role) => DEPLOYING_ROLE.test(role)),
						deployments,
					};
				}),
			);
		},

		install: async () => {
			throw new CloudflareError(
				"Installing from here isn't built yet. Until it is, your coding agent or the docs can set plovent up.",
			);
		},
		progress: async () => null,
	};
}

/** Roles that may create Workers and buckets: the administrators, and Workers' own admin. */
const DEPLOYING_ROLE = /administrator|workers platform admin|workers admin/iu;

/**
 * Workers Paid from an account's subscriptions. `workers_paid` is the rate
 * plan a third-party tool reads it as, not a value Cloudflare documents:
 * check it against a paid account. Cloudflare saying nothing is unknown.
 */
export function planOf(subscriptions: { rate_plan?: { id?: string } }[] | null): Account["plan"] {
	if (!subscriptions) return "unknown";
	return subscriptions.some((one) => one.rate_plan?.id === "workers_paid") ? "paid" : "free";
}
