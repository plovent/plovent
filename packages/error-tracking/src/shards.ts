/**
 * Where a project's issues are: which of its shards (`IssuesDO`), by a
 * fingerprint and by an issue's id; and what each object is called. No
 * Workers runtime here, so the store across shards (`sharded.ts`) and its
 * tests run in Node too.
 *
 * - **An issue lives in one shard**, with its fingerprints, its status and
 *   everything counted of it (`lifecycle.ts`), so every judgment of it is
 *   made in one place, on all of its numbers.
 * - **A fingerprint is first linked in its own shard**, its hash's, which
 *   makes the issue there when it is new. A merge moves fingerprints into
 *   the target's shard; the fingerprint's own shard keeps where it went.
 * - **An issue's id names its shard**, in its last byte, so it is found
 *   from its id alone, never by asking every shard.
 *
 * The project's object, `issues:<project>`, keeps what is the project's as
 * a whole: its rules, spike and threshold settings, symbol sets, releases
 * and frames, its Cloudflare connection, and the issue-created budget.
 */

/**
 * Shards a project's issues are spread over. Never changed: every issue
 * would move. A power of two, as an id's last byte says its shard.
 *
 * At 60,000 requests a second, an exception in 5% of them, a batch each
 * calling the shards its fingerprints are in, issues spread by hash put
 * about 94 calls a second on each shard, a tenth of what one object takes,
 * where one object for the project would take 3,000. A single issue is
 * still one shard's, all of its batches calling it: how many there are is
 * what a queue consumer's batching bounds.
 */
export const ISSUE_SHARDS = 32;

/** The project's object: `issues:<project>`. */
export const projectObjectName = (project: string): string => `issues:${project}`;

/** One of a project's shards: `issue-shard:<shards>:<slot>:<project>`. */
export function shardName(project: string, slot: number, shards: number = ISSUE_SHARDS): string {
	return `issue-shard:${shards}:${slot}:${project}`;
}

const SHARD = /^issue-shard:(\d+):(\d+):(.+)$/s;

/** A shard, as its name says: its project, how many shards the project has, and which this is. */
export interface ShardPlace {
	project: string;
	shards: number;
	slot: number;
}

/** The shard a name names; null for the project's object, or any other name. */
export function shardOf(name: string | undefined): ShardPlace | null {
	const match = name ? SHARD.exec(name) : null;
	if (!match) return null;
	const [, count, slot, project] = match;
	const place = { project: project as string, shards: Number(count), slot: Number(slot) };
	return validCount(place.shards) && place.slot < place.shards ? place : null;
}

const validCount = (count: number) =>
	Number.isInteger(count) && count >= 1 && count <= 256 && (count & (count - 1)) === 0;

/**
 * The shard a fingerprint is first linked in: FNV-1a's 32 bits of it, as
 * fingerprints are cymbal's hashes, a rule's id or whatever a client sent.
 */
export function slotOfFingerprint(fingerprint: string, shards: number = ISSUE_SHARDS): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < fingerprint.length; i++) {
		hash ^= fingerprint.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0) % shards;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An id made to name its shard: the low bits of its last byte set to the
 * slot, the rest of the UUID kept, so a UUIDv7 still orders as it was made.
 * An id that is not a UUID is not changed: `fresh` makes one in its place.
 */
export function issueIdIn(id: string, slot: number, shards: number, fresh: () => string): string {
	const uuid = UUID.test(id) ? id.toLowerCase() : fresh();
	const last = Number.parseInt(uuid.slice(34, 36), 16);
	const named = (last & ~(shards - 1) & 0xff) | slot;
	return `${uuid.slice(0, 34)}${named.toString(16).padStart(2, "0")}`;
}

/** The shard an issue's id names; null for an id that is not a UUID, which no issue has. */
export function slotOfIssue(id: string, shards: number = ISSUE_SHARDS): number | null {
	if (!UUID.test(id)) return null;
	return Number.parseInt(id.slice(34, 36), 16) & (shards - 1);
}
