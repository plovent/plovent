/**
 * The daily backup of the tables (docs/recovery.md §6), off unless a second
 * bucket is bound as `BACKUP`: what it copies, and how long a copy lasts.
 * Shared by the Worker that copies (`apps/edge-self/src/backup.ts`),
 * `scripts/provision.ts`, which gives the backup bucket the lifecycle rule
 * that deletes each copy, and `scripts/restore-from-backup.ts`.
 */

/**
 * What is copied: every object under these. The catalog's prefix holds every
 * Iceberg table, its metadata, manifests, data and delete files, whatever
 * namespace; `activity/` the activity record's archive (API.md §5.45). Not
 * recordings, which are personal and expire on their own; nor exports, a
 * day's each; nor source maps, which are fetched or uploaded again; nor
 * what queues and batch exports stage in the bucket for minutes.
 */
export const BACKUP_PREFIXES = ["__r2_data_catalog/", "activity/"] as const;

/** How long a copy lasts where `BACKUP_RETENTION_DAYS` does not say: the most it may. */
export const DEFAULT_BACKUP_RETENTION_DAYS = 21;

/**
 * The most a copy may last. An erased person's rows leave the live files at
 * the daily job's rewrite, a day after the erasure at most; the files from
 * before leave R2 at snapshot expiration, 7 days on; and their last copies
 * expire this many days after that, with up to a day of the lifecycle's own
 * lag: 30 days in all, within the month Article 12(3) allows
 * (research/dpa-erasure.md §1).
 */
export const MAX_BACKUP_RETENTION_DAYS = 21;

/**
 * How old a live file's copy may get before it is made again: six days. So a
 * file that leaves the live bucket, its table rewritten or its snapshot
 * expired, keeps its last copy for the retention less up to seven days (the
 * six, and a day between runs): 14 days at least of the default 21, and 21
 * at most. That is what lets a state from two weeks back be restored whole,
 * where copying a file only as its copy neared expiry kept some of a state's
 * files for a day or two. Each live file costs a write every six days
 * (research/follow-ups.md). A copy that has expired, or is missing, is made
 * again at once.
 */
export const BACKUP_REFRESH_DAYS = 6;

/** The least a copy may last: two days past the refresh, so two missed runs leave no live file without one. */
export const MIN_BACKUP_RETENTION_DAYS = BACKUP_REFRESH_DAYS + 2;

/**
 * `BACKUP_RETENTION_DAYS`, as days: the default unset, and a whole number of
 * days from 8 to 21. Anything else is refused, never read as the nearest:
 * the bucket's lifecycle rule says how long copies last, so a number that
 * disagrees with it is a mistake to fix there.
 */
export function backupRetentionDays(value: unknown): number {
	if (value === undefined || value === null || value === "") return DEFAULT_BACKUP_RETENTION_DAYS;
	const days = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	if (
		!Number.isInteger(days) ||
		days < MIN_BACKUP_RETENTION_DAYS ||
		days > MAX_BACKUP_RETENTION_DAYS
	) {
		throw new RangeError(
			`BACKUP_RETENTION_DAYS is ${JSON.stringify(value)}: a whole number of days from ${MIN_BACKUP_RETENTION_DAYS} to ${MAX_BACKUP_RETENTION_DAYS}, the backup bucket's lifecycle rule's`,
		);
	}
	return days;
}
