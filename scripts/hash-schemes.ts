/**
 * Checks and records how each cookieless hash scheme reads a visitor
 * (`packages/cookieless/src/scheme-guard.ts`).
 *
 *   pnpm hash-schemes                 # check, as scheme-guard.test.ts does
 *   pnpm hash-schemes --record        # record a new scheme's readings and new corpus cases
 *   pnpm hash-schemes --retire 1      # drop a scheme the code no longer reads
 *
 * Recording never rewrites a reading already recorded: where a recorded
 * scheme now reads a case differently it refuses, says which, and writes
 * nothing. That is the point of it. A change to how a scheme reads is a
 * new scheme; the old one stays as it was until its last salt is deleted.
 *
 * Exits 1 when the check fails or a record is refused.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	check,
	GUARD_ADVICE,
	record,
	type SchemeFixture,
} from "../packages/cookieless/src/scheme-guard.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const FIXTURE = join(ROOT, "packages/cookieless/src/fixtures/scheme-readings.json");

const ABOUT =
	"What each cookieless hash scheme read every case as when it was recorded (packages/cookieless/src/scheme-guard.ts). " +
	"Written by `pnpm hash-schemes --record`, which adds and never rewrites; do not edit by hand.";

/** The fixture, or an empty one before the first record. */
export function readFixture(): SchemeFixture {
	try {
		return JSON.parse(readFileSync(FIXTURE, "utf8")) as SchemeFixture;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return { about: ABOUT, cases: {}, schemes: {} };
	}
}

/** Writes the fixture: two-space JSON, one line a case or a reading. */
export function writeFixture(fixture: SchemeFixture): void {
	writeFileSync(FIXTURE, `${JSON.stringify({ ...fixture, about: ABOUT }, null, 2)}\n`);
}

/** Records what the code reads into the fixture; the refusals, empty where it wrote. */
export async function recordSchemes(retire: readonly number[] = []): Promise<string[]> {
	const { fixture, refused, added } = await record(readFixture(), { retire });
	if (refused.length > 0) return refused;
	writeFixture(fixture);
	const cases = added.filter((line) => line.startsWith("case ")).length;
	if (cases > 0) console.log(`Recorded ${cases} new cases.`);
	for (const line of added.filter((line) => !line.startsWith("case ")))
		console.log(`Recorded ${line}.`);
	if (added.length === 0) console.log("Nothing new to record.");
	return [];
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const retireAt = args.indexOf("--retire");
	if (args.includes("--record") || retireAt >= 0) {
		const retire = retireAt >= 0 ? [Number(args[retireAt + 1])] : [];
		if (retire.some((scheme) => !Number.isInteger(scheme))) {
			console.error("--retire takes a scheme's number");
			process.exit(2);
		}
		const refused = await recordSchemes(retire);
		if (refused.length > 0) {
			console.error(`Refused, nothing written:\n- ${refused.join("\n- ")}\n\n${GUARD_ADVICE}`);
			process.exit(1);
		}
		return;
	}
	const found = await check(readFixture());
	if (found.length > 0) {
		console.error(`- ${found.join("\n- ")}\n\n${GUARD_ADVICE}`);
		process.exit(1);
	}
	console.log("Every scheme reads as recorded.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
