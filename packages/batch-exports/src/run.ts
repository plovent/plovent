/**
 * One run of a batch export, as PostHog's pipeline runs one
 * (`products/batch_exports/backend/temporal/pipeline/` at `6e7cc9f`, MIT),
 * in steps a Cloudflare Workflow keeps:
 * 1. **start**: the run turns `Running`, and says what it will export;
 * 2. **stage**, a slice of the window at a time: the slice's rows read from
 *    Basin SQL, each event once, written as the lines PostHog writes into
 *    the deployment's own R2, so a destination's failure retries the
 *    upload, never the scan;
 * 3. **upload**: the staged lines streamed into the destination, one
 *    multipart upload a file, compressed, a file ended just past
 *    `max_file_size_mb` where set, each then numbered and listed in a
 *    manifest; or, for Parquet, the lines' rows written as Parquet,
 *    compressed inside, a file ended at the row group that takes it past
 *    the limit;
 * 4. **finish**: the run `Completed` with what it wrote, or `Failed` with
 *    `"{Type}: {message}"`, and the stage deleted.
 * An empty run writes nothing and completes with 0 records and 0 bytes.
 *
 * A persons run from the beginning of time, PostHog's earliest backfill,
 * is everyone at once, more than a step may read or compress: it goes a
 * page of distinct ids at a time, each page staged in a step and uploaded
 * in the next as a file of its own, numbered, and a manifest lists them
 * all, as a split run's are. A step that fails is tried again alone; one
 * done is never done again, however the Workflow is resumed.
 *
 * A step that fails is retried, as PostHog's activities are, unless what it
 * failed with cannot get better by trying again (`NON_RETRYABLE_ERROR_TYPES`):
 * S3 refusing the request, the integration gone, a format or compression
 * not written. That fails the run at once. A run whose retries ran out is
 * `FailedRetryable`.
 */

import { type ParquetCodec, ParquetWriter } from "@plovent/iceberg";
import { type Compression, manifestKey, type Model, objectKey } from "./keys.ts";
import { constants, createBrotliCompress } from "node:zlib";
import type { Interval } from "./interval.ts";
import { eventLine, isoformat, PARQUET_COLUMNS, personLine } from "./rows.ts";
import { S3Client, S3Error, type S3Target } from "./s3.ts";
import { keptText } from "./store.ts";
import type { BatchExport, Run } from "./types.ts";

/** A part of an upload: R2 wants every part but the last one size, and S3 5 MiB at least. */
export const PART_BYTES = 8 * 1024 * 1024;

/**
 * What a step is, for how long it may take and how it is retried: a slice
 * staged or the upload, for an export of an interval; else bookkeeping.
 */
export interface StepKind {
	kind: "stage" | "upload";
	interval: Interval;
}

/** A step a Workflow keeps: run once, its result kept, retried where it throws what `retryable` allows. */
export interface Steps {
	do<T>(name: string, run: () => Promise<T>, kind?: StepKind): Promise<T>;
}

/**
 * PostHog's errors a run is not retried on (`NON_RETRYABLE_ERROR_TYPES`,
 * `s3_batch_export.py`): botocore's `ClientError`, S3 refusing a request it
 * would not retry, the integration missing or unreadable, and a format or
 * compression not written.
 */
export const NON_RETRYABLE_ERROR_TYPES: ReadonlySet<string> = new Set([
	"ClientError",
	"MissingIntegrationError",
	"IntegrationError",
	"UnsupportedFileFormatError",
	"UnsupportedCompressionError",
]);

/**
 * Whether trying again may help: not for PostHog's non-retryable errors, but
 * for S3 busy or failing, and for an error a step kept failing with until
 * its retries ran out (`retriesRanOut`).
 */
export function retryable(error: unknown): boolean {
	if ((error as { retriesRanOut?: unknown } | null)?.retriesRanOut === true) return true;
	if (error instanceof S3Error) return error.retryable;
	return !(error instanceof Error && NON_RETRYABLE_ERROR_TYPES.has(error.name));
}

