/**
 * Each install runs in a Durable Object of its own, a step at a time on its
 * alarm, so it carries on when the person closes the tab and starts again
 * where it stopped. What it holds that matters, the person's Cloudflare
 * sign-in and the values Cloudflare shows once, it keeps sealed under the
 * site's secret. The sign-in it renews as it goes (grant.ts) and lets go of,
 * revoking it at Cloudflare, the moment the install is done or stops: able
 * to make tokens of any kind, it is held only while a step runs, and
 * carrying on asks for it again. Where Cloudflare won't revoke it just then,
 * that is tried again for a day. Done, the install keeps none of those
 * values but the admin token, until it has been shown once or a day has
 * passed; stopped, it is forgotten a week on, or, as the person asks,
 * removes what it made (uninstall.ts) and then itself.
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";

import { type Install, partsOf, type StepId } from "../install.ts";
import type { Location } from "../journey.ts";
import { seal, unseal } from "../seal.ts";
import {
	advance,
	afterRateLimit,
	beginAgain,
	carryOn,
	currentStep,
	type InstallState,
	installOf,
	newInstall,
	stepOf,
} from "./engine.ts";
import { type Held, held, ready, type SignIn } from "./grant.ts";
import { type Client, revoke } from "./oauth.ts";
import { releaseAt, ReleaseUnanswered } from "./release.ts";
import { ApiError, type Rest, rest } from "./rest.ts";
import { type Kept, type Made, nothingMade, NotYet, WaitUntil } from "./steps.ts";
import {
	bucketTagged,
	databaseTagged,
	queueTagged,
	TAG,
	type Tagged,
	tagsOf,
	untaggable,
	workerTagged,
} from "./tags.ts";
import { EMPTIED_A_TURN, type Scope, uninstall } from "./uninstall.ts";

interface Env {
	SESSION_SECRET?: string;
	CF_OAUTH_CLIENT_ID?: string;
	CF_OAUTH_CLIENT_SECRET?: string;
}

/** How long a stopped install is kept, to be carried on, before it is forgotten. */
const KEPT_MS = 7 * 24 * 60 * 60_000;
/** How long a done install's admin token waits to be shown. */
const SHOW_MS = 24 * 60 * 60_000;
/** How long a sign-in stays sealed past its hold, for letting go of it late. */
const LET_GO_MS = 60 * 60_000;
/** How soon to try again where the release couldn't be read, or Cloudflare couldn't renew or revoke. */
const RETRY_MS = 30_000;
/** How long revoking a sign-in Cloudflare wouldn't is tried again for, and the longest between tries. */
const OWED_MS = 24 * 60 * 60_000;
const OWED_MOST_MS = 60 * 60_000;

const LAPSED = "Cloudflare's sign-in has lapsed: sign in again to carry on";

/** Sign-ins let go of that Cloudflare couldn't revoke then: their refresh tokens, to revoke yet. */
interface Owed {
	tokens: string[];
	/** When the first of them was owed, and how often they have been tried since. */
	since: number;
	tries: number;
	/** When to try next. */
	next: number;
}

/** Removing what a stopped install made: under way, or stopped, saying why. */
interface Removing {
	error?: string;
	/** Tries Cloudflare was busy for. */
	tries?: number;
	/**
	 * What it found its own on the first try, kept for the rest: removing
	 * clears a piece's tags before deleting it, so they'd say otherwise.
	 */
	scope?: Scope;
}
/** Tries of removing that Cloudflare is busy for before it stops. */
const REMOVE_TRIES = 6;

/**
 * What removing a stopped install takes: the parts of the deployment it got
 * to, by the steps that began. Their names were free when it began, and
 * have been its alone since (install-list.ts); data kept from before it stays.
 */
function scopeOf({ steps, made }: InstallState): Scope {
	const began = (id: StepId) => (steps[id]?.state ?? "waiting") !== "waiting";
	return {
		bucket: began("bucket") && !made.kept?.bucket,
		queue: began("queue"),
		database: began("queue") && !made.kept?.database,
		tokens: made.tokensBegun ?? [],
		tables: began("tables"),
		workers: began("workers"),
		daily: began("daily"),
	};
}

/**
 * The scope, less any piece it tagged as its own that no longer says so:
 * made something else's since, it stays. Where tags can't be read, as when
 * the person left their scope off this time, the names stand alone.
 */
