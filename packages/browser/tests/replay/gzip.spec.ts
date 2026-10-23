/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/__tests__/gzip.spec.ts.
 *
 * Changed for Plovent: `isGzipData` and `isGzipRequest` are not ported, so
 * neither are their cases; and the compressed output is held to fflate's
 * inflation of it rather than to Node's own gzip, since this package's tests
 * do not reach Node's modules. A stand-in CompressionStream is a function, not
 * an arrow, since Vitest 4 constructs only those.
 */

import { gunzipSync, strFromU8 } from "fflate";
import {
	gzipCompress,
	isGzipSupported,
	isNativeAsyncGzipError,
	isNativeAsyncGzipReadError,
} from "../../src/replay/gzip.ts";

const RANDOM_TEST_INPUT = JSON.stringify({
	abc: Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16))),
	def: Array.from(globalThis.crypto.getRandomValues(new Uint8Array(64))),
});
const API_TEST_INPUT = JSON.stringify({
	api_key: "TEST_API_KEY",
	batch: [
		{
			event: "custom-event",
			distinct_id: "user-distinct-id",
			properties: {
				$lib: "posthog-core-tests",
				$lib_version: "2.0.0-alpha",
				$session_id: "session.id",
			},
			timestamp: new Date().toISOString(),
			uuid: globalThis.crypto.randomUUID(),
		},
	],
	sent_at: new Date().toISOString(),
});

const inflate = async (blob: Blob): Promise<string> =>
	strFromU8(gunzipSync(new Uint8Array(await blob.arrayBuffer())));

describe("gzip", () => {
	describe("isGzipSupported", () => {
		it("should return true if CompressStream exists", () => {
			expect(globalThis.CompressionStream).toBeDefined();
			expect(isGzipSupported()).toBe(true);
		});
		it.each([
			[
				"CompressionStream",
				() => {
					const CompressionStream = globalThis.CompressionStream;
					delete (globalThis as any).CompressionStream;
					return () => ((globalThis as any).CompressionStream = CompressionStream);
				},
			],
			[
				"TextEncoder",
				() => {
					const TextEncoder = globalThis.TextEncoder;
					delete (globalThis as any).TextEncoder;
					return () => ((globalThis as any).TextEncoder = TextEncoder);
				},
			],
			[
				"Response.blob",
				() => {
					const blob = globalThis.Response.prototype.blob;
					delete (globalThis.Response.prototype as any).blob;
					return () => ((globalThis.Response.prototype as any).blob = blob);
				},
			],
		])("should return false if %s not available", (_name, removeDependency) => {
			const restoreDependency = removeDependency();
			try {
				expect(isGzipSupported()).toBe(false);
			} finally {
				restoreDependency();
			}
		});
	});

	describe("isNativeAsyncGzipReadError", () => {
		it("returns true for NotReadableError", () => {
			expect(isNativeAsyncGzipReadError({ name: "NotReadableError" })).toBe(true);
			expect(isNativeAsyncGzipError({ name: "NotReadableError" })).toBe(true);
		});

		it("returns true for native gzip validation errors", () => {
			expect(isNativeAsyncGzipReadError({ name: "NativeGzipValidationError" })).toBe(false);
			expect(isNativeAsyncGzipError({ name: "NativeGzipValidationError" })).toBe(true);
		});

		it("returns false for other errors", () => {
			expect(isNativeAsyncGzipReadError({ name: "TypeError" })).toBe(false);
			expect(isNativeAsyncGzipError({ name: "TypeError" })).toBe(false);
			expect(isNativeAsyncGzipReadError(null)).toBe(false);
			expect(isNativeAsyncGzipError(null)).toBe(false);
		});
	});

	describe("gzipCompress", () => {
		it("rethrows errors when requested", async () => {
			const CompressionStream = globalThis.CompressionStream;
			delete (globalThis as any).CompressionStream;
			try {
				await expect(gzipCompress(RANDOM_TEST_INPUT, false, { rethrow: true })).rejects.toThrow();
			} finally {
				(globalThis as any).CompressionStream = CompressionStream;
			}
		});

		it("returns null on failure unless asked to rethrow", async () => {
			const CompressionStream = globalThis.CompressionStream;
			delete (globalThis as any).CompressionStream;
			try {
				await expect(gzipCompress(RANDOM_TEST_INPUT, false)).resolves.toBeNull();
			} finally {
				(globalThis as any).CompressionStream = CompressionStream;
			}
		});

		it("does not read input using Blob.stream", async () => {
			const blobStream = Blob.prototype.stream;
			Blob.prototype.stream = vi.fn(() => {
				throw new Error("Blob.stream should not be used");
			});
			try {
				const compressed = await gzipCompress(API_TEST_INPUT, false, { rethrow: true });
				expect(compressed).not.toBe(null);
			} finally {
				Blob.prototype.stream = blobStream;
			}
		});

		it("aborts the compression writer when writing input fails", async () => {
			const CompressionStream = globalThis.CompressionStream;
			const writeError = new Error("write failed");
			const abort = vi.fn(() => Promise.resolve());
			(globalThis as any).CompressionStream = vi.fn(function () {
				return {
					writable: {
						getWriter: () => ({
							write: () => Promise.reject(writeError),
							close: vi.fn(),
							abort,
						}),
					},
					readable: new ReadableStream(),
				};
			});
			try {
				await expect(gzipCompress(API_TEST_INPUT, false, { rethrow: true })).rejects.toBe(
					writeError,
				);
				expect(abort).toHaveBeenCalledWith(writeError);
			} finally {
				(globalThis as any).CompressionStream = CompressionStream;
			}
		});

		it("rejects malformed native gzip output when no stream error is thrown", async () => {
			const CompressionStream = globalThis.CompressionStream;
			(globalThis as any).CompressionStream = vi.fn(function () {
				return {
					writable: {
						getWriter: () => ({
							write: vi.fn(() => Promise.resolve()),
							close: vi.fn(() => Promise.resolve()),
							abort: vi.fn(() => Promise.resolve()),
						}),
					},
					readable: new ReadableStream({
						start(controller) {
							controller.enqueue(new Uint8Array([1, 2, 3, 4]));
							controller.close();
						},
					}),
				};
			});
			try {
				await expect(gzipCompress(API_TEST_INPUT, false, { rethrow: true })).rejects.toHaveProperty(
					"name",
					"NativeGzipValidationError",
				);
			} finally {
				(globalThis as any).CompressionStream = CompressionStream;
			}
		});

		it.each([
			["random data", RANDOM_TEST_INPUT],
			["a mock request", API_TEST_INPUT],
		])("compresses %s to gzip that inflates back to it", async (_name, input) => {
			const compressed = await gzipCompress(input);
			expect(compressed).not.toBe(null);
			expect(await inflate(compressed!)).toBe(input);
		});
	});
});