/** What a run asks of the project's batch exports object. */
export interface RunObject {
	/** The run and its export, the run made `Running`; null where it is gone or no longer to run. */
	start(runId: string): Promise<{ run: Run; exported: BatchExport } | null>;
	finish(
		runId: string,
		change: {
			status: "Completed" | "Failed" | "FailedRetryable" | "Cancelled";
			records_completed?: number;
			bytes_exported?: number;
			latest_error?: string | null;
		},
	): Promise<void>;
	log(
		exportId: string,
		runId: string,
		level: "debug" | "info" | "warn" | "error",
		message: string,
	): Promise<void>;
}

/** A page of a persons run from the beginning of time: the distinct ids after `after`, up to and including `last`. */
export interface PersonsPage {
	after: string | null;
	last: string;
}

/** The rows of a slice, or of a page of everyone, each as its JSON text: Basin SQL's answer, unparsed. */
export type ReadSlice = (
	exported: BatchExport,
	start: number | null,
	end: number,
	page?: PersonsPage,
) => Promise<AsyncIterable<string>>;

/**
 * Distinct ids a page of everyone reads: a step's worth to read, stage and
 * compress, well inside a step's CPU, and 50,000 steps' worth of people in
 * a Workflow's 10,000 steps (two a page).
 */
export const PERSONS_PAGE_IDS = 50_000;

export interface RunDeps {
	object: RunObject;
	read: ReadSlice;
	/**
	 * Where the next page of everyone ends: the `size`th distinct id after
	 * `after` (none: from the first), and how many there are up to it;
	 * `last` null where none are left.
	 */
	pageEnd(
		exported: BatchExport,
		after: string | null,
		size: number,
	): Promise<{ last: string | null; ids: number }>;
	/** Distinct ids a page of everyone reads; `PERSONS_PAGE_IDS` unless said. */
	pageIds?: number;
	/** Where stages are kept: the deployment's own R2. */
	stage: R2Bucket;
	/** The destination's credentials, its integration's, opened; and an S3-compatible service's endpoint. */
	credentials(
		exported: BatchExport,
	): Promise<{ accessKeyId: string; secretAccessKey: string; endpointUrl: string | null }>;
	fetch: (url: string, init: RequestInit) => Promise<Response>;
	now?: () => number;
}

export interface RunParams {
	project: string;
	exportId: string;
	runId: string;
}

/** A run's slices: a quarter of an hour each for an hourly export, an hour for a day or a week. */
export function slicesOf(
	interval: Interval,
	start: number | null,
	end: number,
	model: Model = "events",
): [number | null, number][] {
	// PostHog's persons query reads its window whole: a person and their ids
	// are chosen by what arrived in it, which slices would split.
	if (start === null || model === "persons") return [[start, end]];
	const step =
		interval === "hour"
			? 15 * 60_000
			: interval === "day" || interval === "week"
				? 60 * 60_000
				: end - start;
	const slices: [number, number][] = [];
	for (let at = start; at < end; at += step) slices.push([at, Math.min(at + step, end)]);
	return slices;
}

const stagePrefix = (params: RunParams) =>
	`batch-exports/${params.project}/${params.exportId}/${params.runId}/`;

const stageKey = (params: RunParams, n: number) =>
	`${stagePrefix(params)}${String(n).padStart(4, "0")}.jsonl`;

/** Every object a run staged, deleted, a listing's page at a time. */
async function clearStage(bucket: R2Bucket, prefix: string): Promise<void> {
	for (let cursor: string | undefined; ;) {
		const listed = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
		await Promise.all(listed.objects.map((object) => bucket.delete(object.key)));
		if (!listed.truncated) return;
		cursor = listed.cursor;
	}
}

