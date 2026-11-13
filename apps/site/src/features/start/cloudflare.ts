/**
 * Cloudflare, as the sign-in and install flow asks it: OAuth's two legs, the
 * person, their accounts with what each holds, and the installer. One shape
 * with two makers: Cloudflare's API itself, and a stand-in for `vite dev`
 * with no OAuth client, whose accounts lead to every screen.
 */

import type { Traffic } from "./estimate.ts";
import { type Install, removeStepsOf, type RunStepId, stepsOf, updateStepsOf } from "./install.ts";
import type { Account, Location, Person } from "./journey.ts";

/**
 * What each consent asks of Cloudflare, by the ids Cloudflare's own scope
 * list gives them (`GET /oauth/scopes`, read 2026-10-22). Signing in reads
 * only: who signed in, their accounts and roles, and whether Plovent's
 * Worker is already there. Installing asks again, for what creating a
 * deployment takes, and only then; the OAuth client lists the first as
 * required and the second as optional (task-based consent). Cloudflare
 * offers third-party clients no billing scope, so the plan is unknown until
 * the installer meets it. Workers Admin, not Workers Editor: Editor can't
 * create or delete a Worker (found by a real install, 2026-10-27).
 */
export const SIGN_IN_SCOPES = [
	"user-details.read",
	"account-settings.read",
	"memberships.read",
	"workers-scripts.metadata_read",
] as const;
export const INSTALL_SCOPES = [
	"workers-scripts.admin",
	"workers-r2.write",
	"r2-catalog.write",
	"d1.write",
	"queues.write",
	"pipelines.write",
	"containers.write",
] as const;

/**
 * Making the deployment's tokens: its own, R2's and the narrow one for its
 * updates. Asked for with installing, so an install never stops halfway to
 * ask. Cloudflare lists it under "Sensitive scopes", switched off until the
 * person switches it on (found 2026-10-22); left off, nothing is installed.
 * With it, the reads those tokens carry, Basin SQL's and account
 * analytics': Cloudflare caps a token an OAuth grant makes at the scopes
 * granted (its changelog, 2026-10-01). Only the first decides whether tokens
 * can be made; the analytics token is one the install goes on without.
 * `analytics.read` is zone Analytics Read ("Zone Analytics" on the client's
 * scope picker, "Analytics Read" in `GET /oauth/scopes`, read 2026-11-05),
 * which the AI bots report reads the account's zones with (API.md §5.49).
 * The installer asks the token for it and goes on without where the grant
 * doesn't reach (`analyticsPolicies`).
 */
export const TOKEN_SCOPES = [
	"account-api-tokens.write",
	"r2-catalog-sql.read",
	"account-analytics.read",
	"analytics.read",
] as const;

/** Whether a grant may make the deployment's tokens. */
export const mayMakeTokens = (scopes: readonly string[]) => scopes.includes(TOKEN_SCOPES[0]);

/**
 * Reading what the account's sites drew last week, for what a deployment
 * would cost (estimate.ts): its zones' names and Cloudflare's count of their
 * page views. Asked for at signing in, both reads and both optional, as the
 * account screen goes on without the estimate where either is left off.
 */
export const TRAFFIC_SCOPES = ["account-analytics.read", "zone.read"] as const;

/**
 * Serving a deployment's capture from one of the account's domains
 * (installer/capture.ts): finding the domain's zone, reading that its DNS
 * record is proxied (a route runs only there), and putting a route on it,
 * beside Workers Admin for its capture Worker. Asked for only then.
 * Removing a deployment asks for them too, optional, to take those routes.
 */
export const DOMAIN_SCOPES = ["zone.read", "dns.read", "workers-routes.write"] as const;

/** Whether a grant may serve capture from a domain. */
export const mayServeCapture = (scopes: readonly string[]) =>
	[...DOMAIN_SCOPES, INSTALL_SCOPES[0]].every((scope) => scopes.includes(scope));

/**
 * Tagging what an install makes as its own (installer/tags.ts): asked for
 * with installing, optional, as an install goes on untagged without them.
 */
export const TAG_SCOPES = ["tag.read", "tag.write"] as const;

/** Whether a grant's scopes include all an install needs. */
export const mayInstall = (scopes: readonly string[]) =>
	INSTALL_SCOPES.every((scope) => scopes.includes(scope));

