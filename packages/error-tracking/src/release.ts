/**
 * The release an exception reports as `$exception_release`, as cymbal picks
 * it (`stages/resolution/event_release.rs` and `frames/releases.rs` at
 * PostHog `6e7cc9f`): the release whose id the event carries in
 * `$release_id`; else the one whose `hash_id` the CLI made from a mobile
 * app's `$app_namespace`, `$app_version` and `$app_build`; else the newest of
 * the releases bound to the symbol sets its frames name. What it lands on
 * fills the app properties the event did not send.
 */

import type { Json } from "./serde.ts";
import { sha512Hex } from "./hash.ts";
import {
	canonicalUuid,
	MAX_RELEASE_METADATA_BYTES,
	MAX_RELEASE_TEXT_CHARS,
	type StoredRelease,
} from "./symbolstore.ts";

// Kept with the releases, which are made within them (`symbolstore.ts`).
export { MAX_RELEASE_METADATA_BYTES, MAX_RELEASE_TEXT_CHARS };

/** `pack_version`: a mobile build's version, its build after a `+`. */
export function packVersion(version?: string, build?: string): string | undefined {
	if (version !== undefined && build !== undefined) return `${version}+${build}`;
	return version ?? build;
}

/** `unpack_version`: split at the last `+`, neither half empty. */
export function unpackVersion(packed: string): [string, string | undefined] {
	const at = packed.lastIndexOf("+");
	if (at > 0 && at < packed.length - 1) return [packed.slice(0, at), packed.slice(at + 1)];
	return [packed, undefined];
}

/** The `hash_id` posthog-cli gives a mobile release: SHA-512 of the name, then the packed version. */
export async function mobileReleaseHashId(
	namespace: string,
	version?: string,
	build?: string,
): Promise<string | undefined> {
	const packed = packVersion(version, build);
	return packed === undefined ? undefined : sha512Hex([namespace, packed]);
}

/** A number or a string as serde_json writes it: `$app_build` arrives as either. */
const scalar = (value: unknown): string | undefined =>
	typeof value === "string" ? value : typeof value === "number" ? String(value) : undefined;

/** `mobile_release_hash_from_props`. */
export function mobileHashFromProps(props: Json): Promise<string | undefined> | undefined {
	const namespace = props.$app_namespace;
	if (typeof namespace !== "string") return undefined;
	const version = typeof props.$app_version === "string" ? props.$app_version : undefined;
	return mobileReleaseHashId(namespace, version, scalar(props.$app_build));
}

/** An event's `$release_id`, where it is a UUID. */
export function releaseIdOf(props: Json): string | undefined {
	return typeof props.$release_id === "string" ? canonicalUuid(props.$release_id) : undefined;
}

/** An `@` that does not open a path segment: a credential, not an npm scope. */
const pathHoldsCredential = (path: string) =>
	path.split("/").some((segment) => segment.indexOf("@") > 0);

/**
 * A git remote without userinfo, query or fragment, or none where a
 * credential cannot be told apart: `sanitize_remote_url`.
 */
export function sanitizeEventRemoteUrl(url: string): string | undefined {
	const cut = url.search(/[?#]/u);
	const trimmed = cut === -1 ? url : url.slice(0, cut);
	if (url.includes("@") && !trimmed.includes("@")) return undefined;
	if (!trimmed.includes("://")) {
		const colon = trimmed.indexOf(":");
		const authority = colon === -1 ? trimmed : trimmed.slice(0, colon);
		const path = colon === -1 ? "" : trimmed.slice(colon + 1);
		const at = authority.indexOf("@");
		const user = at === -1 ? "" : authority.slice(0, at);
		return (user !== "" && user !== "git") || pathHoldsCredential(path) ? undefined : trimmed;
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return trimmed.includes("@") ? undefined : trimmed;
	}
	if (pathHoldsCredential(parsed.pathname)) return undefined;
	if (parsed.username === "" && parsed.password === "") return trimmed;
	parsed.username = "";
	parsed.password = "";
	return parsed.href;
}

/** A time as chrono writes a `DateTime<Utc>`: no fraction when it is whole. */
const rfc3339 = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

/** A release as an event carries it: `ReleaseRecord::clamped` and `to_info`. */
export function releaseInfo(release: StoredRelease): Json {
	const chars = (value: string) => Array.from(value).slice(0, MAX_RELEASE_TEXT_CHARS).join("");
	let metadata = release.metadata;
	if (metadata !== null && metadata !== undefined) {
		if (new TextEncoder().encode(JSON.stringify(metadata)).length > MAX_RELEASE_METADATA_BYTES) {
			metadata = null;
		}
	}
	if (metadata !== null && metadata !== undefined) {
		const git = (metadata as { git?: unknown }).git;
		const remote =
			typeof git === "object" && git !== null
				? (git as { remote_url?: unknown }).remote_url
				: undefined;
		if (typeof remote === "string") {
			const cleaned = sanitizeEventRemoteUrl(remote);
			const nextGit: Json = { ...(git as Json) };
			if (cleaned === undefined) delete nextGit.remote_url;
			else nextGit.remote_url = cleaned;
			metadata = { ...(metadata as Json), git: nextGit };
		}
	}
	return {
		id: release.id,
		version: chars(release.version),
		project: chars(release.project),
		timestamp: rfc3339(release.created_at),
		...(metadata === null || metadata === undefined ? {} : { metadata }),
	};
}

/** The newest release, ties broken by id: `ReleaseRecord::latest`. */
export function latestRelease(releases: readonly StoredRelease[]): StoredRelease | undefined {
	let best: StoredRelease | undefined;
	for (const one of releases) {
		if (
			!best ||
			one.created_at > best.created_at ||
			(one.created_at === best.created_at && one.id > best.id)
		) {
			best = one;
		}
	}
	return best;
}

/** What an event's release is looked up by. */
export interface ReleaseAsk {
	releaseId?: string;
	mobileHash?: string;
	/** The symbol set refs its frames name, each once. */
	refs: string[];
}

/** The releases a batch's asks found: by id, by hash, and bound to each ref's set. */
export interface ReleaseFound {
	byId: Record<string, StoredRelease>;
	byHash: Record<string, StoredRelease>;
	byRef: Record<string, StoredRelease>;
}

/** `select_release`. */
export function selectRelease(ask: ReleaseAsk, found: ReleaseFound): StoredRelease | undefined {
	const direct =
		ask.releaseId !== undefined
			? found.byId[ask.releaseId]
			: ask.mobileHash !== undefined
				? found.byHash[ask.mobileHash]
				: undefined;
	if (direct) return direct;
	return latestRelease(ask.refs.flatMap((ref) => (found.byRef[ref] ? [found.byRef[ref]] : [])));
}

/**
 * The app the release describes, set where the event did not say:
 * `backfill_app_properties`. A null is no value.
 */
export function backfillAppProperties(props: Json, release: StoredRelease): Json {
	const [version, build] = unpackVersion(release.version);
	const out = { ...props };
	const fill = (key: string, value: string) => {
		if (out[key] === undefined || out[key] === null) out[key] = value;
	};
	fill("$app_namespace", release.project);
	fill("$app_version", version);
	if (build !== undefined) fill("$app_build", build);
	return out;
}
