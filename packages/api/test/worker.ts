// Test-only entrypoint: exists so the Workers test pool has a Worker to host
// TokenDO, FlagsDO, DestinationsDO, IssuesDO and LibraryDO. The real entrypoint is apps/edge-self.
import {
	type IssueNoticeMessage,
	IssuesDO,
	type LifecycleStoreOptions,
} from "@plovent/error-tracking";
import { type ActivityArchive, FlagsDO, r2ActivityArchive } from "@plovent/flags";

export { DestinationsDO } from "@plovent/destinations";
export { LibraryDO } from "@plovent/library";
export { FlagsDO };
export { TokenDO } from "../src/tokens.ts";
export { IssuesDO };

/** An issues object whose project may send two issue-created notices an hour (API.md §5.22). */
export class LimitedIssuesDO extends IssuesDO {
	protected override lifecycleOptions(): LifecycleStoreOptions {
		return { createdPerHour: 2 };
	}
}

/** An issues object whose shards' outboxes send to a queue it keeps in memory, refusing while asked. */
export class OutboxIssuesDO extends IssuesDO {
	readonly sentNotices: IssueNoticeMessage[] = [];
	refusing = false;

	protected override noticeQueue(): Queue<IssueNoticeMessage> {
		return {
			send: async (body: IssueNoticeMessage) => {
				if (this.refusing) throw new Error("Queue send failed");
				this.sentNotices.push(body);
			},
		} as unknown as Queue<IssueNoticeMessage>;
	}
}

/**
 * A flags object whose activity record moves its oldest entries to the
 * `ARCHIVE` bucket past a budget small enough for a test to pass: as
 * apps/edge-self's does to `TABLES` past a gigabyte (API.md §5.45).
 */
export class ArchivingFlagsDO extends FlagsDO {
	protected override activityArchive(): ActivityArchive | null {
		return r2ActivityArchive(this.env.ARCHIVE, `activity/${this.ctx.id.name ?? "unnamed"}/`);
	}

	protected override activityBudget(): number {
		return 40_000;
	}
}

export default {
	fetch(): Response {
		return new Response("Plovent api test worker", { status: 200 });
	},
};
export { WarehouseDO } from "@plovent/warehouse";
export { BatchExportsDO } from "@plovent/batch-exports";
