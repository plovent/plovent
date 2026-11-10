/**
 * How large a statement Basin SQL takes, measured: the erasure's discovery
 * statement (`discoveryStatement`, `packages/person/src/hide.ts`), as it
 * sends one, of random ids no one has, at each size asked, against a
 * deployment's bucket. Prints each statement's size, ids, time, bytes
 * scanned and whether Basin took it. Reads its token from a file, and
 * prints no secret.
 *
 *   node --experimental-strip-types scripts/measure-erasure.ts \
 *     --bucket <bucket> --token-file <R2 SQL token file> [--mb 1,3,10,18] [--repeat 2]
 */

import { discoveryStatement } from "../packages/person/src/hide.ts";
import { option, r2sql } from "./r2-sql-direct.ts";

const USAGE =
	"node --experimental-strip-types scripts/measure-erasure.ts --bucket <bucket> --token-file <file> [--mb 1,3,10,18] [--repeat 2]";
const ask = r2sql(option("bucket", USAGE), option("token-file", USAGE));
const at = (name: string) => process.argv.indexOf(`--${name}`);
const sizes = (at("mb") >= 0 ? (process.argv[at("mb") + 1] ?? "") : "1,3,10,18")
	.split(",")
	.map(Number)
	.filter((mb) => mb > 0);
const repeat = at("repeat") >= 0 ? Number(process.argv[at("repeat") + 1]) : 1;

const ids = (n: number) => Array.from({ length: n }, () => crypto.randomUUID());

// The tables there: a statement naming one Basin does not have fails whole.
const absent = new Set<string>();
for (;;) {
	const answer = await ask(discoveryStatement(ids(1), absent));
	if (answer.ok) break;
	const missing = /table[^"]*"plovent\.([a-z_0-9]+)"/i.exec(answer.error)?.[1];
	if (!missing || absent.has(missing)) {
		console.error("the discovery statement failed:", answer.error.slice(0, 300));
		process.exit(1);
	}
	absent.add(missing);
}
console.log(`tables left out, not in this bucket: ${[...absent].join(", ") || "none"}`);

const one = discoveryStatement(ids(1), absent).length;
const each = discoveryStatement(ids(2), absent).length - one;
console.log(`a statement of one id: ${one} bytes; each id adds ${each}\n`);
console.log("MB    ids      bytes        ms      scanned MB  answer");
for (const mb of sizes) {
	const n = Math.max(1, Math.floor((mb * 1_000_000 - one) / each) + 1);
	for (let i = 0; i < repeat; i++) {
		const sql = discoveryStatement(ids(n), absent);
		const started = performance.now();
		let line: string;
		try {
			const answer = await ask(sql);
			const ms = Math.round(performance.now() - started);
			line = `${String(ms).padStart(7)}  ${(answer.bytes / 1e6).toFixed(2).padStart(10)}  ${
				answer.ok ? `ok, ${answer.rows.length} rows` : `refused: ${answer.error.slice(0, 160)}`
			}`;
		} catch (error) {
			const ms = Math.round(performance.now() - started);
			line = `${String(ms).padStart(7)}  ${"–".padStart(10)}  failed: ${
				error instanceof Error ? error.message.slice(0, 160) : "error"
			}`;
		}
		console.log(
			`${String(mb).padEnd(5)} ${String(n).padEnd(8)} ${String(sql.length).padEnd(12)} ${line}`,
		);
	}
}
