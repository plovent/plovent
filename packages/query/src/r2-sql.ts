/**
 * R2 SQL, over its HTTP API.
 *
 * ```
 * POST https://api.sql.cloudflarestorage.com/api/v1/accounts/{account}/r2-sql/query/{bucket}
 * Authorization: Bearer <token with R2 SQL, R2 Data Catalog and R2 read>
 * {"query": "SELECT ..."}
 * ```
 *
 * From Cloudflare's "Query data" page, read 2026-09-19. **The response shape
 * is not documented there**, so this accepts the two forms Cloudflare's APIs
 * use — a `result` envelope, or rows at the top — and says plainly what it got
 * when it is neither. First run against a real endpoint settles it; until
 * then, that is the one unverified thing here.
 */

import { stageInput, stageOutput } from "./basin-funnel.ts";
import { type AnswerColumn, type AnswerTail, RowReader } from "./rows.ts";
import type { QueryEngine, QueryPlan, QueryResult, StreamedAnswer, TextAnswer } from "./types.ts";

export interface R2SqlOptions {
	account_id: string;
	/** The bucket behind the catalog, which is what the path names. */
	bucket: string;
	token: string;
	/** For tests, and for a deployment that proxies the API. */
	endpoint?: string;
	fetch?: typeof fetch;
}

const ENDPOINT = "https://api.sql.cloudflarestorage.com";

function totalMetrics(first: AnswerTail, last: AnswerTail): AnswerTail {
	const sum = (a: number | undefined, b: number | undefined) =>
		a === undefined ? b : b === undefined ? a : a + b;
	const bytes = sum(first.scanned_bytes, last.scanned_bytes);
	const files = sum(first.files_scanned, last.files_scanned);
	return {
		...(bytes !== undefined ? { scanned_bytes: bytes } : {}),
		...(files !== undefined ? { files_scanned: files } : {}),
	};
}

export class R2SqlEngine implements QueryEngine {
	private readonly options: R2SqlOptions;

	constructor(options: R2SqlOptions) {
		this.options = options;
	}

	private async execute(plan: QueryPlan) {
		const stage = plan.funnelStage;
		if (!stage) return { response: await this.ask(plan), metrics: {} };
		const input = await this.stream({
			...plan,
			sql: stageInput(plan.sql, stage),
			funnelStage: undefined,
		});
		let output: string;
		try {
			output = await stageOutput(stage, input.rows);
		} catch (error) {
			if (error instanceof RangeError) throw new QueryError(error.message, plan, 400);
			throw error;
		}
		const metrics = input.tail();
		// Intermediate literals can include actor ids. Never expose the expanded
		// statement or a parser echo in an API error, cache key or query log.
		const response = await this.ask({ ...plan, sql: plan.sql.replace(stage.cte, () => output) });
		if (!response.ok) {
			await response.body?.cancel();
			throw new QueryError(
				"Basin SQL could not aggregate the funnel. Try a shorter date range.",
				plan,
				response.status,
			);
		}
		return { response, metrics };
	}

	async run(plan: QueryPlan): Promise<QueryResult> {
		const { response, metrics } = await this.execute(plan);
		const text = await response.text();
		if (!response.ok) {
			throw new QueryError(
				`R2 SQL answered ${response.status}: ${reasonOf(text)}`,
				plan,
				response.status,
			);
		}
		const result = rowsOf(parse(text, plan), plan);
		return { ...result, ...totalMetrics(metrics, result) };
	}

	/**
	 * The answer a row at a time, as it arrives (`rows.ts`): a page of whole
	 * events is tens of megabytes, which a Worker cannot hold as text and
	 * objects both. A refusal is read whole, and thrown as `run` throws it.
	 */
	async stream(plan: QueryPlan): Promise<StreamedAnswer> {
		return this.read(plan, (reader, piece) => reader.feed(piece));
	}

	/** The same, each row as its JSON text, unparsed: what an export writes. */
	async streamText(plan: QueryPlan): Promise<TextAnswer> {
		return this.read(plan, (reader, piece) => reader.feedText(piece));
	}

