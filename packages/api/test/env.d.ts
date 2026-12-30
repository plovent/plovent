import type { BatchExportsDO } from "@plovent/batch-exports";
import type { WarehouseDO } from "@plovent/warehouse";
import type { DestinationsDO } from "@plovent/destinations";
import type { FlagsDO } from "@plovent/flags";
import type { TokenDO } from "../src/tokens.ts";
import type { IssuesDO } from "@plovent/error-tracking";
import type { LibraryDO } from "@plovent/library";
import type { ArchivingFlagsDO, LimitedIssuesDO, OutboxIssuesDO } from "./worker.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			BATCH_EXPORTS: DurableObjectNamespace<BatchExportsDO>;
			WAREHOUSE: DurableObjectNamespace<WarehouseDO>;
			TOKENS: DurableObjectNamespace<TokenDO>;
			FLAGS: DurableObjectNamespace<FlagsDO>;
			DESTINATIONS: DurableObjectNamespace<DestinationsDO>;
			/** A flags object archiving its activity record to `ARCHIVE` past a small budget. */
			ARCHIVING_FLAGS: DurableObjectNamespace<ArchivingFlagsDO>;
			ARCHIVE: R2Bucket;
			ISSUES: DurableObjectNamespace<IssuesDO>;
			/** An issues object allowing two issue-created notices an hour. */
			LIMITED_ISSUES: DurableObjectNamespace<LimitedIssuesDO>;
			/** An issues object whose shards' outboxes send to a queue kept in memory. */
			OUTBOX_ISSUES: DurableObjectNamespace<OutboxIssuesDO>;
			/** The project's library: insights, dashboards and their share links. */
			LIBRARY: DurableObjectNamespace<LibraryDO>;
			/** Set by the test projects' configs: `objectSql` holds each object's SQL to Cloudflare's limits. */
			SQL_LIMITS_STRICT?: string;
		}
	}
}
