/**
 * Each install runs in a Durable Object of its own, a step at a time on its
 * alarm, so it carries on when the person closes the tab and starts again
 * where it stopped. What it holds that matters, the person's Cloudflare
 * sign-in and the values Cloudflare shows once, it keeps sealed under the
 * site's secret. The sign-in it renews as it goes (grant.ts) and lets go of,
 * revoking it at Cloudflare, the moment the install is done or stops: able
 * to make tokens of any kind, it is held only while a step runs, and
 * carrying on asks for it again. Done, the install keeps none of those
 * values but the admin token, until it has been shown once or a day has
 * passed; stopped, it is forgotten a week on.
 */

import { DurableObject } from "cloudflare:workers";

import type { Install } from "../install.ts";
import type { Location } from "../journey.ts";
import { seal, unseal } from "../seal.ts";
import {
	advance,
	carryOn,
	currentStep,
	type InstallState,
	installOf,
	newInstall,
} from "./engine.ts";
import { type Held, held, ready, type SignIn } from "./grant.ts";
import { type Client, revoke } from "./oauth.ts";
import { releaseAt } from "./release.ts";
import { rest } from "./rest.ts";
import { type Kept, nothingMade } from "./steps.ts";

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
/** How soon to try again where the release couldn't be read, or Cloudflare couldn't renew. */
const RETRY_MS = 30_000;

const LAPSED = "Cloudflare's sign-in has lapsed: sign in again to carry on";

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

	private async hold(sign: Held) {
		await this.ctx.storage.put({
			grant: await seal(sign, this.secret, sign.until + LET_GO_MS),
		});
	}

	/** Lets go of the sign-in: revoked at Cloudflare, so no copy of it works, then forgotten. */
	private async letGo(sign?: Held | null) {
		const client = this.client;
		if (sign?.refreshToken && client) await revoke(client, sign.refreshToken, fetch);
		await this.ctx.storage.delete(["grant"]);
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
		signIn: SignIn;
	}): Promise<void> {
		if (await this.ctx.storage.get("state")) return;
		const { signIn, ...install } = input;
		const state = newInstall({ ...install, made: nothingMade(), now: Date.now() });
		await this.ctx.storage.put({ state });
		await this.hold(held(signIn, false, Date.now()));
		await this.ctx.storage.setAlarm(Date.now());
	}

	/** The install as its screen shows it, to someone in its account. */
	async progress(accountId: string): Promise<Install | null> {
		const state = await this.ctx.storage.get<InstallState>("state");
		if (state?.accountId !== accountId) return null;
		const admin = await unseal<string>(await this.ctx.storage.get<string>("admin"), this.secret);
		return { ...installOf(state), adminTokenHeld: admin !== null };
	}

	/** A done install's admin token, to someone in its account, once: gone as it is read. */
	async revealAdminToken(accountId: string): Promise<string | null> {
		const state = await this.ctx.storage.get<InstallState>("state");
		if (state?.accountId !== accountId) return null;
		const sealed = await this.ctx.storage.get<string>("admin");
		await this.ctx.storage.delete(["admin"]);
		return unseal<string>(sealed, this.secret);
	}

	/**
	 * Carries on an install waiting on the person, with the sign-in their
	 * consent gave, or one that failed and has been put right. Whether it did.
	 */
	async carryOn(accountId: string, signIn: SignIn & { mayMakeTokens: boolean }): Promise<boolean> {
		const state = await this.ctx.storage.get<InstallState>("state");
		if (state?.accountId !== accountId) return false;
		// The new sign-in replaces the one held, which goes as it would at the end.
		const before = await this.held();
		if (before?.refreshToken !== signIn.refreshToken) await this.letGo(before);
		await this.hold(held(signIn, signIn.mayMakeTokens, Date.now()));
		if (!carryOn(state, Date.now())) return currentStep(state) !== undefined;
		await this.ctx.storage.put({ state });
		await this.ctx.storage.setAlarm(Date.now());
		return true;
	}

	async alarm(): Promise<void> {
		const state = await this.ctx.storage.get<InstallState>("state");
		if (!state) return;
		const id = currentStep(state);
		const before = await this.held();
		// Done, and the admin token's day is up.
		if (!id) {
			await this.letGo(before);
			await this.ctx.storage.delete(["kept", "admin"]);
			return;
		}
		// Stopped, and woken at the week's end: all of it goes.
		if (["failed", "needs-you"].includes(state.steps[id].state)) {
			await this.letGo(before);
			const forget = (await this.ctx.storage.get<number>("forget")) ?? 0;
			if (Date.now() >= forget) await this.ctx.storage.deleteAll();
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
				install: { name: state.name, location: state.location },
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
}