/** Lines into one R2 object, a part at a time. */
async function writeStage(
	bucket: R2Bucket,
	key: string,
	lines: AsyncIterable<string>,
): Promise<{ records: number; bytes: number }> {
	const encoder = new TextEncoder();
	let records = 0;
	let bytes = 0;
	let pending: string[] = [];
	let pendingBytes = 0;
	let upload: R2MultipartUpload | null = null;
	const parts: R2UploadedPart[] = [];
	let buffer = new Uint8Array(0);
	const flushText = () => {
		if (pending.length === 0) return;
		const encoded = encoder.encode(pending.join(""));
		pending = [];
		pendingBytes = 0;
		const joined = new Uint8Array(buffer.length + encoded.length);
		joined.set(buffer);
		joined.set(encoded, buffer.length);
		buffer = joined;
	};
	const sendParts = async (final: boolean) => {
		while (buffer.length >= PART_BYTES || (final && upload && buffer.length > 0)) {
			upload ??= await bucket.createMultipartUpload(key, {
				httpMetadata: { contentType: "application/x-ndjson" },
			});
			const part = buffer.slice(0, Math.min(PART_BYTES, buffer.length));
			buffer = buffer.slice(part.length);
			parts.push(await upload.uploadPart(parts.length + 1, part));
		}
	};
	try {
		for await (const line of lines) {
			pending.push(line, "\n");
			pendingBytes += line.length + 1;
			records++;
			if (pendingBytes >= 256 * 1024) {
				flushText();
				await sendParts(false);
			}
		}
		flushText();
		bytes = (upload ? parts.length * PART_BYTES : 0) + buffer.length;
		if (upload) {
			await sendParts(true);
			await (upload as R2MultipartUpload).complete(parts);
		} else if (buffer.length > 0) {
			await bucket.put(key, buffer, { httpMetadata: { contentType: "application/x-ndjson" } });
		}
	} catch (error) {
		await (upload as R2MultipartUpload | null)?.abort().catch(() => undefined);
		throw error;
	}
	return { records, bytes };
}

/** A slice's rows as the lines PostHog writes, each event once. */
async function* linesOf(model: Model, rows: AsyncIterable<string>): AsyncGenerator<string> {
	const seen = new Set<string>();
	for await (const text of rows) {
		const row = JSON.parse(text) as Record<string, unknown>;
		if (model === "persons") {
			yield personLine(row);
			continue;
		}
		// PostHog's `DISTINCT ON`: one row an event.
		const id = String(row.uuid);
		if (seen.has(id)) continue;
		seen.add(id);
		yield eventLine(row);
	}
}

/** Brotli at quality 5, PostHog's, one stream a file (`JSONLBrotliStreamTransformer`). */
function brotli(): TransformStream<Uint8Array, Uint8Array> {
	const stream = createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
	const readable = new ReadableStream<Uint8Array>({
		start(controller) {
			stream.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
			stream.on("end", () => controller.close());
			stream.on("error", (error) => controller.error(error));
		},
	});
	const writable = new WritableStream<Uint8Array>({
		write: (chunk) =>
			new Promise<void>((resolve, reject) =>
				stream.write(chunk, (error) => (error ? reject(error) : resolve())),
			),
		close: () => new Promise<void>((resolve) => stream.end(() => resolve())),
	});
	return { readable, writable } as TransformStream<Uint8Array, Uint8Array>;
}

/** A compressor for a file, or none. */
function compressor(
	compression: Compression | null,
): TransformStream<Uint8Array, Uint8Array> | null {
	if (compression === null) return null;
	if (compression === "gzip")
		return new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;
	if (compression === "brotli") return brotli();
	throw new UnsupportedCompressionError(
		`'${compression}' is not a supported compression for S3 batch exports.`,
	);
}

export class UnsupportedCompressionError extends Error {
	override name = "UnsupportedCompressionError";
}

export class UnsupportedFileFormatError extends Error {
	override name = "UnsupportedFileFormatError";
}

/**
 * Files written to S3: each a multipart upload of its bytes, compressed,
 * ended just past the size limit where there is one.
 */
class FileUploads {
	readonly keys: string[] = [];
	bytes = 0;
	private readonly client: S3Client;
	private readonly keyOf: (n: number) => string;
	private readonly compression: Compression | null;
	private readonly maxBytes: number | null;
	private readonly encryption: { encryption?: string | null; kmsKeyId?: string | null };
	private current: {
		key: string;
		uploadId: string;
		etags: string[];
		pending: Uint8Array[];
		pendingBytes: number;
		written: number;
		writer: WritableStreamDefaultWriter<Uint8Array> | null;
		reading: Promise<void> | null;
	} | null = null;