async function ownScope(api: Rest, state: InstallState): Promise<Scope> {
	const { made, id } = state;
	const parts = partsOf(state.name);
	const ours = async (piece: NonNullable<Made["tagged"]>[number], tagged: Tagged) => {
		if (!made.tagged?.includes(piece)) return true;
		try {
			return (await tagsOf(api, tagged))[TAG.install] === id;
		} catch (error) {
			if (untaggable(error)) return true;
			throw error;
		}
	};
	const scope = scopeOf(state);
	return {
		...scope,
		bucket: scope.bucket && (await ours("bucket", bucketTagged(parts.bucket))),
		// The queues go together, or not at all: only while each it tagged still says it's this install's.
		queue:
			scope.queue &&
			(!made.ingestQueueId || (await ours("ingest-queue", queueTagged(made.ingestQueueId)))) &&
			(!made.evaluationsQueueId ||
				(await ours("evaluations-queue", queueTagged(made.evaluationsQueueId)))) &&
			(!made.urgentQueueId || (await ours("urgent-queue", queueTagged(made.urgentQueueId)))) &&
			(!made.deadLettersId || (await ours("dead-letters", queueTagged(made.deadLettersId)))) &&
			(!made.queueId || (await ours("queue", queueTagged(made.queueId)))) &&
			(!made.destinationsDeadLettersId ||
				(await ours("destinations-dead-letters", queueTagged(made.destinationsDeadLettersId)))),
		database:
			scope.database &&
			(!made.databaseId || (await ours("database", databaseTagged(made.databaseId)))),
		workers:
			scope.workers &&
			(await ours("worker", workerTagged(parts.worker))) &&
			(await ours("auth", workerTagged(parts.auth))),
	};
}

export class Installs extends DurableObject<Env> {
	private get secret() {
		const secret = this.env.SESSION_SECRET;
		if (!secret) throw new Error("The site has no SESSION_SECRET");
		return secret;
	}

	/** The OAuth client renewing and revoking takes, where the site has one. */
	private get client(): Client | undefined {
		const { CF_OAUTH_CLIENT_ID: clientId, CF_OAUTH_CLIENT_SECRET: clientSecret } = this.env;
		return clientId && clientSecret ? { clientId, clientSecret } : undefined;
	}

	private async held() {
		return unseal<Held>(await this.ctx.storage.get<string>("grant"), this.secret);
	}

	/**
	 * Holds the sign-in, and notes how long it could be held: for that long
	 * the run is its beginner's to watch without signing in again
	 * (`progress`), kept past letting go of the sign-in itself.
	 */
	private async hold(sign: Held) {
		await this.ctx.storage.put({
			grant: await seal(sign, this.secret, sign.until + LET_GO_MS),
			yoursUntil: sign.until,
		});
	}

	/**
	 * Lets go of the sign-in: revoked at Cloudflare, so no copy of it works,
	 * then forgotten. Where Cloudflare doesn't agree, its refresh token is kept,
	 * sealed, apart from the install's own, and revoking it is tried again on
	 * the alarm (`settle`).
	 */
	private async letGo(sign?: Held | null) {
		const client = this.client;
		if (sign?.refreshToken && client && !(await revoke(client, sign.refreshToken, fetch))) {
			const owed = (await this.owed()) ?? { tokens: [], since: Date.now(), tries: 0, next: 0 };
			if (!owed.tokens.includes(sign.refreshToken)) owed.tokens.push(sign.refreshToken);
			owed.next = Date.now() + RETRY_MS;
			await this.owe(owed);
		}
		await this.ctx.storage.delete(["grant"]);
	}

	private async owed() {
		return unseal<Owed>(await this.ctx.storage.get<string>("owed"), this.secret);
	}

	private async owe(owed: Owed) {
		await this.ctx.storage.put({ owed: await seal(owed, this.secret, owed.since + OWED_MS) });
	}

