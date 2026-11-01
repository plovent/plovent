/**
 * The flow's server functions: what each screen loads, and what its buttons
 * do. Each reads the session first; with none, the screen asks to sign in.
 */

import { redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";

import type { Cloudflare } from "./cloudflare.ts";
import type { Install } from "./install.ts";
import {
	type Account,
	branchOf,
	LOCATIONS,
	type Location,
	locationNear,
	nameProblem,
	type Person,
} from "./journey.ts";

/** What /start loads: sign-in, or the accounts. */
export type StartData =
	| { signedIn: false; available: boolean }
	| { signedIn: true; person: Person; accounts: Account[] };

export const loadStart = createServerFn({ method: "GET" }).handler(async (): Promise<StartData> => {
	const { cloudflareOf, sessionOf } = await import("./session.ts");
	const set = cloudflareOf();
	const session = set && (await sessionOf(set.secret));
	if (!set || !session) return { signedIn: false, available: set !== null };
	return {
		signedIn: true,
		person: session.person,
		accounts: await accountsOf(set.cloudflare, session.token),
	};
});

/**
 * The session's accounts. Where Cloudflare no longer takes its token, as
 * once an install has let go of it, the session ends and sign-in says why.
 */
async function accountsOf(cloudflare: Cloudflare, token: string) {
	try {
		return await cloudflare.accounts(token);
	} catch (error) {
		const { SignInLapsed } = await import("./cloudflare.ts");
		if (!(error instanceof SignInLapsed)) throw error;
		const { endSession } = await import("./session.ts");
		endSession();
		throw redirect({ to: "/start", search: { error: "lapsed" } });
	}
}

/** The session, or off to /start. */
async function sessionFor() {
	const { cloudflareOf, sessionOf } = await import("./session.ts");
	const set = cloudflareOf();
	const session = set && (await sessionOf(set.secret));
	if (!set || !session) throw redirect({ to: "/start", search: {} });
	return { ...set, session };
}

/** The session and one of its accounts, or off to /start. */
async function accountFor(accountId: string) {
	const set = await sessionFor();
	const accounts = await accountsOf(set.cloudflare, set.session.token);
	const account = accounts.find((one) => one.id === accountId);
	if (!account) throw redirect({ to: "/start", search: {} });
	return { ...set, account, accounts };
}

export const loadAccount = createServerFn({ method: "GET" })
	.validator((accountId: string) => accountId)
	.handler(async ({ data: accountId }) => {
		const { cloudflare, session, account, accounts } = await accountFor(accountId);
		const { getRequest, getRequestUrl } = await import("@tanstack/react-start/server");
		// Cloudflare's edge says where the request came from; absent off Cloudflare.
		const cf = (
			getRequest() as Request & {
				cf?: { country?: string; continent?: string; isEUCountry?: string };
			}
		).cf;
		return {
			person: session.person,
			account,
			// Installs of theirs here that stopped, or are still going.
			unfinished: await cloudflare.unfinished(session.person.id, account.id),
			// The rest, for the switcher at the top of the account's screens.
			accounts,
			branch: branchOf(account),
			// What its sites drew last week, for what installing would cost: asked only before one.
			traffic:
				branchOf(account).kind === "install"
					? await cloudflare.traffic(session.token, account.id)
					: null,
			origin: getRequestUrl().origin,
			// Where the install form starts: near the person installing.
			near: locationNear({
				country: cf?.country,
				continent: cf?.continent,
				isEUCountry: cf?.isEUCountry,
			}),
		};
	});

export const beginInstall = createServerFn({ method: "POST" })
	.validator((input: { accountId: string; name: string; location: string }) => input)
	.handler(async ({ data }) => {
		const { account } = await accountFor(data.accountId);
		const name = data.name.trim();
		const problem = nameProblem(name, account);
		if (problem) return { problem };
		if (branchOf(account).kind !== "install")
			return { problem: "This account can't install Plovent" };
		const location = LOCATIONS.find((one) => one.id === data.location)?.id ?? "auto";
		// Cloudflare is asked again each time, for what installing takes and to renew it as it
		// runs: the install starts back from its consent (routes/auth/cloudflare/callback.ts).
		return {
			authorize: `/auth/cloudflare?${new URLSearchParams({ account: account.id, name, location })}`,
		};
	});

export const loadInstall = createServerFn({ method: "GET" })
	.validator((input: { accountId: string; installId: string }) => input)
	.handler(async ({ data }): Promise<{ install: Install; person: Person }> => {
		const { cloudflare, session } = await sessionFor();
		const install = await cloudflare.progress(session.person.id, data.accountId, data.installId);
		if (!install) throw redirect({ to: "/start/$account", params: { account: data.accountId } });
		return { install, person: session.person };
	});

/** A done install's admin token, shown once: Plovent forgets it as it hands it over. */
export const revealAdminToken = createServerFn({ method: "POST" })
	.validator((input: { accountId: string; installId: string }) => input)
	.handler(async ({ data }) => {
		const { cloudflare, session } = await sessionFor();
		// Full access to the deployment: only to the person who deployed it.
		return {
			token: await cloudflare.revealAdminToken(session.person.id, data.accountId, data.installId),
		};
	});

/**
 * A link that signs the person in to a done install's dashboard once, as its
 * owner: made as they ask, good for fifteen minutes.
 */
export const openDashboard = createServerFn({ method: "POST" })
	.validator((input: { accountId: string; installId: string }) => input)
	.handler(async ({ data }) => {
		const { cloudflare, session } = await sessionFor();
		const link = await cloudflare.ownerLink(session.person, data.accountId, data.installId);
		return (
			link ?? { error: "The install no longer holds what signs you in. Sign in on the dashboard." }
		);
	});

/** Where the stand-in keeps the hosted waitlist, in `vite dev`. */
const devWaitlist = new Map<string, string>();

/** A hosted Plovent's waitlist: an address and why, kept in the site's KV, never in analytics. */
export const joinWaitlist = createServerFn({ method: "POST" })
	.validator((input: { email: string; reason: string }) => input)
	.handler(async ({ data }) => {
		const email = data.email.trim().toLowerCase();
		if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) || email.length > 254)
			return { problem: "That doesn't look like an email address" } as const;
		const entry = JSON.stringify({
			reason: data.reason.slice(0, 40),
			at: new Date().toISOString(),
		});
		const { env } = await import("cloudflare:workers");
		const kv = env.WAITLIST as { put(key: string, value: string): Promise<void> } | undefined;
		if (kv) await kv.put(`hosted:${email}`, entry);
		else if (import.meta.env.DEV) devWaitlist.set(email, entry);
		else return { problem: "The waitlist isn't open yet" };
		return { joined: true as const };
	});

export type { Location };
