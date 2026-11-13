/**
 * GroupDO — a pool of group cells, on Durable Object SQLite.
 *
 * A cell is what an object of its own once was: one group of a project, a
 * type and a key, named by its id (`groupIdFor`), holding what `core.ts`
 * describes. Each project's cells are spread over `POOL_SLOTS` objects by the
 * id's leading bits, so a group costs about its row, ~265 bytes, rather
 * than a SQLite database of its own, 8,192 (`cell.ts`). The layer reaches a
 * cell through `groupCell`; this file binds `GroupRecord` to SQLite and to
 * RPC, and delivers the pool's latest versions to the `groups` stream.
 *
 * ## A fixed number of pools
 *
 * Objects cost nothing to exist, so there are always 1,024 a project, never
 * resharded, as for persons: a project with a few hundred groups has most
 * of them alone in a pool, each keeping a page more than an object of its own
 * did, and one with ten million has pools of ~2.6 MB, 2.7 GB in all, where
 * objects of their own would keep 82 GB. Changing the number would move
 * every cell, so it never changes.
 *
 * ## Every call is one cell's
 *
 * Each method takes the cell it is for and runs `GroupRecord` over it, with
 * no await between its reads and its writes, so it is atomic as an object's
 * call was. Cells sharing a pool queue behind each other for the
 * milliseconds a call takes; none holds anything between calls, so none
 * waits on another. A cell that is not this pool's is refused, and so is a
 * write naming a group the cell is not: written here, either would never be
 * found.
 *
 * ## Delivery
 *
 * A write that leaves a version undelivered sets an alarm a minute out,
 * unless one is already set, and the alarm sends whatever any cell has
 * pending then, many cells to a send: a burst of `$groupidentify` events
 * costs one alarm and sends each group once, as it ended up.
 *
 * ## A read leaves no trace
 *
 * Flags read a group's properties for requests that name it, whether or
 * not it was ever identified, so the table is made on the pool's first
 * write: a pool only ever read keeps no storage at all.
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { type GroupVersion, objectSql } from "@plovent/schema";
import { CellStorage, PoolOutbox, PoolTables } from "./cell.ts";
import { type Description, GroupRecord } from "./core.ts";
import { GROUP_ID, groupCell, groupIdFor, type Pool, poolOf, slotOf } from "./pool.ts";

/** What the `groups` stream receives. Timestamps as RFC 3339. */
export interface GroupRecordRow extends Record<string, unknown> {
	project_id: string;
	group_type: string;
	group_key: string;
	properties: string;
	created_at: string;
	version: number;
}

export interface GroupStream {
	send(records: GroupRecordRow[]): Promise<void>;
}

export interface GroupEnv {
	/** The `groups` stream. Without it, versions wait in their cells. */
	GROUPS?: GroupStream;
}

/** Groups per send to the stream. */
const DELIVERY_BATCH = 500;

/**
 * Bytes per send, under Pipelines' 5 MB a request: a group's properties can
 * be most of its 2 MB row, so a full batch of large ones goes in several.
 */
const DELIVERY_BYTES = 4_000_000;

/** Sends one alarm makes; past them, the next alarm goes on at once. */
const DELIVERY_SENDS = 20;

/** How long writes gather before they are delivered, together. */
const DELIVERY_DELAY_MS = 60_000;

/** How long to wait before trying the stream again after it refused. */
const RETRY_AFTER_MS = 60_000;

/**
 * A group's properties as its cell holds them now, for flags (FLAGS.md
 * §4); null for a group never identified. Reading keeps no storage.
 */
export async function groupProperties(
	namespace: DurableObjectNamespace<GroupDO>,
	projectId: string,
	groupType: string,
	groupKey: string,
): Promise<Record<string, unknown> | null> {
	const cell = groupCell(namespace, projectId, await groupIdFor(groupType, groupKey));
	const { group } = await cell.describe();
	return group ? (JSON.parse(group.properties) as Record<string, unknown>) : null;
}

export class GroupDO extends DurableObject<GroupEnv> {
	private readonly pool: Pool | null;
	private readonly sql: SqlStorage;
	private readonly tables: PoolTables;

