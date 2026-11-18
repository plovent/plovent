/*
 * What the exposure recipes share: their options, the page's globals, a
 * tool's instance once its script has made it, and Segment's `Experiment
 * Viewed` properties, which Heap's recipe sends too.
 */

import type { Exposure, ExposureConsent } from "./index.ts";

/** Every recipe's options. */
export interface RecipeOptions {
	/** When it may hear an exposure (`exposures`' consent rule). Default `granted`. */
	readonly consent?: ExposureConsent | undefined;
	/** Its name, what it is counted by once a visitor and variant. Default the recipe's. */
	readonly name?: string | undefined;
}

/** The page's globals, as a recipe reads and writes them. */
export const page = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>;

/** A data layer by its name, made where the page has none yet, as Google's and Adobe's snippets make theirs. */
export const dataLayer = (name: string): unknown[] => {
	const globals = page();
	const layer = globals[name];
	if (Array.isArray(layer)) return layer;
	const made: unknown[] = [];
	globals[name] = made;
	return made;
};

/** How long a recipe waits for its tool's script to make its instance: 40 tries, 250 ms apart. */
const TRIES = 40;
const EVERY_MS = 250;

/**
 * `use` with the tool's instance: at once where `find` has it, else once the
 * tool's script has made it, tried for ten seconds and then given up. A
 * tool's own snippet (Segment's, Amplitude's, Heap's) makes a queue at once,
 * so it is there from the start.
 */
export const whenReady = <T>(find: () => T | undefined, use: (tool: T) => void): void => {
	let tries = 0;
	const attempt = (): void => {
		let tool: T | undefined;
		try {
			tool = find();
		} catch {
			tool = undefined;
		}
		if (tool) use(tool);
		else if (++tries < TRIES) setTimeout(attempt, EVERY_MS);
	};
	attempt();
};

/** A tool's method on its instance, where it has one. */
export const method = <T extends string>(
	value: unknown,
	name: T,
): Record<T, (...args: unknown[]) => unknown> | undefined =>
	typeof (value as Record<string, unknown> | null | undefined)?.[name] === "function"
		? (value as Record<T, (...args: unknown[]) => unknown>)
		: undefined;

/**
 * Segment's A/B testing spec's `Experiment Viewed` properties: the
 * experiment by Plovent's id where it has one, else its flag; its name the
 * flag; the variation by its key.
 */
export const viewed = (exposure: Exposure): Record<string, string> => ({
	experiment_id:
		exposure.experimentId === undefined ? exposure.experiment : String(exposure.experimentId),
	experiment_name: exposure.experiment,
	variation_id: exposure.variant,
	variation_name: exposure.variant,
});
