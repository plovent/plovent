/**
 * The group cells in memory, for Node: tests, the benchmark, the trace.
 *
 * The same `GroupRecord` a GroupDO runs over each cell, over a map instead
 * of SQLite. Each cell's waiting version is delivered as soon as the call
 * that wrote it returns — what the pool's alarm does a minute later.
 */

import type { GroupVersion } from "@plovent/schema";
import { GroupRecord, type GroupRow, type GroupStorage } from "./core.ts";
import type { GroupObject } from "./layer.ts";

class MemoryGroupStorage implements GroupStorage {
	private row: GroupRow | null = null;

	read(): GroupRow | null {
		return this.row ? { ...this.row } : null;
	}

	write(row: GroupRow): void {
		this.row = { ...row };
	}
}

export interface MemoryGroupObjectsOptions {
	/** Takes each version as it is written, as the `groups` stream would. */
	onVersion?: (group: GroupVersion) => void;
}

export class MemoryGroupObjects {
	/** Each cell's record, by `<project>:<group id>`. */
	readonly records = new Map<string, GroupRecord>();
	private readonly onVersion: ((group: GroupVersion) => void) | undefined;

	constructor(options: MemoryGroupObjectsOptions = {}) {
		this.onVersion = options.onVersion;
	}

	/** A project's cell, as `GroupLayer` asks for it. */
	readonly get = (projectId: string, groupId: string): GroupObject => {
		const name = `${projectId}:${groupId}`;
		const record = this.records.get(name) ?? new GroupRecord(new MemoryGroupStorage());
		this.records.set(name, record);
		return {
			identify: async (projectId, groupType, groupKey, setJson, timestamp) => {
				const result = record.identify(projectId, groupType, groupKey, setJson, timestamp);
				const pending = record.pending();
				if (pending) {
					this.onVersion?.(pending);
					record.delivered(pending.version);
				}
				return result.changed;
			},
		};
	};

	/** A group as it stands, by its project and id (`groupIdFor`). */
	describe(projectId: string, groupId: string) {
		return (
			this.records.get(`${projectId}:${groupId}`)?.describe() ?? { group: null, pending: null }
		);
	}
}
