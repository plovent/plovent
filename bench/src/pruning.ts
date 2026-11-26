/**
 * Does R2 SQL bill for the columns a query reads, or for whole files?
 *
 * This is the single unverified fact the whole query layer's economics rest
 * on. Both answers were measured from Parquet metadata, on local files, and
 * they differ by about 4.2x — $312/month against $1,323 at 100M events — but
 * only the endpoint can say which one is true.
 *
 * R2 SQL reports `bytes_scanned` per query, so the experiment is direct: run
 * the same window with different column lists and compare. A pruning engine
 * charges by the columns; a whole-file engine charges the same either way.
 *
 * ## The trap this is built around
 *
 * At small scale the answer is meaningless. Parquet keeps a footer per file
 * and the engine must read it whichever columns are wanted, so with a handful
 * of small files the fixed cost swamps the difference — measured against 847
 * events, `SELECT *` read only 1.4x what a single column did, which says
 * nothing about either hypothesis. The table has to be big enough, and
 * compacted enough, that column bytes dominate footers.
 *
 * So this reports the file count and the per-query overhead alongside the
 * ratio, and says plainly when the table is too small to conclude from.
 *
 * Usage:
 *   node --experimental-strip-types bench/src/pruning.ts \
 *     --account <id> --bucket plovent-test --token-file infra/.catalog-token
 */

import { readFileSync } from "node:fs";

function arg(name: string, fallback = ""): string {
	const index = process.argv.indexOf(`--${name}`);
	return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const ACCOUNT = arg("account");
const BUCKET = arg("bucket", "plovent-test");
const TABLE = arg("table", "plovent.events");
const TOKEN = readFileSync(arg("token-file", "infra/.catalog-token"), "utf8").trim();

if (!ACCOUNT) {
	console.error("Needs --account. See the header of this file.");
	process.exit(2);
}

const ENDPOINT = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${ACCOUNT}/r2-sql/query/${BUCKET}`;

interface Metrics {
	bytes_scanned: number;
	files_scanned: number;
	r2_requests_count: number;
	rows: number;
	ms: number;
}

async function run(sql: string): Promise<Metrics> {
	const at = Date.now();
	const response = await fetch(ENDPOINT, {
		method: "POST",
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
		body: JSON.stringify({ query: sql }),
	});
	const ms = Date.now() - at;
	const body = (await response.json()) as {
		success?: boolean;
		errors?: Array<{ message?: string }>;
		result?: { rows?: unknown[]; metrics?: Record<string, number> };
	};
	if (!body.success) {
		throw new Error(
			`refused: ${body.errors?.map((e) => e.message).join("; ") ?? "no reason given"}`,
		);
	}
	const metrics = body.result?.metrics ?? {};
	return {
		bytes_scanned: metrics.bytes_scanned ?? 0,
		files_scanned: metrics.files_scanned ?? 0,
		r2_requests_count: metrics.r2_requests_count ?? 0,
		rows: body.result?.rows?.length ?? 0,
		ms,
	};
}

/**
 * Each query counts rather than returning them, so the answer is one row and
 * the bytes measured are the scan rather than the result. `count(column)`
 * forces the column to be read; `count(*)` need not read any.
 */
const PROBES = [
	{ name: "count(*) — may read no column at all", sql: `SELECT count(*) AS n FROM ${TABLE}` },
	{ name: "one narrow column (event)", sql: `SELECT count(event) AS n FROM ${TABLE}` },
	{ name: "one short id (person_key)", sql: `SELECT count(person_key) AS n FROM ${TABLE}` },
	{ name: "one wide id (person_id)", sql: `SELECT count(person_id) AS n FROM ${TABLE}` },
	{
		name: "a funnel's four columns",
		sql: `SELECT count(person_key) + count(event) + count(timestamp) + count(distinct_id) AS n FROM ${TABLE}`,
	},
	{
		name: "the widest column (properties)",
		sql: `SELECT count(properties) AS n FROM ${TABLE}`,
	},
] as const;

const mb = (bytes: number) => (bytes / 1e6).toFixed(2);

console.log(`\n# Does R2 SQL prune columns?\n`);
console.log(`Measured against \`${TABLE}\` in \`${BUCKET}\`, by asking R2 SQL for the same`);
console.log(`rows through different column lists and reading \`metrics.bytes_scanned\`.\n`);

const total = await run(`SELECT count(*) AS n FROM ${TABLE}`);
console.log(
	`Table: **${total.rows > 0 ? "populated" : "EMPTY"}**, ` +
		`${total.files_scanned} files touched by a full scan.\n`,
);

console.log("| Query | Bytes scanned | Files | R2 reqs | Wall |");
console.log("|---|---|---|---|---|");

const measured: Array<{ name: string; metrics: Metrics }> = [];
for (const probe of PROBES) {
	try {
		const metrics = await run(probe.sql);
		measured.push({ name: probe.name, metrics });
		console.log(
			`| ${probe.name} | ${mb(metrics.bytes_scanned)} MB | ${metrics.files_scanned} | ` +
				`${metrics.r2_requests_count} | ${metrics.ms} ms |`,
		);
	} catch (error) {
		console.log(`| ${probe.name} | — | — | — | ${(error as Error).message} |`);
	}
}

const narrow = measured.find((m) => m.name.startsWith("one narrow"));
const widest = measured.find((m) => m.name.startsWith("the widest"));

console.log(`\n## What it says\n`);
if (narrow && widest && narrow.metrics.bytes_scanned > 0) {
	const ratio = widest.metrics.bytes_scanned / narrow.metrics.bytes_scanned;
	console.log(
		`The widest column costs **${ratio.toFixed(1)}x** the narrowest. ` +
			`R2 SQL is\n${ratio > 2 ? "**pruning**: what a query reads decides what it pays." : "**not obviously pruning at this scale** — see the caveat below."}\n`,
	);
	console.log(
		`Parquet metadata predicts the two differ by roughly the ratio of the columns'\n` +
			`own sizes: \`properties\` is 12.4 bytes an event and \`event\` is 0.29, so a\n` +
			`pruning engine should show something near 40x and a whole-file engine 1x.\n`,
	);
}

const floor = Math.min(...measured.map((m) => m.metrics.bytes_scanned).filter((b) => b > 0));
console.log(
	`\n**The caveat that decides whether to believe any of this.** Parquet keeps a\n` +
		`footer per file that must be read whatever the query wants, so the smallest\n` +
		`scan here — ${mb(floor)} MB — is the floor, not a column's cost. A table small\n` +
		`enough for footers to dominate will show a ratio near 1x whether the engine\n` +
		`prunes or not. Compare the floor against the table's size before concluding.\n`,
);

console.log(
	`R2 SQL also bills a **10 MB minimum per query**, so every row above under\n` +
		`10 MB costs the same in money regardless. Pruning matters at the volumes\n` +
		`where a dashboard query reads gigabytes, not here.\n`,
);
