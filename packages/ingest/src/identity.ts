/**
 * How a person's id is chosen, and which distinct ids may take part in a merge.
 *
 * Both follow PostHog exactly, and are ported from its source (MIT,
 * (c) PostHog Inc.) at commit 5a40956369fb2eac8ff4c1569416c9c94715322f:
 *
 *   nodejs/src/ingestion/common/persons/person-uuid.ts   uuidFromDistinctId
 *   nodejs/src/common/persons/person-utils.ts            isDistinctIdIllegal,
 *                                                        isDistinctIdUnmergeable
 *
 * ## A person's id is derived, never random
 *
 * It is UUIDv5 of `<project>:<distinct_id>` for the distinct id the person was
 * born on. That rule is what lets personless events skip the Durable Object
 * entirely: posthog-js defaults to `person_profiles: 'identified_only'`, so
 * every event from an anonymous visitor says `$process_person_profile: false`,
 * and such an event still needs a `person_id`. Hashing supplies one without
 * asking anything that holds state, and it is the id any person later born on
 * that distinct id will have.
 *
 * When a distinct id ends up on a person born on a *different* id — the
 * anonymous side of an `$identify`, say — its events carry the derived id and
 * an override record says where they belong. See `PersonOverride`.
 *
 * ## Why PostHog's derivation, byte for byte
 *
 * Same namespace, same `<team>:<distinct_id>` name. A project whose id is a
 * PostHog team id therefore gets the person ids PostHog gives, so data moved
 * from PostHog keeps its persons.
 */

/**
 * PostHog's namespace for person ids.
 *
 * **Never change this.** Every stored `person_id` depends on it. Changing it
 * gives every returning visitor a new identity and splits every person in the
 * table into before and after.
 */
export const PERSON_ID_NAMESPACE = "932979b4-65c3-4424-8467-0b66ec27bc22";

/**
 * The id a person gets when it is born on this distinct id. Also the name of
 * the PersonDO that holds this distinct id's identity.
 *
 * The name is PostHog's `<team>:<distinct_id>`, unescaped. That is only
 * unambiguous because a project id cannot contain `:` — otherwise project
 * `a:b` with visitor `c` and project `a` with visitor `b:c` would share a
 * person. Tenant resolvers refuse such ids; this refuses them again.
 */
export function personIdFor(projectId: string, distinctId: string): Promise<string> {
	assertProjectId(projectId);
	return uuidv5(PERSON_ID_NAMESPACE, `${projectId}:${distinctId}`);
}

export function assertProjectId(projectId: string): void {
	if (projectId === "" || projectId.includes(":")) {
		throw new Error(
			`Invalid project id ${JSON.stringify(projectId)}: must be non-empty and contain no ':'`,
		);
	}
}

// Ids that stem from a bug or a mistake: a merge on one of these would fuse
// every visitor the bug touched into one person. PostHog's lists, unchanged.
const BARE_CASE_INSENSITIVE_ILLEGAL_IDS = [
	"anonymous",
	"guest",
	"distinctid",
	"distinct_id",
	"id",
	"not_authenticated",
	"email",
	"undefined",
	"true",
	"false",
];

const BARE_CASE_SENSITIVE_ILLEGAL_IDS = [
	"[object Object]",
	"NaN",
	"None",
	"none",
	"null",
	"0",
	"undefined",
];

// Seen in the wild wrapped in quotes, so the quoted forms are illegal too.
const quoted = (ids: string[]) => [
	...ids,
	...ids.map((id) => `'${id}'`),
	...ids.map((id) => `"${id}"`),
];

// Some ids are illegal whatever their case (`uNdEfInEd`), others only as cased
// (`NaN` is illegal, `nan` is not).
const CASE_INSENSITIVE_ILLEGAL_IDS = new Set(quoted(BARE_CASE_INSENSITIVE_ILLEGAL_IDS));
const CASE_SENSITIVE_ILLEGAL_IDS = new Set(quoted(BARE_CASE_SENSITIVE_ILLEGAL_IDS));

/** An id that must never be merged: blank, or a known placeholder like `null`. */
export function isDistinctIdIllegal(id: string): boolean {
	return (
		id.trim() === "" ||
		CASE_INSENSITIVE_ILLEGAL_IDS.has(id.toLowerCase()) ||
		CASE_SENSITIVE_ILLEGAL_IDS.has(id)
	);
}

/**
 * An id no merge can involve: illegal, or one PostHog's storage cannot hold
 * (a NUL, or over 400 code points). Kept identical so the same pairs merge on
 * both systems.
 */
export function isDistinctIdUnmergeable(id: string): boolean {
	return isDistinctIdIllegal(id) || id.includes("\u0000") || [...id].length > 400;
}

/**
 * RFC 9562 UUIDv5: SHA-1 of namespace and name, with the version and variant
 * bits set. Web Crypto only, so it runs unchanged in Workers and in Node.
 */
export async function uuidv5(namespace: string, name: string): Promise<string> {
	const ns = namespace.replaceAll("-", "");
	if (!/^[0-9a-f]{32}$/i.test(ns)) throw new Error(`Not a UUID: ${namespace}`);

	const nameBytes = new TextEncoder().encode(name);
	const data = new Uint8Array(16 + nameBytes.length);
	for (let i = 0; i < 16; i++) data[i] = Number.parseInt(ns.slice(i * 2, i * 2 + 2), 16);
	data.set(nameBytes, 16);

	const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", data));
	hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50; // version 5
	hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80; // RFC 9562 variant

	const hex = Array.from(hash.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
