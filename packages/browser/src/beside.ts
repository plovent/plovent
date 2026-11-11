/**
 * A stand-in for an extension whose code loads apart from the client's own:
 * in the one-script build, from beside the script as the client sets it up
 * (`script.ts`); in `./on-demand`, only once the project turns it on, as its
 * `gate` says.
 */

import type { BrowserClient } from "./browser-client.ts";
import type { Client, Disposable, Extension } from "./common/index.ts";

/** Runs `action` on the extension once it has loaded; with `wakes`, a gated one is loaded for it. */
export type Later<E> = (action: (extension: E) => void, wakes?: boolean) => void;

/**
 * The stand-in: until the extension has loaded, `before` answers, and what
 * it queued with `later` runs on the extension once it has. Without `gate`,
 * it loads as the client sets it up, which waits for it. With one, setting
 * up waits for nothing: `gate` is given the client and `wake`, which loads
 * the extension and sets it up once called, and returns what to dispose of
 * once woken; anything queued with `wakes` (the default) wakes it too.
 */
export function beside<E extends Extension>(
	name: string,
	load: () => Promise<E>,
	before: (later: Later<E>) => Partial<E>,
	gate?: (client: Client, wake: () => void) => Disposable | undefined,
): E {
	let inner: E | undefined;
	let disposed = false;
	let client: Client | undefined;
	let waking: Promise<void> | undefined;
	let gated: Disposable | undefined;
	// Asked for before the client set it up: woken as soon as it does.
	let asked = false;
	const queued: Array<(extension: E) => void> = [];

	const start = async (on: Client): Promise<void> => {
		const extension = await load();
		if (disposed) {
			return;
		}
		await extension.setup(on as BrowserClient);
		inner = extension;
		for (const action of queued.splice(0)) {
			try {
				action(extension);
			} catch {
				// what was asked of it early must not stop the rest
			}
		}
	};
	const wake = (): void => {
		if (waking || disposed || !client) {
			return;
		}
		gated?.dispose();
		gated = undefined;
		const on = client;
		waking = start(on).catch((error: unknown) => {
			on.logger.error(`The ${name} extension could not load`, error);
		});
	};
	const early = before((action, wakes = true) => {
		if (inner) {
			action(inner);
			return;
		}
		queued.push(action);
		if (gate && wakes) {
			asked = true;
			wake();
		}
	});
	const own: Extension = {
		name,
		setup: async (value: Client) => {
			client = value;
			if (!gate) {
				await start(value);
				return;
			}
			const subscription = gate(value, wake);
			// Woken as it subscribed, by what was already known: nothing more to hear.
			if (waking) {
				subscription?.dispose();
			} else {
				gated = subscription;
			}
			if (asked) {
				wake();
			}
		},
		dispose: () => {
			disposed = true;
			queued.length = 0;
			gated?.dispose();
			gated = undefined;
			inner?.dispose?.();
		},
	};
	return new Proxy(own, {
		get(target, property, receiver) {
			if (property in target) {
				return Reflect.get(target, property, receiver);
			}
			const source: object = inner ?? early;
			const value = Reflect.get(source, property);
			return typeof value === "function" ? value.bind(source) : value;
		},
		has(target, property) {
			return property in target || property in (inner ?? early);
		},
	}) as unknown as E;
}