	/**
	 * Tries again to revoke the sign-ins Cloudflare couldn't before, once each
	 * is due: a little later each time, for a day, by when a sign-in's own
	 * hold is up.
	 */
	private async settle() {
		const owed = await this.owed();
		const client = this.client;
		// None, or none still worth trying: nothing of it is kept.
		if (!owed || !client) {
			await this.ctx.storage.delete(["owed"]);
			return;
		}
		if (Date.now() < owed.next) return;
		const gone = new Set<string>();
		for (const token of owed.tokens) if (await revoke(client, token, fetch)) gone.add(token);
		// Read again: letting go of another may have added to it meanwhile.
		const now = (await this.owed()) ?? owed;
		const tokens = now.tokens.filter((token) => !gone.has(token));
		if (tokens.length === 0) {
			await this.ctx.storage.delete(["owed"]);
			return;
		}
		const tries = owed.tries + 1;
		await this.owe({
			...now,
			tokens,
			tries,
			next: Date.now() + Math.min(OWED_MOST_MS, RETRY_MS * 2 ** tries),
		});
	}

	/** Forgets the install whole, but for a sign-in still to be revoked, which its alarm tries again. */
	private async forgetAll() {
		const owed = await this.ctx.storage.get<string>("owed");
		await this.ctx.storage.deleteAll();
		if (owed) await this.ctx.storage.put({ owed });
	}

	/** Done: the sign-in goes, and of the values Cloudflare showed once, all but the admin token. */
	private async finish(sign: Held, kept: Kept) {
		await this.letGo(sign);
		await this.ctx.storage.delete(["kept", "forget"]);
		const admin = kept.secrets?.ADMIN_TOKEN;
		if (!admin) return;
		await this.ctx.storage.put({ admin: await seal(admin, this.secret, Date.now() + SHOW_MS) });
		await this.ctx.storage.setAlarm(Date.now() + SHOW_MS);
	}

	/** Stopped: the sign-in goes now, and the whole install a week on, unless carried on. */
	private async pause(sign: Held | null) {
		await this.letGo(sign);
		const forget = Date.now() + KEPT_MS;
		await this.ctx.storage.put({ forget });
		await this.ctx.storage.setAlarm(forget);
	}

	/** Starts an install: kept, then its first step at once. */
	async start(input: {
		id: string;
		accountId: string;
		name: string;
		location: Location;
		release: string;
		/** The person who began it, the one it shows itself to. */
		by: string;
		/** Which of its bucket and database were there before it, as kept data. */
		kept: { bucket: boolean; database: boolean };
		signIn: SignIn & { mayMakeTokens: boolean };
	}): Promise<void> {
		if (await this.ctx.storage.get("state")) return;
		const { signIn, by, kept, ...install } = input;
		const state = newInstall({ ...install, made: { ...nothingMade(), kept }, now: Date.now() });
		await this.ctx.storage.put({ state, by });
		await this.hold(held(signIn, signIn.mayMakeTokens, Date.now()));
		await this.ctx.storage.setAlarm(Date.now());
	}

	/**
	 * Starts updating a deployment to the site's release (update.ts): kept,
	 * then its first step at once, which looks before anything changes.
	 */
	async update(input: {
		id: string;
		accountId: string;
		name: string;
		/** Where its data is kept, as its Workers say: where any queue the release adds goes. */
		location: Location;
		release: string;
		by: string;
		signIn: SignIn & { mayMakeTokens: boolean };
	}): Promise<void> {
		if (await this.ctx.storage.get("state")) return;
		const { signIn, by, ...update } = input;
		const state = newInstall({ ...update, kind: "update", made: nothingMade(), now: Date.now() });
		await this.ctx.storage.put({ state, by });
		await this.hold(held(signIn, signIn.mayMakeTokens, Date.now()));
		await this.ctx.storage.setAlarm(Date.now());
	}

	/**
	 * Starts removing a whole deployment, as the person asked from its
	 * account, with its data where they said: kept, then run at once.
	 */
	async removeDeployment(input: {
		id: string;
		accountId: string;
		name: string;
		release: string;
		by: string;
		data: boolean;
		signIn: SignIn & { mayMakeTokens: boolean };
	}): Promise<void> {
		if (await this.ctx.storage.get("state")) return;
		const { signIn, by, data, ...removal } = input;
		const state = newInstall({
			...removal,
			kind: "remove",
			location: "auto",
			made: { ...nothingMade(), removal: { data } },
			now: Date.now(),
		});
		await this.ctx.storage.put({ state, by });
		await this.hold(held(signIn, signIn.mayMakeTokens, Date.now()));
		await this.ctx.storage.setAlarm(Date.now());
	}

