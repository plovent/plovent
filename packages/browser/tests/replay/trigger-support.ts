/**
 * What posthog-js's trigger tests build their matchers on, for Plovent's: a
 * `TriggerHost` made from the posthog-js instance mock those tests write
 * (`createMockPostHog` in packages/browser/src/__tests__/helpers/posthog-instance.ts,
 * MIT, (c) PostHog Inc., at 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a), so
 * that each port keeps its mock as it was written: `get_property` reads what
 * a matcher keeps, `persistence.register` and `register_for_session` see what
 * it writes, `onFeatureFlags` hands it the flags.
 */

import type { FlagVariants, TriggerHost } from "../../src/replay/triggers.ts";

export interface PostHogMock {
	register_for_session?: (properties: Record<string, unknown>) => void;
	get_property?: (key: string) => unknown;
	onFeatureFlags?: (
		callback: (flags: string[], variants: FlagVariants) => void,
	) => (() => void) | void;
	persistence?: { register?: (properties: Record<string, unknown>) => void };
	/** The person's properties, as posthog-js's `$stored_person_properties`. */
	personProperties?: Record<string, unknown>;
}

const silent: TriggerHost["logger"] = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
	critical: () => {},
	createLogger: () => silent,
};

/** A host over the mock: what it does not say, an in-memory store. */
export function createMockPostHog(mock: PostHogMock = {}): TriggerHost {
	const kept = new Map<string, unknown>();
	return {
		get: (key) => (mock.get_property ? mock.get_property(key) : kept.get(key)),
		set: (values) => {
			mock.persistence?.register?.(values);
			for (const [key, value] of Object.entries(values)) {
				kept.set(key, value);
			}
		},
		remove: (keys) => {
			for (const key of keys) {
				kept.delete(key);
			}
		},
		registerForSession: (properties) => mock.register_for_session?.(properties),
		currentUrl: () => globalThis.location?.href,
		onFeatureFlags: (callback) => {
			const stop = mock.onFeatureFlags?.((flags, variants) => callback(variants ?? {}));
			return typeof stop === "function" ? stop : () => {};
		},
		personProperties: () => mock.personProperties,
		logger: silent,
	};
}

/** posthog-js's tests' way of moving the page: jsdom's location, replaced. */
export function setWindowLocation(url: string): void {
	Object.defineProperty(window, "location", {
		value: { href: url },
		writable: true,
		configurable: true,
	});
}

/**
 * fast-check's samples, which posthog-js's property tests draw: here from a
 * fixed seed, as Plovent has no fast-check, so every run checks the same ones.
 */
export function samples<T>(count: number, make: (draw: Draw) => T, seed = 524): T[] {
	let state = seed;
	const random = (): number => {
		// mulberry32
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const draw: Draw = {
		integer: (min, max) => min + Math.floor(random() * (max - min + 1)),
		letters: (min, max) =>
			Array.from({ length: draw.integer(min, max) }, () =>
				String.fromCharCode(97 + draw.integer(0, 25)),
			).join(""),
		boolean: () => random() < 0.5,
		array: (min, max, item) => Array.from({ length: draw.integer(min, max) }, item),
	};
	return Array.from({ length: count }, () => make(draw));
}

export interface Draw {
	integer(min: number, max: number): number;
	/** Lowercase letters, as posthog-js draws its URLs' parts. */
	letters(min: number, max: number): string;
	boolean(): boolean;
	array<T>(min: number, max: number, item: () => T): T[];
}
