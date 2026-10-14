/**
 * The group objects in memory, for Node: tests, the benchmark, the trace.
 *
 * The same `GroupRecord` a GroupDO runs, over a map instead of SQLite. Each
 * object's waiting version is delivered as soon as the call that wrote it
 * returns — what the Durable Object's alarm does a minute later.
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
	readonly records = new Map<string, GroupRecord>();
	private readonly onVersion: ((group: GroupVersion) => void) | undefined;

	constructor(options: MemoryGroupObjectsOptions = {}) {
		this.onVersion = options.onVersion;
	}

	/** The object for a name, as `GroupLayer` asks for it. */
	readonly get = (name: string): GroupObject => {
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

	/** A group as it stands, by the name the layer gives it. */
	describe(name: string) {
		return this.records.get(name)?.describe() ?? { group: null, pending: null };
	}
}