	constructor(
		client: S3Client,
		options: {
			keyOf: (n: number) => string;
			compression: Compression | null;
			maxBytes: number | null;
			encryption: { encryption?: string | null; kmsKeyId?: string | null };
		},
	) {
		this.client = client;
		this.keyOf = options.keyOf;
		this.compression = options.compression;
		this.maxBytes = options.maxBytes;
		this.encryption = options.encryption;
	}

	private async open(): Promise<NonNullable<FileUploads["current"]>> {
		if (this.current) return this.current;
		const key = this.keyOf(this.keys.length);
		const uploadId = await this.client.createMultipartUpload(key, {
			...this.encryption,
			contentType: "application/octet-stream",
		});
		const file: NonNullable<FileUploads["current"]> = {
			key,
			uploadId,
			etags: [],
			pending: [],
			pendingBytes: 0,
			written: 0,
			writer: null,
			reading: null,
		};
		const stream = compressor(this.compression);
		if (stream) {
			file.writer = stream.writable.getWriter();
			const reader = stream.readable.getReader();
			file.reading = (async () => {
				for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
					await this.take(file, chunk.value);
			})();
		}
		this.current = file;
		this.keys.push(key);
		return file;
	}

	/** Output bytes into the file's parts. */
	private async take(file: NonNullable<FileUploads["current"]>, bytes: Uint8Array): Promise<void> {
		file.pending.push(bytes);
		file.pendingBytes += bytes.length;
		file.written += bytes.length;
		this.bytes += bytes.length;
		while (file.pendingBytes >= PART_BYTES) await this.sendPart(file, PART_BYTES);
	}

	private async sendPart(file: NonNullable<FileUploads["current"]>, size: number): Promise<void> {
		const joined = new Uint8Array(file.pendingBytes);
		let at = 0;
		for (const piece of file.pending) {
			joined.set(piece, at);
			at += piece.length;
		}
		const part = joined.slice(0, Math.min(size, joined.length));
		const rest = joined.slice(part.length);
		file.pending = rest.length > 0 ? [rest] : [];
		file.pendingBytes = rest.length;
		file.etags.push(
			await this.client.uploadPart(file.key, file.uploadId, file.etags.length + 1, part),
		);
	}

	/** Lines, a chunk of them, into the current file; the file ended once past the limit. */
	async write(chunk: Uint8Array): Promise<void> {
		const file = await this.open();
		if (file.writer) await file.writer.write(chunk);
		else await this.take(file, chunk);
		if (this.maxBytes !== null && file.written >= this.maxBytes) await this.close();
	}

	/** The current file, ended. */
	async close(): Promise<void> {
		const file = this.current;
		if (!file) return;
		this.current = null;
		try {
			if (file.writer) {
				await file.writer.close();
				await file.reading;
			}
			if (file.pendingBytes > 0 || file.etags.length === 0)
				await this.sendPart(file, file.pendingBytes);
			await this.client.completeMultipartUpload(file.key, file.uploadId, file.etags);
		} catch (error) {
			await this.client.abortMultipartUpload(file.key, file.uploadId);
			throw error;
		}
	}

	async abort(): Promise<void> {
		const file = this.current;
		this.current = null;
		if (file) await this.client.abortMultipartUpload(file.key, file.uploadId);
	}
}

/**
 * Parquet files from staged lines: each line's row into a writer, its
 * output into the current file, and the file ended once a row group takes
 * it past the limit — so a row group is never bigger than the limit, and a
 * file is never cut inside one.
 */
class ParquetFiles {
	private writer: ParquetWriter | null = null;
	private readonly files: FileUploads;
	private readonly columns: ReadonlyArray<{
		name: string;
		type: "string" | "int64" | "bool" | "timestamp_us";
	}>;
	private readonly codec: ParquetCodec;
	private readonly maxBytes: number | null;
	private readonly decoder = new TextDecoder();

