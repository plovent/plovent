/**
 * The flow's server functions: what each screen loads, and what its buttons
 * do. Each reads the session first; with none, the screen asks to sign in.
 * What asks Cloudflare needs the session's token still good; a run's own
 * screen needs only who the person is, which the session says for as long
 * as a run may take (session-state.ts).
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
	waitlistEntry,
} from "./journey.ts";
import type { Session } from "./session-state.ts";
import type { Asked, Intent, Served } from "./trip.ts";

/** What /start loads: sign-in, or the accounts. */
export type StartData =
	| { signedIn: false; available: boolean }
	| { signedIn: true; person: Person; accounts: Account[] };

export const loadStart = createServerFn({ method: "GET" }).handler(async (): Promise<StartData> => {
	const { cloudflareOf, sessionOf } = await import("./session.ts");
	const { signedIn } = await import("./session-state.ts");
	const set = cloudflareOf();
	const session = set && (await sessionOf(set.secret));
	// Known still for a run of theirs, their token's hour up: to Cloudflare, signed out.
	if (!set || !session || !signedIn(session, Date.now()))
		return { signedIn: false, available: set !== null };
	return {
		signedIn: true,
		person: session.person,
		accounts: await accountsOf(set.cloudflare, session, set.secret),
	};
});

/**
 * The session's accounts. Where Cloudflare no longer takes its token, as
 * once an install has let go of it, the token goes from the session and
 * sign-in says why; the person stays known where a run of theirs keeps them
 * so (session-state.ts).
 */
async function accountsOf(cloudflare: Cloudflare, session: Session, secret: string) {
	try {
		return await cloudflare.accounts(session.token);
	} catch (error) {
		const { SignInLapsed } = await import("./cloudflare.ts");
		if (!(error instanceof SignInLapsed)) throw error;
		const { lapseSession } = await import("./session.ts");
		await lapseSession(session, secret);
		throw redirect({ to: "/start", search: { error: "lapsed" } });
	}
}

/**
 * The session, or off to /start: who the person is, which is all a run's
 * own screen asks (its progress, its admin token once, a way back into its
 * dashboard, carrying it on through Cloudflare's consent). Its token may
 * have lapsed: what asks Cloudflare with it goes through `accountFor`.
 */
async function sessionFor() {
	const { cloudflareOf, sessionOf } = await import("./session.ts");
	const set = cloudflareOf();
	const session = set && (await sessionOf(set.secret));
	if (!set || !session) throw redirect({ to: "/start", search: {} });
	return { ...set, session };
}

/** The session, its token still Cloudflare's to take, and one of its accounts, or off to /start. */
async function accountFor(accountId: string) {
	const set = await sessionFor();
	const { signedIn } = await import("./session-state.ts");
	if (!signedIn(set.session, Date.now()))
		throw redirect({ to: "/start", search: { error: "lapsed" } });
	const accounts = await accountsOf(set.cloudflare, set.session, set.secret);
	const account = accounts.find((one) => one.id === accountId);
	if (!account) throw redirect({ to: "/start", search: {} });
	return { ...set, account, accounts };
}

export const loadAccount = createServerFn({ method: "GET" })
	.validator((input: { accountId: string; served?: string | undefined }) => input)
	.handler(async ({ data }) => {
		const { cloudflare, secret, session, account, accounts } = await accountFor(data.accountId);
		const { getRequest, getRequestUrl } = await import("@tanstack/react-start/server");
		const { unseal } = await import("./seal.ts");
		const { servedTo } = await import("./trip.ts");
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
			// A deployment's capture just served from a domain, as the callback sealed it for this
			// person and account (session.ts): what the address says of it otherwise isn't shown.
			served: servedTo(
				await unseal<Served>(typeof data.served === "string" ? data.served : undefined, secret),
				session.person,
				account.id,
			),
		};
	});

/**
 * Off to Cloudflare's consent for a run the session's person asked for: the
 * trip there named theirs, and where to send the browser. Only from here: a
 * link can begin none (routes/auth/cloudflare/index.ts), as the callback runs
 * one only for the person who began it.
 */
