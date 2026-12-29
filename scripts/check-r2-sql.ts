/**
 * What Plovent relies on R2 SQL doing, checked against R2 SQL itself.
 *
 * R2 SQL is in beta, and changes under us: its 10,000-row cap went away
 * unannounced, and between
 * 2026-09-24 and 2026-09-26 it began accepting a bare `FROM … |>`. The unit
 * tests run against DuckDB and recorded answers, so they cannot notice. This
 * asks R2 SQL, one small query per behaviour, and names the code that relies
 * on each: a DRIFT line is a behaviour that changed, and the code it names is
 * what to look at.
 *
 * It reads a few megabytes, and prints no secret.
 *
 * Usage:
 *   node --experimental-strip-types scripts/check-r2-sql.ts \
 *     --bucket <bucket> --token-file <R2 SQL token file> [--project <id>]
 *   with CLOUDFLARE_ACCOUNT_ID in the environment or in .env
 *
 * `--project` is the project whose rows the questions' own SQL reads,
 * `default` unless said. It runs daily against the test deployment
 * (.github/workflows/basin-sql.yml), which opens an issue on a DRIFT.
 */

import { readFileSync } from "node:fs";
import {
	R2SqlEngine,
	readFunnel,
	aggregateSlice,
	DEFAULT_CATALOG,
	DIALECTS,
	eventCells,
	type FunnelQuery,
	funnelQuery,
	JSON_CAP,
	lateCells,
	lateSql,
	literal,
	overridesCte,
	RAW_LAG_MS,
	rollupCells,
	tallySeedSql,
	trendQuery,
} from "../packages/query/src/index.ts";
import { EVENTS_NAMESPACE } from "../packages/schema/src/index.ts";
import { accountId, option, r2sql } from "./r2-sql-direct.ts";

const USAGE =
	"node --experimental-strip-types scripts/check-r2-sql.ts --bucket <bucket> --token-file <file>";
const ask = r2sql(option("bucket", USAGE), option("token-file", USAGE));
/** The project the builders' SQL reads: each takes one, since a deployment holds several. */
const named = process.argv.indexOf("--project");
const PROJECT = (named === -1 ? undefined : process.argv[named + 1]) ?? "default";
const NS = EVENTS_NAMESPACE;
const DAY = 86_400_000;

type Verdict = { ok: true; note?: string } | { ok: false; got: string } | { skip: string };

interface Check {
	name: string;
	/** The code that relies on it: where to look when it drifts. */
	reliedOn: string;
	run(): Promise<Verdict>;
}

const refused = (sql: string, pattern: RegExp) => async (): Promise<Verdict> => {
	const answer = await ask(sql);
	if (!answer.ok && pattern.test(answer.error)) return { ok: true };
	return { ok: false, got: answer.ok ? "it ran" : answer.error };
};

/**
 * One row holding a JSON text of exactly `bytes` bytes, `head`, a run of `x`
 * and `tail`, as a derived table `one (d)`: made by the engine, so a document
 * of 16 MiB is not sent, and a column's value, never a constant, so nothing is
 * folded before it runs. `repeat` takes 2,000 at most a call, so it is nested.
 */
function built(head: string, bytes: number, tail: string): string {
	const pad = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail);
	const blocks = Math.floor(pad / 4_000_000);
	const rows = Math.floor((pad % 4_000_000) / 2_000);
	const doc = `concat(${literal(head)}, repeat(repeat(repeat('x', ${blocks}), 2000), 2000), repeat(repeat('x', 2000), ${rows}), repeat('x', ${pad % 2_000}), ${literal(tail)})`;
	return `(SELECT CASE WHEN id IS NOT NULL THEN ${doc} END AS d FROM ${NS}.persons LIMIT 1) one`;
}

