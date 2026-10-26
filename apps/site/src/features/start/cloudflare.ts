/**
 * Cloudflare, as the sign-in and install flow asks it: OAuth's two legs, the
 * person, their accounts with what each holds, and the installer. One shape
 * with two makers: Cloudflare's API itself, and a stand-in for `vite dev`
 * with no OAuth client, whose accounts lead to every screen.
 */

import { type Install, STEP_IDS, stepsOf } from "./install.ts";
import type { Account, Location, Person } from "./journey.ts";

/**
 * What each consent asks of Cloudflare, by the ids Cloudflare's own scope
 * list gives them (`GET /oauth/scopes`, read 2026-10-22). Signing in reads
 * only: who signed in, their accounts and roles, and whether Plovent's
 * Worker is already there. Installing asks again, for what creating a
 * deployment takes, and only then; the OAuth client lists the first as
 * required and the second as optional (task-based consent). Cloudflare
 * offers third-party clients no billing scope, so the plan is unknown until
 * the installer meets it.
 */
export const SIGN_IN_SCOPES = [
	"user-details.read",
	"account-settings.read",
	"memberships.read",
	"workers-scripts.metadata_read",
] as const;
export const INSTALL_SCOPES = [
	"workers-scripts.edit",
	"workers-r2.write",
	"r2-catalog.write",
	"d1.write",
	"queues.write",
	"pipelines.write",
	"containers.write",
] as const;

/**
 * Asked for apart, when the install reaches its tokens: making the
 * deployment's own, R2's and the narrow one for its updates. Cloudflare
 * lists it under "Sensitive scopes", switched off until the person switches
 * it on, so it is its own consent with its own words, never a line in
 * Install's (found 2026-10-22). With it, the reads those tokens carry, Basin
 * SQL's and account analytics': Cloudflare caps a token an OAuth grant makes
 * at the scopes granted (its changelog, 2026-10-01). Only the first decides
 * whether tokens can be made; the analytics token is one the install goes on
 * without.
 */
export const TOKEN_SCOPES = [
	"account-api-tokens.write",
	"r2-catalog-sql.read",
	"account-analytics.read",
] as const;

/** Whether a grant may make the deployment's tokens. */
export const mayMakeTokens = (scopes: readonly string[]) => scopes.includes(TOKEN_SCOPES[0]);

/** Whether a grant's scopes include all an install needs. */
export const mayInstall = (scopes: readonly string[]) =>
	INSTALL_SCOPES.every((scope) => scopes.includes(scope));

/**
 * What a consent hands the site. Its token goes in the session cookie,
 * sealed; an install's refresh token goes only to the install, which holds
 * it while it runs (installer/grant.ts).
 */
export interface Grant {
	token: string;
	/** Ms since the epoch; the session ends with it. */
	expiresAt: number;
	/** Where an install's consent asked to renew (RENEW_SCOPE). */
	refreshToken?: string;
	/** What Cloudflare granted, which the person may have narrowed on its consent screen. */
	scopes: string[];
}

export interface Cloudflare {
	/** Where "Sign in with Cloudflare" sends the browser. */
	authorizeUrl(args: {
		state: string;
		challenge: string;
		redirectUri: string;
		scopes: readonly string[];
	}): string;
	/** The code Cloudflare sent back, traded for a token. */
	exchange(args: { code: string; verifier: string; redirectUri: string }): Promise<Grant>;
	person(token: string): Promise<Person>;
	accounts(token: string): Promise<Account[]>;
	/** Starts installing Plovent in an account; the install's id. */
	install(
		grant: Grant,
		account: Account,
		options: { name: string; location: Location },
	): Promise<string>;
	/** An install's progress, or null where there is no such install. */
	progress(token: string, accountId: string, installId: string): Promise<Install | null>;
	/**
	 * Carries a stopped install on with a fresh consent: one waiting on its
	 * tokens, once the person has let them be made, or one that failed and has
	 * been put right. Its id.
	 */
	carryOn(grant: Grant, accountId: string, installId: string): Promise<string>;
	/** A done install's admin token, once; null where it was shown already, or its day is up. */
	revealAdminToken(token: string, accountId: string, installId: string): Promise<string | null>;
}

/** Thrown where Cloudflare said no, with words for the person. */
export class CloudflareError extends Error {}

/**
 * Thrown by an install's first step, before anything is made, where the
 * account lacks Workers Paid: Cloudflare tells third-party clients no plan
 * at sign-in, so this is where an account on the free plan is found.
 */
export class NeedsWorkersPaid extends CloudflareError {
	constructor() {
		super("This account needs Workers Paid");
	}
}

// The stand-in, for `vite dev` without an OAuth client.

