/**
 * Frames from compiled platforms, Hermes, Java, Apple and native, as cymbal
 * resolves them without their symbol files (`langs/{hermes,java,apple,
 * native}.rs` at `6e7cc9f`), held to the tests there that do not need a
 * symbol file: their ids, the frames passed through, and the failures.
 * Hermes frames resolved through their maps are in `hermes.test.ts`.
 */

import { describe, expect, it } from "vitest";
import type { DebugImage } from "./exceptions.ts";
import {
	debugIdOf,
	type Frame,
	parseHexAddress,
	rawFrameHash,
	readRawFrame,
	resolveFrame,
	type SourceMapResolver,
} from "./frames.ts";
import { processExceptions } from "./process.ts";
import { memoryIssueStore } from "./store.ts";

const image = (debugId: string, addr: bigint): DebugImage => ({
	debug_id: debugId,
	image_addr: `0x${addr.toString(16)}`,
	image_vmaddr: null,
	image_size: 0x10000,
	code_file: null,
	type: null,
	arch: null,
});

/** Nothing uploaded, or these chunk ids. */
const resolver = (uploaded: string[] = []): SourceMapResolver => ({
	resolve: async () => ({ kind: "other", message: "unused" }),
	uploaded: async (id) => uploaded.includes(id),
});

const frameOf = async (
	raw: Record<string, unknown>,
	images: DebugImage[] = [],
	uploaded: string[] = [],
): Promise<Frame> => {
	const [one] = await resolveFrame(readRawFrame(raw), resolver(uploaded), undefined, images);
	return (one as { frame: Frame }).frame;
};

describe("addresses (`native.rs`)", () => {
	it("parses hex addresses, `0x` or not, trimmed", () => {
		expect(parseHexAddress("0x100000000")).toBe(0x100000000n);
		expect(parseHexAddress("0X100000000")).toBe(0x100000000n);
		expect(parseHexAddress("100000000")).toBe(0x100000000n);
		expect(parseHexAddress("deadbeef")).toBe(0xdeadbeefn);
		expect(parseHexAddress("  0x100000000  ")).toBe(0x100000000n);
		expect(parseHexAddress("not_hex")).toBeUndefined();
		expect(parseHexAddress("0xGGGG")).toBeUndefined();
	});

	it("finds a frame's image by its own address, else by range; else none", () => {
		const images = [image("other-uuid", 0x200000000n), image("matching-uuid", 0x100000000n)];
		const at = (instruction: string, imageAddr?: string) =>
			debugIdOf(
				{ instruction_addr: instruction, ...(imageAddr ? { image_addr: imageAddr } : {}) },
				images,
			);
		expect(at("0x100004000", "0x100000000")).toBe("matching-uuid");
		expect(at("0x100004000")).toBe("matching-uuid");
		expect(at("0x300000000")).toBeUndefined();
	});

	it("test_native_frame_id_stable_across_aslr_slides", async () => {
		const at = (instruction: bigint, base: bigint) =>
			readRawFrame({
				platform: "native",
				instruction_addr: `0x${instruction.toString(16)}`,
				image_addr: `0x${base.toString(16)}`,
				lang: "rust",
				module: "my_service",
			});
		const a = at(0x100004000n, 0x100000000n);
		const b = at(0x104f04000n, 0x104f00000n);
		expect(await rawFrameHash(a, [image("build-1", 0x100000000n)])).toBe(
			await rawFrameHash(b, [image("build-1", 0x104f00000n)]),
		);
		expect(await rawFrameHash(a)).not.toBe(await rawFrameHash(b));
	});

	it("test_native_frame_id_distinguishes_inline_members", async () => {
		const physical = {
			platform: "native",
			instruction_addr: "0x100004000",
			image_addr: "0x100000000",
			function: "recurse",
			filename: "src/lib.rs",
			lineno: 12,
		};
		expect(await rawFrameHash(readRawFrame(physical))).not.toBe(
			await rawFrameHash(readRawFrame({ ...physical, inline: true })),
		);
	});
});

