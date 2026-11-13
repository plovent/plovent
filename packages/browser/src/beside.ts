/**
 * A stand-in for an extension whose code loads apart from the client's own:
 * in the one-script build, from beside the script as the client sets it up
 * (`script.ts`); in `./on-demand`, only once the project turns it on, as its
 * `gate` says.
 *
 * The client waits for the first kind, so that its extensions are set up
 * before it is ready, and its first page view is captured only then. It
 * waits so long and no longer (`BESIDE_WAIT_MS`): a module that does not
 * come would otherwise hold that page view, and every event after it, for
 * as long as the request hung. Past it the client goes on without the
 * extension, which is set up when its module arrives, if it does; and what
 * the client captures first, its page view, is sent at once rather than at
 * the next flush. The visit has waited two seconds already, and in Safari
 * nothing a page sends as it is left arrives while a module it asked for as
 * it loaded is unanswered: its load never ends, so it is never hidden as its
 * script would hear (WebKit 26.6; Chromium 153 sends).
 */

import { Analytics } from "./analytics-internal.ts";
import type { BrowserClient } from "./browser-client.ts";
import type { Client, Disposable, Extension } from "./common/index.ts";

/**
 * How long a client's start waits for an extension's module from beside the
 * script: two seconds. A module of a few kilobytes, asked of where the script
 * itself has just come from, arrives well inside that on a slow connection
 * that works; one that has not is waited for no longer.
 */
export const BESIDE_WAIT_MS = 2_000;

/**
 * Whether a module from beside the script has just been waited for in vain.
 * The stand-ins set up after it then wait for nothing: what holds one module
 * holds the next, asked of the same place, and each waited for in turn would
 * hold the client that many times over. Over once a module arrives.
 */
let stalled = false;

/** Runs `action` on the extension once it has loaded; with `wakes`, a gated one is loaded for it. */
export type Later<E> = (action: (extension: E) => void, wakes?: boolean) => void;

/**
 * The stand-in: until the extension has loaded, `before` answers, and what
 * it queued with `later` runs on the extension once it has. Without `gate`,
 * it loads as the client sets it up, which waits for it, `BESIDE_WAIT_MS` at
 * most. With one, setting up waits for nothing: `gate` is given the client
 * and `wake`, which loads the extension and sets it up once called, and
 * returns what to dispose of once woken; anything queued with `wakes` (the
 * default) wakes it too.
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
	// Hearing for the first event of a client that was held for this one's module.
	let held: Disposable | undefined;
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
	/**
	 * The extension loaded and set up, waited for `BESIDE_WAIT_MS` at most, and not at all behind
	 * one that was waited for in vain. Past the wait it is set up when it has loaded, as a gated
	 * one is; a load that fails then is said, as one that fails within it fails the set-up.
	 */
	const startWithin = (on: Client): Promise<void> => {
		let late = stalled;
		const loading = start(on).then(
			() => {
				stalled = false;
			},
			(error: unknown) => {
				if (!late) {
					throw error;
				}
				on.logger.error(`The ${name} extension could not load`, error);
			},
		);
		if (late) {
			return Promise.resolve();
		}
		let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
		const waited = new Promise<void>((resolve) => {
			timer = globalThis.setTimeout(() => {
				late = true;
				stalled = true;
				if (!disposed) {
					on.logger.warn(
						`The ${name} extension has not loaded in ${BESIDE_WAIT_MS} ms: the client goes on without it, and it joins once it has`,
					);
					// What the client captures first, held this long, goes at once.
					const first = on.onEvent(() => {
						first.dispose();
						void Promise.resolve().then(() => on.getExtension(Analytics)?.flush());
					});
					held = first;
				}
				resolve();
			}, BESIDE_WAIT_MS);
		});
		return Promise.race([loading, waited]).finally(() => globalThis.clearTimeout(timer));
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
				await startWithin(value);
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
			held?.dispose();
			held = undefined;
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