async function consentFor(set: Awaited<ReturnType<typeof sessionFor>>, intent: Intent) {
	const { tripTo } = await import("./session.ts");
	const { scopesOf } = await import("./trip.ts");
	const { getRequestUrl } = await import("@tanstack/react-start/server");
	return tripTo(set, getRequestUrl().origin, scopesOf(intent), {
		...intent,
		by: set.session.person.id,
	});
}

export const beginInstall = createServerFn({ method: "POST" })
	.validator((input: { accountId: string; name: string; location: string }) => input)
	.handler(async ({ data }) => {
		const set = await accountFor(data.accountId);
		const { account } = set;
		const name = typeof data.name === "string" ? data.name.trim() : "";
		const problem = nameProblem(name, account);
		if (problem) return { problem };
		if (branchOf(account).kind !== "install")
			return { problem: "This account can't install Plovent" };
		const location = LOCATIONS.find((one) => one.id === data.location)?.id ?? "auto";
		// Cloudflare is asked again each time, for what installing takes and to renew it as it
		// runs: the install starts back from its consent (routes/auth/cloudflare/callback.ts).
		return {
			authorize: await consentFor(set, { install: { accountId: account.id, name, location } }),
		};
	});

/**
 * Begins what an account's screens offer besides installing: a stopped
 * install carried on or what it made removed, a deployment updated or
 * removed, its capture served from a domain. Cloudflare is asked again each
 * time, and the run starts back from its consent.
 */
export const beginRun = createServerFn({ method: "POST" })
	.validator((input: Asked) => input)
	.handler(async ({ data }) => {
		const set = await sessionFor();
		const { carrying, intentOf } = await import("./trip.ts");
		const intent = intentOf(data);
		if ("problem" in intent) return intent;
		// A stopped run carried on is asked what it is, as its object says it to its beginner:
		// a removal's consent asks for the zone scopes again (`carrying`).
		const run = intent.carry
			? await set.cloudflare.progress(
					set.session.person.id,
					intent.carry.accountId,
					intent.carry.installId,
				)
			: null;
		return { authorize: await consentFor(set, carrying(intent, run)) };
	});

export const loadInstall = createServerFn({ method: "GET" })
	.validator((input: { accountId: string; installId: string }) => input)
	.handler(async ({ data }): Promise<{ install: Install; person: Person }> => {
		const { cloudflare, session, secret } = await sessionFor();
		const install = await cloudflare.progress(session.person.id, data.accountId, data.installId);
		if (!install) throw redirect({ to: "/start/$account", params: { account: data.accountId } });
		// Theirs, as its object answered: the session lasts as long as the run stays theirs to
		// watch, so this screen is not lost when their sign-in's hour is up.
		const { keepWatching } = await import("./session.ts");
		await keepWatching(session, install.yoursUntil, secret);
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

/**
 * A hosted Plovent's waitlist: an address and why, kept in the site's KV,
 * never in analytics. Anyone may join, so what is sent is checked
 * (journey.ts's `waitlistEntry`) and, as feedback is, limited to a few a
 * minute from any one address.
 */
export const joinWaitlist = createServerFn({ method: "POST" })
	.validator((input: { email: string; reason: string }) => input)
	.handler(async ({ data }) => {
		const joining = waitlistEntry(data);
		if (!joining) return { problem: "That doesn't look like an email address" } as const;
		const { env } = await import("cloudflare:workers");
		const { getRequest } = await import("@tanstack/react-start/server");
		// Feedback's limit (wrangler.jsonc), under a key of the waitlist's own.
		const limit = env.FEEDBACK_LIMIT as
			| { limit(options: { key: string }): Promise<{ success: boolean }> }
			| undefined;
		const address = getRequest().headers.get("cf-connecting-ip") ?? "unknown";
		if (limit && !(await limit.limit({ key: `waitlist:${address}` })).success)
			return { problem: "That's a few in a minute. Give it a moment and try again." } as const;
		const entry = JSON.stringify({ reason: joining.reason, at: new Date().toISOString() });
		const kv = env.WAITLIST as { put(key: string, value: string): Promise<void> } | undefined;
		if (kv) await kv.put(`hosted:${joining.email}`, entry);
		else if (import.meta.env.DEV) devWaitlist.set(joining.email, entry);
		else return { problem: "The waitlist isn't open yet" };
		return { joined: true as const };
	});

export type { Location };
