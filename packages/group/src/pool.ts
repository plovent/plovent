/**
 * Where a group's cell is: its id, which of its project's pools (`do.ts`)
 * holds it, and how to reach it there. No Workers runtime here, so the layer
 * and anything that addresses a group run in Node too.
 */
import type { GroupDO } from "./do.ts";

/**
 * Pools a project's cells are spread over. Never changed: every cell would
 * move. As many as persons have, though a project has far fewer groups:
 * objects cost nothing to exist and an unwritten pool keeps nothing, so the
 * most a project's pools keep beyond their groups' rows is a pool's own
 * 12,288 bytes 1,024 times over, 12 MB (`cell.ts`), while a project that does
 * have many groups, read by group flags for requests that name them, has them
 * spread as widely as its persons.
 */
export const POOL_SLOTS = 1_024;

let slots = POOL_SLOTS;

/**
 * Test seam: every cell of every project in `n` pools, so `1` puts a whole
 * suite in one object, the strongest test of anything that assumed an object
 * held one group. A pool's name says how many there are, so a pool checks
 * its cells against its own name, whatever this says.
 */
export function __usePoolSlots(n: number): void {
	slots = n;
}

/** How many pools cells are spread over here: `POOL_SLOTS`, but where a test says. */
export function poolSlots(): number {
	return slots;
}

/** What a group's id looks like: 128 bits of SHA-256, in hex. */
export const GROUP_ID = /^[0-9a-f]{32}$/;

/**
 * A group's id within its project, and the name of its cell: the first 128
 * bits of SHA-256 of its type and key, as a JSON array so that no key can
 * name another type's group, and so that a key no URI or UTF-8 can carry
 * (a lone surrogate) still names one group. The project is the pool's, so it
 * is not hashed. Never change this: every group would move.
 */
export async function groupIdFor(groupType: string, groupKey: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify([groupType, groupKey])),
	);
	return Array.from(new Uint8Array(digest, 0, 16), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

/** Which of `count` pools a cell is in: the group id's leading bits, which are a hash's. */
export function slotOf(cell: string, count: number = slots): number {
	return Number.parseInt(cell.slice(0, 8), 16) % count;
}

/** The pool a project's cell is in: `gp:<pools>:<slot>:<project>`. */
export function poolName(projectId: string, cell: string): string {
	return `gp:${slots}:${slotOf(cell)}:${projectId}`;
}

const POOL = /^gp:(\d+):(\d+):(.+)$/s;

export interface Pool {
	project: string;
	slots: number;
	slot: number;
}

export function poolOf(name: string | undefined): Pool | null {
	const match = name ? POOL.exec(name) : null;
	if (!match) return null;
	const [, count, slot, project] = match;
	const pool = { project: project as string, slots: Number(count), slot: Number(slot) };
	return pool.slots >= 1 && pool.slot < pool.slots ? pool : null;
}

/** A pool's calls, each made on one of its cells. */
type CellCalls = Pick<GroupDO, "identify" | "describe">;

const CELL_CALLS = ["identify", "describe"] as const satisfies readonly (keyof CellCalls)[];

/** One group's cell, its calls as an object of its own once had them. */
export type GroupCell = {
	[K in keyof CellCalls]: CellCalls[K] extends (cell: string, ...args: infer A) => infer R
		? (...args: A) => Promise<Awaited<R>>
		: never;
};

/** A project's cell, reached in its pool over RPC. */
export function groupCell(
	namespace: DurableObjectNamespace<GroupDO>,
	projectId: string,
	groupId: string,
): GroupCell {
	const pool = namespace.getByName(poolName(projectId, groupId)) as unknown as Record<
		string,
		(cell: string, ...args: unknown[]) => Promise<unknown>
	>;
	return Object.fromEntries(
		CELL_CALLS.map((name) => [
			name,
			(...args: unknown[]) => (pool[name] as NonNullable<(typeof pool)[string]>)(groupId, ...args),
		]),
	) as GroupCell;
}