	/** Its state, where it is in this account and `by` began it. */
	private async theirs(accountId: string, by: string) {
		const state = await this.ctx.storage.get<InstallState>("state");
		const began = await this.ctx.storage.get<string>("by");
		return state?.accountId === accountId && began === by ? state : null;
	}

	/** The install as its screen shows it, to the person who began it. */
	async progress(accountId: string, by: string): Promise<Install | null> {
		const state = await this.theirs(accountId, by);
		if (!state) return null;
		const admin = await unseal<string>(await this.ctx.storage.get<string>("admin"), this.secret);
		const removing = await this.ctx.storage.get<Removing>("removing");
		const yoursUntil = await this.ctx.storage.get<number>("yoursUntil");
		return {
			...installOf(state),
			adminTokenHeld: admin !== null,
			...(yoursUntil !== undefined && yoursUntil > Date.now() ? { yoursUntil } : {}),
			...(removing && (removing.error ? { removeError: removing.error } : { removing: true })),
		};
	}

	/** A done install's admin token, to the person who began it, once: gone as it is read. */
	async revealAdminToken(accountId: string, by: string): Promise<string | null> {
		if (!(await this.theirs(accountId, by))) return null;
		const sealed = await this.ctx.storage.get<string>("admin");
		await this.ctx.storage.delete(["admin"]);
		return unseal<string>(sealed, this.secret);
	}

	/**
	 * A link that signs the person who began a done install in to its
	 * dashboard once, as the owner of the deployment's first account
	 * (apps/auth's owner link), asked with the admin token while it is held,
	 * which it leaves held. Null where the install isn't theirs or done, or
	 * the token is gone; the auth Worker's refusal, as it put it.
	 */
	async ownerLink(
		accountId: string,
		by: string,
		email: string,
	): Promise<{ url: string } | { error: string } | null> {
		const state = await this.theirs(accountId, by);
		const dashboard = state ? installOf(state).dashboard : undefined;
		const admin = await unseal<string>(await this.ctx.storage.get<string>("admin"), this.secret);
		if (!state || currentStep(state) !== undefined || !dashboard || !admin) return null;
		const origin = new URL(dashboard).origin;
		const response = await fetch(`${origin}/api/auth/owner-link`, {
			method: "POST",
			// Better Auth asks where a request comes from: this is the install, for the person.
			headers: { "content-type": "application/json", origin },
			body: JSON.stringify({ token: admin, email, name: email }),
		}).catch(() => null);
		const body = (await response?.json().catch(() => null)) as {
			url?: unknown;
			message?: unknown;
		} | null;
		if (response?.ok && typeof body?.url === "string" && body.url.startsWith(`${origin}/`)) {
			return { url: body.url };
		}
		return {
			error:
				typeof body?.message === "string"
					? body.message
					: `The dashboard didn't answer${response ? ` (${response.status})` : ""}. Try again.`,
		};
	}

	/**
	 * Carries on an install waiting on the person, with the sign-in their
	 * consent gave, or one that failed and has been put right. Whether it did:
	 * where it didn't, the sign-in isn't taken, and is the caller's to let go of.
	 */
	async carryOn(
		accountId: string,
		by: string,
		signIn: SignIn & { mayMakeTokens: boolean },
	): Promise<boolean> {
		const state = await this.theirs(accountId, by);
		if (!state) return false;
		// Removing, it is too late; stopped removing, carrying on is changing one's mind.
		const removing = await this.ctx.storage.get<Removing>("removing");
		if (removing && !removing.error) return false;
		// Only one that stopped takes a new sign-in: one running holds its own, which this would
		// take from under it, and one done has let go of its own and has no use for another.
		const id = currentStep(state);
		if (!id || !["failed", "needs-you"].includes(stepOf(state, id).state)) return false;
		// Removing got to taking things: what the install noted as made may be gone, its tags
		// cleared and its tokens deleted, so it begins again from its first step (`beginAgain`),
		// and makes its tokens anew, the values it held being of tokens that may be no more.
		const again = removing?.scope !== undefined;
		if (again) {
			const kept =
				(await unseal<Kept>(await this.ctx.storage.get<string>("kept"), this.secret)) ?? {};
			const {
				tablesToken: _tables,
				analyticsToken: _analytics,
				updateToken: _update,
				...rest
			} = kept;
			await this.ctx.storage.put({ kept: await seal(rest, this.secret, Date.now() + KEPT_MS) });
		}
		await this.ctx.storage.delete(["removing"]);
		// The new sign-in replaces the one held, which goes as it would at the end.
		const before = await this.held();
		if (before?.refreshToken !== signIn.refreshToken) await this.letGo(before);
		await this.hold(held(signIn, signIn.mayMakeTokens, Date.now()));
		if (again) beginAgain(state, Date.now());
		else carryOn(state, Date.now());
		await this.ctx.storage.put({ state });
		await this.ctx.storage.setAlarm(Date.now());
		return true;
	}

