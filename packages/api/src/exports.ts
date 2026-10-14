/**
 * Exports: every row of a query, into a file in R2, answered with where it is
 * (API.md §6.4).
 *
 * `POST /v0/exports` runs a query as `POST /v0/sql` does, without its page —
 * the budget is the limit — and writes each row as R2 SQL answers it, one
 * JSON object a line (NDJSON), straight into R2. Nothing is parsed, and no
 * more than a part is held: R2 SQL's answer was 446 MB for every column of
 * two hours of test events, and a Worker has 128 MB
 * (`research/r2-sql-limits-2026-09-26.md`). `GET /v0/exports/{id}` hands the
 * file back, whole or by `Range`.
 *
 * An export is personal data, as its rows are, and erasure does not reach
 * into it. So it lasts a day, and the hourly cron deletes it after
 * (`sweepExports`).
 */

import { lateBuilt, type TextAnswer, textStreamOf } from "@plovent/query";
import { type Compiled, compileSql, hasParser } from "@plovent/sql";
import type { Caller } from "./auth.ts";
import { ApiError, json, notConfigured, notFound } from "./errors.ts";
import { type Answering, engineError, priced, settingOf } from "./question.ts";
import type { ExportQuestion } from "./schema.ts";
import { answerColumns, metaOf, refusal, typeOf, withVariables } from "./sql.ts";
import { windowOf } from "./time.ts";

/** How long an export is kept: a day, then the hourly cron deletes it. */
export const EXPORT_TTL_MS = 24 * 60 * 60_000;

/**
 * Each part of a multipart upload but the last: R2 wants them all one size,
 * and 5 MiB at least.
 */
export const PART_BYTES = 8 * 1024 * 1024;

/** The most one export may write: a bound on the Worker's time, not on R2. */
export const MAX_EXPORT_BYTES = 2 * 1024 ** 3;

const PREFIX = "exports/";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Where an export is: under its project, so a token reads only its own project's. */
const keyOf = (project: string, id: string) =>
	`${PREFIX}${encodeURIComponent(project)}/${id}.ndjson`;

/**
 * Text written into one object as it comes: held until a part's worth, then
 * sent as a part; an object smaller than a part is put whole.
 */
class ObjectWriter {
	bytes = 0;
	private chunks: Uint8Array[] = [];
	private buffered = 0;
	/** Text not yet encoded: rows are small, and encoding each alone costs more than joining them. */
	private text: string[] = [];
	private textLength = 0;
	private upload: R2MultipartUpload | null = null;
	private parts: R2UploadedPart[] = [];
	private readonly encoder = new TextEncoder();
	private readonly bucket: R2Bucket;
	private readonly key: string;
	private readonly options: R2MultipartOptions;

	constructor(bucket: R2Bucket, key: string, options: R2MultipartOptions) {
		this.bucket = bucket;
		this.key = key;
		this.options = options;
	}

	async write(text: string): Promise<void> {
		this.text.push(text);
		this.textLength += text.length;
		if (this.textLength >= 256 * 1024) await this.encode();
	}

	private async encode(): Promise<void> {
		if (this.text.length === 0) return;
		const bytes = this.encoder.encode(this.text.join(""));
		this.text = [];
		this.textLength = 0;
		this.chunks.push(bytes);
		this.buffered += bytes.length;
		this.bytes += bytes.length;
		while (this.buffered >= PART_BYTES) await this.send(PART_BYTES);
	}

	/** The first `n` buffered bytes, as one array. */
	private take(n: number): Uint8Array {
		const out = new Uint8Array(n);
		let at = 0;
		while (at < n) {
			const chunk = this.chunks[0] as Uint8Array;
			const used = Math.min(chunk.length, n - at);
			out.set(chunk.subarray(0, used), at);
			at += used;
			if (used === chunk.length) this.chunks.shift();
			else this.chunks[0] = chunk.subarray(used);
		}
		this.buffered -= n;
		return out;
	}

	private async send(n: number): Promise<void> {
		this.upload ??= await this.bucket.createMultipartUpload(this.key, this.options);
		this.parts.push(await this.upload.uploadPart(this.parts.length + 1, this.take(n)));
	}

	async close(): Promise<void> {
		await this.encode();
		if (!this.upload) {
			await this.bucket.put(this.key, this.take(this.buffered), this.options);
			return;
		}
		if (this.buffered > 0) await this.send(this.buffered);
		await this.upload.complete(this.parts);
	}

	async abort(): Promise<void> {
		await this.upload?.abort().catch(() => undefined);
	}
}

