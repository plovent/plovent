/**
 * The page's own analytics, live: `@plovent/browser` captures every event the
 * visitor makes, and its Capture V1 requests are answered in the page
 * (ingest.ts), standing in for an ingest Worker until there is a deployment.
 *
 * Each event moves through three stages, which the page draws:
 *   recorded  the client captured it
 *   sent      the client delivered it in a batch and the ingest answered `ok`
 *   landed    the next roll put it in the table. Pipelines rolls every five
 *             minutes; the demo rolls every ROLL_MS so you can watch it.
 *
 * Nothing here runs on the server: `start()` is called from an effect, and the
 * client is imported only then, so it stays out of the first load.
 */

import type { PostHog } from "@plovent/browser";

import { reportError } from "../report.ts";
import type { Stage } from "../stage.ts";
import { answerBatch, readBody } from "./ingest.ts";

export type { Stage };

export const ROLL_MS = 5_000;

/** Where an event came from on screen: the control pressed, or a point tapped. */
export type Origin = Element | { readonly x: number; readonly y: number };

export interface LiveEntry {
	readonly id: number;
	readonly event: string;
	readonly properties: Readonly<Record<string, unknown>>;
	readonly stage: Stage;
	readonly recordedAt: number;
	readonly from: Origin | null;
	/** How many events shared its Capture V1 request, once sent. */
	readonly batchSize?: number;
}

export interface LiveSnapshot {
	readonly status: "idle" | "loading" | "ready" | "failed";
	/** The client's version, once loaded. */
	readonly version: string;
	readonly entries: readonly LiveEntry[];
	/** When the next roll lands what has been sent; 0 before the client starts. */
	readonly nextRollAt: number;
}

interface LiveEvents {
	recorded: LiveEntry;
	sent: { readonly entries: readonly LiveEntry[]; readonly size: number };
	roll: { readonly landed: readonly LiveEntry[]; readonly nextRollAt: number };
}

type Listener<T> = (detail: T) => void;

const SERVER_SNAPSHOT: LiveSnapshot = { status: "idle", version: "", entries: [], nextRollAt: 0 };