	constructor(
		files: FileUploads,
		model: Model,
		compression: Compression | null,
		maxBytes: number | null,
	) {
		this.files = files;
		this.columns = PARQUET_COLUMNS[model];
		this.codec = compression ?? "uncompressed";
		this.maxBytes = maxBytes;
	}

	private open(): ParquetWriter {
		this.writer ??= new ParquetWriter(this.columns, {
			codec: this.codec,
			...(this.maxBytes === null
				? {}
				: { rowGroupBytes: Math.min(16 * 1024 * 1024, this.maxBytes) }),
		});
		return this.writer;
	}

	/** Whole lines, as the stage holds them. */
	async write(lines: Uint8Array): Promise<void> {
		const rows = this.decoder
			.decode(lines)
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		const writer = this.open();
		const out = writer.write(rows);
		if (out.length > 0) await this.files.write(out);
		if (this.maxBytes !== null && writer.bytes >= this.maxBytes) await this.end();
	}

	/** The current file, its last row group and footer written, ended. */
	private async end(): Promise<void> {
		const writer = this.writer;
		this.writer = null;
		if (writer) await this.files.write(writer.finish());
		await this.files.close();
	}

	async close(): Promise<void> {
		await this.end();
	}

	async abort(): Promise<void> {
		this.writer = null;
		await this.files.abort();
	}
}

/** The destination's S3 client, its integration's key pair opened. */
async function clientFor(exported: BatchExport, deps: RunDeps): Promise<S3Client> {
	const config = exported.destination.config;
	const { accessKeyId, secretAccessKey, endpointUrl } = await deps.credentials(exported);
	const target: S3Target = {
		bucket: config.bucket_name,
		region: config.region,
		accessKeyId,
		secretAccessKey,
		...(exported.destination.type === "S3Compatible"
			? { endpointUrl, virtualHosted: config.use_virtual_style_addressing ?? false }
			: {}),
	};
	return new S3Client(target, deps.fetch, deps.now);
}

/** A run's bounds as PostHog's workflow inputs carry them: Python's `isoformat`. */
const boundsOf = (run: Run) => ({
	start: run.data_interval_start === null ? null : isoformat(run.data_interval_start),
	end: isoformat(run.data_interval_end),
});

/** A run's `n`th file's key, numbered: a split run's, or a page of everyone's. */
const numberedKey = (
	exported: BatchExport,
	run: Run,
	n: number,
	warn?: (message: string) => void,
) => {
	const config = exported.destination.config;
	const { start, end } = boundsOf(run);
	return objectKey({
		prefix: config.prefix,
		dataIntervalStart: start,
		dataIntervalEnd: end,
		model: exported.model,
		fileFormat: config.file_format,
		compression: config.compression ?? null,
		fileNumber: n,
		includeFileNumber: true,
		...(warn ? { warn } : {}),
	});
};

/**
 * The staged lines, streamed into the destination's files; what was written.
 * With `numbering`, a page of everyone's: its files numbered from `first`,
 * and no manifest, which the run writes once it has every page's.
 */