	/**
	 * Removes what a stopped install made, with the sign-in the person's
	 * consent gave: on its alarm, as it may take a while. Whether it will.
	 */
	async remove(
		accountId: string,
		by: string,
		signIn: SignIn & { mayMakeTokens: boolean },
	): Promise<boolean> {
		const state = await this.theirs(accountId, by);
		const id = state && currentStep(state);
		// Only stopped: one running is still making, and one done is a deployment.
		if (!id || !["failed", "needs-you"].includes(stepOf(state, id).state)) return false;
		// An update's deployment was there before it, and a removal removes: neither has its own to.
		if (state.kind) return false;
		// Begun before installs noted what was there before them, it can't tell its own from kept data.
		if (!state.made.kept) return false;
		const before = await this.held();
		if (before?.refreshToken !== signIn.refreshToken) await this.letGo(before);
		await this.hold(held(signIn, signIn.mayMakeTokens, Date.now()));
		// Tried before and stopped: what it found its own then still stands.
		const { scope } = (await this.ctx.storage.get<Removing>("removing")) ?? {};
		await this.ctx.storage.put({ removing: { scope } satisfies Removing });
		await this.ctx.storage.setAlarm(Date.now());
		return true;
	}

	/**
	 * Gives way to a new run of its deployment, in this account: an update or a
	 * removal that stopped is forgotten, as the new one looks at the account
	 * afresh, by the release it begins with. Whether it did. Not an install,
	 * which knows what it made and is carried on or has that removed; nor one
	 * running, which the new one waits for.
	 */
	async giveWay(accountId: string): Promise<boolean> {
		const state = await this.ctx.storage.get<InstallState>("state");
		if (state?.accountId !== accountId || !state.kind) return false;
		const id = currentStep(state);
		if (!id || !["failed", "needs-you"].includes(stepOf(state, id).state)) return false;
		await this.letGo(await this.held());
		await this.forgetAll();
		return true;
	}

