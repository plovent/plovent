/**
 * The flow's server functions: what each screen loads, and what its buttons
 * do. Each reads the session first; with none, the screen asks to sign in.
 */

import { redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";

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
		accounts: await set.cloudflare.accounts(session.token),
	};
});

/** The session and one of its accounts, or off to /start. */
async function accountFor(accountId: string) {
	const { cloudflareOf, sessionOf } = await import("./session.ts");
	const set = cloudflareOf();
	const session = set && (await sessionOf(set.secret));
	if (!set || !session) throw redirect({ to: "/start", search: {} });
	const accounts = await set.cloudflare.accounts(session.token);
	const account = accounts.find((one) => one.id === accountId);
	if (!account) throw redirect({ to: "/start", search: {} });
	return { ...set, session, account, accounts };
}

export const loadAccount = createServerFn({ method: "GET" })
	.validator((accountId: string) => accountId)
	.handler(async ({ data: accountId }) => {
		const { session, account, accounts } = await accountFor(accountId);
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
			// The rest, for the switcher at the top of the account's screens.
			accounts,
			branch: branchOf(account),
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
		const { cloudflare, session, account } = await accountFor(data.accountId);
		const name = data.name.trim();
		const problem = nameProblem(name, account);
		if (problem) return { problem };
		if (branchOf(account).kind !== "install")
			return { problem: "This account can't install plovent" };
		const location = LOCATIONS.find((one) => one.id === data.location)?.id ?? "auto";
		// Signed in to read only: Cloudflare is asked again, for what installing takes.
		if (!session.canInstall)
			return {
				authorize: `/auth/cloudflare?${new URLSearchParams({ account: account.id, name, location })}`,
			};
		try {
			return { installId: await cloudflare.install(session.token, account, { name, location }) };
		} catch (error) {
			const { CloudflareError, NeedsWorkersPaid } = await import("./cloudflare.ts");
			if (error instanceof NeedsWorkersPaid) return { needsWorkersPaid: true as const };
			if (error instanceof CloudflareError) return { problem: error.message };
			throw error;
		}
	});

export const loadInstall = createServerFn({ method: "GET" })
	.validator((input: { accountId: string; installId: string }) => input)
	.handler(async ({ data }): Promise<Install> => {
		const { cloudflare, session } = await accountFor(data.accountId);
		const install = await cloudflare.progress(session.token, data.accountId, data.installId);
		if (!install) throw redirect({ to: "/start/$account", params: { account: data.accountId } });
		return install;
	});

/** Where the stand-in keeps the hosted waitlist, in `vite dev`. */
const devWaitlist = new Map<string, string>();

/** A hosted plovent's waitlist: an address and why, kept in the site's KV, never in analytics. */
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
