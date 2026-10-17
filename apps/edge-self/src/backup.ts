/**
 * The daily backup (docs/recovery.md §6), off unless a second bucket is bound
 * as `BACKUP`: every object under the catalog's prefix and the activity
 * record's archive (`BACKUP_PREFIXES`), copied from the live bucket,
 * `TABLES`, to the same key in `BACKUP`, over the two bindings, so a
 * self-hoster needs no S3 keys for it.
 *
 * An object is copied where its copy is missing, or is six days old
 * (`BACKUP_REFRESH_DAYS`). Nothing here deletes from `BACKUP`: its lifecycle
 * rule deletes each copy `BACKUP_RETENTION_DAYS` after it was written. So
 * every live file has a copy; and a file that has left the live bucket keeps
 * its last copy for the retention less up to seven days, 14 days at least of
 * the default 21, and the whole retention at most. Never longer: every copy
 * is made while its file is in R2, which is what keeps an erased person's
 * rows out of the backup within the month (research/dpa-erasure.md §1).
 *
 * Both buckets are listed in key order, each page of the live bucket against
 * the copies in its range, so finding what is due costs a list call a
 * thousand objects, not a request each. Each object is streamed from one
 * bucket to the other with its metadata, never held whole: a table's file can
 * be 512 MB, and an isolate has 128.
 *
 * A run outlasts an invocation. It goes a page at a time, from the daily
 * job's object's alarm (`daily-job.ts`), each invocation within a share of
 * its subrequests and time, keeping where it got to.
 */

import { BACKUP_PREFIXES, BACKUP_REFRESH_DAYS } from "@plovent/schema";
import { errorName } from "./heartbeat.ts";

const DAY = 86_400_000;

/** The backup's heartbeat (API.md §4.8). */
export const BACKUP_HEARTBEAT = "backup";

/** Two days without a run that went well is late: one missed day is not said, two are. */
export const BACKUP_ALLOWANCE_MS = 2 * DAY;

/** A list call's most: R2's own. */
const PAGE = 1000;

/**
 * Copies at once. An invocation has six connections waiting on an answer at
 * most, and a write holds one until its body is sent; a seventh waits.
 */
const COPIES_AT_ONCE = 6;

/** Failures logged a page at most, each with its key; the run's end counts them all. */
const LOGGED_A_PAGE = 5;

/** A run, as the daily job's object keeps it between invocations. */
export interface BackupRun {
	started_at: number;
	/** Which of `BACKUP_PREFIXES` it is copying, and the last key done there: null before the first. */
	prefix: number;
	after: string | null;
	files_copied: number;
	bytes_copied: number;
	/** Their copy was fresh, or they left the live bucket before they could be read. */
	files_skipped: number;
	errors: number;
	/** The first error's name. */
	error: string | null;
}

/** A run starting now, at the first prefix. */
export function backupRun(now: number): BackupRun {
	return {
		started_at: now,
		prefix: 0,
		after: null,
		files_copied: 0,
		bytes_copied: 0,
		files_skipped: 0,
		errors: 0,
		error: null,
	};
}

/** What a run did, by count: its heartbeat's report. */
export function reportOf(run: BackupRun): Record<string, number> {
	return {
		files_copied: run.files_copied,
		bytes_copied: run.bytes_copied,
		files_skipped: run.files_skipped,
		errors: run.errors,
	};
}

/** What no run can go on past: the buckets as bound are wrong, not a copy. */
export class BackupRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BackupRefused";
	}
}

export interface PageLimits {
	/** What copies' ages are read against. */
	now: number;
	/** The subrequests it may make: each list, read and write is one. */
	subrequests: number;
	/** When it stops, between copies. */
	until: number;
	/** Copies at once: six unless set. */
	concurrency?: number;
	/** Objects a list call asks for: R2's most, 1,000, unless set. */
	page?: number;
}

/**
 * Copies what is due, from where `run` got to, until every prefix is done
 * (true) or its subrequests or time are spent (false); `run` says where it
 * got to either way. A copy that fails is counted, never thrown: the next
 * run finds it missing and tries again. A listing that fails is thrown, with
 * `run` at the end of the last copies made; so is `BackupRefused`.
 */
