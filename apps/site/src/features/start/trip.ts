/**
 * A trip to Cloudflare's consent and back, as far as it can be said without
 * a request: what it asks Cloudflare for, whose it is, and what coming back
 * with a code does. Signing in starts from a link. Everything that changes
 * an account (an install, one carried on or removed, an update, a removal,
 * capture served from a domain) starts from the person's own session
 * (server.ts), which names them in the trip, and runs only where Cloudflare
 * then signs that same person in. A link carries none of it: a page elsewhere
 * could send someone to one, and Cloudflare's consent says nothing of what
 * it would do.
 */

import {
	CaptureRefused,
	type Cloudflare,
	CloudflareError,
	DOMAIN_SCOPES,
	type Grant,
	INSTALL_SCOPES,
	InstallRefused,
	mayInstall,
	mayMakeTokens,
	mayServeCapture,
	NeedsWorkersPaid,
	SIGN_IN_SCOPES,
	TAG_SCOPES,
	TOKEN_SCOPES,
	TRAFFIC_SCOPES,
} from "./cloudflare.ts";
import { domainOf } from "./installer/capture.ts";
import { RENEW_SCOPE } from "./installer/oauth.ts";
import { branchOf, nameProblem, type Person } from "./journey.ts";
import type { Trip } from "./session.ts";

/** What a run's trip carries beside its state and verifier: the run, without who began it. */
export type Intent = Omit<Trip, "state" | "verifier" | "by">;

/** The parameters a link to `/auth/cloudflare` once began a run with. */
const RUN_PARAMS = [
	"account",
	"name",
	"location",
	"tokens",
	"retry",
	"remove",
	"update",
	"uninstall",
	"confirm",
	"data",
	"serve",
	"domain",
] as const;

/** Whether a link to `/auth/cloudflare` asks for more than signing in, which a link can't. */
export const asksForMore = (params: URLSearchParams) => RUN_PARAMS.some((name) => params.has(name));

/**
 * What a trip asks Cloudflare for. Signing in reads, and may not renew. A
 * run asks for all an install takes, at once, so it never stops halfway to
 * ask, its tokens' included, and to renew, so it never stops to ask again
 * either; a removal asks besides for the zone scopes, to take any route
 * serving its capture, and so does carrying one on that stopped
 * (`carrying`): its new sign-in is the one it goes on with. Serving capture
 * from a domain asks only for Workers Admin and the zone scopes.
 */
export function scopesOf({ install, carry, update, uninstall, serve }: Intent = {}): string[] {
	if (serve)
		return [
			...new Set([...SIGN_IN_SCOPES, ...TRAFFIC_SCOPES, INSTALL_SCOPES[0], ...DOMAIN_SCOPES]),
		];
	if (carry || install || update || uninstall)
		return [
			...new Set([
				...SIGN_IN_SCOPES,
				...TRAFFIC_SCOPES,
				...INSTALL_SCOPES,
				...TAG_SCOPES,
				...TOKEN_SCOPES,
				...(uninstall || carry?.zones ? DOMAIN_SCOPES : []),
				RENEW_SCOPE,
			]),
		];
	return [...SIGN_IN_SCOPES, ...TRAFFIC_SCOPES];
}

/** What an account's screens ask to begin, besides an install, whose account is looked at first. */
export type Asked =
	| { kind: "carry"; accountId: string; installId: string; why: "tokens" | "retry" | "remove" }
	| { kind: "update"; accountId: string; name: string }
	| { kind: "uninstall"; accountId: string; name: string; confirm: string; data: boolean }
	| { kind: "serve"; accountId: string; name: string; domain: string };

/** A string as a screen sent it, or none: what is sent is checked, not trusted. */
const said = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * The run a screen asked for, checked: a stopped install waiting on its
 * tokens (`tokens`), failed and tried again (`retry`), or to have what it
 * made removed (`remove`); a deployment to update; one to remove, not without
 * its name typed, its data too where asked; one whose capture to serve from
 * a domain. Or why not, in words for the screen.
 */
export function intentOf(asked: Asked): Intent | { problem: string } {
	const sent: Record<string, unknown> = asked;
	const nothing = { problem: "That didn't go through. Try again." };
	const accountId = said(sent.accountId);
	const name = said(sent.name);
	if (!accountId) return nothing;
	switch (sent.kind) {
		case "carry": {
			const installId = said(sent.installId);
			const { why } = sent;
			if (!installId || (why !== "tokens" && why !== "retry" && why !== "remove")) return nothing;
			// Removing deletes the tokens it made, so asks for what tokens take, as they did.
			return { carry: { accountId, installId, tokens: why !== "retry", remove: why === "remove" } };
		}
		case "update":
			return name ? { update: { accountId, name } } : nothing;
		case "uninstall":
			if (!name) return nothing;
			if (said(sent.confirm) !== name)
				return { problem: "Type the deployment's name exactly to remove it." };
			return { uninstall: { accountId, name, data: sent.data === true } };
		case "serve": {
			if (!name) return nothing;
			const domain = domainOf(said(sent.domain));
			return domain
				? { serve: { accountId, name, domain } }
				: { problem: "That isn't a domain. Type one such as example.com." };
		}
		default:
			return nothing;
	}
}

