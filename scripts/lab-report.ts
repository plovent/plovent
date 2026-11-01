/**
 * The ingest lab's comparison report (research/ingest-lab.md): a run's
 * summary from the load generator, what the lab's table holds of it, and
 * what it cost, as `report.html` and `report.json` beside the summary.
 *
 *   pnpm lab:report --run <id> --project <id> --token-file <file> \
 *     [--cf-token-file <file>] [--sent-at auto|iso|epoch] [--slack-minutes 30] \
 *     [--no-sql] [--no-cost] [--dir research/lab-runs]
 *
 * - `--token-file`: a lab API token with `sql:read` on `--project`.
 * - `--cf-token-file`: a Cloudflare API token that reads account analytics;
 *   else `CLOUDFLARE_API_TOKEN` from the environment or .env. The account is
 *   `CLOUDFLARE_ACCOUNT_ID`, likewise.
 * - `resources.json` beside the summary, optional, names what of the
 *   account the run used and which arms use it (`LabResources` in
 *   scripts/lab/cost.ts).
 *
 * The SQL window runs from ten minutes before the run started to
 * `--slack-minutes` after it finished, so late rows are counted. Nothing
 * secret is printed.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { collect, type LabResources, split } from "./lab/cost.ts";
import { renderHtml } from "./lab/html.ts";
import { buildReport, type Measured, readSummary } from "./lab/model.ts";
import {
	arrivalColumn,
	ask,
	byCell,
	eventColumns,
	gapQuery,
	landedQuery,
	orderQuery,
	SENT_AT_TRIES,
	type SentAt,
	type SqlAnswer,
	type SqlTarget,
	storedQuery,
	tokenFrom,
} from "./lab/sql.ts";

const { values } = parseArgs({
	options: {
		run: { type: "string" },
		dir: { type: "string", default: "research/lab-runs" },
		project: { type: "string", default: "default" },
		"token-file": { type: "string" },
		"cf-token-file": { type: "string" },
		"sent-at": { type: "string", default: "auto" },
		"slack-minutes": { type: "string", default: "30" },
		"no-sql": { type: "boolean", default: false },
		"no-cost": { type: "boolean", default: false },
	},
});

if (!values.run) {
	console.error(
		"usage: lab-report --run <id> --project <id> --token-file <file> [--cf-token-file <file>]",
	);
	process.exit(2);
}
const runDir = join(values.dir, values.run);
const summary = readSummary(readFileSync(join(runDir, "summary.json"), "utf8"));
const minutes = (n: number) => n * 60_000;
const window = {
	from: new Date(Date.parse(summary.startedAt) - minutes(10)).toISOString(),
	to: new Date(
		(summary.finishedAt ? Date.parse(summary.finishedAt) : Date.now()) +
			minutes(Number(values["slack-minutes"])),
	).toISOString(),
};

/** KEY=value lines of .env, read without echoing anything. */
function dotenv(): Record<string, string> {
	if (!existsSync(".env")) return {};
	return Object.fromEntries(
		readFileSync(".env", "utf8")
			.split("\n")
			.filter((line) => /^[A-Z_]+=/.test(line))
			.map((line) => {
				const at = line.indexOf("=");
				return [line.slice(0, at), line.slice(at + 1).replace(/^["']|["']$/g, "")];
			}),
	);
}

const measured: Measured = { notes: [] };
const notes = measured.notes as string[];

if (!values["no-sql"]) {
	if (!values["token-file"])
		throw new Error("--token-file is needed for the table's figures, or --no-sql");
	const target: SqlTarget = {
		url: summary.config.target,
		token: tokenFrom(values["token-file"]),
		project: values.project,
		window,
	};
	const column = arrivalColumn(await eventColumns(target));
	const run = summary.config.run;
	// `lab_sent_at` as the generator writes it (ISO text) unless told, and
	// quantiles where Basin SQL computes them, else the mean and maximum.
	const formats = values["sent-at"] === "auto" ? SENT_AT_TRIES : [values["sent-at"] as SentAt];
	const landedOnce = async (): Promise<SqlAnswer> => {
		let last: unknown;
		for (const format of formats) {
			for (const exact of [false, true]) {
				try {
					return await ask(target, landedQuery(run, column, format, exact));
				} catch (error) {
					last = error;
				}
			}
		}
		throw last;
	};
	const [stored, order, landed, gaps] = await Promise.allSettled([
		ask(target, storedQuery(run)),
		ask(target, orderQuery(run)),
		landedOnce(),
		ask(target, gapQuery(run)),
	]);
	if (stored.status === "fulfilled") measured.stored = byCell(stored.value);
	else notes.push(`Copies and losses weren't read: ${String(stored.reason)}`);
	if (order.status === "fulfilled") measured.order = byCell(order.value);
	else notes.push(`Order wasn't read: ${String(order.reason)}`);
	if (landed.status === "fulfilled") measured.landed = { column, rows: byCell(landed.value) };
	else notes.push(`Time to the table wasn't read: ${String(landed.reason)}`);
	if (gaps.status === "fulfilled") measured.gaps = byCell(gaps.value);
	else notes.push(`Copies by arrival gap weren't read: ${String(gaps.reason)}`);
	if (column === "created_at") {
		notes.push(
			"Time to the table runs from when the client made the event (lab_sent_at, so it includes the event's wait in the SDK's batch) to created_at, when ingest took it: for the arms that hand off, when their consumer ran it. The table exposes no time of its own for when a row became queryable; a row shows only once the sink has rolled its file (every 5 minutes on the lab), which comes on top.",
		);
	}
}

if (!values["no-cost"]) {
	const env = dotenv();
	const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? env.CLOUDFLARE_ACCOUNT_ID;
	const token = values["cf-token-file"]
		? tokenFrom(values["cf-token-file"])
		: (process.env.CLOUDFLARE_API_TOKEN ?? env.CLOUDFLARE_API_TOKEN);
	if (!account || !token)
		throw new Error("cost needs CLOUDFLARE_ACCOUNT_ID and a token, or --no-cost");
	const file = join(runDir, "resources.json");
	const resources: LabResources = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
	const scripts = resources.scripts ?? [
		new URL(summary.config.target).hostname.split(".")[0] ?? "",
	];
	const used = await collect({ account, token, window }, { ...resources, scripts });
	measured.cost = split(
		used,
		summary.cells.map((cell) => ({
			arm: cell.arm,
			scenario: cell.scenario,
			requests: Object.values(cell.requests).reduce((n, v) => n + v, 0),
			events: cell.distinctEvents,
		})),
	);
	for (const resource of used.filter((r) => r.accountWide)) {
		notes.push(
			`${resource.kind} figures are the whole account's in the window: name the lab's in resources.json to keep other work out.`,
		);
	}
	writeFileSync(join(runDir, "cost.json"), `${JSON.stringify(used, null, 2)}\n`);
}

const report = buildReport(summary, measured);
writeFileSync(join(runDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(join(runDir, "report.html"), renderHtml(report));

for (const worst of report.worst) {
	console.log(
		`${worst.arm}: answer p95 ${worst.clientP95.value === null ? "–" : Math.round(worst.clientP95.value)} ms (${worst.clientP95.scenario ?? "–"}), copies ${worst.copies.value ?? "–"}, lost ${worst.losses.value ?? "–"}, $/M ${worst.perMillionEvents?.toFixed(3) ?? "–"}`,
	);
}
console.log(`wrote ${join(runDir, "report.html")} and report.json`);
