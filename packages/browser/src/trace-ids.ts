/*
 * The trace ids the tracing headers sent (`tracing/index.ts`), kept a minute
 * for replay's network capture (`replay/network-plugin.ts`), which records
 * each request from its performance entry and never sees the headers it went
 * with unless it records headers. Each is taken by the request it went with:
 * the same URL, sent closest in time to when the entry says it started.
 *
 * The list is the window's, under a global symbol, not this module's: the
 * tracing headers and the recorder are separate chunks, each with its own
 * copy of this module. It names requests, never a person.
 */

/** A request's trace id, sent: its URL, when (epoch ms), and the id. */
interface Sent {
	url: string;
	at: number;
	traceId: string;
}

const KEY = Symbol.for("plovent.sentTraceIds");
/** Kept at most, and for how long. */
const MAX_SENT = 200;
const KEEP_MS = 60_000;
/** How far apart a request's sending and its entry's start may be, to be taken as one. */
const MATCH_MS = 2_000;

/** A trace id as W3C Trace Context writes it: 32 lowercase hex characters, not all zeros. */
export const TRACE_ID = /^(?!0{32}$)[0-9a-f]{32}$/;

const sentList = (): Sent[] => {
	const holder = globalThis as unknown as Record<symbol, Sent[] | undefined>;
	let list = holder[KEY];
	if (!list) {
		list = [];
		holder[KEY] = list;
	}
	return list;
};

/** The trace id in a `traceparent`'s value; none where it is not one. */
export function traceIdOfTraceparent(value: string | null | undefined): string | undefined {
	const id = value?.trim().toLowerCase().split("-")[1];
	return id !== undefined && TRACE_ID.test(id) ? id : undefined;
}

/** Notes a trace id sent with a request to `url`, now. */
export function noteSentTraceId(url: string, traceId: string, at: number = Date.now()): void {
	try {
		const list = sentList();
		while (list.length > 0 && ((list[0] as Sent).at < at - KEEP_MS || list.length >= MAX_SENT)) {
			list.shift();
		}
		list.push({ url, at, traceId });
	} catch {
		// a request never fails for this
	}
}

/**
 * The trace id sent with the request to `url` that started at `at` (epoch
 * ms), taken so no other request has it; none where none was sent near it.
 */
export function takeSentTraceId(url: string, at: number | undefined): string | undefined {
	try {
		const list = sentList();
		let best = -1;
		let gap = Number.POSITIVE_INFINITY;
		for (let index = 0; index < list.length; index++) {
			const sent = list[index] as Sent;
			if (sent.url !== url) continue;
			const apart = at === undefined ? 0 : Math.abs(sent.at - at);
			if (apart <= MATCH_MS && apart < gap) {
				best = index;
				gap = apart;
			}
		}
		if (best < 0) return undefined;
		return list.splice(best, 1)[0]?.traceId;
	} catch {
		return undefined;
	}
}