/**
 * A carry's intent, as the run it carries on makes it: a deployment's
 * removal that stopped (its sign-in lapsed, or Cloudflare refused a step)
 * goes on with the sign-in the carry's consent gives, which without the zone
 * scopes would leave the routes serving its capture, their Worker gone. So
 * it asks for them as removing did. `run` is the stopped run as its object
 * shows it to the person who began it, null where it shows them none; any
 * other intent, and any other run, is as it was.
 */
export function carrying(
	intent: Intent,
	run: { removal?: unknown; update?: unknown } | null,
): Intent {
	if (!intent.carry || intent.carry.remove || !run?.removal) return intent;
	return { ...intent, carry: { ...intent.carry, zones: true } };
}

/**
 * Whether a trip's run is the person's Cloudflare signed in: it was begun
 * from their session, which named them. One begun by nobody, as a link would
 * have it, is no one's.
 */
export const begunBy = (trip: Trip, person: Person) =>
	trip.by !== undefined && trip.by === person.id;

/** Back where the person came from, with why, and an install's form as they left it. */
export function backFrom(trip: Trip | null, error: string, taken: readonly string[] = []): string {
	const { install, carry, update, uninstall, serve } = trip ?? {};
	if (carry)
		return `/start/${encodeURIComponent(carry.accountId)}/install/${encodeURIComponent(carry.installId)}?error=${error}`;
	if (install)
		return `/start/${encodeURIComponent(install.accountId)}?${new URLSearchParams({
			error,
			name: install.name,
			location: install.location,
			...(taken.length > 0 ? { taken: taken.join(",") } : {}),
		})}`;
	const account = (update ?? uninstall ?? serve)?.accountId;
	return account ? `/start/${encodeURIComponent(account)}?error=${error}` : `/start?error=${error}`;
}

/**
 * A deployment's capture just served from a domain, as the callback says it
 * to the account's screen: sealed (session.ts), so no link can say it.
 */
export interface Served {
	/** The person who served it. */
	by: string;
	accountId: string;
	name: string;
	/** Where it now serves, `https://<domain>/_p`. */
	at: string;
}

/** What the account's screen shows of it: only to the person who served it, on that account. */
export const servedTo = (served: Served | null, person: Person, accountId: string) =>
	served && served.by === person.id && served.accountId === accountId
		? { name: served.name, at: served.at }
		: undefined;

/** Where the browser goes, back from Cloudflare's consent, and what the site keeps of the trip. */
export interface Landing {
	/** A path on the site. */
	to: string;
	/** Signing in's own: the session to start, which reads only. */
	session?: { person: Person; token: string; expiresAt: number };
	/**
	 * A run set going: the person Cloudflare just signed in, who began it
	 * (`begunBy`). Who they are and no more, never the run's sign-in: the run's
	 * screen is theirs to land on where their session's hour ended on the way.
	 */
	began?: Person;
	/** A deployment's capture just served, to say on its account's screen. */
	served?: Served;
}

/**
 * Back from Cloudflare with a code: traded for a token, and the trip's end
 * met. Signing in starts the session. Back from Install's consent, the
 * install starts and the browser goes to its progress; back from carrying
 * one on, at its tokens or after a failure, the stopped install carries on
 * with the fresh sign-in; back from removing one, it removes what it made;
 * back from updating a deployment, the update starts and the browser goes to
 * its progress; back from removing one, the removal does; back from serving
 * capture, it is served. A run is its beginner's alone (`begunBy`), and the
 * sign-in given to one is the run's, which lets go of it when it stops: it
 * never becomes the session's, which stays as it was; the landing says who
 * began it (`began`), for a session whose hour ended on the way. A sign-in no run took,
 * as where Cloudflare's screen left a permission off or the account couldn't
 * take the install, is let go of here. Every failure lands on a page with a
 * reason it can say, an install's form as it was left.
 */