	private async read<T>(
		plan: QueryPlan,
		take: (reader: RowReader, piece: string) => T[],
	): Promise<{
		rows: AsyncIterable<T>;
		columns: () => AnswerColumn[] | null;
		tail: () => AnswerTail;
	}> {
		const { response, metrics } = await this.execute(plan);
		if (!response.ok || !response.body) {
			const text = await response.text();
			throw new QueryError(
				`R2 SQL answered ${response.status}: ${reasonOf(text)}`,
				plan,
				response.status,
			);
		}
		const body = response.body.getReader();
		const reader = new RowReader();
		const decoder = new TextDecoder();
		let tail: AnswerTail | null = null;
		async function* rows(): AsyncGenerator<T> {
			let finished = false;
			try {
				for (;;) {
					const { done, value } = await body.read();
					if (done) break;
					yield* take(reader, decoder.decode(value, { stream: true }));
				}
				yield* take(reader, decoder.decode());
				finished = true;
			} finally {
				// Stopped early by its reader: the rest of the answer is not wanted.
				if (!finished) await body.cancel().catch(() => undefined);
			}
			const end = reader.end();
			if (!end.complete) throw new QueryError("R2 SQL's answer ended before its rows did", plan);
			tail = end;
		}
		return {
			rows: rows(),
			columns: () => reader.columns,
			tail: () =>
				totalMetrics(metrics, {
					...(tail?.scanned_bytes === undefined ? {} : { scanned_bytes: tail.scanned_bytes }),
					...(tail?.files_scanned === undefined ? {} : { files_scanned: tail.files_scanned }),
				}),
		};
	}

	private ask(plan: QueryPlan): Promise<Response> {
		const { account_id, bucket, token } = this.options;
		const url = `${this.options.endpoint ?? ENDPOINT}/api/v1/accounts/${account_id}/r2-sql/query/${bucket}`;
		const send = this.options.fetch ?? fetch;
		return send(url, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ query: plan.sql }),
		});
	}
}

export class QueryError extends Error {
	readonly sql: string;
	/**
	 * R2 SQL's HTTP status, when it answered with one. Measured 2026-09-22: 400
	 * for a query it will not run as written — a parse error, an unknown
	 * function, and by Cloudflare's account its budget gate — 404 for a table
	 * that does not exist, 403 for a token it does not accept. Only the first is
	 * the asker's to fix.
	 */
	readonly status: number | null;
	constructor(message: string, plan: QueryPlan, status: number | null = null) {
		super(message);
		this.name = "QueryError";
		this.sql = plan.sql;
		this.status = status;
	}
}

/**
 * What R2 SQL said was wrong. It answers a refusal in Cloudflare's envelope —
 * `{"success": false, "errors": [{"code": 40004, "message": "invalid query:
 * ..."}]}` — and the message is the part a person can act on.
 */
function reasonOf(text: string): string {
	try {
		const body = JSON.parse(text) as { errors?: Array<{ message?: unknown }> };
		const messages = (body.errors ?? []).flatMap((e) =>
			typeof e.message === "string" ? [e.message] : [],
		);
		if (messages.length > 0) return messages.join("; ").slice(0, 500);
	} catch {
		// Not the envelope; the text itself is the best there is.
	}
	return text.slice(0, 500);
}

function parse(text: string, plan: QueryPlan): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		if (plan.funnelStage) throw new QueryError("Basin SQL returned invalid funnel JSON", plan);
		throw new QueryError(
			`R2 SQL answered with something that is not JSON: ${text.slice(0, 200)}`,
			plan,
		);
	}
}

/** Rows, from whichever shape the answer came in. */
function rowsOf(body: unknown, plan: QueryPlan): QueryResult {
	const envelope = isRecord(body) && isRecord(body.result) ? body.result : body;
	if (!isRecord(envelope)) throw new QueryError("R2 SQL answered with no result object", plan);

	const rows = envelope.rows ?? envelope.data;
	if (!Array.isArray(rows)) {
		throw new QueryError(
			`R2 SQL answered without rows; keys were ${Object.keys(envelope).join(", ") || "none"}`,
			plan,
		);
	}

	// Measured against the real endpoint (2026-09-21): the count lives under
	// `result.metrics`, beside `files_scanned`, `r2_requests_count` and
	// `cache_hits`. It was looked for on `result` itself, where it is never
	// found — so every query reported no scan at all, and the budget layer had
	// nothing to check itself against. The older spellings are kept because the
	// shape was undocumented when this was written and may yet move.
	const metrics = isRecord(envelope.metrics) ? envelope.metrics : envelope;
	const scanned = metrics.bytes_scanned ?? metrics.scanned_bytes;
	const files = metrics.files_scanned;
	return {
		rows: rows.filter(isRecord),
		...(typeof scanned === "number" ? { scanned_bytes: scanned } : {}),
		...(typeof files === "number" ? { files_scanned: files } : {}),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
