/**
 * Stand-ins for what a run talks to: an S3 that checks every signature it
 * is sent and keeps what is uploaded, an R2 bucket in memory, a Workflow's
 * steps (each kept once it succeeds, retried where it throws), and the
 * batch exports object.
 */

import { signV4 } from "./s3.ts";
import type { RunObject, Steps } from "./run.ts";
import type { BatchExport, Run } from "./types.ts";

export const S3_CREDENTIALS = { accessKeyId: "key", secretAccessKey: "secret" };
export const S3_NOW = Date.UTC(2024, 0, 1);

/** An S3 at an endpoint, buckets by name. */
export function fakeS3(options: { failPart?: (n: number) => Response | null } = {}) {
	const objects = new Map<string, Uint8Array>();
	const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
	const aborted: string[] = [];
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const parsed = new URL(url);
		const headers = { ...(init.headers as Record<string, string>) };
		const { authorization, ...rest } = headers;
		const resigned = await signV4({
			method: init.method ?? "GET",
			url: parsed,
			headers: Object.fromEntries(
				Object.entries(rest).filter(
					([name]) => name !== "x-amz-date" && name !== "x-amz-content-sha256",
				),
			),
			payloadHash: rest["x-amz-content-sha256"] as string,
			region: "auto",
			...S3_CREDENTIALS,
			now: S3_NOW,
		});
		if (resigned.authorization !== authorization) {
			return new Response(
				"<Error><Code>SignatureDoesNotMatch</Code><Message>bad</Message></Error>",
				{ status: 403 },
			);
		}
		const [, bucket, ...path] = decodeURIComponent(parsed.pathname).split("/");
		const key = `${bucket}/${path.join("/")}`;
		const body = init.body ? new Uint8Array(init.body as Uint8Array) : new Uint8Array();
		const uploadId = parsed.searchParams.get("uploadId");
		if (init.method === "POST" && parsed.searchParams.has("uploads")) {
			const id = `upload-${uploads.size + aborted.length + objects.size + 1}`;
			uploads.set(id, { key, parts: new Map() });
			return new Response(
				`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
			);
		}
		if (init.method === "PUT" && uploadId) {
			const n = Number(parsed.searchParams.get("partNumber"));
			const failed = options.failPart?.(n);
			if (failed) return failed;
			uploads.get(uploadId)?.parts.set(n, body);
			return new Response(null, { headers: { etag: `"etag-${n}"` } });
		}
		if (init.method === "POST" && uploadId) {
			const upload = uploads.get(uploadId);
			if (!upload)
				return new Response("<Error><Code>NoSuchUpload</Code><Message>gone</Message></Error>", {
					status: 404,
				});
			const parts = [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([, part]) => part);
			const joined = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
			let at = 0;
			for (const part of parts) {
				joined.set(part, at);
				at += part.length;
			}
			objects.set(upload.key, joined);
			uploads.delete(uploadId);
			return new Response("<CompleteMultipartUploadResult/>");
		}
		if (init.method === "DELETE" && uploadId) {
			uploads.delete(uploadId);
			aborted.push(uploadId);
			return new Response(null, { status: 204 });
		}
		if (init.method === "PUT") {
			objects.set(key, body);
			return new Response(null);
		}
		return new Response("<Error><Code>NotImplemented</Code></Error>", { status: 501 });
	};
	return { objects, uploads, aborted, fetch };
}

/** The part of an R2 bucket a run uses, in memory. */
export function memoryBucket() {
	const objects = new Map<string, Uint8Array>();
	const encoder = new TextEncoder();
	const bytesOf = async (value: unknown): Promise<Uint8Array> =>
		typeof value === "string"
			? encoder.encode(value)
			: value instanceof Uint8Array
				? value
				: new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
	const bucket = {
		async put(key: string, value: unknown) {
			objects.set(key, await bytesOf(value));
			return {};
		},
		async get(key: string) {
			const bytes = objects.get(key);
			if (!bytes) return null;
			// Read back in chunks that split lines, as a stream would hand them.
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					for (let at = 0; at < bytes.length; at += 4093)
						controller.enqueue(bytes.slice(at, at + 4093));
					controller.close();
				},
			});
			return { body, text: async () => new TextDecoder().decode(bytes) };
		},
		async delete(key: string) {
			objects.delete(key);
		},
		async list(options: { prefix?: string }) {
			return {
				objects: [...objects.keys()]
					.filter((key) => key.startsWith(options.prefix ?? ""))
					.map((key) => ({ key })),
			};
		},
		async createMultipartUpload(key: string) {
			const parts: Uint8Array[] = [];
			return {
				async uploadPart(n: number, value: unknown) {
					parts[n - 1] = await bytesOf(value);
					return { partNumber: n, etag: `etag-${n}` };
				},
				async complete() {
					const joined = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
					let at = 0;
					for (const part of parts) {
						joined.set(part, at);
						at += part.length;
					}
					objects.set(key, joined);
					return {};
				},
				async abort() {},
			};
		},
	};
	return { objects, bucket: bucket as unknown as R2Bucket };
}

/** A Workflow's steps: each kept once it succeeds, tried up to three times. */
export function steps(): Steps & { names: string[] } {
	const kept = new Map<string, unknown>();
	const names: string[] = [];
	return {
		names,
		async do<T>(name: string, run: () => Promise<T>): Promise<T> {
			if (kept.has(name)) return kept.get(name) as T;
			let last: unknown;
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					const result = await run();
					kept.set(name, result);
					names.push(name);
					return result;
				} catch (error) {
					last = error;
				}
			}
			throw last;
		},
	};
}

/** The batch exports object, for one run. */
export function runObject(run: Run, exported: BatchExport) {
	const logs: { level: string; message: string }[] = [];
	const finished: Parameters<RunObject["finish"]>[1][] = [];
	const object: RunObject = {
		start: async () => ({ run: { ...run, status: "Running" }, exported }),
		finish: async (_id, change) => void finished.push(change),
		log: async (_exportId, _runId, level, message) => void logs.push({ level, message }),
	};
	return { object, logs, finished };
}
