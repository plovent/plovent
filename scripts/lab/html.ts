/**
 * A lab run's report as one HTML page, with no scripts, readable in light and
 * dark: a summary of each arm's worst case across scenarios, then each
 * scenario's arms side by side. Written as an Artifact's page is (no doctype
 * or body of its own), so it publishes as it is.
 */

import type { ArmWorst, CellReport, Report, Worst } from "./model.ts";
import { GAPS } from "./sql.ts";

/** What each arm is (apps/edge-self/src/lab.ts, research/ingest-lab.md). */
export const ARM_LABELS: Record<string, string> = {
	a: "inline, no dedupe",
	b: "inline, dedupe: an object per visitor",
	c: "inline, dedupe: a pool by visitor",
	d: "a Queue in front",
	e: "K2 in front",
	f: "a pool of objects as ingest's buffer",
	g: "WebSockets into that buffer",
	h: "answered at once, ingested after, failures to a Queue",
	i: "stored in the buffer, answered, ingested by the Worker after",
};

/** An arm's letter and what it is. */
function armCell(arm: string): string {
	const label = ARM_LABELS[arm];
	return `<code>${escape(arm)}</code>${label ? ` <span class="arm">${escape(label)}</span>` : ""}`;
}

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const ms = (value: number | null | undefined) =>
	value === null || value === undefined
		? "–"
		: value >= 10_000
			? `${(value / 1000).toFixed(1)} s`
			: `${Math.round(value)}`;

const count = (value: number | null | undefined) =>
	value === null || value === undefined ? "–" : Math.round(value).toLocaleString("en-US");

const usd = (value: number | null | undefined) =>
	value === null || value === undefined
		? "–"
		: `$${value < 1 ? value.toFixed(3) : value.toFixed(2)}`;

/** Each column's lowest and highest numeric value, so the best and worst arm stand out. */
function extremes(values: (number | null | undefined)[]): { low: number; high: number } | null {
	const numbers = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
	if (numbers.length < 2) return null;
	const low = Math.min(...numbers);
	const high = Math.max(...numbers);
	return low === high ? null : { low, high };
}

function cellClass(
	value: number | null | undefined,
	range: { low: number; high: number } | null,
): string {
	if (range === null || typeof value !== "number") return "";
	if (value === range.high) return ' class="worst"';
	if (value === range.low) return ' class="best"';
	return "";
}

interface Column<T> {
	head: string;
	/** A short explanation in the header's title. */
	hint?: string;
	/** What the column is ranked by. */
	value: (row: T) => number | null | undefined;
	show: (value: number | null | undefined, row: T) => string;
	/** Whether a low value is the good end. */
	rank?: boolean;
}

/** A table of `rows`, each headed by `label`'s HTML. */
function table<T>(rows: T[], label: (row: T) => string, columns: Column<T>[]): string {
	const ranges = columns.map((column) =>
		column.rank === false ? null : extremes(rows.map(column.value)),
	);
	const head = columns
		.map(
			(c) => `<th scope="col"${c.hint ? ` title="${escape(c.hint)}"` : ""}>${escape(c.head)}</th>`,
		)
		.join("");
	const body = rows
		.map(
			(row) =>
				`<tr><th scope="row">${label(row)}</th>${columns
					.map((c, i) => {
						const value = c.value(row);
						return `<td${cellClass(value, ranges[i] ?? null)}>${c.show(value, row)}</td>`;
					})
					.join("")}</tr>`,
		)
		.join("\n");
	return `<div class="scroll"><table><thead><tr><th scope="col">Arm</th>${head}</tr></thead><tbody>
${body}
</tbody></table></div>`;
}

const worstShown = (show: (v: number | null | undefined) => string) => (w: Worst) =>
	w.value === null
		? "–"
		: `${show(w.value)} <span class="where">${escape(w.scenario ?? "")}</span>`;