async function upload(
	exported: BatchExport,
	run: Run,
	stages: readonly string[],
	deps: RunDeps,
	log: (message: string) => Promise<void>,
	numbering?: { first: number },
): Promise<{ records: number; bytes: number; files: string[] }> {
	const config = exported.destination.config;
	// What was kept may be what PostHog kept, a format not written here.
	const format: string = config.file_format;
	if (format !== "JSONLines" && format !== "Parquet")
		throw new UnsupportedFileFormatError(
			`'${format}' is not a supported format for S3 batch exports.`,
		);
	const compression = config.compression ?? null;
	const parquet = format === "Parquet";
	const client = await clientFor(exported, deps);
	const split = config.max_file_size_mb !== null && config.max_file_size_mb !== undefined;
	const { start, end } = boundsOf(run);
	const files = new FileUploads(client, {
		keyOf: (n) =>
			numbering
				? numberedKey(exported, run, numbering.first + n, (message) => void log(message))
				: objectKey({
						prefix: config.prefix,
						dataIntervalStart: start,
						dataIntervalEnd: end,
						model: exported.model,
						fileFormat: format,
						compression,
						fileNumber: n,
						includeFileNumber: split,
						warn: (message) => void log(message),
					}),
		// Parquet compresses inside the file, and ends a file where a row group does.
		compression: parquet ? null : compression,
		maxBytes: split && !parquet ? (config.max_file_size_mb as number) * 1024 * 1024 : null,
		encryption:
			exported.destination.type === "AwsS3"
				? { encryption: config.encryption ?? null, kmsKeyId: config.kms_key_id ?? null }
				: {},
	});
	const sink = parquet
		? new ParquetFiles(
				files,
				exported.model,
				compression,
				split ? (config.max_file_size_mb as number) * 1024 * 1024 : null,
			)
		: files;
	let records = 0;
	try {
		for (const key of stages) {
			const object = await deps.stage.get(key);
			if (!object) throw new Error(`The staged rows at '${key}' are gone`);
			const reader = object.body.getReader();
			let carry = new Uint8Array(0);
			for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
				const joined = new Uint8Array(carry.length + chunk.value.length);
				joined.set(carry);
				joined.set(chunk.value, carry.length);
				// Whole lines only: a file ends at a row's end.
				const lastNewline = joined.lastIndexOf(10);
				if (lastNewline === -1) {
					carry = joined;
					continue;
				}
				const lines = joined.slice(0, lastNewline + 1);
				carry = joined.slice(lastNewline + 1);
				for (let at = lines.indexOf(10); at !== -1; at = lines.indexOf(10, at + 1)) records++;
				await sink.write(lines);
			}
			if (carry.length > 0) throw new Error(`The staged rows at '${key}' end mid-line`);
		}
		await sink.close();
	} catch (error) {
		await sink.abort();
		throw error;
	}
	if (split && !numbering && files.keys.length > 0) {
		await client.putObject(
			manifestKey(config.prefix, start, end, exported.model),
			JSON.stringify({ files: files.keys }),
			"application/json",
		);
	}
	return { records, bytes: files.bytes, files: files.keys };
}

/** The manifest of a run of everyone: its `count` files, numbered from 0, in order. */
async function writeManifest(
	exported: BatchExport,
	run: Run,
	count: number,
	deps: RunDeps,
): Promise<void> {
	const client = await clientFor(exported, deps);
	const { start, end } = boundsOf(run);
	await client.putObject(
		manifestKey(exported.destination.config.prefix, start, end, exported.model),
		JSON.stringify({
			files: Array.from({ length: count }, (_, n) => numberedKey(exported, run, n)),
		}),
		"application/json",
	);
}

/** What a run wrote, and staged. */
interface Written {
	records: number;
	bytes: number;
	files: number;
	staged: number;
}

/** A run of a window: its slices staged a step each, then uploaded in one. */
async function runWindow(
	steps: Steps,
	deps: RunDeps,
	params: RunParams,
	run: Run,
	exported: BatchExport,
	log: (message: string, level?: "info" | "warn" | "error") => Promise<void>,
	window: string,
): Promise<Written> {
	const slices = slicesOf(
		exported.interval,
		run.data_interval_start,
		run.data_interval_end,
		exported.model,
	);
	const stages: string[] = [];
	let staged = 0;
	for (const [n, [start, end]] of slices.entries()) {
		const key = stageKey(params, n);
		const written = await steps.do(
			`stage ${n}`,
			async () =>
				writeStage(deps.stage, key, linesOf(exported.model, await deps.read(exported, start, end))),
			{ kind: "stage", interval: exported.interval },
		);
		staged += written.records;
		if (written.records > 0) stages.push(key);
	}
	await steps.do("log staged", () =>
		log(
			`Batch exporting range ${window} - ${new Date(run.data_interval_end).toISOString()}: ${staged} records staged`,
		),
	);
	const result =
		staged === 0
			? { records: 0, bytes: 0, files: [] }
			: await steps.do(
					"upload",
					() => upload(exported, run, stages, deps, (message) => log(message, "warn")),
					{
						kind: "upload",
						interval: exported.interval,
					},
				);
	return { records: result.records, bytes: result.bytes, files: result.files.length, staged };
}

