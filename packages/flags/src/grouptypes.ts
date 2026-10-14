/**
 * The group types ingestion sees, sent to the project's flags object, which
 * gives each an index, 0 to 4, on first sight, as PostHog's group type
 * mapping does (FLAGS.md §4). A group flag names its type by that index.
 *
 * Every event naming a group would otherwise cost a call to the project's
 * one object, so each isolate remembers the types it has sent: a type costs
 * one call per isolate, made off the response path. One that fails is sent
 * again with a later event.
 */

import type { FlagStore } from "./store.ts";

const sent = new Map<string, Set<string>>();

export interface GroupTypeRegistry {
	see(projectId: string, groupTypes: readonly string[]): void;
}

/**
 * A registry for one request: `store` reaches a project's object, and
 * `waitUntil` keeps the call alive after the response.
 */
export function groupTypeRegistry(
	store: (projectId: string) => FlagStore,
	waitUntil: (promise: Promise<unknown>) => void,
	now: () => number = Date.now,
): GroupTypeRegistry {
	return {
		see(projectId, groupTypes) {
			let known = sent.get(projectId);
			if (!known) {
				known = new Set();
				sent.set(projectId, known);
			}
			const unseen = groupTypes.filter((name) => !known.has(name));
			if (unseen.length === 0) return;
			for (const name of unseen) known.add(name);
			waitUntil(
				store(projectId)
					.seeGroupTypes(unseen, now())
					.catch((error: unknown) => {
						for (const name of unseen) known.delete(name);
						console.error("group types not recorded, sent again with a later event", error);
					}),
			);
		},
	};
}

/** Forgets what this isolate has sent, for tests. */
export function forgetGroupTypesSent(): void {
	sent.clear();
}