/**
 * What a consent hands the site. Signing in's token goes in the session
 * cookie, sealed; a run's goes only to the run, its refresh token with it,
 * which holds it while it runs (installer/grant.ts), and never to the
 * session. One neither took is let go of (`letGo`).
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
	/**
	 * Lets go of a grant that neither the session nor a run took: revoked at
	 * Cloudflare, so nothing it gave works on. Never fails: where Cloudflare
	 * won't answer, its token lapses within its hour.
	 */
	letGo(grant: Grant): Promise<void>;
	person(token: string): Promise<Person>;
	accounts(token: string): Promise<Account[]>;
	/**
	 * What the account's sites drew over the last days Cloudflare counted:
	 * null where it won't say, as without TRAFFIC_SCOPES.
	 */
	traffic(token: string, accountId: string): Promise<Traffic | null>;
	/**
	 * Starts updating a deployment in an account to the release the site
	 * installs, for the person `by`; the update's id, its progress read as an
	 * install's is.
	 */
	update(grant: Grant, account: Account, options: { name: string; by: string }): Promise<string>;
	/**
	 * Starts removing a whole deployment from an account, with its data where
	 * `data`, for the person `by`; the removal's id, its progress read as an
	 * install's is.
	 */
	uninstall(
		grant: Grant,
		account: Account,
		options: { name: string; data: boolean; by: string },
	): Promise<string>;
	/**
	 * Serves a deployment's capture from one of the account's own domains, at
	 * once: its capture Worker on `<domain>/_p/*`. Where it now serves.
	 */
	serveCapture(
		grant: Grant,
		account: Account,
		options: { name: string; domain: string },
	): Promise<{ host: string; path: string }>;
	/** Starts installing Plovent in an account, for the person `by`; the install's id. */
	install(
		grant: Grant,
		account: Account,
		options: { name: string; location: Location; by: string },
	): Promise<string>;
	/**
	 * An install's progress, to the person who began it: null where there is
	 * no such install of theirs. Not Cloudflare's to say, since an install lets
	 * go of their sign-in when it stops.
	 */
	progress(by: string, accountId: string, installId: string): Promise<Install | null>;
	/**
	 * Carries a stopped install on with a fresh consent: one waiting on its
	 * tokens, once the person has let them be made, or one that failed and has
	 * been put right. Its id.
	 */
	carryOn(grant: Grant, accountId: string, installId: string, by: string): Promise<string>;
	/**
	 * A done install's admin token, once, to the person who began it; null
	 * where it was shown already, or its day is up.
	 */
	revealAdminToken(by: string, accountId: string, installId: string): Promise<string | null>;
	/**
	 * A link signing the person who began a done install in to its dashboard
	 * once, while its admin token is held; null where it isn't, or the
	 * install isn't theirs; the deployment's refusal, as it said it.
	 */
	ownerLink(
		person: Person,
		accountId: string,
		installId: string,
	): Promise<{ url: string } | { error: string } | null>;
	/** The installs `by` began in an account that haven't finished: stopped, or still going. */
	unfinished(by: string, accountId: string): Promise<Install[]>;
	/** Removes what a stopped install made, with a fresh consent; it goes as it does. */
	remove(grant: Grant, accountId: string, installId: string, by: string): Promise<void>;
}

/** Thrown where Cloudflare said no, with words for the person. */
export class CloudflareError extends Error {}

/** Cloudflare no longer takes the session's token: revoked, as an install does, or lapsed. */
export class SignInLapsed extends CloudflareError {}

/**
 * Thrown by an install's first step, before anything is made, where the
 * account lacks Workers Paid: Cloudflare tells third-party clients no plan
 * at sign-in, so this is where an account on the free plan is found.
 */
/**
 * An install refused before anything was made, said on the install form by
 * its code; where names were taken, which kinds of thing hold them.
 */
export class InstallRefused extends CloudflareError {
	readonly code: "subdomain" | "room" | "r2" | "taken" | "unfinished" | "unfinished-other";
	readonly taken: readonly Taken[];
	constructor(code: InstallRefused["code"], message: string, taken: readonly Taken[] = []) {
		super(message);
		this.code = code;
		this.taken = taken;
	}
}

/** Serving capture from a domain refused, before anything was made, for a reason the screen can say. */
export class CaptureRefused extends CloudflareError {
	readonly code:
		| "capture-release"
		| "domain-elsewhere"
		| "domain-pending"
		| "domain-unproxied"
		| "domain-unresolved"
		| "route-taken"
		| "worker-taken";
	constructor(code: CaptureRefused["code"], message: string) {
		super(message);
		this.code = code;
	}
}