describe("native frames", () => {
	it("test_native_frames_without_address_pass_through", async () => {
		const frame = await frameOf({
			platform: "native",
			lang: "rust",
			module: "checkout_service",
			function: "checkout::submit",
			filename: "src/checkout.rs",
			lineno: 42,
			client_resolved: true,
		});
		expect(frame).toMatchObject({
			resolved: true,
			resolved_name: "checkout::submit",
			source: "src/checkout.rs",
			line: 42,
			lang: "rust",
		});
	});

	it("lang_for_maps_source_extensions", async () => {
		const lang = async (filename?: string) =>
			(
				await frameOf({
					platform: "native",
					lang: "rust",
					function: "f",
					...(filename ? { filename } : {}),
				})
			).lang;
		expect(await lang("src/main.rs")).toBe("rust");
		expect(await lang("foo.c")).toBe("c");
		expect(await lang("foo.cpp")).toBe("cpp");
		expect(await lang("foo.hpp")).toBe("cpp");
		expect(await lang("foo.hh")).toBe("cpp");
		expect(await lang("foo.hxx")).toBe("cpp");
		expect(await lang("foo.h")).toBe("c");
		expect(await lang("README")).toBe("rust");
		expect(await lang()).toBe("rust");
	});

	it("an address without its debug file fails, the library's frames out of the app", async () => {
		const images = [image("build-1", 0x100000000n)];
		const missing = await frameOf(
			{
				platform: "rust",
				instruction_addr: "0x100004000",
				image_addr: "0x100000000",
				module: "serde_json",
				function: "_ZN10serde_json2de5parse17h0123456789abcdefE",
				filename:
					"/home/me/.cargo/registry/src/index.crates.io-6f17d22bba15001f/serde_json-1.0/src/de.rs",
			},
			images,
		);
		expect(missing).toMatchObject({
			resolved: false,
			resolve_failure: "No debug symbols uploaded for debug_id: build-1",
			in_app: false,
			lang: "rust",
			resolved_name: "_ZN10serde_json2de5parse17h0123456789abcdefE",
		});
		const unmatched = await frameOf({
			platform: "native",
			instruction_addr: "0x300000000",
			module: "libsystem_kernel",
			image_addr: "0x7ff800000",
		});
		expect(unmatched).toMatchObject({
			resolve_failure: "No matching debug image found for frame",
			source: "libsystem_kernel +0x7ff800000",
		});
	});
});

describe("Apple frames", () => {
	it("fail without their dSYM, a system framework's out of the app and named by its image", async () => {
		const images = [image("dsym-1", 0x104f00000n)];
		const app = await frameOf(
			{
				platform: "apple",
				instruction_addr: "0x104f04000",
				image_addr: "0x104f00000",
				module: "MyApp",
				function: "main",
			},
			images,
		);
		expect(app).toMatchObject({
			resolved: false,
			resolve_failure: "No dSYM uploaded for debug_id: dsym-1",
			in_app: true,
			lang: "swift",
			source: "MyApp +0x104f00000",
			resolved_name: "main",
		});
		const system = await frameOf({ platform: "apple", module: "UIKitCore", function: "x" });
		expect(system).toMatchObject({
			in_app: false,
			resolve_failure: "Invalid address format: missing instruction_addr",
		});
		expect(
			(
				await frameOf(
					{
						platform: "apple",
						instruction_addr: "0x104f04000",
						image_addr: "0x104f00000",
						module: "MyApp",
					},
					images,
					["dsym-1"],
				)
			).resolve_failure,
		).toBe("Failed to parse dSYM: dSYMs are not read here");
	});
});

describe("Hermes frames (`hermes.rs`)", () => {
	it("fail on line 1 without a chunk id, or without its map", async () => {
		const raw = {
			platform: "hermes",
			filename: "index.android.bundle",
			function: "onPress",
			colno: 11940,
		};
		expect(await frameOf(raw)).toMatchObject({
			mangled_name: "onPress",
			line: 1,
			column: 11940,
			source: "index.android.bundle",
			lang: "javascript",
			resolved: false,
			resolve_failure: "No chunk id sent with frame",
			junk_drawer: {
				raw_frame: { colno: 11940, filename: "index.android.bundle", function: "onPress" },
			},
		});
		expect((await frameOf({ ...raw, chunkId: "rn-1" })).resolve_failure).toBe(
			"No sourcemap uploaded for chunk id: rn-1",
		);
	});
});

