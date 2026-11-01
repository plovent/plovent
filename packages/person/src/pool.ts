/**
 * Where a person's cell is: which of its project's pools (`do.ts`), and how
 * to reach it there. No Workers runtime here, so the resolver and the
 * person functions that address cells run in Node too.
 */
import type { PersonDO } from "./do.ts";

/** Pools a project's cells are spread over. Never changed: every cell would move. */
export const POOL_SLOTS = 1_024;

let slots = POOL_SLOTS;

/**
 * Test seam: every cell of every project in `n` pools, so `1` puts a whole
 * suite in one object, the strongest test of anything that assumed an object
 * held one person. A pool's name says how many there are, so a pool checks
 * its cells against its own name, whatever this says.
 */
export function __usePoolSlots(n: number): void {
	slots = n;
}

/** How many pools cells are spread over here: `POOL_SLOTS`, but where a test says. */
export function poolSlots(): number {
	return slots;
}

/** Which of `count` pools a cell is in: the person id's leading bits, which are a hash's. */
export function slotOf(cell: string, count: number = slots): number {
	return Number.parseInt(cell.slice(0, 8), 16) % count;
}

/** The pool a project's cell is in: `pp:<pools>:<slot>:<project>`. */
export function poolName(projectId: string, cell: string): string {
	return `pp:${slots}:${slotOf(cell)}:${projectId}`;
}

const POOL = /^pp:(\d+):(\d+):(.+)$/s;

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
type CellCalls = Pick<
	PersonDO,
	| "lookup"
	| "read"
	| "ensure"
	| "apply"
	| "createForMerge"
	| "attach"
	| "mergeAway"
	| "absorb"
	| "move"
	| "cohortMembership"
	| "observeTallies"
	| "seedTally"
	| "describe"
	| "erase"
>;

const CELL_CALLS = [
	"lookup",
	"read",
	"ensure",
	"apply",
	"createForMerge",
	"attach",
	"mergeAway",
	"absorb",
	"move",
	"cohortMembership",
	"observeTallies",
	"seedTally",
	"describe",
	"erase",
] as const satisfies readonly (keyof CellCalls)[];

/** One person id's cell, its calls as an object of its own once had them. */
export type PersonCell = {
	[K in keyof CellCalls]: CellCalls[K] extends (cell: string, ...args: infer A) => infer R
		? (...args: A) => Promise<Awaited<R>>
		: never;
};

/** A project's cell, reached in its pool over RPC. */
export function personCell(
	namespace: DurableObjectNamespace<PersonDO>,
	projectId: string,
	personId: string,
): PersonCell {
	const pool = namespace.getByName(poolName(projectId, personId)) as unknown as Record<
		string,
		(cell: string, ...args: unknown[]) => Promise<unknown>
	>;
	return Object.fromEntries(
		CELL_CALLS.map((name) => [
			name,
			(...args: unknown[]) => (pool[name] as NonNullable<(typeof pool)[string]>)(personId, ...args),
		]),
	) as PersonCell;
}