/**
 * A persons run from the beginning of time, a page of distinct ids at a
 * time: each page found and staged in one step, uploaded as files of its own
 * in the next, the next page after it; then a manifest of every file.
 */
async function runEveryone(
	steps: Steps,
	deps: RunDeps,
	params: RunParams,
	run: Run,
	exported: BatchExport,
	log: (message: string, level?: "info" | "warn" | "error") => Promise<void>,
): Promise<Written> {
	const size = deps.pageIds ?? PERSONS_PAGE_IDS;
	const written: Written = { records: 0, bytes: 0, files: 0, staged: 0 };
	let after: string | null = null;
	let pages = 0;
	for (let n = 0; ; n++) {
		const from: string | null = after;
		const page = await steps.do(
			`stage ${n}`,
			async () => {
				const bound = await deps.pageEnd(exported, from, size);
				if (bound.last === null) return { last: null, ids: 0, records: 0, bytes: 0 };
				const lines = linesOf(
					"persons",
					await deps.read(exported, null, run.data_interval_end, { after: from, last: bound.last }),
				);
				return {
					last: bound.last,
					ids: bound.ids,
					...(await writeStage(deps.stage, stageKey(params, n), lines)),
				};
			},
			{ kind: "stage", interval: exported.interval },
		);
		if (page.last === null) break;
		pages++;
		written.staged += page.records;
		if (page.records > 0) {
			const first = written.files;
			const uploaded = await steps.do(
				`upload ${n}`,
				() =>
					upload(exported, run, [stageKey(params, n)], deps, (message) => log(message, "warn"), {
						first,
					}),
				{ kind: "upload", interval: exported.interval },
			);
			written.records += uploaded.records;
			written.bytes += uploaded.bytes;
			written.files += uploaded.files.length;
		}
		after = page.last;
		if (page.ids < size) break;
	}
	await steps.do("log staged", () =>
		log(
			`Batch exporting range the beginning of time - ${new Date(run.data_interval_end).toISOString()}: ${written.staged} records staged in ${pages} page${pages === 1 ? "" : "s"}`,
		),
	);
	if (written.files > 0)
		await steps.do("manifest", () => writeManifest(exported, run, written.files, deps), {
			kind: "upload",
			interval: exported.interval,
		});
	return written;
}

/**
 * An error as PostHog writes it into a run's `latest_error`, cut to what a
 * run keeps (`keptText`): an S3-compatible server's `<Message>` is its own.
 */
const errorText = (error: unknown) =>
	keptText(error instanceof Error ? `${error.name}: ${error.message}` : String(error));

/** A run, in steps. */
export async function runBatchExport(
	steps: Steps,
	deps: RunDeps,
	params: RunParams,
): Promise<void> {
	const started = await steps.do("start", () => deps.object.start(params.runId));
	if (!started) return;
	const { run, exported } = started;
	const log = (message: string, level: "info" | "warn" | "error" = "info") =>
		deps.object.log(exported.id, run.id, level, message);
	const window =
		run.data_interval_start === null
			? "the beginning of time"
			: new Date(run.data_interval_start).toISOString();
	try {
		const result =
			run.data_interval_start === null && exported.model === "persons"
				? await runEveryone(steps, deps, params, run, exported, log)
				: await runWindow(steps, deps, params, run, exported, log, window);
		await steps.do("finish", async () => {
			await deps.object.finish(run.id, {
				status: "Completed",
				records_completed: result.records,
				bytes_exported: result.bytes,
			});
			await log(
				`Successfully finished exporting batch: ${result.records} records, ${result.bytes} bytes${result.files ? ` in ${result.files} file${result.files === 1 ? "" : "s"}` : ""}`,
			);
			await clearStage(deps.stage, stagePrefix(params));
		});
	} catch (error) {
		// The object logs the failure, as PostHog's `finish_batch_export_run` does.
		await steps.do("fail", async () => {
			await deps.object.finish(run.id, {
				status: retryable(error) ? "FailedRetryable" : "Failed",
				latest_error: errorText(error),
			});
			await clearStage(deps.stage, stagePrefix(params));
		});
	}
}