export async function askExport(
	question: ExportQuestion,
	answering: Answering,
	bucket: R2Bucket | undefined,
	caller: Caller,
): Promise<Response> {
	if (!bucket)
		throw notConfigured("exports need somewhere to keep them: bind EXPORTS, an R2 bucket");
	if (!hasParser()) {
		throw notConfigured("SQL needs its parser, which this deployment has not been given");
	}
	const setting = settingOf(
		{ timezone: question.timezone, max_bytes: question.max_bytes, filters: undefined },
		answering,
	);
	const window = question.window
		? windowOf(question.window, "-7d", setting.clock, "window", false)
		: undefined;
	// Its `:name` placeholders' values spliced in, as `POST /v0/sql`'s are.
	const bound = withVariables(question.query, question.variables);
	let compiled: Compiled;
	try {
		compiled = await lateBuilt(
			(given) =>
				compileSql(
					{
						query: bound.text,
						project_id: answering.project,
						...(window ? { window } : {}),
						...(answering.warehouse ? { warehouse: answering.warehouse } : {}),
						...(answering.views ? { views: answering.views } : {}),
						...(answering.revenue ? { revenue: answering.revenue } : {}),
					},
					given,
				),
			answering.build ?? {},
			answering.late_index,
		);
	} catch (error) {
		throw refusal(error, bound);
	}
	const estimate = await priced(compiled.plan, question, setting, answering);
	const meta = (read: { scanned_bytes?: number; files_scanned?: number }) =>
		metaOf(window, setting, compiled.plan, estimate, read);
	if (question.dry_run) return json({ kind: "export", export: null, meta: meta({}) });

	let answer: TextAnswer;
	let rows: AsyncIterator<string>;
	let first: IteratorResult<string>;
	try {
		answer = await textStreamOf(answering.engine, compiled.plan);
		rows = answer.rows[Symbol.asyncIterator]();
		first = await rows.next();
	} catch (error) {
		throw engineError(error);
	}
	const columns = await answerColumns(
		answer.columns?.() ?? null,
		first.done ? undefined : (JSON.parse(first.value) as Record<string, unknown>),
		rows,
	);
	const now = answering.now();
	const id = crypto.randomUUID();
	const expires = new Date(now + EXPORT_TTL_MS).toISOString();
	const writer = new ObjectWriter(bucket, keyOf(answering.project, id), {
		httpMetadata: {
			contentType: "application/x-ndjson",
			contentDisposition: `attachment; filename="${id}.ndjson"`,
		},
		customMetadata: { expires_at: expires, token: caller.id },
	});
	let count = 0;
	try {
		for (let next = first; !next.done; next = await rows.next()) {
			await writer.write(`${next.value}\n`);
			count++;
			if (writer.bytes > MAX_EXPORT_BYTES) {
				await rows.return?.();
				throw new ApiError(422, {
					type: "invalid_request",
					code: "too_large",
					detail: `the export passed ${MAX_EXPORT_BYTES} bytes, the most one may write: ask for a shorter window, or fewer columns`,
				});
			}
		}
		await writer.close();
	} catch (error) {
		await writer.abort();
		throw engineError(error);
	}
	const read = answer.tail();
	const charged = read.scanned_bytes ?? estimate?.bytes ?? 0;
	if (answering.meter && charged > 0) answering.meter.charge(charged);
	return json(
		{
			kind: "export",
			export: {
				id,
				url: `/v0/exports/${id}`,
				format: "ndjson",
				rows: count,
				bytes: writer.bytes,
				columns: columns.map((column) => column.name),
				types: columns.map((column) => typeOf(column.type)),
				expires_at: expires,
			},
			meta: meta(read),
		},
		201,
	);
}

/** `GET /v0/exports/{id}`: the file, whole or by `Range`, until it expires. */
export async function getExport(
	id: string,
	request: Request,
	bucket: R2Bucket | undefined,
	project: string,
	now: number,
): Promise<Response> {
	if (!bucket)
		throw notConfigured("exports need somewhere to keep them: bind EXPORTS, an R2 bucket");
	const gone = () => notFound("there is no export with that id: it may have expired, after a day");
	if (!UUID.test(id)) throw gone();
	const ranged = request.headers.has("range");
	const object = await bucket.get(keyOf(project, id), ranged ? { range: request.headers } : {});
	if (!object || !("body" in object) || expired(object, now)) throw gone();
	const headers = new Headers({
		"content-type": object.httpMetadata?.contentType ?? "application/x-ndjson",
		"content-disposition":
			object.httpMetadata?.contentDisposition ?? `attachment; filename="${id}.ndjson"`,
		"accept-ranges": "bytes",
		etag: object.httpEtag,
	});
	const range = object.range as { offset?: number; length?: number; suffix?: number } | undefined;
	if (ranged && range) {
		const start = range.suffix !== undefined ? object.size - range.suffix : (range.offset ?? 0);
		const length = range.suffix ?? range.length ?? object.size - start;
		headers.set("content-range", `bytes ${start}-${start + length - 1}/${object.size}`);
		headers.set("content-length", String(length));
		return new Response(object.body, { status: 206, headers });
	}
	headers.set("content-length", String(object.size));
	return new Response(object.body, { headers });
}

function expired(object: R2Object, now: number): boolean {
	const at = Date.parse(object.customMetadata?.expires_at ?? "");
	return (Number.isFinite(at) ? at : object.uploaded.getTime() + EXPORT_TTL_MS) <= now;
}

/** Deletes every export past its day: the hourly cron's. Returns how many. */
export async function sweepExports(bucket: R2Bucket, now: number): Promise<number> {
	let deleted = 0;
	let cursor: string | undefined;
	do {
		const listed = await bucket.list({
			prefix: PREFIX,
			include: ["customMetadata"],
			...(cursor ? { cursor } : {}),
		});
		const old = listed.objects.filter((object) => expired(object, now)).map((o) => o.key);
		if (old.length > 0) await bucket.delete(old);
		deleted += old.length;
		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor);
	return deleted;
}