function summaryTable(report: Report): string {
	const columns: {
		head: string;
		pick: (w: ArmWorst) => Worst;
		show: (v: number | null | undefined) => string;
	}[] = [
		{ head: "Answer p95 (ms)", pick: (w) => w.clientP95, show: ms },
		{ head: "Ingest p95 (ms)", pick: (w) => w.ingestP95, show: ms },
		{ head: "Copies stored", pick: (w) => w.copies, show: count },
		{ head: "Events lost", pick: (w) => w.losses, show: count },
		{ head: "Out of order", pick: (w) => w.outOfOrder, show: count },
		{ head: "To table p95 (ms)", pick: (w) => w.landedP95, show: ms },
		{ head: "Failed answers", pick: (w) => w.failed, show: count },
		{ head: "Generator wait p95 (ms)", pick: (w) => w.generatorWaitP95, show: ms },
	];
	const ranges = columns.map((c) => extremes(report.worst.map((w) => c.pick(w).value)));
	const costRange = extremes(report.worst.map((w) => w.perMillionEvents));
	const rows = report.worst
		.map(
			(w) =>
				`<tr><th scope="row">${armCell(w.arm)}</th>${columns
					.map(
						(c, i) =>
							`<td${cellClass(c.pick(w).value, ranges[i] ?? null)}>${worstShown(c.show)(c.pick(w))}</td>`,
					)
					.join(
						"",
					)}<td${cellClass(w.perMillionEvents, costRange)}>${usd(w.perMillionEvents)}</td></tr>`,
		)
		.join("\n");
	return `<div class="scroll"><table><thead><tr><th scope="col">Arm</th>${columns
		.map((c) => `<th scope="col">${escape(c.head)}</th>`)
		.join("")}<th scope="col">Cost per million events</th></tr></thead><tbody>
${rows}
</tbody></table></div>`;
}

/** Each scenario's generator wait: past the limit, its absolute latencies are loose. */
function waitTable(report: Report): string {
	const rows = report.waits
		.map(
			(w) =>
				`<tr><th scope="row">${escape(w.scenario)}</th><td${w.loose ? ' class="worst"' : ""}>${ms(w.p95)}</td><td class="text">${w.loose ? "absolute latencies loose; arms compare fairly" : "within the limit"}</td></tr>`,
		)
		.join("\n");
	return `<h3>Generator wait by scenario</h3><div class="scroll"><table><thead><tr><th scope="col">Scenario</th><th scope="col">Wait p95 (ms), worst arm</th><th scope="col">Reading</th></tr></thead><tbody>
${rows}
</tbody></table></div>`;
}

function scenarioSection(report: Report, scenario: string): string {
	const rows = report.cells.filter((cell) => cell.scenario === scenario);
	const server = [...new Set(rows.flatMap((cell) => Object.keys(cell.server)))].sort();
	const columns: Column<CellReport>[] = [
		{ head: "Requests", value: (c) => c.requests, show: count, rank: false },
		{
			head: "Events",
			hint: "Distinct events made",
			value: (c) => c.distinctEvents,
			show: count,
			rank: false,
		},
		{ head: "Answer p50", value: (c) => c.client.p50, show: ms },
		{ head: "p95", value: (c) => c.client.p95, show: ms },
		{ head: "p99", value: (c) => c.client.p99, show: ms },
		...server.map((part): Column<CellReport> => ({
			head: `${part} p50 / p95`,
			hint: "The target's own time (Server-Timing), ms",
			value: (c) => c.server[part]?.p95,
			show: (_, c) => {
				const q = c.server[part];
				return q ? `${ms(q.p50)} / ${ms(q.p95)}` : "–";
			},
		})),
		{ head: "Copies", value: (c) => c.stored?.copies, show: count },
		{
			head: "Lost",
			hint: "Events that should be in the table and aren't: for certain, up to if every event a restart cut off went",
			value: (c) => c.stored?.losses,
			show: (_, c) =>
				!c.stored
					? "–"
					: c.stored.losses === c.stored.lossesUpTo
						? count(c.stored.losses)
						: `${count(c.stored.losses)}–${count(c.stored.lossesUpTo)}`,
		},
		{
			head: "Out of order",
			hint: "By arrival, against the client's order",
			value: (c) => c.order?.byArrival,
			show: count,
		},
		{ head: "To table p50", value: (c) => c.landed?.p50 ?? c.landed?.mean, show: ms },
		{ head: "p95", value: (c) => c.landed?.p95 ?? c.landed?.max, show: ms },
		{ head: "Failed", value: (c) => c.failed, show: count },
		{
			head: "Generator wait p95",
			hint: "How long sends waited for one of the load generator's connections, ms: the generator's own load, kept out of the answer times",
			value: (c) => c.queue?.p95,
			show: ms,
		},
		{ head: "$ / M events", value: (c) => c.cost?.perMillionEvents, show: usd },
	];
	const html = table(rows, (row) => armCell(row.arm), columns);
	const errors = rows.flatMap((row) => row.errors.map((e) => ({ arm: row.arm, ...e })));
	const errorList =
		errors.length === 0
			? ""
			: `<details><summary>Errors (${count(errors.reduce((n, e) => n + e.count, 0))})</summary><ul class="errors">${errors
					.slice(0, 20)
					.map(
						(e) =>
							`<li><b>${escape(e.arm)}</b> ${escape(e.kind)} × ${count(e.count)}: <code>${escape(e.sample.slice(0, 200))}</code></li>`,
					)
					.join("")}</ul></details>`;
	return `<section><h2>${escape(scenario)}</h2>${html}${gapTable(rows)}${errorList}</section>`;
}