export async function backupPage(
	live: R2Bucket,
	backup: R2Bucket,
	run: BackupRun,
	limits: PageLimits,
): Promise<boolean> {
	let left = limits.subrequests;
	const atOnce = limits.concurrency ?? COPIES_AT_ONCE;
	const limit = limits.page ?? PAGE;
	// A copy written before this is due again, whatever the retention.
	const stale = limits.now - BACKUP_REFRESH_DAYS * DAY;
	let logged = 0;
	while (run.prefix < BACKUP_PREFIXES.length) {
		// A list of each bucket and a copy, or it is the next invocation's.
		if (left < 4 || Date.now() >= limits.until) return false;
		const prefix = BACKUP_PREFIXES[run.prefix] as string;
		const page = await live.list({ prefix, limit, ...startAfter(run.after) });
		left--;
		const { objects } = page;
		const last = objects.at(-1)?.key;
		if (last === undefined) {
			run.prefix++;
			run.after = null;
			continue;
		}

		// The copies in the page's range: listed from the same place, until past its last key.
		const copies = new Map<string, R2Object>();
		for (let after = run.after; ;) {
			const listed = await backup.list({ prefix, limit, ...startAfter(after) });
			left--;
			for (const copy of listed.objects) if (copy.key <= last) copies.set(copy.key, copy);
			const end = listed.objects.at(-1)?.key;
			if (!listed.truncated || end === undefined || end >= last) break;
			after = end;
		}
		// A copy is a new object, its version its own: the same version is the same bucket,
		// and the backup bucket's lifecycle rule, put on it, would delete the tables.
		for (const object of objects) {
			if (copies.get(object.key)?.version === object.version) {
				throw new BackupRefused(
					`BACKUP is bound to the live bucket: ${object.key} is one object in both. Bind it to the backup bucket alone`,
				);
			}
		}

		// In batches of what is due, in key order, so `after` only ever passes what is done.
		for (let i = 0; i < objects.length;) {
			const batch: string[] = [];
			let skipped = 0;
			let j = i;
			for (; j < objects.length && batch.length < atOnce; j++) {
				const object = objects[j] as R2Object;
				const copy = copies.get(object.key);
				if (copy === undefined || copy.uploaded.getTime() < stale) batch.push(object.key);
				else skipped++;
			}
			// Each copy a read and a write.
			if (batch.length > 0 && (left < 2 * batch.length || Date.now() >= limits.until)) return false;
			left -= 2 * batch.length;
			const copied = await Promise.all(batch.map((key) => copyObject(live, backup, key)));
			copied.forEach((outcome, k) => {
				if (outcome === null) {
					run.files_skipped++;
				} else if (typeof outcome === "number") {
					run.files_copied++;
					run.bytes_copied += outcome;
				} else {
					run.errors++;
					run.error ??= outcome.error;
					if (logged++ < LOGGED_A_PAGE)
						console.error("backup: not copied", batch[k], outcome.error);
				}
			});
			run.files_skipped += skipped;
			run.after = (objects[j - 1] as R2Object).key;
			i = j;
		}
		if (!page.truncated) {
			run.prefix++;
			run.after = null;
		}
	}
	return true;
}

const startAfter = (key: string | null) => (key === null ? {} : { startAfter: key });

/**
 * Streams one object to the same key in the backup, its metadata with it:
 * its bytes; null where it has gone since it was listed, expired by the
 * catalog, say; or the error's name.
 */
async function copyObject(
	live: R2Bucket,
	backup: R2Bucket,
	key: string,
): Promise<number | null | { error: string }> {
	let object: R2ObjectBody | null;
	try {
		object = await live.get(key);
	} catch (error) {
		return { error: errorName(error) };
	}
	if (object === null) return null;
	try {
		await backup.put(key, object.body, {
			httpMetadata: object.httpMetadata,
			customMetadata: object.customMetadata,
			// R2 checks the bytes it was sent against the source's digest, where it has one.
			...(object.checksums.md5 ? { md5: object.checksums.md5 } : {}),
		});
		return object.size;
	} catch (error) {
		// A write that failed early leaves the read open.
		await object.body.cancel().catch(() => {});
		return { error: errorName(error) };
	}
}
