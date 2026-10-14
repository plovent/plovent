/**
 * GroupDO — one group, on Durable Object SQLite.
 *
 * Named by its project, type and key (`groupNameFor`), so the same group is
 * always the same object. It holds what `core.ts` describes and delivers the
 * group's latest version to the `groups` stream on an alarm a minute out, the
 * way PersonDO delivers a person: a burst of `$groupidentify` events costs one
 * alarm and sends the group once, as it ended up.
 */

import { DurableObject } from "cloudflare:workers";
import { type GroupVersion, objectSql } from "@plovent/schema";
import { type Description, GroupRecord, type GroupRow, type GroupStorage } from "./core.ts";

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
	/** The `groups` stream. Without it, versions wait in the object. */
	GROUPS?: GroupStream;
}

/** How long writes gather before they are delivered, together. */
const DELIVERY_DELAY_MS = 60_000;

/** How long to wait before trying the stream again after it refused. */
const RETRY_AFTER_MS = 60_000;

/** The object's name: one group, whatever its key contains. */
export function groupNameFor(projectId: string, groupType: string, groupKey: string): string {
	return [projectId, groupType, groupKey].map(encodeURIComponent).join(":");
}

/**
 * A group's properties as its object holds them now, for flags (FLAGS.md
 * §4); null for a group never identified. Reading keeps no storage.
 */
export async function groupProperties(
	namespace: DurableObjectNamespace<GroupDO>,
	projectId: string,
	groupType: string,
	groupKey: string,
): Promise<Record<string, unknown> | null> {
	const object = namespace.getByName(groupNameFor(projectId, groupType, groupKey));
	const { group } = await object.describe();
	return group ? (JSON.parse(group.properties) as Record<string, unknown>) : null;
}

export class GroupDO extends DurableObject<GroupEnv> {
	private readonly record: GroupRecord;

	constructor(ctx: DurableObjectState, env: GroupEnv) {
		super(ctx, env);
		this.record = new GroupRecord(new SqlGroupStorage(objectSql(ctx.storage.sql, env)));
	}

	async identify(
		projectId: string,
		groupType: string,
		groupKey: string,
		setJson: string,
		timestamp: number,
	): Promise<boolean> {
		// The core call first, with nothing awaited before it, so it is atomic.
		const result = this.record.identify(projectId, groupType, groupKey, setJson, timestamp);
		if (this.env.GROUPS && this.record.pending() && (await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(Date.now() + DELIVERY_DELAY_MS);
		}
		return result.changed;
	}

	describe(): Description {
		return this.record.describe();
	}

	/** Delivers the waiting version. Public so tests can hand it a stream. */
	async deliver(stream?: GroupStream): Promise<void> {
		const pending = stream ? this.record.pending() : null;
		if (!stream || !pending) return;
		try {
			await stream.send([toGroupRecordRow(pending)]);
			this.record.delivered(pending.version);
		} catch (error) {
			console.error("group version not delivered, retrying later", error);
			await this.ctx.storage.setAlarm(Date.now() + RETRY_AFTER_MS);
			return;
		}
		// A version written while that was in flight waits for the next alarm.
		if (this.record.pending()) await this.ctx.storage.setAlarm(Date.now() + DELIVERY_DELAY_MS);
	}

	override async alarm(): Promise<void> {
		await this.deliver(this.env.GROUPS);
	}
}

export function toGroupRecordRow(group: GroupVersion): GroupRecordRow {
	return { ...group, created_at: new Date(group.created_at).toISOString() };
}

interface GroupSqlRow extends Record<string, SqlStorageValue> {
	project_id: string;
	group_type: string;
	group_key: string;
	properties: string;
	created_at: number;
	version: number;
	delivered_version: number;
}

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS grp (
		id                INTEGER PRIMARY KEY CHECK (id = 1),
		project_id        TEXT    NOT NULL,
		group_type        TEXT    NOT NULL,
		group_key         TEXT    NOT NULL,
		properties        TEXT    NOT NULL,
		created_at        INTEGER NOT NULL,
		version           INTEGER NOT NULL,
		delivered_version INTEGER NOT NULL
	);
`;

/**
 * SQLite behind the record. The table is created on the first write, so an
 * object that was only ever asked about a group it does not hold keeps no
 * storage at all.
 */
export class SqlGroupStorage implements GroupStorage {
	private readonly sql: SqlStorage;
	private schema: boolean | null = null;

	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	read(): GroupRow | null {
		if (!this.hasSchema()) return null;
		const row = this.sql
			.exec<GroupSqlRow>(
				`SELECT project_id, group_type, group_key, properties, created_at, version,
				        delivered_version FROM grp WHERE id = 1`,
			)
			.toArray()[0];
		return row ? { ...row } : null;
	}

	write(row: GroupRow): void {
		this.ensureSchema();
		this.sql.exec(
			`INSERT INTO grp (id, project_id, group_type, group_key, properties, created_at, version,
			                  delivered_version)
			 VALUES (1, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET project_id = excluded.project_id,
			   group_type = excluded.group_type, group_key = excluded.group_key,
			   properties = excluded.properties, created_at = excluded.created_at,
			   version = excluded.version, delivered_version = excluded.delivered_version`,
			row.project_id,
			row.group_type,
			row.group_key,
			row.properties,
			row.created_at,
			row.version,
			row.delivered_version,
		);
	}

	private hasSchema(): boolean {
		this.schema ??=
			this.sql
				.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'grp'")
				.toArray().length > 0;
		return this.schema;
	}

	private ensureSchema(): void {
		if (this.hasSchema()) return;
		this.sql.exec(SCHEMA);
		this.schema = true;
	}
}
