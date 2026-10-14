/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/external/flushed-size-tracker.ts.
 *
 * How many bytes of this session's recording have been sent, which events
 * carry as `$sdk_debug_replay_flushed_size`.
 *
 * Changed for plovent: kept in the replay extension's own storage.
 */

import type { KeyValueStore } from "../common/index.ts";

/** The extension storage key of the session's flushed size. */
export const FLUSHED_SIZE_KEY = "flushed_size";

interface FlushedSize {
	sessionId: string;
	size: number;
}

function isFlushedSize(value: unknown): value is FlushedSize {
	return (
		value !== null &&
		typeof value === "object" &&
		typeof (value as FlushedSize).sessionId === "string" &&
		typeof (value as FlushedSize).size === "number"
	);
}

export class FlushedSizeTracker {
	constructor(private readonly _kv: Pick<KeyValueStore, "get" | "set">) {}

	trackSize(sessionId: string, size: number): void {
		this._kv.set(FLUSHED_SIZE_KEY, {
			sessionId,
			size: this.currentTrackedSize(sessionId) + size,
		});
	}

	currentTrackedSize(sessionId: string): number {
		const stored = this._kv.get(FLUSHED_SIZE_KEY);
		return isFlushedSize(stored) && stored.sessionId === sessionId ? stored.size : 0;
	}
}
