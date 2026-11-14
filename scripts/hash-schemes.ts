/**
 * Checks, adds and records the cookieless hash's schemes
 * (`packages/cookieless/src/identity.ts`, `scheme-guard.ts`).
 *
 *   pnpm hash-schemes                 # check, as scheme-guard.test.ts does
 *   pnpm hash-schemes --add-scheme    # a new scheme: the newest user agent reading, relay list and salt
 *   pnpm hash-schemes --record        # record a new scheme's readings and new corpus cases
 *   pnpm hash-schemes --retire 1      # drop a scheme whose last salt is deleted
 *
 * Recording never rewrites a reading already recorded: where a recorded
 * scheme now reads a case differently it refuses, says which, and writes
 * nothing. That is the point of it. A change to how a scheme reads is a
 * new scheme; the old one stays as it was until its last salt is deleted,
 * 108 hours after the deploy that made its successor current.
 *
 * `schemes.json` is the schemes' list, each with the date it was added,
 * its user agent reading, what keys its hash where it is each project's
 * salt (`"salt": "project"`), and its relay ASNs; `--add-scheme` appends to it,
 * and `scripts/relay-asns.ts` does when the relay list changes.
 *
 * Exits 1 when the check fails or a record is refused.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const FIXTURE = join(ROOT, "packages/cookieless/src/fixtures/scheme-readings.json");
export const SCHEMES = join(ROOT, "packages/cookieless/src/schemes.json");
const SELF = fileURLToPath(import.meta.url);

const ABOUT =
	"What each cookieless hash scheme read every case as when it was recorded (packages/cookieless/src/scheme-guard.ts). " +
	"Written by `pnpm hash-schemes --record`, which adds and never rewrites; do not edit by hand.";

/** A scheme as `schemes.json` keeps it. */
export interface SchemeEntry {
	since: string;
	userAgent: number;
	relayAsns: number[];
	/** What its hash is keyed with, where it is each project's salt; absent, the day's. */
	salt?: "project";
}

/** `schemes.json`, by scheme number. */
export function readSchemes(): Record<string, SchemeEntry> {
	return JSON.parse(readFileSync(SCHEMES, "utf8")) as Record<string, SchemeEntry>;
}

/** Writes `schemes.json`: a scheme's fields a line each, its relay ASNs on one. */
export function writeSchemes(schemes: Record<string, SchemeEntry>): void {
	const entries = Object.entries(schemes)
		.sort(([a], [b]) => Number(a) - Number(b))
		.map(
			([scheme, entry]) =>
				`  ${JSON.stringify(scheme)}: {\n` +
				`    "since": ${JSON.stringify(entry.since)},\n` +
				`    "userAgent": ${entry.userAgent},\n` +
				(entry.salt ? `    "salt": ${JSON.stringify(entry.salt)},\n` : "") +
				`    "relayAsns": [${[...entry.relayAsns].sort((a, b) => a - b).join(", ")}]\n` +
				"  }",
		);
	writeFileSync(SCHEMES, `{\n${entries.join(",\n")}\n}\n`);
}

/**
 * Appends a scheme reading by the newest user agent reading and `relayAsns`
 * (the current list, unless given), its hash keyed by the newest salt, and records it in a fresh process,
 * which reads the new list of schemes. Its number, or null where the
 * newest scheme reads so already.
 */
export async function addScheme(relayAsns?: readonly number[]): Promise<number | null> {
	const { CURRENT_SALT_KIND, CURRENT_USER_AGENT_READING, currentRelayAsns } =
		await import("../packages/cookieless/src/identity.ts");
	const asns = [...(relayAsns ?? currentRelayAsns())].sort((a, b) => a - b);
	const schemes = readSchemes();
	const newest = Math.max(...Object.keys(schemes).map(Number));
	const last = schemes[String(newest)];
	if (
		last &&
		last.userAgent === CURRENT_USER_AGENT_READING &&
		(last.salt ?? "day") === CURRENT_SALT_KIND &&
		last.relayAsns.join(",") === asns.join(",")
	) {
		return null;
	}
	const scheme = newest + 1;
	schemes[String(scheme)] = {
		since: new Date().toISOString().slice(0, 10),
		userAgent: CURRENT_USER_AGENT_READING,
		relayAsns: asns,
		...(CURRENT_SALT_KIND === "project" ? { salt: "project" as const } : {}),
	};
	writeSchemes(schemes);
	runSelf(["--record"]);
	return scheme;
}

/** Runs this script again, in a process that reads `schemes.json` as it is now. */
function runSelf(args: string[]): void {
	execFileSync(process.execPath, [...process.execArgv, SELF, ...args], { stdio: "inherit" });
}

async function main(): Promise<void> {
	const { check, GUARD_ADVICE, record } =
		await import("../packages/cookieless/src/scheme-guard.ts");
	type Fixture = Parameters<typeof check>[0];
	const readFixture = (): Fixture => {
		try {
			return JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return { about: ABOUT, cases: {}, schemes: {} };
		}
	};
	const args = process.argv.slice(2);
	const fail = (lines: string[], heading: string): never => {
		console.error(`${heading}- ${lines.join("\n- ")}\n\n${GUARD_ADVICE}`);
		process.exit(1);
	};

	if (args.includes("--add-scheme")) {
		const scheme = await addScheme();
		console.log(
			scheme === null
				? "The newest scheme reads by the newest user agent reading, relay list and salt already."
				: `Added scheme ${scheme}, the current one.`,
		);
		return;
	}

	const retireAt = args.indexOf("--retire");
	const retire = retireAt >= 0 ? Number(args[retireAt + 1]) : null;
	if (retire !== null && !args.includes("--record")) {
		if (!Number.isInteger(retire)) {
			console.error("--retire takes a scheme's number");
			process.exit(2);
		}
		const schemes = readSchemes();
		if (Math.max(...Object.keys(schemes).map(Number)) === retire) {
			fail([`scheme ${retire} is the current one`], "Refused, nothing written:\n");
		}
		delete schemes[String(retire)];
		writeSchemes(schemes);
		runSelf(["--record", "--retire", String(retire)]);
		return;
	}

	if (args.includes("--record")) {
		const result = await record(readFixture(), { retire: retire === null ? [] : [retire] });
		if (result.refused.length > 0) fail(result.refused, "Refused, nothing written:\n");
		writeFileSync(FIXTURE, `${JSON.stringify({ ...result.fixture, about: ABOUT }, null, 2)}\n`);
		const cases = result.added.filter((line) => line.startsWith("case ")).length;
		if (cases > 0) console.log(`Recorded ${cases} new cases.`);
		for (const line of result.added.filter((line) => !line.startsWith("case "))) {
			console.log(`Recorded ${line}.`);
		}
		if (result.added.length === 0) console.log("Nothing new to record.");
		return;
	}

	const found = await check(readFixture());
	if (found.length > 0) fail(found, "");
	console.log("Every scheme reads as recorded.");
}

if (process.argv[1] === SELF) await main();
