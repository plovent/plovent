/**
 * A deployment's API, checked against R2 SQL asked directly.
 *
 * The unit tests answer through DuckDB, and what only a real deployment does
 * — stream a page bigger than a Worker could hold, page to the end through R2
 * SQL's own ordering, answer SQL through the parser compiled to WebAssembly,
 * write an export into R2 — only a real deployment can show. Each check here
 * asks the API, asks R2 SQL the same thing written independently, and
 * compares; a DIFF line says what differed.
 *
 * It picks its window from the data: the busiest five minutes of the last
 * week. It reads some tens of megabytes, writes one small export (kept a day,
 * as every export is), and prints no secret. `--no-export` skips the export.
 *
 * Usage:
 *   node --experimental-strip-types scripts/check-deployment.ts \
 *     --url https://<worker> --api-token-file <a token with every read scope, on every project> \
 *     --bucket <bucket> --token-file <R2 SQL token file>
 *   with CLOUDFLARE_ACCOUNT_ID in the environment or in .env
 *
 * `--quick` runs the quick checks alone (`scripts/smoke.ts`): whether a
 * version answers at all, reading nobody's data and writing nothing, and so
 * needing no bucket or R2 SQL token. `--auth` checks the auth Worker at
 * `--url` instead; `--api-token-file`, optional here, adds the checks a token
 * makes (`project:read` on every project will do); `--version <id>` sends
 * every request to that version of the Worker, `--worker` named; `--wait
 * <seconds>` asks again until every check passes, for a version still
 * reaching every location.
 *
 *   node --experimental-strip-types scripts/check-deployment.ts --quick --url https://<worker> \
 *     [--api-token-file <file>] [--products <list>] [--auth] [--worker <name> --version <id>] [--wait 120]
 */

import { readFileSync } from "node:fs";
import { DIALECTS } from "../packages/query/src/index.ts";
import { EVENTS_NAMESPACE, productsOf } from "../packages/schema/src/index.ts";
import { flag, option, r2sql } from "./r2-sql-direct.ts";
import { quickChecks, report, untilPassing } from "./smoke.ts";

if (flag("quick")) {
	const usage =
		"node --experimental-strip-types scripts/check-deployment.ts --quick --url <worker> [--api-token-file <file>] [--products <list>] [--auth] [--worker <name> --version <id>] [--wait <seconds>]";
	const given = (name: string) =>
		process.argv.includes(`--${name}`) ? option(name, usage) : undefined;
	const tokenFile = given("api-token-file");
	const version = given("version");
	const products = [...productsOf(given("products"))];
	if (products.length && (!tokenFile || flag("auth")))
		throw new Error("--products checks the API Worker with --api-token-file");
	const run = () =>
		quickChecks({
			kind: flag("auth") ? "auth" : "api",
			products,
			url: option("url", usage),
			...(tokenFile ? { apiToken: readFileSync(tokenFile, "utf8").trim() } : {}),
			...(version ? { override: { worker: option("worker", usage), version } } : {}),
		});
	const outcome = await untilPassing(run, {
		waitMs: Number(given("wait") ?? 0) * 1000,
		log: (line) => console.log(line),
	});
	console.log(report(outcome.checks));
	console.log(outcome.ok ? "the quick checks pass" : "the quick checks failed");
	process.exit(outcome.ok ? 0 : 1);
}

const USAGE =
	"node --experimental-strip-types scripts/check-deployment.ts --url <worker> --api-token-file <file> --bucket <bucket> --token-file <file> [--no-export]";
const BASE = option("url", USAGE).replace(/\/+$/, "");
const API_TOKEN = readFileSync(option("api-token-file", USAGE), "utf8").trim();
const direct = r2sql(option("bucket", USAGE), option("token-file", USAGE));
const NS = EVENTS_NAMESPACE;
const HOUR = 3_600_000;

interface Reply {
	status: number;
	ms: number;
	bytes: number;
	body: Record<string, unknown> | null;
}