/**
 * A scenario's copies by how long after their event's first arrival they
 * came, each arm's, where any arm stored a copy: a late retry's copies sort
 * by its delay. Beside them, the resends the scenario sent on purpose.
 */
function gapTable(rows: CellReport[]): string {
	const copied = rows.some((row) => (row.copiesByGap ?? []).some((n) => n > 0));
	const kinds = [...new Set(rows.flatMap((row) => Object.keys(row.resendsSent)))].sort();
	if (!copied && kinds.length === 0) return "";
	const columns: Column<CellReport>[] = [
		...GAPS.map((gap, i): Column<CellReport> => ({
			head: `Copies ${gap.name}`,
			value: (row) => row.copiesByGap?.[i],
			show: count,
		})),
		...kinds.map((kind): Column<CellReport> => ({
			head: `Sent ${kind}`,
			hint: "Requests the scenario sent again on purpose",
			value: (row) => row.resendsSent[kind] ?? 0,
			show: count,
			rank: false,
		})),
	];
	return `<h3>Copies by arrival gap</h3>${table(rows, (row) => armCell(row.arm), columns)}`;
}

/** The report's page. */
export function renderHtml(report: Report): string {
	const window = `${escape(report.startedAt)} → ${escape(report.finishedAt ?? "unfinished")}`;
	const stages = report.stages
		.map((s) => `${escape(s.name)}: ${count(s.eventsSent)} events`)
		.join(" · ");
	const loose = report.waits.filter((w) => w.loose);
	const alerts = [
		...(loose.length > 0
			? [
					`The load generator's sends waited over 50 ms at p95 for a connection in ${loose
						.map((w) => `${w.scenario} (${ms(w.p95)} ms)`)
						.join(
							", ",
						)}. Those scenarios' absolute latencies are loose; comparisons between arms within each hold, since every arm shared each load object.`,
				]
			: []),
		...report.warnings.map((warning) => `From the load generator: ${warning}`),
	];
	const notes = [
		"Latency is in milliseconds unless marked s. Green is each column's best arm, red its worst.",
		"Cost is at list price, before the account's monthly allowances. Arms share the lab's Worker, objects and stream, so each resource's cost is split over the arms that use it, by their requests or events.",
		...(report.cells.some((cell) => cell.stored && !cell.stored.expectedByGenerator)
			? [
					"Lost counts every event made, less what every send of failed, so it includes events that never become rows by design: $$heatmap carriers (heatmap points, about a fifth of browser-spa's and browser-flaky's events) and cookieless events a project drops. The generator's expectedEvents, where a run has it, leaves those out.",
				]
			: []),
		...(report.unsplitUsd
			? [`${usd(report.unsplitUsd)} of cost couldn't be charged to any cell.`]
			: []),
		...report.notes,
	];
	return `<title>Ingest lab ${escape(report.run)}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Public+Sans:wght@400;600;700&family=JetBrains+Mono:wght@400;600&display=swap">
<style>
/* One column of wide, scrollable tables: a lab notebook's results page. */
:root {
	--paper: #f6f7f8; --ink: #1b2026; --muted: #5b6572; --rule: #d5dae0; --panel: #ffffff;
	--accent: #2f6f8f; --good: #1f7a4d; --good-bg: #e3f3ea; --bad: #a2332a; --bad-bg: #f8e5e3;
	--sans: "Public Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
	--mono: "JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, monospace;
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
	--paper: #13171c; --ink: #e3e7ec; --muted: #9aa4b1; --rule: #2c333c; --panel: #1a1f26;
	--accent: #7cb7d4; --good: #7fd3a5; --good-bg: #183327; --bad: #f19a90; --bad-bg: #3a1f1c; color-scheme: dark } }
:root[data-theme="dark"] {
	--paper: #13171c; --ink: #e3e7ec; --muted: #9aa4b1; --rule: #2c333c; --panel: #1a1f26;
	--accent: #7cb7d4; --good: #7fd3a5; --good-bg: #183327; --bad: #f19a90; --bad-bg: #3a1f1c; color-scheme: dark }
body { background: var(--paper); color: var(--ink); font: 15px/1.5 var(--sans);
	padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px));
	padding-block: 24px 48px; }
main { max-width: 1280px; margin: 0 auto; display: grid; gap: 32px; }
header { display: grid; gap: 6px; }
h1 { font-size: 1.6rem; margin: 0; text-wrap: balance; }
h2 { font-size: 1.15rem; margin: 0 0 10px; color: var(--accent); }
.meta { color: var(--muted); font-size: 0.9rem; }
.meta code, code { font-family: var(--mono); font-size: 0.85em; }
.scroll { overflow-x: auto; border: 1px solid var(--rule); border-radius: 6px; background: var(--panel); }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { padding: 7px 10px; text-align: right; white-space: nowrap; border-bottom: 1px solid var(--rule); }
thead th { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); font-weight: 600; }
tbody th, thead th:first-child { text-align: left; }
tbody th { font-family: var(--mono); font-weight: 600; }
td { font-family: var(--mono); font-size: 0.9rem; }
tbody tr:last-child > * { border-bottom: 0; }
td.best { color: var(--good); background: var(--good-bg); }
td.worst { color: var(--bad); background: var(--bad-bg); }
.arm { color: var(--muted); font-family: var(--sans); font-weight: 400; font-size: 0.8rem; margin-left: 6px; }
.arms { margin: 4px 0 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 0.9rem; }
td.text { font-family: var(--sans); text-align: left; color: var(--muted); }
.where { color: var(--muted); font-size: 0.75rem; margin-left: 4px; }
section { min-width: 0; }
details { margin-top: 8px; color: var(--muted); }
summary { cursor: pointer; }
summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.errors { margin: 6px 0 0; padding-left: 18px; display: grid; gap: 4px; }
h3 { font-size: 0.95rem; margin: 14px 0 8px; color: var(--muted); }
.alert { border: 1px solid var(--bad); background: var(--bad-bg); border-radius: 6px; padding: 12px 16px; }
.alert h2 { color: var(--bad); }
.alert ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; }
.notes { color: var(--muted); font-size: 0.85rem; display: grid; gap: 4px; margin: 0; padding-left: 18px; }
</style>
<main>
<header>
<h1>Ingest lab: run <code>${escape(report.run)}</code></h1>
<div class="meta">Target <code>${escape(report.target)}</code> · ${window}</div>
<div class="meta">${report.scenarios.length} scenarios · ${stages}</div>
<ul class="arms">${report.arms.map((arm) => `<li>${armCell(arm)}</li>`).join("")}</ul>
</header>
${alerts.length > 0 ? `<section class="alert" role="alert"><h2>Read this first</h2><ul>${alerts.map((a) => `<li>${escape(a)}</li>`).join("")}</ul></section>` : ""}
<section><h2>Each arm's worst case</h2>${summaryTable(report)}${waitTable(report)}</section>
${report.scenarios.map((scenario) => scenarioSection(report, scenario)).join("\n")}
<section><h2>Notes</h2><ul class="notes">${notes.map((n) => `<li>${escape(n)}</li>`).join("")}</ul></section>
</main>
`;
}
