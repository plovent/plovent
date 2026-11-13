/**
 * The installs begun in one account, each with who began it and its name,
 * so the account's screen can offer a person to carry on or remove those of
 * theirs that stopped, and so no two unfinished installs share a name: an
 * install finds what it made by name, and removing one removes by name. One
 * of these for each account. Installs that ended are dropped as they're
 * found to have (cloudflare-api.ts).
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";

import type { ListedInstall } from "../cloudflare-api.ts";

export class InstallList extends DurableObject {
	async entries(): Promise<ListedInstall[]> {
		return (await this.ctx.storage.get<ListedInstall[]>("entries")) ?? [];
	}

	/** Lists an install, unless another of its name is listed: then that one, and this isn't. */
	async claim(entry: ListedInstall): Promise<ListedInstall | null> {
		const entries = await this.entries();
		const holder = entries.find((one) => one.name === entry.name && one.id !== entry.id);
		if (holder) return holder;
		if (!entries.some((one) => one.id === entry.id))
			await this.ctx.storage.put({ entries: [...entries, entry] });
		return null;
	}

	async drop(gone: readonly string[]): Promise<void> {
		const entries = (await this.entries()).filter((one) => !gone.includes(one.id));
		if (entries.length > 0) await this.ctx.storage.put({ entries });
		else await this.ctx.storage.deleteAll();
	}

	// Safe to run twice, so the runtime's automatic retries may run them again where it cannot
	// tell a call arrived: the list read, a claim (an install listed before answered as listed)
	// and a drop.
	static {
		// oxlint-disable-next-line typescript/unbound-method -- retryable() is given the methods themselves and calls none of them
		retryable(this.prototype.entries, this.prototype.claim, this.prototype.drop);
	}
}