async function api(method: string, path: string, body?: unknown): Promise<Reply> {
	const started = performance.now();
	const response = await fetch(BASE + path, {
		method,
		headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	let parsed: Record<string, unknown> | null = null;
	try {
		parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
	} catch {
		parsed = { unparsable: text.slice(-300) };
	}
	return {
		status: response.status,
		ms: Math.round(performance.now() - started),
		bytes: text.length,
		body: parsed,
	};
}

const at = (value: unknown, path: string): unknown =>
	path
		.split(".")
		.reduce<unknown>((here, key) => (here as Record<string, unknown> | null)?.[key], value);

let failures = 0;
function check(label: string, got: unknown, want: unknown, note = ""): void {
	const same = JSON.stringify(got) === JSON.stringify(want);
	if (!same) failures++;
	console.log(
		same
			? `OK    ${label}${note ? ` (${note})` : ""}`
			: `DIFF  ${label}\n      got  ${JSON.stringify(got).slice(0, 300)}\n      want ${JSON.stringify(want).slice(0, 300)}`,
	);
}

async function directRows(sql: string): Promise<Array<Record<string, unknown>>> {
	const answer = await direct(sql);
	if (!answer.ok) throw new Error(`R2 SQL refused a check's own query: ${answer.error}`);
	return answer.rows;
}

const stamp = (ms: number) =>
	`TIMESTAMP '${new Date(ms).toISOString().replace("T", " ").replace("Z", "")}'`;

// ---------------------------------------------------------------------------

const root = await api("GET", "/v0");
if (root.status !== 200) {
	console.error(`GET /v0 answered ${root.status}: ${JSON.stringify(root.body).slice(0, 300)}`);
	process.exit(1);
}
const project = String(at(root.body, "project.id"));
const features = (at(root.body, "features") ?? {}) as Record<string, boolean>;
console.log(
	`project ${project}; features ${Object.entries(features)
		.filter(([, on]) => on)
		.map(([name]) => name)
		.join(", ")}`,
);

// The busiest five minutes of the last week: enough events to page, from the data itself.
const now = Date.now();
const [busiest] = await directRows(
	`SELECT date_bin(INTERVAL '5 minutes', timestamp, TIMESTAMP '2000-01-01 00:00:00') AS m, count(*) AS n
	 FROM ${NS}.events
	 WHERE project_id = '${project}' AND __ingest_ts >= ${stamp(now - 7 * 24 * HOUR)}
	 GROUP BY 1 ORDER BY n DESC LIMIT 1`,
);
if (!busiest) {
	console.error("no events in the last week to check against");
	process.exit(1);
}
// R2 SQL writes times to the microsecond; JavaScript reads to the millisecond.
const from = Date.parse(
	String(busiest.m)
		.replace(/(\.\d{3})\d*/, "$1")
		.replace(/Z?$/, "Z"),
);
const to = from + 5 * 60_000;
const window = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
const WHERE = (alias = "") =>
	`${alias}project_id = '${project}' AND ${alias}timestamp >= ${stamp(from)} AND ${alias}timestamp < ${stamp(to)}` +
	` AND ${alias}__ingest_ts >= ${stamp(from - HOUR)} AND ${alias}__ingest_ts < ${stamp(to + HOUR)}`;
const [counted] = await directRows(`SELECT count(*) AS n FROM ${NS}.events WHERE ${WHERE()}`);
const events = Number(counted?.n ?? 0);
console.log(`window ${window.from} to ${window.to}: ${events} events`);

// Every event of the window, a page at a time: each once, newest first.
{
	const ids: string[] = [];
	const times: string[] = [];
	let cursor: string | undefined;
	let pages = 0;
	for (;;) {
		const page = await api("POST", "/v0/query", {
			kind: "events",
			window,
			columns: ["uuid", "timestamp"],
			limit: 5000,
			...(cursor ? { cursor } : {}),
		});
		if (page.status !== 200 || at(page.body, "error")) {
			check("events paged", page.status, 200, JSON.stringify(page.body).slice(0, 200));
			break;
		}
		for (const row of at(page.body, "results.rows") as string[][]) {
			ids.push(row[0] as string);
			times.push(row[1] as string);
		}
		pages++;
		cursor = (at(page.body, "results.next_cursor") as string | null) ?? undefined;
		if (!cursor) break;
	}
	check("events paged to the end: every one, as count(*)", ids.length, events, `${pages} pages`);
	check(
		"newest first",
		times.every((t, i) => i === 0 || t <= (times[i - 1] as string)),
		true,
	);
}

// A page as big as a page may be, streamed: bigger than a Worker could hold as objects.
{
	const wide = { from: new Date(from - 25 * 60_000).toISOString(), to: window.to };
	const page = await api("POST", "/v0/query", { kind: "events", window: wide, limit: 50_000 });
	const rows = (at(page.body, "results.rows") as unknown[] | undefined)?.length ?? 0;
	if (rows < 50_000 && page.status === 200 && !at(page.body, "error")) {
		console.log(`SKIP  a 50,000-row page: only ${rows} events in the half hour`);
	} else {
		check(
			"a 50,000-row page, streamed",
			[page.status, rows, at(page.body, "error") ?? null],
			[200, 50_000, null],
			`${(page.bytes / 1e6).toFixed(1)} MB in ${page.ms} ms`,
		);
	}
}

// People as they are now: each id's latest version, merged-away ones left out.
{
	const [people] = await directRows(
		`SELECT count(*) AS n FROM (SELECT id, first_value(is_deleted ORDER BY version DESC) AS gone
		 FROM ${NS}.persons WHERE project_id = '${project}' GROUP BY id) x WHERE gone = false`,
	);
	const want = Number(people?.n ?? 0);
	if (want > 50_000) {
		console.log(`SKIP  every person: ${want} is more than this check pages through`);
	} else {
		let got = 0;
		let cursor: string | undefined;
		for (;;) {
			const page = await api("POST", "/v0/query", {
				kind: "persons",
				limit: 5000,
				...(cursor ? { cursor } : {}),
			});
			got += (at(page.body, "results.persons") as unknown[] | undefined)?.length ?? 0;
			cursor = (at(page.body, "results.next_cursor") as string | null) ?? undefined;
			if (!cursor || page.status !== 200) break;
		}
		check("every person, as they are now", got, want);
	}
}

// SQL, where the deployment has it.
if (features.sql) {
	const sql = (query: string, more: Record<string, unknown> = {}) =>
		api("POST", "/v0/sql", { query, window, ...more });
	const rows = (reply: Reply) => at(reply.body, "results.rows");
	check("SQL: count(*)", rows(await sql("SELECT count(*) AS n FROM events")), [[events]]);
	// Read as the API reads it, within Basin SQL's cap on JSON: an exception is over it.
	const languages = await directRows(
		`SELECT ${DIALECTS.r2sql.jsonText("properties", "'$browser_language'")} AS l, count(*) AS n FROM ${NS}.events WHERE ${WHERE()}
		 GROUP BY 1 ORDER BY n DESC, l LIMIT 10`,
	);
	check(
		"SQL: a property path",
		rows(
			await sql(
				"SELECT properties.$browser_language AS l, count(*) AS n FROM events GROUP BY l ORDER BY n DESC, l LIMIT 10",
			),
		),
		languages.map((row) => [row.l, Number(row.n)]),
	);
	// Read whole, an event's properties are as it sent them: the URL among them.
	check(
		"SQL: properties whole, as sent",
		rows(
			await sql(
				"SELECT count(*) AS n FROM events WHERE json_as_text(properties, '$current_url') IS DISTINCT FROM current_url",
			),
		),
		[[0]],
	);
	const browsers = await directRows(
		`SELECT browser AS b, count(*) AS n FROM ${NS}.events WHERE ${WHERE()} GROUP BY 1 ORDER BY n DESC, b LIMIT 10`,
	);
	check(
		"SQL: `$browser`, kept in a column of its own",
		rows(
			await sql(
				"SELECT properties.$browser AS b, count(*) AS n FROM events GROUP BY b ORDER BY n DESC, b LIMIT 10",
			),
		),
		browsers.map((row) => [row.b, Number(row.n)]),
	);
	const urls = await directRows(
		`SELECT url, count(*) AS n FROM ${NS}.events WHERE ${WHERE()} GROUP BY 1 ORDER BY n DESC, url LIMIT 5`,
	);
	check(
		"SQL: a property kept in a column",
		rows(
			await sql(
				"SELECT properties.$current_url AS u, count(*) AS n FROM events GROUP BY u ORDER BY n DESC, u LIMIT 5",
			),
		),
		urls.map((row) => [row.url, Number(row.n)]),
	);
	const [people] = await directRows(
		`WITH ov AS (SELECT from_person_key, first_value(person_id ORDER BY version DESC) AS person_id
		             FROM ${NS}.person_overrides WHERE project_id = '${project}' GROUP BY from_person_key)
		 SELECT count(DISTINCT coalesce(ov.person_id, e.person_id)) AS n
		 FROM ${NS}.events e LEFT JOIN ov ON e.person_key = ov.from_person_key WHERE ${WHERE("e.")}`,
	);
	check(
		"SQL: person_id, merges applied",
		rows(await sql("SELECT count(DISTINCT person_id) AS n FROM events")),
		[[Number(people?.n ?? 0)]],
	);
	for (const [label, body, status, code] of [
		["a raw table", { query: `SELECT * FROM ${NS}.events`, window }, 400, "invalid_sql"],
		[
			"a CTE out of scope",
			{
				query:
					"SELECT * FROM (WITH x AS (SELECT uuid FROM events) SELECT * FROM x) a JOIN x ON a.uuid = x.uuid",
				window,
			},
			400,
			"invalid_sql",
		],
		["events without a window", { query: "SELECT count(*) FROM events" }, 400, "missing_field"],
		[
			"two columns of one name",
			{ query: "SELECT a.uuid, b.uuid FROM events a JOIN events b ON a.uuid = b.uuid", window },
			400,
			"invalid_sql",
		],
	] as const) {
		const reply = await api("POST", "/v0/sql", body);
		check(`SQL refuses ${label}`, [reply.status, at(reply.body, "code")], [status, code]);
	}
	// Every way of asking agrees on a property ingest keeps in a column: an
	// events list reads it as SQL does, and a question refuses what it would
	// read as missing, naming SQL.
	const kept = (rows: unknown) =>
		((rows ?? []) as unknown[][])
			.map(([id, url, groups, lib]) =>
				JSON.stringify([id, url, typeof groups === "string" ? JSON.parse(groups) : groups, lib]),
			)
			.sort();
	const listed = await api("POST", "/v0/query", {
		kind: "events",
		window,
		columns: ["uuid", "properties.$current_url", "properties.$groups", "lib"],
		limit: 500,
	});
	const selected = await sql(
		"SELECT uuid, properties.$current_url, properties.$groups, lib FROM events ORDER BY timestamp DESC, uuid DESC",
		{ limit: 500 },
	);
	check(
		"an events list reads properties kept in columns as SQL does",
		kept(at(listed.body, "results.rows")),
		kept(rows(selected)),
		"500 rows",
	);
	const refused = await api("POST", "/v0/query", {
		kind: "trend",
		window,
		series: [{ event: "$pageview" }],
		filters: [{ type: "event", key: "$groups", operator: "is_set" }],
	});
	check(
		"a question refuses $groups, naming SQL",
		[
			refused.status,
			at(refused.body, "attr"),
			/POST \/v0\/sql/.test(String(at(refused.body, "detail"))),
		],
		[400, "filters[0].key", true],
	);
} else {
	console.log("SKIP  SQL: not on this deployment");
}

// An export, where the deployment has them: every row, a line each, read back.
if (features.exports && !flag("no-export")) {
	const made = await api("POST", "/v0/exports", { query: "SELECT uuid FROM events", window });
	const rowsWritten = at(made.body, "export.rows");
	check("an export: every row", [made.status, rowsWritten], [201, events]);
	const url = at(made.body, "export.url");
	if (typeof url === "string") {
		const response = await fetch(BASE + url, { headers: { authorization: `Bearer ${API_TOKEN}` } });
		const text = await response.text();
		check("an export read back: a line a row", text.trimEnd().split("\n").length, events);
		const part = await fetch(BASE + url, {
			headers: { authorization: `Bearer ${API_TOKEN}`, range: "bytes=0-99" },
		});
		// A hundred bytes, or the whole of an export smaller than that: a quiet window's.
		check(
			"an export read by Range",
			[part.status, (await part.arrayBuffer()).byteLength],
			[206, Math.min(100, new TextEncoder().encode(text).byteLength)],
		);
	}
} else {
	console.log("SKIP  exports: not on this deployment, or --no-export");
}

console.log(
	failures === 0 ? "the deployment answers as R2 SQL does" : `${failures} checks differed`,
);
process.exit(failures === 0 ? 0 : 1);
