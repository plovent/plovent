/**
 * An answer as a table to take away: its CSV, for a spreadsheet, and its
 * rows tab-separated, for pasting into one. Times and names are as the API
 * answers them, not as a screen shortens them.
 */

export type Cell = string | number | boolean | null | undefined;

export interface Table {
	columns: readonly string[];
	rows: readonly (readonly Cell[])[];
}

/**
 * A cell's text. What visitors send ends up in cells, and a spreadsheet runs
 * one that begins like a formula: such text is given a leading quote, which
 * the spreadsheet reads as text. A number is left a number, below zero too.
 */
function textOf(cell: Cell): string {
	if (cell === null || cell === undefined) return "";
	if (typeof cell !== "string") return String(cell);
	return /^[=+\-@\t\r]/.test(cell) && !Number.isFinite(Number(cell)) ? `'${cell}` : cell;
}

const quoted = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);

/** The table as CSV (RFC 4180): its columns, then its rows. */
export const toCsv = (table: Table): string =>
	[table.columns, ...table.rows]
		.map((row) => row.map((cell) => quoted(textOf(cell))).join(","))
		.join("\r\n");

/** The table tab-separated, as a spreadsheet takes a paste: a tab or a line break in a cell is a space. */
export const toTabbed = (table: Table): string =>
	[table.columns, ...table.rows]
		.map((row) => row.map((cell) => textOf(cell).replace(/[\t\r\n]+/g, " ")).join("\t"))
		.join("\n");

/** A file's name from a title: "Page view by $browser" is `page-view-by-browser.csv`. */
export const fileName = (title: string): string =>
	`${
		title
			.toLowerCase()
			.replace(/[^\p{L}\p{N}]+/gu, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 80) || "export"
	}.csv`;

/** Saves the table as a CSV file. Its byte order mark tells Excel it is UTF-8. */
export function downloadCsv(title: string, table: Table) {
	const url = URL.createObjectURL(
		new Blob([`\uFEFF${toCsv(table)}`], { type: "text/csv;charset=utf-8" }),
	);
	const link = document.createElement("a");
	link.href = url;
	link.download = fileName(title);
	link.click();
	// Once the click has taken it: Safari reads it a moment later.
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}
