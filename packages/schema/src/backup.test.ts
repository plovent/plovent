import { describe, expect, it } from "vitest";
import {
	BACKUP_PREFIXES,
	BACKUP_REFRESH_DAYS,
	backupRetentionDays,
	DEFAULT_BACKUP_RETENTION_DAYS,
	MAX_BACKUP_RETENTION_DAYS,
	MIN_BACKUP_RETENTION_DAYS,
} from "./backup.ts";
import { recordingSessionPrefix } from "./recording.ts";

describe("the backup's copies", () => {
	it("last 21 days unless set, and never longer: 1 + 7 + 21 + 1 days is the month erasure has", () => {
		expect(backupRetentionDays(undefined)).toBe(21);
		expect(backupRetentionDays("")).toBe(DEFAULT_BACKUP_RETENTION_DAYS);
		expect(MAX_BACKUP_RETENTION_DAYS).toBe(21);
		expect(1 + 7 + MAX_BACKUP_RETENTION_DAYS + 1).toBe(30);
	});

	it("are made again at six days old, so a file that leaves keeps its copy 14 days of 21 at least", () => {
		expect(BACKUP_REFRESH_DAYS).toBe(6);
		expect(MAX_BACKUP_RETENTION_DAYS - BACKUP_REFRESH_DAYS - 1).toBe(14);
		expect(MIN_BACKUP_RETENTION_DAYS - BACKUP_REFRESH_DAYS).toBe(2);
	});

	it("take a whole number of days from 8 to 21, as a number or as text", () => {
		expect(backupRetentionDays(14)).toBe(14);
		expect(backupRetentionDays("8")).toBe(8);
		expect(backupRetentionDays(21)).toBe(21);
		for (const refused of [22, 30, 7, 2, 0, -1, 7.5, "a week", "21d", true, {}]) {
			expect(() => backupRetentionDays(refused)).toThrow(RangeError);
		}
		expect(() => backupRetentionDays(30)).toThrow(
			"BACKUP_RETENTION_DAYS is 30: a whole number of days from 8 to 21",
		);
	});

	it("are of the tables and the activity record's archive, never recordings", () => {
		expect(BACKUP_PREFIXES).toEqual(["__r2_data_catalog/", "activity/"]);
		const recording = recordingSessionPrefix("30d", "default", "session");
		expect(BACKUP_PREFIXES.some((prefix) => recording.startsWith(prefix))).toBe(false);
	});
});
