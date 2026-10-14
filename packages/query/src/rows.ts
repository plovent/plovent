/**
 * R2 SQL's answer read as it arrives, a row at a time.
 *
 * An answer is one JSON document — `{"result": {"request_id", "schema",
 * "rows": [...], "metrics": {...}}, "success", "errors", "messages"}`, rows
 * before metrics, measured 2026-09-26 — and R2 SQL no longer caps its rows
 * (`research/r2-sql-limits-2026-09-26.md`): every column of two hours of test
 * events was 446 MB. A Worker has 128 MB. So a list reads rows as they come,
 * passes each on, and holds none of them longer than that.
 *
 * `RowReader` is fed the text in whatever pieces the network gives, split
 * anywhere — inside a string, an escape, a number — and hands back each row
 * it completes. It finds `"rows":[`, then reads one object at a time by
 * counting brackets outside strings, and `JSON.parse`s each whole; what comes
 * after the rows is small, and read at the end for what the answer read.
 */

import type { QueryEngine, QueryPlan, StreamedAnswer, TextAnswer } from "./types.ts";

export interface AnswerTail {
	scanned_bytes?: number;
	files_scanned?: number;
}

/** A column of an answer, as R2 SQL describes it: `string`, `int64`, `timestamp`, … */
export interface AnswerColumn {
	name: string;
	type: string;
}

const OPEN = '"rows":[';

export class RowReader {
	/** Where in the document: before the rows, in them, or after. */
	private stage: "head" | "rows" | "tail" = "head";
	/** The head so far, until `"rows":[` is found in it. */
	private head = "";
	/** The row being read, in pieces. */
	private pieces: string[] = [];
	private depth = 0;
	private inString = false;
	private escaped = false;
	private tail = "";
	private described: AnswerColumn[] | null = null;

	/** The answer's columns, from the schema before its rows: known once they start. */
	get columns(): AnswerColumn[] | null {
		return this.described;
	}

	/** Takes the next piece of the document; returns the rows it completed. */
	feed(text: string): Array<Record<string, unknown>> {
		const rows: Array<Record<string, unknown>> = [];
		for (const row of this.feedText(text)) {
			const parsed = JSON.parse(row) as unknown;
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
				rows.push(parsed as Record<string, unknown>);
			}
		}
		return rows;
	}

	/**
	 * The same, each row as its JSON text, unparsed: what an export writes,
	 * a line each, without the cost of reading every value.
	 */
	feedText(text: string): string[] {
		const rows: string[] = [];
		let at = 0;
		if (this.stage === "head") {
			this.head += text;
			const found = this.head.indexOf(OPEN);
			if (found < 0) {
				// Keep enough to find the marker across the next piece.
				if (this.head.length > 1_000_000)
					throw new Error("no rows in the first megabyte of an answer");
				return rows;
			}
			this.described = columnsOf(this.head.slice(0, found));
			text = this.head.slice(found + OPEN.length);
			this.head = "";
			this.stage = "rows";
		}
		if (this.stage === "rows") {
			let start = -1;
			for (let i = 0; i < text.length; i++) {
				const c = text.charCodeAt(i);
				if (this.depth === 0) {
					if (c === 0x7b /* { */) {
						this.depth = 1;
						start = i;
					} else if (c === 0x5d /* ] */) {
						this.stage = "tail";
						at = i + 1;
						break;
					}
					continue;
				}
				if (this.inString) {
					if (this.escaped) this.escaped = false;
					else if (c === 0x5c /* \ */) this.escaped = true;
					else if (c === 0x22 /* " */) this.inString = false;
					continue;
				}
				if (c === 0x22) this.inString = true;
				else if (c === 0x7b || c === 0x5b) this.depth++;
				else if (c === 0x7d || c === 0x5d) {
					this.depth--;
					if (this.depth === 0) {
						this.pieces.push(text.slice(start < 0 ? 0 : start, i + 1));
						rows.push(this.pieces.join(""));
						this.pieces = [];
						start = -1;
					}
				}
			}
			if (this.stage === "rows") {
				// A row still open at the end of the piece: keep what there is of it.
				if (this.depth > 0) this.pieces.push(text.slice(start < 0 ? 0 : start));
				return rows;
			}
		}
		this.tail += text.slice(at);
		if (this.tail.length > 1_000_000) throw new Error("an answer's tail is over a megabyte");
		return rows;
	}

	/** Once every piece is fed: what the answer read, and whether it said it succeeded. */
	end(): AnswerTail & { complete: boolean } {
		const number = (name: string) => {
			const match = new RegExp(`"${name}":(\\d+)`).exec(this.tail);
			return match ? Number(match[1]) : undefined;
		};
		const scanned = number("bytes_scanned");
		const files = number("files_scanned");
		return {
			complete: this.stage === "tail" && /"success":true/.test(this.tail),
			...(scanned === undefined ? {} : { scanned_bytes: scanned }),
			...(files === undefined ? {} : { files_scanned: files }),
		};
	}
}

/** The `"schema": [...]` in an answer's head, as its columns; null without one. */
function columnsOf(head: string): AnswerColumn[] | null {
	const at = head.indexOf('"schema":[');
	if (at < 0) return null;
	let depth = 0;
	let inString = false;
	let escaped = false;
	const start = at + '"schema":'.length;
	for (let i = start; i < head.length; i++) {
		const c = head[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (c === "\\") escaped = true;
			else if (c === '"') inString = false;
			continue;
		}
		if (c === '"') inString = true;
		else if (c === "[" || c === "{") depth++;
		else if (c === "]" || c === "}") {
			depth--;
			if (depth === 0) {
				const fields = JSON.parse(head.slice(start, i + 1)) as Array<{
					name?: unknown;
					descriptor?: { type?: { name?: unknown } };
				}>;
				return fields.map((field) => ({
					name: String(field.name),
					type: String(field.descriptor?.type?.name ?? "unknown"),
				}));
			}
		}
	}
	return null;
}

/**
 * An engine's answer a row at a time: streamed, where it can be, and
 * otherwise read whole and handed out a row at a time.
 */
export async function streamOf(engine: QueryEngine, plan: QueryPlan): Promise<StreamedAnswer> {
	if (engine.stream) return engine.stream(plan);
	const result = await engine.run(plan);
	return {
		rows: (async function* () {
			yield* result.rows;
		})(),
		tail: () => ({
			...(result.scanned_bytes === undefined ? {} : { scanned_bytes: result.scanned_bytes }),
			...(result.files_scanned === undefined ? {} : { files_scanned: result.files_scanned }),
		}),
	};
}

/** The same, each row as its JSON text: an engine's own, where it has one. */
export async function textStreamOf(engine: QueryEngine, plan: QueryPlan): Promise<TextAnswer> {
	if (engine.streamText) return engine.streamText(plan);
	const answer = await streamOf(engine, plan);
	return {
		...answer,
		rows: (async function* () {
			for await (const row of answer.rows) yield JSON.stringify(row);
		})(),
	};
}
