/**
 * A seeded random (mulberry32), so a run repeats exactly, and the ids it
 * draws: uuids shaped as SDKs make them, v7 (time first) for events as
 * posthog-js sends them, v4 where an SDK draws them at random.
 */

export type Random = () => number;

export function seeded(seed: number): Random {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

/** A random that starts from `seed` and a name: each visitor's own stream, the same in every run. */
export function seededBy(seed: number, name: string): Random {
	let hash = 2_166_136_261 ^ seed;
	for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 16_777_619);
	return seeded(hash);
}

function hex(random: Random, digits: number): string {
	let out = "";
	for (let i = 0; i < digits; i++) out += Math.floor(random() * 16).toString(16);
	return out;
}

const variant = (random: Random) => "89ab"[Math.floor(random() * 4)] as string;

/** A uuid v4. */
export function uuid4(random: Random): string {
	return `${hex(random, 8)}-${hex(random, 4)}-4${hex(random, 3)}-${variant(random)}${hex(random, 3)}-${hex(random, 12)}`;
}

/** A uuid v7 at `ms` since the epoch. */
export function uuid7(random: Random, ms: number): string {
	const time = Math.max(0, Math.floor(ms)).toString(16).padStart(12, "0").slice(-12);
	return `${time.slice(0, 8)}-${time.slice(8, 12)}-7${hex(random, 3)}-${variant(random)}${hex(random, 3)}-${hex(random, 12)}`;
}

/** An exponential draw around `mean`, at least `min`: session lengths, gaps between events. */
export function exponential(random: Random, mean: number, min = 0): number {
	return Math.max(min, -Math.log(1 - random()) * mean);
}

export function pick<T>(random: Random, items: readonly T[]): T {
	return items[Math.floor(random() * items.length)] as T;
}