/** Each account leads to one branch of the flow (journey.ts), so all can be seen. */
const FAKE_ACCOUNTS: Account[] = [
	{ id: "acc-new", name: "Personal", plan: "paid", canDeploy: true, deployments: [] },
	{
		id: "acc-installed",
		name: "Principle Stash",
		plan: "paid",
		canDeploy: true,
		deployments: [{ name: "plovent", url: "https://plovent.principlestash.workers.dev" }],
	},
	{
		id: "acc-two",
		name: "Agency",
		plan: "paid",
		canDeploy: true,
		deployments: [
			{ name: "plovent-clients", url: "https://plovent-clients.agency.workers.dev" },
			{ name: "plovent-staging", url: "https://plovent-staging.agency.workers.dev" },
		],
	},
	{ id: "acc-free", name: "Side project", plan: "free", canDeploy: true, deployments: [] },
	{ id: "acc-member", name: "Acme", plan: "paid", canDeploy: false, deployments: [] },
	// As every account reads through Cloudflare's own API: no plan said, found out at install.
	{ id: "acc-unknown-free", name: "Weekend", plan: "unknown", canDeploy: true, deployments: [] },
];

/** How long each step takes in the stand-in, in ms: long enough to watch. */
const FAKE_MS: Record<(typeof STEP_IDS)[number], number> = {
	bucket: 2400,
	queue: 1200,
	tokens: 900,
	tables: 2400,
	secrets: 800,
	workers: 2600,
	daily: 3000,
	updates: 700,
	checks: 1600,
};

/** A deployment of this name fails in the stand-in, to show what failing looks like. */
export const FAKE_FAILING_NAME = "fail-demo";

interface FakeInstallId {
	a: string;
	n: string;
	l: Location;
	t: number;
	/** When the person let its tokens be made: until then it waits at that step. */
	k?: number;
}

const decodeFake = (installId: string): FakeInstallId | null => {
	try {
		return JSON.parse(atob(installId)) as FakeInstallId;
	} catch {
		return null;
	}
};

/** The stand-in: no network, its installs computed from when they began. */
export function fakeCloudflare(now: () => number = Date.now): Cloudflare {
	return {
		// The code says what was asked, as Cloudflare's grant would say what was granted.
		authorizeUrl: ({ state, redirectUri, scopes }) =>
			`${redirectUri}?${new URLSearchParams({ code: `fake ${scopes.join(" ")}`, state })}`,
		exchange: async ({ code }) => ({
			token: "fake",
			expiresAt: now() + 60 * 60 * 1000,
			scopes: code.split(" ").slice(1),
		}),
		person: async () => ({ id: "fake-person", email: "you@example.com" }),
		accounts: async () => structuredClone(FAKE_ACCOUNTS),
		install: async (_grant, account, { name, location }) => {
			if (account.id === "acc-unknown-free") throw new NeedsWorkersPaid();
			return btoa(
				JSON.stringify({ a: account.id, n: name, l: location, t: now() } satisfies FakeInstallId),
			);
		},
		carryOn: async (_grant, accountId, installId) => {
			const id = decodeFake(installId);
			if (!id || id.a !== accountId) throw new CloudflareError("There is no such install");
			return btoa(JSON.stringify({ ...id, k: now() } satisfies FakeInstallId));
		},
		progress: async (_token, accountId, installId) => {
			const id = decodeFake(installId);
			if (!id || id.a !== accountId) return null;
			let elapsed = now() - id.t;
			let stopped = false;
			const steps = stepsOf(id.n).map((step) => {
				if (stopped) return { ...step, state: "waiting" as const };
				// The tokens wait on the person; from when they let them be made, the clock runs on.
				if (step.id === "tokens") {
					if (id.k === undefined) {
						stopped = true;
						return { ...step, state: "needs-you" as const };
					}
					elapsed = now() - id.k;
				}
				const takes = FAKE_MS[step.id];
				if (id.n === FAKE_FAILING_NAME && step.id === "daily" && elapsed >= takes) {
					stopped = true;
					return {
						...step,
						state: "failed" as const,
						error:
							"Cloudflare refused the image: this account has no Containers yet. Turn them on in the dashboard, then try again.",
					};
				}
				if (elapsed >= takes) {
					elapsed -= takes;
					return { ...step, state: "done" as const };
				}
				stopped = true;
				return { ...step, state: "running" as const };
			});
			const subdomain = id.a.replace(/^acc-/u, "");
			return {
				id: installId,
				accountId,
				name: id.n,
				location: id.l,
				url: `https://${id.n}.${subdomain}.workers.dev`,
				steps,
				// The stand-in keeps nothing, so its token can be shown again and again.
				adminTokenHeld: steps.every((step) => step.state === "done"),
			};
		},
		revealAdminToken: async (_token, accountId, installId) =>
			decodeFake(installId)?.a === accountId ? "f".repeat(64) : null,
	};
}