const CHECKS: Check[] = [
	{
		name: "repeated and overlapping unordered funnel queries run without recursion",
		reliedOn: "event assignment and first-step breakdowns in packages/query/src/funnels.ts",
		async run() {
			const end = Math.floor(Date.now() / 3_600_000) * 3_600_000;
			const page = { event: "$pageview" };
			const repeated: FunnelQuery = {
				window: { from: new Date(end - 3_600_000), to: new Date(end) },
				order: "unordered",
				steps: [page, { event: "$pageleave" }, page],
				conversion_window_s: 600,
				breakdown: {
					property: { type: "event", key: "$browser" },
					limit: 3,
					attribution: { type: "step", step: 1 },
				},
			};
			const cases: Record<string, FunnelQuery> = {
				steps: repeated,
				trends: {
					...repeated,
					view: {
						kind: "trends",
						from: 1,
						to: 2,
						interval: "hour",
						zone: "UTC",
						week_start: "sunday",
					},
				},
				overlap: {
					...repeated,
					steps: [
						page,
						{
							...page,
							filters: { type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
						},
					],
				},
			};
			for (const [name, query] of Object.entries(cases)) {
				const plan = funnelQuery(query, { project: PROJECT });
				const answer = await ask(plan.sql);
				if (!answer.ok) return { ok: false, got: `${name}: ${answer.error}` };
			}
			return { ok: true };
		},
	},
	{
		name: "OFFSET is refused, or runs: lists page by a cursor either way",
		reliedOn:
			"lists page by a cursor on the last row: packages/query/src/lists.ts, packages/api/src/lists.ts; a query's own OFFSET is refused before it is sent: packages/query/src/dialect.ts (REFUSED)",
		async run() {
			// Refused until 2026-12; found running on 2026-12-05.
			const answer = await ask(`SELECT id FROM ${NS}.persons ORDER BY id LIMIT 1 OFFSET 1`);
			if (answer.ok) return { ok: true, note: "OFFSET runs now: `REFUSED` could let it through" };
			return /OFFSET/i.test(answer.error) ? { ok: true } : { ok: false, got: answer.error };
		},
	},
	{
		name: "an answer has no row cap",
		reliedOn: "limits in bytes, not rows: packages/query/src/dialect.ts (MAX_LIMIT), API.md §3.10",
		async run() {
			const answer = await ask(`SELECT event_id FROM ${NS}.events LIMIT 10001`);
			if (!answer.ok) return { ok: false, got: answer.error };
			if (answer.rows.length === 10_001) return { ok: true };
			if (answer.rows.length === 10_000) return { ok: false, got: "10,000 rows: the cap is back" };
			return { skip: `the table has ${answer.rows.length} events, fewer than 10,001` };
		},
	},
	{
		name: "an answer's schema comes before its rows, and its metrics after",
		reliedOn: "reading answers as they stream: packages/query/src/rows.ts (RowReader)",
		async run() {
			const answer = await ask(`SELECT id FROM ${NS}.persons LIMIT 2`);
			const at = ['"schema"', '"rows"', '"metrics"', '"bytes_scanned"'].map((key) =>
				answer.text.indexOf(key),
			);
			const [schema, rows, metrics, bytes] = at as [number, number, number, number];
			return schema >= 0 && schema < rows && rows < metrics && metrics < bytes
				? { ok: true }
				: { ok: false, got: `positions ${at.join(", ")} in ${answer.text.slice(0, 160)}` };
		},
	},
	{
		name: "a bare name R2 SQL does not know is read from `default`",
		reliedOn: "SQL scopes CTE names exactly: packages/sql/src/compile.ts (resolve)",
		run: refused(`SELECT 1 AS x FROM persons LIMIT 1`, /default\.persons/),
	},
	{
		name: "two output columns of one name keep one value",
		reliedOn: "SQL refuses them: packages/api/src/sql.ts (answerColumns)",
		async run() {
			const answer = await ask(
				`SELECT a.id, b.id FROM ${NS}.persons a JOIN ${NS}.persons b ON a.id = b.id LIMIT 1`,
			);
			if (!answer.ok) return { ok: false, got: answer.error };
			const names = answer.schema.map((field) => field.name);
			const keys = Object.keys(answer.rows[0] ?? {});
			if (answer.rows.length === 0) return { skip: "persons is empty" };
			return names.length === 2 && keys.length === 1
				? { ok: true }
				: {
						ok: false,
						got: `schema ${JSON.stringify(names)}, row keys ${JSON.stringify(keys)}: the refusal may no longer be needed`,
					};
		},
	},
	{
		name: "SELECT * EXCLUDE is refused",
		reliedOn: "every column of `events` is offered, not hidden: packages/sql/src/virtual.ts",
		run: refused(`SELECT * EXCLUDE (key) FROM ${NS}.persons LIMIT 1`, /EXCLUDE/i),
	},
	{
		name: "UNNEST is refused",
		reliedOn: "SQL refuses it first, with a position: packages/sql/src/compile.ts",
		run: refused(`SELECT * FROM UNNEST(make_array(1, 2)) AS u(x)`, /UNNEST/i),
	},
	{
		name: "VALUES is refused",
		reliedOn: "SQL refuses it first: packages/sql/src/compile.ts",
		run: refused(`SELECT * FROM (VALUES (1), (2)) AS v(x)`, /VALUES/i),
	},
	{
		name: "a query must read a table",
		reliedOn: "SQL's error for one that does not: packages/sql/src/compile.ts",
		run: refused(`SELECT 1 AS one`, /at least one table/i),
	},
	{
		name: "pipe syntax runs after SELECT *",
		reliedOn: "a bare FROM is rewritten to it: packages/sql/src/compile.ts",
		async run() {
			const answer = await ask(
				`SELECT * FROM ${NS}.persons |> WHERE is_identified |> AGGREGATE count(*) AS n`,
			);
			if (!answer.ok) return { ok: false, got: answer.error };
			const bare = await ask(`FROM ${NS}.persons |> AGGREGATE count(*) AS n`);
			return {
				ok: true,
				note: bare.ok ? "a bare FROM runs too, now" : "a bare FROM is refused, as first measured",
			};
		},
	},
	{
		name: "json_as_text reads a number as text, and a nested path; json_get_str does not read a number",
		reliedOn:
			"property paths: packages/query/src/dialect.ts (jsonText), packages/sql/src/compile.ts (jsonPath)",
		async run() {
			const answer = await ask(
				`SELECT json_as_text('{"a": {"b": 7}, "n": 3}', 'a', 'b') AS nested,
				        json_as_text('{"n": 3}', 'n') AS number,
				        json_get_str('{"n": 3}', 'n') AS str
				 FROM ${NS}.persons LIMIT 1`,
			);
			if (!answer.ok) return { ok: false, got: answer.error };
			const row = answer.rows[0] ?? {};
			if (answer.rows.length === 0) return { skip: "persons is empty" };
			return row.nested === "7" && row.number === "3" && row.str === null
				? { ok: true }
				: { ok: false, got: JSON.stringify(row) };
		},
	},
	{
		name: "a JSON function takes a document of 16 MiB, and refuses one over or takes more",
		reliedOn:
			"every JSON read kept under the cap: packages/query/src/json.ts (JSON_CAP), packages/query/src/dialect.ts, packages/sql/src/compile.ts (jsonCall)",
		async run() {
			const at = (bytes: number) =>
				ask(
					`SELECT json_as_text(d, 'k') AS v, octet_length(d) AS n FROM ${built('{"k":"v","pad":"', bytes, '"}')}`,
				);
			const [within, over] = await Promise.all([at(JSON_CAP), at(JSON_CAP + 1)]);
			if (!within.ok) return { ok: false, got: `${JSON_CAP} bytes refused: ${within.error}` };
			const row = within.rows[0];
			if (!row) return { skip: "persons is empty" };
			if (row.v !== "v" || Number(row.n) !== JSON_CAP) {
				return { ok: false, got: JSON.stringify(row) };
			}
			if (over.ok) {
				// 2,000 until 2026-12, then 16 MiB in its own words (2026-12-05). How far it goes now:
				let most = JSON_CAP + 1;
				for (const bytes of [2 * JSON_CAP, 4 * JSON_CAP]) {
					if (!(await at(bytes)).ok) break;
					most = bytes;
				}
				return {
					ok: true,
					note: `the cap is gone or higher: ${most} bytes answered, so JSON_CAP can rise`,
				};
			}
			return over.error.includes(`exceeds the maximum byte length of ${JSON_CAP}`)
				? { ok: true }
				: { ok: false, got: over.error };
		},
	},
	{
		name: "a CASE runs a branch only on its own rows: a JSON function there sees no document over the cap",
		reliedOn:
			"every read's guard, and raw JSON past the cap: packages/query/src/dialect.ts (within, holding, rawJson)",
		async run() {
			// No stored document is over 16 MiB, so one is built: read where it fits, and not where it does not.
			const read = (bytes: number) =>
				ask(
					`SELECT CASE WHEN octet_length(d) - ${JSON_CAP} <= 0 THEN json_as_text(d, 'k') ELSE 'big' END AS v
					 FROM ${built('{"k":"v","pad":"', bytes, '"}')}`,
				);
			const [small, big] = await Promise.all([read(4_000), read(JSON_CAP + 1)]);
			if (!small.ok) return { ok: false, got: small.error };
			if (!big.ok) return { ok: false, got: big.error };
			if (!small.rows[0] || !big.rows[0]) return { skip: "persons is empty" };
			return small.rows[0].v === "v" && big.rows[0].v === "big"
				? { ok: true }
				: { ok: false, got: JSON.stringify([small.rows[0], big.rows[0]]) };
		},
	},
	{
		name: "a member past the cap, read by a regular expression: exactly, and as a window's key and a sort's",
		reliedOn:
			"every literal key's read: packages/query/src/json.ts (memberPattern, SPLIT_PATTERN), packages/query/src/dialect.ts (holding, jsonParts, atMost)",
		async run() {
			// Past a member nested five deep and one over the cap on its own, a quoted value; a number.
			const before = { list: [{ stack: { frames: [{ at: { line: [1, 2] } }] } }] };
			const after = { $x: 'a "quoted" value', n: 7 };
			const head = `${JSON.stringify(before).slice(0, -1)},"pad":"`;
			const tail = `",${JSON.stringify(after).slice(1)}`;
			const r2 = DIALECTS.r2sql;
			const read = r2.jsonText("d", "'$x'");
			// A column's value, never a constant, so that nothing is folded before it runs.
			const one = built(head, JSON_CAP + 100, tail);
			const answer = await ask(
				`SELECT ${read} AS x, ${r2.jsonText("d", "'n'")} AS n, ${r2.jsonText("d", "'pad'")} AS pad,
				        cardinality(${r2.jsonParts("d")}) AS parts,
				        row_number() OVER (PARTITION BY ${read} ORDER BY ${read}) AS rn
				 FROM ${one} ORDER BY ${read}`,
			);
			if (!answer.ok) return { ok: false, got: answer.error };
			const row = answer.rows[0];
			if (!row) return { skip: "persons is empty" };
			if (row.x !== after.$x || row.n !== "7" || row.pad !== null || Number(row.parts) !== 4) {
				return { ok: false, got: JSON.stringify(row) };
			}
			// The planner's refusal the reads step around (`atMost`): once it plans this, they need not.
			const plain = await ask(
				`SELECT row_number() OVER (PARTITION BY CASE WHEN octet_length(d) <= ${JSON_CAP} THEN d ELSE 'x' END) AS rn FROM ${one}`,
			);
			return {
				ok: true,
				note: plain.ok
					? "a window keyed by a plain octet_length comparison runs now: atMost can go"
					: "a window keyed by a plain octet_length comparison is still refused",
			};
		},
	},
	{
		name: "an ordered first_value is an aggregate",
		reliedOn: "each row's latest version: packages/query/src/dialect.ts (first), everywhere",
		async run() {
			const answer = await ask(
				`SELECT id, first_value(version ORDER BY version DESC) AS v FROM ${NS}.persons GROUP BY id LIMIT 1`,
			);
			return answer.ok ? { ok: true } : { ok: false, got: answer.error };
		},
	},
	{
		name: "stateful funnels count the right events across the two Basin requests",
		reliedOn: "the Worker's ordered event stream and columnar continuation in basin-funnel.ts",
		async run() {
			const engine = new R2SqlEngine({
				account_id: accountId(),
				bucket: option("bucket", USAGE),
				token: readFileSync(option("token-file", USAGE), "utf8").trim(),
			});
			// A fixed, nonempty stream even on a quiet deployment. The table
			// provides one aggregate row, and no real person's events are returned.
			const events = `(SELECT 'fixture' AS project_id, 'p|%7C''1' AS person_key,
 TIMESTAMP '2026-01-01 00:01:00' AS __ingest_ts, 1 AS sample_interval,
 unnest(['1','2','3']) AS event_id, unnest(['a','b','c']) AS event,
 unnest([TIMESTAMP '2026-01-01 00:00:01',TIMESTAMP '2026-01-01 00:00:02',TIMESTAMP '2026-01-01 00:00:03']) AS timestamp
 FROM (SELECT count(*) AS n FROM ${NS}.persons WHERE false) seed)`;
			const shared = {
				window: { from: new Date("2026-01-01T00:00:00Z"), to: new Date("2026-01-01T01:00:00Z") },
				conversion_window_s: 60,
			};
			const cases: FunnelQuery[] = [
				{ ...shared, order: "unordered", steps: [{ event: null }, { event: "b" }, { event: "c" }] },
				{
					...shared,
					steps: [{ event: "a" }, { event: "b", optional: true }, { event: "c" }],
					exclusions: [{ event: "stop", from: 1, to: 3 }],
				},
			];
			for (const query of cases) {
				const plan = funnelQuery(query, {
					project: "fixture",
					catalog: { ...DEFAULT_CATALOG, events },
				});
				const result = await engine.run(plan);
				const line = readFunnel(query, result.rows)[0];
				// Optional steps count but the timing spans the two required steps.
				const times = query.order === "unordered" ? "1,1" : ",2";
				if (line?.persons.join(",") !== "1,1,1" || line.average_seconds.join(",") !== times)
					return { ok: false, got: JSON.stringify(line) ?? "no result" };
			}
			return { ok: true };
		},
	},
	{
		name: "a CTE is evaluated once for each reference to it",
		reliedOn:
			"pricing counts each: packages/sql/src/compile.ts (evaluations), packages/query/src/common.ts (sideScans)",
		async run() {
			// Queries that must read the data: an aggregate like `max(x)` is
			// answered from the files' statistics, and reads nothing either way.
			const once = await ask(
				`SELECT count(DISTINCT id) AS i, count(DISTINCT properties) AS p FROM ${NS}.persons`,
			);
			const twice = await ask(
				`WITH x AS (SELECT id, properties FROM ${NS}.persons)
				 SELECT count(DISTINCT a.properties) AS p, count(DISTINCT b.properties) AS q
				 FROM x a JOIN x b ON a.id = b.id`,
			);
			if (!once.ok || !twice.ok) return { ok: false, got: once.error || twice.error };
			const ratio = twice.bytes / Math.max(once.bytes, 1);
			const said = `${once.bytes} bytes once, ${twice.bytes} referenced twice`;
			return ratio > 1.5
				? { ok: true, note: said }
				: {
						ok: false,
						got: `${said}: R2 SQL may evaluate a CTE once now, and the estimates count it too often`,
					};
		},
	},
	{
		name: "NOT IN a subquery is refused over a key that may be NULL, and NOT EXISTS over the keys runs",
		reliedOn:
			"a cohort filter's `not_in`, a cohort condition's, and a recordings list's blocked sessions: packages/query/src/common.ts (`among`)",
		async run() {
			const latest = `(SELECT first_value(key ORDER BY version DESC) AS key FROM ${NS}.persons GROUP BY id)`;
			const keys = `SELECT q.key FROM ${latest} q`;
			const notIn = await ask(`SELECT count(*) AS n FROM ${latest} p WHERE p.key NOT IN (${keys})`);
			// Ran until 2026-12: refused since by NOT IN's own words.
			const isNotTrue = await ask(
				`SELECT count(*) AS n FROM ${latest} p WHERE (p.key IN (${keys})) IS NOT TRUE`,
			);
			// As `among` writes it, alone and beside an OR, where a recordings list has it.
			const outside = `NOT EXISTS (SELECT 1 FROM (${keys}) among_keys WHERE among_keys.key = p.key)`;
			const notExists = await ask(`SELECT count(*) AS n FROM ${latest} p WHERE ${outside}`);
			if (!notExists.ok) return { ok: false, got: `NOT EXISTS refused: ${notExists.error}` };
			const beside = await ask(
				`SELECT count(*) AS n FROM ${latest} p WHERE (p.key IS NULL OR ${outside})`,
			);
			if (!beside.ok) return { ok: false, got: `NOT EXISTS beside an OR refused: ${beside.error}` };
			if (notIn.ok) return { ok: true, note: "NOT IN runs now too: `among` could use it" };
			if (isNotTrue.ok) return { ok: true, note: "(x IN (…)) IS NOT TRUE runs again" };
			return { ok: true };
		},
	},
	{
		name: "IN a subquery is refused in a select list, and runs in a WHERE",
		reliedOn:
			"cohorts joined where filters stand in a select list, a funnel's steps and a retention's entities: packages/query/src/filters.ts (`CohortJoins`)",
		async run() {
			const keys = `(SELECT DISTINCT person_key FROM ${NS}.events LIMIT 10)`;
			const inWhere = await ask(
				`SELECT count(*) AS n FROM ${NS}.events e WHERE e.__ingest_ts >= now() - INTERVAL '1 day' AND e.person_key IN ${keys}`,
			);
			if (!inWhere.ok) return { ok: false, got: `IN in a WHERE refused: ${inWhere.error}` };
			const inSelect = await ask(
				`SELECT sum(CASE WHEN e.person_key IN ${keys} THEN 1 ELSE 0 END) AS n FROM ${NS}.events e WHERE e.__ingest_ts >= now() - INTERVAL '1 day'`,
			);
			if (inSelect.ok) return { ok: true, note: "a select list takes it now: the joins could go" };
			return { ok: true };
		},
	},
	{
		name: "a tally's seed runs a page at a time: by person and a zone's day, ordered and cut",
		reliedOn:
			"seeding realtime cohorts' tallies: packages/query/src/tally.ts (`tallySeedSql`), read by packages/flags/src/seed.ts",
		async run() {
			const now = Date.now();
			const sql = tallySeedSql(
				{ kind: "trail", event: "$pageview", filters: null, first: true, days: "Asia/Kolkata" },
				{ before: now, horizon: now - 30 * 86_400_000 },
				{ after: null, limit: 10 },
				{ project: PROJECT, catalog: DEFAULT_CATALOG, dialect: DIALECTS.r2sql, lag: RAW_LAG_MS },
			);
			const answer = await ask(sql);
			if (!answer.ok) return { ok: false, got: answer.error };
			const people = answer.rows.map((row) => String(row.person));
			if (answer.rows.length > 10)
				return { ok: false, got: `${answer.rows.length} rows, past the page` };
			if (people.some((person, i) => i > 0 && person < (people[i - 1] as string))) {
				return { ok: false, got: "rows not in order of person" };
			}
			const day = answer.rows.find((row) => row.day !== null)?.day;
			if (day !== undefined && !/^\d{8}$/.test(String(day))) {
				return { ok: false, got: `a day of ${String(day)}, not yyyymmdd` };
			}
			return answer.rows.length === 0 ? { skip: "no pageviews to read" } : { ok: true };
		},
	},
	{
		name: "the late index's cells: an interval off a column, grouped by the hour and the day",
		reliedOn:
			"the late index's walker: packages/query/src/rollup.ts (`lateCells`), run by packages/rollup/src/late.ts",
		async run() {
			const now = Date.now();
			const answer = await ask(lateCells({ from: new Date(now - 7 * DAY), to: new Date(now) }).sql);
			if (!answer.ok) return { ok: false, got: answer.error };
			// An empty answer describes no columns.
			if (answer.rows.length === 0) return { ok: true, note: "no late events this week" };
			const names = answer.schema.map((column) => column.name).join(",");
			if (names !== "arrived,day,first_ts,events") return { ok: false, got: `columns ${names}` };
			return { ok: true, note: `${answer.rows.length} late cells this week` };
		},
	},
	{
		name: "arrivals OR'd across ranges prune to each range, not the table",
		reliedOn:
			"a window's late arrivals beside its lag: packages/query/src/common.ts (`arrivalWhere`, `lateSql`)",
		async run() {
			const now = Date.now();
			const hour = Math.floor(now / 3_600_000) * 3_600_000;
			const at = (ms: number) =>
				`TIMESTAMP '${new Date(ms).toISOString().replace("T", " ").replace("Z", "")}'`;
			const within = `(__ingest_ts >= ${at(hour - DAY)} AND __ingest_ts < ${at(hour)})`;
			// A late range as a question writes it: on `__ingest_ts` alone (`lateSql`).
			const late = lateSql({
				from: new Date(hour - 4 * DAY),
				to: new Date(hour - 4 * DAY + 3_600_000),
			});
			const count = (where: string) =>
				ask(`SELECT count(*) AS n, count(DISTINCT event_id) AS u FROM ${NS}.events WHERE ${where}`);
			const [a, b, both, all] = await Promise.all([
				count(within),
				count(late),
				count(`${within} OR ${late}`),
				count("TRUE"),
			]);
			for (const answer of [a, b, both, all])
				if (!answer.ok) return { ok: false, got: answer.error };
			if (Number(both.rows[0]?.n) !== Number(a.rows[0]?.n) + Number(b.rows[0]?.n)) {
				return { ok: false, got: "the OR's rows are not the two ranges' rows" };
			}
			// Each range's own files and manifests, give or take a manifest.
			if (both.bytes > a.bytes + b.bytes + 65_536) {
				return {
					ok: false,
					got: `${both.bytes} bytes read, against ${a.bytes} + ${b.bytes} apart and ${all.bytes} for the table`,
				};
			}
			return { ok: true };
		},
	},
	{
		name: "a question's arrivals: within its lag, or late, in one WHERE",
		reliedOn: "every question's window: packages/query/src/common.ts (`arrivalWhere`)",
		async run() {
			const now = Date.now();
			const day = Math.floor(now / DAY) * DAY;
			const plan = trendQuery(
				{
					window: { from: new Date(day - 7 * DAY), to: new Date(day - 5 * DAY) },
					interval: "day",
					zone: "UTC",
					week_start: "sunday",
					series: [{ event: "$pageview", math: "dau" }],
				},
				{
					project: PROJECT,
					source: "raw",
					late: () => [{ from: new Date(day - DAY), to: new Date(day - DAY + 7_200_000) }],
				},
			);
			const answer = await ask(plan.sql);
			return answer.ok ? { ok: true } : { ok: false, got: answer.error };
		},
	},
	{
		name: "a rollup row of its own: grouped by an expression beside ordinals, and selected as one",
		reliedOn:
			"an event dated past its arrival hour kept apart: packages/query/src/rollup.ts (`aggregateSlice`, `eventCells`, `rollupCells`)",
		async run() {
			const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
			const slice = { from: new Date(hour), to: new Date(hour + 3_600_000) };
			for (const plan of [aggregateSlice(slice), eventCells(slice), rollupCells(slice)]) {
				const answer = await ask(plan.sql);
				if (!answer.ok) return { ok: false, got: answer.error };
			}
			return { ok: true };
		},
	},
	{
		name: "a question's overrides, read from a day on, skip the files of the days before",
		reliedOn:
			"every person question's overrides: packages/query/src/common.ts (`overridesSince`, `overridesCte`)",
		async run() {
			const since = new Date(Math.floor(Date.now() / DAY) * DAY - 2 * DAY);
			const read = (bound: Date | null) =>
				ask(
					`WITH ${overridesCte({ project: PROJECT, catalog: DEFAULT_CATALOG, dialect: DIALECTS.r2sql }, bound)} SELECT count(*) AS n, count(DISTINCT person_key) AS p FROM overrides`,
				);
			const older = await ask(
				`SELECT count(*) AS n FROM ${DEFAULT_CATALOG.person_overrides} WHERE __ingest_ts < TIMESTAMP '${since.toISOString().replace("T", " ").replace("Z", "")}'`,
			);
			const [all, bounded] = await Promise.all([read(null), read(since)]);
			for (const answer of [older, all, bounded])
				if (!answer.ok) return { ok: false, got: answer.error };
			if (!older.ok || !all.ok || !bounded.ok) return { ok: false, got: "unreachable" };
			if (Number(older.rows[0]?.n) === 0) {
				return { skip: "no override landed before two days ago, so nothing to skip" };
			}
			if (bounded.bytes >= all.bytes) {
				return {
					ok: false,
					got: `${bounded.bytes} bytes read from a day on, ${all.bytes} for them all`,
				};
			}
			return {
				ok: true,
				note: `${bounded.bytes} bytes from two days ago on, against ${all.bytes} for them all`,
			};
		},
	},
];

let drifted = 0;
for (const check of CHECKS) {
	let verdict: Verdict;
	try {
		verdict = await check.run();
	} catch (error) {
		verdict = { ok: false, got: error instanceof Error ? error.message : String(error) };
	}
	if ("skip" in verdict) {
		console.log(`SKIP   ${check.name}: ${verdict.skip}`);
	} else if (verdict.ok) {
		console.log(`OK     ${check.name}${verdict.note ? ` (${verdict.note})` : ""}`);
	} else {
		drifted++;
		console.log(
			`DRIFT  ${check.name}\n       got: ${verdict.got}\n       relied on by ${check.reliedOn}`,
		);
	}
}
console.log(drifted === 0 ? "R2 SQL behaves as the code expects" : `${drifted} behaviours drifted`);
process.exit(drifted === 0 ? 0 : 1);