const createLive = () => {
	let snapshot: LiveSnapshot = SERVER_SNAPSHOT;
	let client: PostHog | undefined;
	let nextId = 1;
	const subscribers = new Set<() => void>();
	const listeners: { [K in keyof LiveEvents]: Set<Listener<LiveEvents[K]>> } = {
		recorded: new Set(),
		sent: new Set(),
		roll: new Set(),
	};
	// Captures still on their way into the client, with where they came from.
	const origins: Array<[string, Origin | null]> = [];
	// Recorded events waiting for a batch to name their uuid, oldest first.
	const pending: number[] = [];
	// Captures made before the client finished loading.
	const early: Array<[string, Record<string, unknown>]> = [];
	// The last click, for the events the client makes of clicks itself: autocapture,
	// rage clicks and dead clicks show where the click was, as the page's own do.
	let lastClick: { from: Origin; at: number } | null = null;
	const FROM_CLICK = new Set(["$autocapture", "$rageclick", "$dead_click"]);
	const CLICK_MS = 4000;
	const onClick = (event: MouseEvent) => {
		const target = event.target instanceof Element ? event.target : null;
		const control = target?.closest("a, button, summary, input, select, label, [role='button']");
		lastClick = { from: control ?? { x: event.clientX, y: event.clientY }, at: Date.now() };
	};

	const set = (next: Partial<LiveSnapshot>) => {
		snapshot = { ...snapshot, ...next };
		for (const notify of subscribers) notify();
	};
	const emit = <K extends keyof LiveEvents>(type: K, detail: LiveEvents[K]) => {
		for (const listener of listeners[type]) {
			try {
				listener(detail);
			} catch (error) {
				reportError("[live] a listener failed", error);
			}
		}
	};
	const restage = (ids: ReadonlySet<number>, stage: Stage, batchSize?: number) => {
		const changed: LiveEntry[] = [];
		const entries = snapshot.entries.map((entry) => {
			if (!ids.has(entry.id)) return entry;
			const next = { ...entry, stage, ...(batchSize === undefined ? {} : { batchSize }) };
			changed.push(next);
			return next;
		});
		set({ entries });
		return changed;
	};

	// The ingest Worker, in the page.
	const ingest = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = input instanceof Request ? input.url : String(input);
		if (!url.endsWith("/i/v1/b") && !url.endsWith("/i/v1/analytics/events")) {
			return Response.json({});
		}
		const answer = answerBatch(await readBody(init?.body));
		// A Cloudflare location is usually a short hop away; pace it like one.
		await new Promise((resolve) => setTimeout(resolve, 18 + Math.random() * 46));
		const sent = new Set<number>();
		for (const event of answer.events) {
			const at = pending.findIndex(
				(id) => snapshot.entries.find((e) => e.id === id)?.event === event.event,
			);
			if (at !== -1) sent.add(pending.splice(at, 1)[0] as number);
		}
		if (sent.size) {
			const entries = restage(sent, "sent", answer.events.length);
			emit("sent", { entries, size: answer.events.length });
		}
		return Response.json({ results: answer.results });
	};

	const roll = () => {
		const landed = new Set(snapshot.entries.filter((e) => e.stage === "sent").map((e) => e.id));
		const nextRollAt = Date.now() + ROLL_MS;
		const entries = landed.size ? restage(landed, "landed") : [];
		set({ nextRollAt });
		emit("roll", { landed: entries, nextRollAt });
	};

	return {
		subscribe: (notify: () => void) => {
			subscribers.add(notify);
			return () => subscribers.delete(notify);
		},
		getSnapshot: () => snapshot,
		getServerSnapshot: () => SERVER_SNAPSHOT,

		on<K extends keyof LiveEvents>(type: K, listener: Listener<LiveEvents[K]>) {
			listeners[type].add(listener);
			return () => {
				listeners[type].delete(listener);
			};
		},

		/** Captures an event; `from` is the control or point that caused it. */
		capture(event: string, properties: Record<string, unknown> = {}, from: Origin | null = null) {
			origins.push([event, from]);
			if (client) client.capture(event, properties);
			else early.push([event, properties]);
		},

		/** Loads the client and starts the roll. Safe to call more than once. */
		async start() {
			if (snapshot.status !== "idle") return;
			set({ status: "loading" });
			try {
				const [{ createPostHog, version }, { autocapture }, { deadClicks }] = await Promise.all([
					import("@plovent/browser"),
					import("@plovent/browser/autocapture"),
					import("@plovent/browser/dead-clicks"),
				]);
				client = await createPostHog({
					projectToken: "phc_plovent_site",
					// Never contacted: `fetch` answers in the page.
					apiHost: "https://ingest.example.com",
					fetch: ingest,
					remoteConfigLoader: false,
					disableBotDetection: true,
					// Its ids, window and session in memory: the demo needs nothing past the page,
					// and the consent banner tells a visitor nothing is stored on their device.
					storage: false,
					// No sendBeacon, so $pageleave goes through `fetch` as well.
					navigator: { userAgent: navigator.userAgent, onLine: navigator.onLine, webdriver: false },
					analytics: { load: "eager", flushAt: 4, flushInterval: 1200 },
					// The pageview is captured below, once the page is listening, so it shows.
					capturePageview: false,
					capturePageleave: true,
					// Clicks, changes and rage clicks, and clicks that change nothing, as on any site.
					// There is no remote config to wait for.
					extensions: [
						autocapture({ waitForRemoteConfig: false, rageclick: true }),
						deadClicks({ enabled: true }),
					],
				});
				document.addEventListener("click", onClick, { capture: true, passive: true });
				client.onEvent((info) => {
					const at = origins.findIndex(([event]) => event === info.event);
					const clicked =
						at === -1 &&
						FROM_CLICK.has(info.event) &&
						lastClick &&
						Date.now() - lastClick.at < CLICK_MS
							? lastClick.from
							: null;
					const entry: LiveEntry = {
						id: nextId++,
						event: info.event,
						properties: info.properties,
						stage: "recorded",
						recordedAt: Date.now(),
						from: at === -1 ? clicked : (origins.splice(at, 1)[0]?.[1] ?? null),
					};
					pending.push(entry.id);
					set({ entries: [...snapshot.entries, entry] });
					emit("recorded", entry);
				});
				client.capture("$pageview");
				for (const [event, properties] of early.splice(0)) client.capture(event, properties);
				setInterval(roll, ROLL_MS);
				set({ status: "ready", version, nextRollAt: Date.now() + ROLL_MS });
			} catch (error) {
				reportError("[live] the browser client did not start", error);
				set({ status: "failed" });
			}
		},
	};
};

export const live = createLive();