describe("Java frames (`java.rs`)", () => {
	const raw = (module: string, inApp: boolean, mapId?: string): Record<string, unknown> => ({
		platform: "java",
		filename: "MainActivity.kt",
		function: "onCreate",
		lineno: 42,
		module,
		in_app: inApp,
		...(mapId ? { map_id: mapId } : {}),
	});

	it("map_id_less_frames_pass_through_without_lookup", async () => {
		for (const one of [raw("com.example.App", true), raw("java.lang.Thread", false)]) {
			const frame = await frameOf(one);
			expect(frame).toMatchObject({
				resolved: true,
				mangled_name: "onCreate",
				module: one.module,
				source: "MainActivity.kt",
				line: 42,
				lang: "java",
				in_app: one.in_app,
			});
			expect(frame).not.toHaveProperty("resolve_failure");
			// Not set, as cymbal leaves it, so its fingerprint is the failure frame's.
			expect(frame).not.toHaveProperty("resolved_name");
		}
	});

	it("map_id_with_missing_mapping_still_fails", async () => {
		const frame = await frameOf(raw("a1.d", false, "com.posthog.android.sample@3.0+3"));
		expect(frame).toMatchObject({
			resolved: false,
			resolve_failure: "No proguard map uploaded for id: com.posthog.android.sample@3.0+3",
		});
		expect(frame).not.toHaveProperty("resolved_name");
	});

	it("map_id_changes_the_frame_id; bytes_cannot_shift_across_field_boundaries; ids are tagged", async () => {
		const id = (fields: Record<string, unknown>) => rawFrameHash(readRawFrame(fields));
		expect(await id(raw("a1.d", false))).not.toBe(await id(raw("a1.d", false, "release")));
		expect(await id(raw("a1.d", false, "release"))).not.toBe(await id(raw("a1.drelease", false)));
		const { filename: _filename, ...noFile } = raw("a1.d", false);
		expect(await id(noFile)).not.toBe(await id({ ...noFile, filename: "" }));
		const { lineno: _lineno, ...noLine } = raw("a1.d", false);
		expect(await id(noLine)).not.toBe(await id({ ...noLine, lineno: 0 }));
		expect(await id(raw("a1.d", false, "com.posthog.android.sample@3.0+3"))).toMatch(
			/^java-v2:[0-9a-f]{128}$/u,
		);
	});

	it("pass_through_carries_source_context", async () => {
		const [one] = await resolveFrame(
			readRawFrame({
				platform: "java",
				module: "com.acme.billing.InvoiceService",
				function: "charge",
				filename: "InvoiceService.java",
				lineno: 42,
				in_app: true,
				pre_context: ["  void charge() {", "    validate();"],
				context_line: "    throw new IllegalStateException();",
				post_context: ["  }"],
			}),
			resolver(),
		);
		expect(one?.context).toEqual({
			before: [
				{ number: 41, line: "    validate();" },
				{ number: 40, line: "  void charge() {" },
			],
			line: { number: 42, line: "    throw new IllegalStateException();" },
			after: [{ number: 43, line: "  }" }],
		});
	});
});

describe("their events", () => {
	it("group into issues, where they were stored as sent before", async () => {
		const store = memoryIssueStore();
		const NOW = Date.parse("2026-10-02T12:00:00Z");
		const frames: Array<Record<string, unknown>> = [
			{
				platform: "hermes",
				filename: "index.android.bundle",
				function: "onPress",
				colno: 11940,
				chunkId: "rn-1",
			},
			{ platform: "java", function: "run", module: "java.lang.Thread", lineno: 1, in_app: false },
		];
		const [one] = await processExceptions(
			[
				{
					uuid: "0192d0a8-0000-7000-8000-0000000000d1",
					timestamp: NOW,
					properties: {
						$exception_list: [
							{ type: "Error", value: "boom", stacktrace: { type: "raw", frames } },
						],
					},
				},
			],
			{ rules: [], resolver: resolver(), link: (items) => store.link(items, NOW), now: NOW },
		);
		expect(one?.kind).toBe("processed");
		const resolved = (
			one as unknown as {
				properties: { $exception_list: Array<{ stacktrace: { frames: Frame[] } }> };
			}
		).properties.$exception_list[0]?.stacktrace.frames;
		expect(resolved?.map((frame) => frame.lang)).toEqual(["javascript", "java"]);
	});
});