	constructor(ctx: DurableObjectState, env: GroupEnv) {
		super(ctx, env);
		// The name says whose pool this is and which: a pool reached any other
		// way would keep cells nothing else can find.
		this.pool = poolOf(ctx.id.name);
		this.sql = objectSql(ctx.storage.sql, env);
		this.tables = new PoolTables(this.sql);
	}

	async identify(
		cell: string,
		projectId: string,
		groupType: string,
		groupKey: string,
		setJson: string,
		timestamp: number,
	): Promise<boolean> {
		this.cell(cell, projectId);
		// Before anything is read, so the call is still atomic: a group written
		// under another's id would be found by neither.
		if ((await groupIdFor(groupType, groupKey)) !== cell)
			throw new Error(`GroupDO cell ${cell} is not group ${groupType} ${groupKey}`);
		// The core call, with nothing awaited inside it.
		const record = this.cell(cell);
		const result = record.identify(projectId, groupType, groupKey, setJson, timestamp);
		if (this.env.GROUPS && record.pending() && (await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(Date.now() + DELIVERY_DELAY_MS);
		}
		return result.changed;
	}

	describe(cell: string): Description {
		return this.cell(cell).describe();
	}

	/**
	 * Delivers the pool's waiting versions, every cell's, many to a send,
	 * bounded in rows and bytes, then marks each sent version delivered: a
	 * cell written while the send was out has a newer one, which goes in the
	 * send after. Runs from `alarm()`; public so tests can hand it a stream.
	 * What the stream refuses stays, and is tried again later.
	 */
	async deliver(stream?: GroupStream): Promise<void> {
		if (!stream) return;
		const outbox = new PoolOutbox(this.sql, this.tables);
		for (let sends = 0; ; sends++) {
			const batch: Array<{ cell: string; version: GroupVersion }> = [];
			let bytes = 0;
			for (const cell of outbox.cells(DELIVERY_BATCH)) {
				const version = this.cell(cell).pending();
				if (!version) continue;
				const size = JSON.stringify(version).length;
				if (batch.length > 0 && bytes + size > DELIVERY_BYTES) break;
				batch.push({ cell, version });
				bytes += size;
			}
			if (batch.length === 0) return;
			if (sends === DELIVERY_SENDS) {
				await this.ctx.storage.setAlarm(Date.now());
				return;
			}
			try {
				await stream.send(batch.map(({ version }) => toGroupRecordRow(version)));
			} catch (error) {
				console.error("group versions not delivered, retrying later", error);
				await this.ctx.storage.setAlarm(Date.now() + RETRY_AFTER_MS);
				return;
			}
			for (const { cell, version } of batch) this.cell(cell).delivered(version.version);
		}
	}

	override async alarm(): Promise<void> {
		await this.deliver(this.env.GROUPS);
	}

	/**
	 * A cell of this pool, checked to be one: a group id, in this pool's slot,
	 * and, where the call names a project, of this pool's project.
	 */
	private cell(cell: string, projectId?: string): GroupRecord {
		const pool = this.home();
		if (!GROUP_ID.test(cell) || slotOf(cell, pool.slots) !== pool.slot)
			throw new Error(`GroupDO ${pool.slot} of ${pool.slots} holds no cell ${cell}`);
		if (projectId !== undefined && projectId !== pool.project)
			throw new Error(`GroupDO is project ${pool.project}'s, not ${projectId}'s`);
		return new GroupRecord(new CellStorage(this.sql, cell, pool.project, this.tables));
	}

	private home(): Pool {
		// Thrown per call rather than from the constructor, so that it reaches the
		// caller as an ordinary failed call instead of an uncaught exception.
		if (!this.pool) {
			throw new Error("GroupDO must be addressed as a pool (groupCell(namespace, project, id))");
		}
		return this.pool;
	}

	// Safe to run twice, so the runtime's automatic retries may run them again where it cannot
	// tell a call arrived: `describe`, and `identify`, a `$group_set` merge that writes no
	// version the second time (its `changed` then false, which `layer.ts` does not read).
	// Not `deliver`, which sends to the stream.
	static {
		// oxlint-disable-next-line typescript/unbound-method -- retryable() is given the methods themselves and calls none of them
		retryable(this.prototype.identify, this.prototype.describe);
	}
}

export function toGroupRecordRow(group: GroupVersion): GroupRecordRow {
	return { ...group, created_at: new Date(group.created_at).toISOString() };
}
