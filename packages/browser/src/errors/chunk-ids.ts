/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/chunk-ids.ts.
 *
 * Portions of this file are derived from getsentry/sentry-javascript,
 * Copyright (c) 2012 Functional Software, Inc. dba Sentry, licensed under the
 * MIT License: https://github.com/getsentry/sentry-javascript/blob/develop/LICENSE
 *
 * Changed for plovent: the chunk ids are read from `_ploventChunkIds`, which
 * `@plovent/vite` injects, and from `_posthogChunkIds`, which posthog-cli
 * does. Both are keyed by the stack each chunk recorded as it loaded.
 */

import type { ChunkIdMapType, StackParser } from "./types.ts";

type StackString = string;
type CachedResult = [string, string];

let parsedStackResults: Record<StackString, CachedResult> | undefined;
let lastKeysCount: number | undefined;
let cachedFilenameChunkIds: ChunkIdMapType | undefined;

/** Every chunk id the page's scripts recorded, plovent's and posthog-cli's. */
function injectedChunkIds(): ChunkIdMapType | undefined {
	const scope = globalThis as { _ploventChunkIds?: unknown; _posthogChunkIds?: unknown };
	const plovent = scope._ploventChunkIds as ChunkIdMapType | undefined;
	const posthog = scope._posthogChunkIds as ChunkIdMapType | undefined;
	if (!plovent && !posthog) {
		return undefined;
	}
	return { ...posthog, ...plovent };
}

export function getFilenameToChunkIdMap(stackParser: StackParser): ChunkIdMapType | undefined {
	const chunkIdMap = injectedChunkIds();
	if (!chunkIdMap) {
		return undefined;
	}

	const chunkIdKeys = Object.keys(chunkIdMap);

	if (cachedFilenameChunkIds && chunkIdKeys.length === lastKeysCount) {
		return cachedFilenameChunkIds;
	}

	lastKeysCount = chunkIdKeys.length;

	cachedFilenameChunkIds = chunkIdKeys.reduce<Record<string, string>>((acc, stackKey) => {
		if (!parsedStackResults) {
			parsedStackResults = {};
		}

		const result = parsedStackResults[stackKey];

		if (result) {
			acc[result[0]] = result[1];
		} else {
			const parsedStack = stackParser(stackKey);

			for (let i = parsedStack.length - 1; i >= 0; i--) {
				const stackFrame = parsedStack[i];
				const filename = stackFrame?.filename;
				const chunkId = chunkIdMap[stackKey];

				if (filename && chunkId) {
					acc[filename] = chunkId;
					parsedStackResults[stackKey] = [filename, chunkId];
					break;
				}
			}
		}

		return acc;
	}, {});

	return cachedFilenameChunkIds;
}