	/** Removing, on its alarm: done, it is gone; refused, it says why and lets go. */
	private async removeNow(state: InstallState, before: Held | null) {
		let sign: Held | null;
		try {
			sign = before && (await ready(before, this.client, fetch, Date.now()));
		} catch {
			await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
			return;
		}
		if (!sign) return this.stopRemoving(LAPSED, before);
		if (sign !== before) await this.hold(sign);
		const removing = (await this.ctx.storage.get<Removing>("removing")) ?? {};
		try {
			const { tables } = await releaseAt(state.release).release();
			const api = rest(sign.token, state.accountId);
			if (!removing.scope) {
				removing.scope = await ownScope(api, state);
				await this.ctx.storage.put({ removing });
			}
			await uninstall(api, {
				name: state.name,
				tables,
				data: true,
				only: removing.scope,
				aTurn: EMPTIED_A_TURN,
			});
		} catch (error) {
			// More to remove than a turn takes, or Cloudflare's rate limit: gone on with when it says,
			// neither a try that failed.
			if (error instanceof WaitUntil || (error instanceof ApiError && error.status === 429)) {
				const next = error instanceof WaitUntil ? error.at : afterRateLimit(error, Date.now());
				await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000));
				return;
			}
			const tries = (removing.tries ?? 0) + 1;
			// Cloudflare busy, or not ready yet: tried again in a while, a few times.
			const passing =
				(error instanceof ApiError && error.passing) ||
				error instanceof NotYet ||
				error instanceof ReleaseUnanswered;
			if (passing && tries < REMOVE_TRIES) {
				await this.ctx.storage.put({ removing: { ...removing, tries } satisfies Removing });
				await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
				return;
			}
			return this.stopRemoving(
				error instanceof Error ? error.message : "Cloudflare didn't let it finish",
				sign,
			);
		}
		await this.letGo(sign);
		await this.forgetAll();
	}

	/** Removing stopped: it says why, lets go of the sign-in, and waits out its week. */
	private async stopRemoving(error: string, sign: Held | null) {
		const { scope } = (await this.ctx.storage.get<Removing>("removing")) ?? {};
		await this.ctx.storage.put({ removing: { error, scope } satisfies Removing });
		await this.letGo(sign);
		const forget = (await this.ctx.storage.get<number>("forget")) ?? Date.now() + KEPT_MS;
		await this.ctx.storage.put({ forget });
		await this.ctx.storage.setAlarm(forget);
	}

	async alarm(): Promise<void> {
		await this.settle();
		await this.turn();
		// A sign-in still to be revoked is tried again before long, whatever else the alarm waits for.
		const owed = await this.owed();
		if (!owed) return;
		const next = await this.ctx.storage.getAlarm();
		if (next === null || next > owed.next) await this.ctx.storage.setAlarm(owed.next);
	}

	/** The alarm's own work: the install's next step, its removal, or what a wait was for. */
	private async turn(): Promise<void> {
		const state = await this.ctx.storage.get<InstallState>("state");
		if (!state) return;
		const removing = await this.ctx.storage.get<Removing>("removing");
		if (removing && !removing.error) return this.removeNow(state, await this.held());
		const id = currentStep(state);
		const before = await this.held();
		// Done, and the admin token's day is up: or woken sooner, as to revoke a sign-in again,
		// when the token keeps its day, which its seal ends.
		if (!id) {
			await this.letGo(before);
			const admin = await unseal<string>(await this.ctx.storage.get<string>("admin"), this.secret);
			if (admin === null) await this.ctx.storage.delete(["kept", "admin"]);
			else await this.ctx.storage.setAlarm(Date.now() + SHOW_MS);
			return;
		}
		// Stopped, and woken at the week's end: all of it goes.
		if (["failed", "needs-you"].includes(stepOf(state, id).state)) {
			await this.letGo(before);
			const forget = (await this.ctx.storage.get<number>("forget")) ?? 0;
			if (Date.now() >= forget) await this.forgetAll();
			else await this.ctx.storage.setAlarm(forget);
			return;
		}
		// Renewed with nothing else let in, as a refresh token works only once.
		let sign: Held | null;
		try {
			sign = await this.ctx.blockConcurrencyWhile(async () => {
				const fresh = before && (await ready(before, this.client, fetch, Date.now()));
				if (fresh && fresh !== before) await this.hold(fresh);
				return fresh;
			});
		} catch {
			await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
			return;
		}
		if (!sign) {
			state.steps[id] = { state: "needs-you", error: LAPSED };
			await this.ctx.storage.put({ state });
			return this.pause(before);
		}
		const kept =
			(await unseal<Kept>(await this.ctx.storage.get<string>("kept"), this.secret)) ?? {};
		const store = releaseAt(state.release);
		let release;
		try {
			release = await store.release();
		} catch {
			await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
			return;
		}
		const save = async () =>
			this.ctx.storage.put({
				state,
				kept: await seal(kept, this.secret, Date.now() + KEPT_MS),
			});
		const next = await advance(
			state,
			{
				api: rest(sign.token, state.accountId),
				install: { id: state.id, name: state.name, location: state.location },
				release,
				store,
				kept,
				mayMakeTokens: sign.mayMakeTokens,
				save,
				fetch,
			},
			Date.now,
		);
		await save();
		if (next !== null) await this.ctx.storage.setAlarm(next);
		else if (!currentStep(state)) await this.finish(sign, kept);
		else await this.pause(sign);
	}

	// Only the progress read is safe to run twice: the token is gone as it is read, a link is
	// made anew each time, and starting, carrying on or removing an install stores a sign-in
	// whose refresh the alarm may have spent meanwhile, or sets work going.
	static {
		// oxlint-disable-next-line typescript/unbound-method -- retryable() is given the methods themselves and calls none of them
		retryable(this.prototype.progress);
	}
}