export async function land(
	cloudflare: Cloudflare,
	trip: Trip,
	code: string,
	redirectUri: string,
	report: (what: string, error: unknown) => void = () => {},
): Promise<Landing> {
	const { install, carry, update, uninstall, serve } = trip;
	const back = (error: string, taken: readonly string[] = []) => ({
		to: backFrom(trip, error, taken),
	});
	let grant: Grant | undefined;
	// Whether the grant went on to the session or a run, which lets go of it itself.
	let handed = false;
	try {
		grant = await cloudflare.exchange({ code, verifier: trip.verifier, redirectUri });
		const person = await cloudflare.person(grant.token);
		if (!install && !carry && !update && !uninstall && !serve) {
			handed = true;
			return { to: "/start", session: { person, token: grant.token, expiresAt: grant.expiresAt } };
		}
		if (!begunBy(trip, person)) return back("someone-else");
		const canInstall = mayInstall(grant.scopes);
		const canMakeTokens = mayMakeTokens(grant.scopes);
		if (carry) {
			// Cloudflare shows the token scope switched off; left so, nothing is made.
			if (carry.tokens && !canMakeTokens) return back("tokens-off");
			if (!canInstall) return back("narrowed");
			const account = encodeURIComponent(carry.accountId);
			if (carry.remove) {
				await cloudflare.remove(grant, carry.accountId, carry.installId, person.id);
				handed = true;
				return {
					to: `/start/${account}/install/${encodeURIComponent(carry.installId)}`,
					began: person,
				};
			}
			const id = await cloudflare.carryOn(grant, carry.accountId, carry.installId, person.id);
			handed = true;
			return { to: `/start/${account}/install/${encodeURIComponent(id)}`, began: person };
		}
		if (update) {
			// Switched off on Cloudflare's screen, what updating needs wasn't granted. Tokens may be:
			// an update makes one only where a table's columns changed, and asks then.
			if (!canInstall) return back("narrowed");
			const account = (await cloudflare.accounts(grant.token)).find(
				(one) => one.id === update.accountId,
			);
			if (!account) return back("unavailable-install");
			const id = await cloudflare.update(grant, account, { name: update.name, by: person.id });
			handed = true;
			return { to: `/start/${account.id}/install/${encodeURIComponent(id)}`, began: person };
		}
		if (serve) {
			// Switched off on Cloudflare's screen, the domain's scopes weren't granted.
			if (!mayServeCapture(grant.scopes)) return back("narrowed");
			const account = (await cloudflare.accounts(grant.token)).find(
				(one) => one.id === serve.accountId,
			);
			if (!account) return back("unavailable-install");
			// Done at once, and the sign-in with it: no run takes it.
			const served = await cloudflare.serveCapture(grant, account, {
				name: serve.name,
				domain: serve.domain,
			});
			return {
				to: `/start/${account.id}`,
				served: {
					by: person.id,
					accountId: account.id,
					name: serve.name,
					at: `https://${served.host}${served.path}`,
				},
			};
		}
		if (uninstall) {
			// Its tokens go too, which takes the token scope as installing did.
			if (!canInstall) return back("narrowed");
			if (!canMakeTokens) return back("tokens-off");
			const account = (await cloudflare.accounts(grant.token)).find(
				(one) => one.id === uninstall.accountId,
			);
			if (!account) return back("unavailable-install");
			const id = await cloudflare.uninstall(grant, account, {
				name: uninstall.name,
				data: uninstall.data,
				by: person.id,
			});
			handed = true;
			return { to: `/start/${account.id}/install/${encodeURIComponent(id)}`, began: person };
		}
		if (!install) return { to: "/start" };
		// Switched off on Cloudflare's screen, the install's permissions weren't granted.
		if (!canInstall) return back("narrowed");
		if (!canMakeTokens) return back("tokens-off");
		const account = (await cloudflare.accounts(grant.token)).find(
			(one) => one.id === install.accountId,
		);
		if (!account || branchOf(account).kind !== "install" || nameProblem(install.name, account))
			return back("unavailable-install");
		const id = await cloudflare.install(grant, account, { ...install, by: person.id });
		handed = true;
		return { to: `/start/${account.id}/install/${encodeURIComponent(id)}`, began: person };
	} catch (error) {
		// Found at the install's first step, before anything was made: the upgrade screen.
		if (error instanceof NeedsWorkersPaid && install)
			return { to: `/start/${encodeURIComponent(install.accountId)}?needs=workers-paid` };
		// Refused before anything was made, for a reason the form can say.
		if (error instanceof InstallRefused) return back(error.code, error.taken);
		if (error instanceof CaptureRefused) return back(error.code);
		// Otherwise the page can't say why, so the Worker's logs do.
		report("Cloudflare's callback failed", error);
		return back(error instanceof CloudflareError ? "refused" : "failed");
	} finally {
		if (grant && !handed) await cloudflare.letGo(grant);
	}
}
