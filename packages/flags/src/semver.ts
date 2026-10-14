/**
 * The `semver_*` operators, as PostHog's Rust service reads versions: strict
 * SemVer 2.0 after a leading `v` is stripped, missing parts are padded and
 * leading zeros are dropped, and requirements as the `semver` crate reads
 * them (`rust/feature-flags/src/properties/property_matching.rs`).
 */

import { text } from "./values.ts";

export interface Version {
	major: bigint;
	minor: bigint;
	patch: bigint;
	pre: string[];
	build: string[];
}

const IDENT = "(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)";
const SEMVER = new RegExp(
	`^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${IDENT}(?:\\.${IDENT})*))?(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$`,
);
const U64_MAX = 18_446_744_073_709_551_615n;

/** "v1.2" to "1.2": a leading `v` stripped, then whitespace trimmed, in that order. */
export const normalized = (version: string) =>
	(version.startsWith("v") ? version.slice(1) : version).trim();

/** An all-digit part without its leading zeros; any other part as it is. */
export const unpadded = (part: string) =>
	/^\d+$/.test(part) ? part.replace(/^0+(?=\d)/, "") : part;

/** "3.08" to "3.8.0": missing parts padded, leading zeros dropped, the suffix kept. */
export function canonical(version: string): string {
	const cut = version.search(/[-+]/);
	const core = cut < 0 ? version : version.slice(0, cut);
	const suffix = cut < 0 ? "" : version.slice(cut);
	const parts = core.split(".").map(unpadded);
	while (parts.length < 3) parts.push("0");
	return `${parts.join(".")}${suffix}`;
}

/** A strict SemVer 2.0 version, or null. */
export function parseVersion(value: string): Version | null {
	const m = SEMVER.exec(value);
	if (!m) return null;
	const [major, minor, patch] = [
		BigInt(m[1] as string),
		BigInt(m[2] as string),
		BigInt(m[3] as string),
	];
	if (major > U64_MAX || minor > U64_MAX || patch > U64_MAX) return null;
	return {
		major,
		minor,
		patch,
		pre: m[4] ? m[4].split(".") : [],
		build: m[5] ? m[5].split(".") : [],
	};
}

/** A property's value as a version, as the Rust service reads it. */
export const versionOf = (value: unknown) => parseVersion(canonical(normalized(text(value))));

function compareIdentifiers(a: string[], b: string[]): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		const x = a[i] as string;
		const y = b[i] as string;
		if (x === y) continue;
		const xn = /^\d+$/.test(x);
		const yn = /^\d+$/.test(y);
		if (xn && yn) {
			const d = BigInt(x) - BigInt(y);
			if (d !== 0n) return d < 0n ? -1 : 1;
			return x.length - y.length;
		}
		if (xn !== yn) return xn ? -1 : 1;
		return x < y ? -1 : 1;
	}
	return a.length - b.length;
}

/** Precedence, then build metadata: the `semver` crate's total order. */
export function compare(a: Version, b: Version): number {
	for (const part of ["major", "minor", "patch"] as const) {
		if (a[part] !== b[part]) return a[part] < b[part] ? -1 : 1;
	}
	if (a.pre.length === 0 || b.pre.length === 0) {
		if (a.pre.length !== b.pre.length) return a.pre.length === 0 ? 1 : -1;
	} else {
		const pre = compareIdentifiers(a.pre, b.pre);
		if (pre !== 0) return pre;
	}
	if (a.build.length === 0 || b.build.length === 0)
		return b.build.length === 0 ? (a.build.length === 0 ? 0 : 1) : -1;
	return compareIdentifiers(a.build, b.build);
}

/** A version requirement: the versions from `lower`, up to but not `upper`. */
interface Requirement {
	lower: Version;
	upper: Version | null;
	/** A pre-release matches only a requirement naming a pre-release of its own version. */
	pre: boolean;
}

const zero = (major = 0n, minor = 0n, patch = 0n): Version => ({
	major,
	minor,
	patch,
	pre: [],
	build: [],
});

/**
 * `~I.J.K`, `^I.J.K`, a bare version (a caret, as the crate reads it), or
 * wildcards `I.x`, `I.J.x`, `x`. Null for anything the crate refuses.
 */
export function parseRequirement(value: string): Requirement | null {
	const m = /^([~^]?)(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?$/.exec(
		value,
	);
	if (!m) return null;
	const op = m[1] as string;
	const parts = [m[2], m[3], m[4]];
	const wild = (p: string | undefined) => p !== undefined && /^[xX*]$/.test(p);
	// Once a part is a wildcard, the rest must be too.
	const firstWild = parts.findIndex(wild);
	if (firstWild >= 0 && parts.slice(firstWild).some((p) => p !== undefined && !wild(p)))
		return null;
	if (firstWild >= 0 && (op !== "" || m[5])) return null;
	const numbers = parts.map((p) => (p === undefined || wild(p) ? null : BigInt(p)));
	if (numbers.some((n) => n !== null && n > U64_MAX)) return null;
	const [I, J, K] = numbers;
	if (I === null || I === undefined) return { lower: zero(), upper: null, pre: false };
	let pre: string[] = [];
	if (m[5]) {
		if (K === null || K === undefined) return null;
		const version = parseVersion(`${I}.${J}.${K}-${m[5]}`);
		if (!version) return null;
		pre = version.pre;
	}
	const lower = { ...zero(I, J ?? 0n, K ?? 0n), pre };
	let upper: Version;
	if (op === "~") {
		upper = J === null || J === undefined ? zero(I + 1n) : zero(I, J + 1n);
	} else if (J === null || J === undefined) {
		upper = zero(I + 1n);
	} else if (I > 0n) {
		upper = zero(I + 1n);
	} else if (K === null || K === undefined || J > 0n) {
		// `^0.J` and `^0.J.K` with J above 0: below the next minor.
		upper = zero(0n, J + 1n);
	} else {
		upper = zero(0n, 0n, K + 1n);
	}
	// Wildcards (`I.x`, `I.J.x`) bound as their parts do, whatever the operator.
	if (firstWild === 1) upper = zero(I + 1n);
	if (firstWild === 2) upper = zero(I, (J as bigint) + 1n);
	return { lower, upper, pre: pre.length > 0 };
}

export function satisfies(version: Version, requirement: Requirement): boolean {
	if (version.pre.length > 0) {
		const { lower } = requirement;
		const sameTuple =
			lower.major === version.major &&
			lower.minor === version.minor &&
			lower.patch === version.patch;
		if (!requirement.pre || !sameTuple) return false;
	}
	const bare = { ...version, build: [] };
	if (compare(bare, { ...requirement.lower, build: [] }) < 0) return false;
	return requirement.upper === null || compare(bare, requirement.upper) < 0;
}