/** The kinds of thing whose names an install needs free, as the form names them. */
export type Taken =
	| "worker"
	| "queue"
	| "pipelines"
	| "container"
	| "workflow"
	| "bucket"
	| "database";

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
		deployments: [
			{ name: "plovent", url: "https://plovent.principlestash.workers.dev", release: "fake-1" },
		],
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
const FAKE_MS: Record<RunStepId, number> = {
	bucket: 2400,
	queue: 1200,
	tokens: 900,
	tables: 2400,
	secrets: 800,
	workers: 2600,
	daily: 3000,
	updates: 700,
	checks: 1600,
	survey: 1400,
	prepare: 1200,
	tidy: 4000,
	remove: 5000,
};

/** The release the stand-in installs, and the one its deployments run, older. */
const FAKE_RELEASE = "fake-2";

/** A deployment of this name fails in the stand-in, to show what failing looks like. */
export const FAKE_FAILING_NAME = "fail-demo";

interface FakeInstallId {
	a: string;
	n: string;
	l: Location;
	t: number;
	/** When the person let its tokens be made: until then it waits at that step. */
	k?: number;
	/** An update, which waits on nothing. */
	u?: true;
	/** A removal, and whether its data goes too. */
	r?: { data: boolean };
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
		// The stand-in's token opens nothing, so there is nothing to revoke.
		letGo: async () => {},
		person: async () => ({ id: "fake-person", email: "you@example.com" }),
		accounts: async () =>
			structuredClone(FAKE_ACCOUNTS).map((account) => ({ ...account, release: FAKE_RELEASE })),
		traffic: async () => ({
			days: 7,
			sites: [
				{
					zone: "fake-zone-shop",
					name: "shop.example.com",
					pageViews: 412_000,
					visits: 151_000,
					botPageViews: 98_000,
				},
				{
					zone: "fake-zone-blog",
					name: "example.com",
					pageViews: 96_500,
					visits: 70_200,
					botPageViews: 51_000,
				},
			],
		}),
		update: async (_grant, account, { name }) =>
			btoa(
				JSON.stringify({
					a: account.id,
					n: name,
					l: "auto",
					t: now(),
					u: true,
				} satisfies FakeInstallId),
			),
		uninstall: async (_grant, account, { name, data }) =>
			btoa(
				JSON.stringify({
					a: account.id,
					n: name,
					l: "auto",
					t: now(),
					r: { data },
				} satisfies FakeInstallId),
			),
		serveCapture: async (_grant, account, { name, domain }) => {
			if (!account.deployments.some((one) => one.name === name))
				throw new CloudflareError(`${account.name} has no deployment named ${name}`);
			return { host: domain, path: "/_p" };
		},
		install: async (_grant, account, { name, location }) => {
			if (account.id === "acc-unknown-free") throw new NeedsWorkersPaid();
			return btoa(
				JSON.stringify({ a: account.id, n: name, l: location, t: now() } satisfies FakeInstallId),
			);
		},
		carryOn: async (_grant, accountId, installId, _by) => {
			const id = decodeFake(installId);
			if (!id || id.a !== accountId) throw new CloudflareError("There is no such install");
			return btoa(JSON.stringify({ ...id, k: now() } satisfies FakeInstallId));
		},
		progress: async (_by, accountId, installId) => {
			const id = decodeFake(installId);
			if (!id || id.a !== accountId) return null;
			let elapsed = now() - id.t;
			let stopped = false;
			const steps = (
				id.r ? removeStepsOf(id.n, id.r.data) : id.u ? updateStepsOf(id.n) : stepsOf(id.n)
			).map((step) => {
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
							"Cloudflare refused the image: this account has no Containers yet. Turn them on in the dashboard (Containers), then try again.",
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
				dashboard: `https://${id.n}.${subdomain}.workers.dev/`,
				steps,
				...(id.u ? { update: { from: "fake-1", to: FAKE_RELEASE } } : {}),
				...(id.r ? { removal: id.r } : {}),
				// The stand-in keeps nothing, so its token can be shown again and again.
				adminTokenHeld: !id.u && !id.r && steps.every((step) => step.state === "done"),
			};
		},
		// The stand-in keeps no installs, so has none to list or remove.
		unfinished: async () => [],
		remove: async () => {},
		revealAdminToken: async (_by, accountId, installId) =>
			decodeFake(installId)?.a === accountId ? "f".repeat(64) : null,
		// The stand-in's deployment is none: its link goes where its dashboard would be.
		ownerLink: async (_person, accountId, installId) => {
			const id = decodeFake(installId);
			if (id?.a !== accountId) return null;
			return { url: `https://${id.n}.${id.a.replace(/^acc-/u, "")}.workers.dev/welcome` };
		},
	};
}
