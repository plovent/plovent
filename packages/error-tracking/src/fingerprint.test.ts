/**
 * The fingerprint, held to PostHog's: the golden values of
 * `rust/cymbal/tests/fingerprint_golden.rs` and the version tests of
 * `fingerprinting/mod.rs` at `6e7cc9f`. PostHog's goldens are `v1`'s, which
 * a project here never makes; they run on the same code with `v1`'s knobs,
 * so a change to the shared hashing shows.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Exception, parseException } from "./exceptions.ts";
import {
	automaticFingerprint,
	manualFingerprint,
	normalizeMessage,
	normalizeSource,
	type Strategy,
	V2,
} from "./fingerprint.ts";
import type { Frame } from "./frames.ts";

/** PostHog's `v1`, for its goldens: in-app frames, positions hashed, nothing normalized. */
const V1: Strategy = {
	allFrames: false,
	unresolvedLine: true,
	unresolvedColumn: true,
	normalize: false,
};

const ID = "00000000-0000-0000-0000-000000000000";

function frame(
	mangled: string,
	source: string | null,
	module: string | null,
	resolvedName: string | null,
	resolved: boolean,
	inApp: boolean,
	line: number | null,
	column: number | null,
): Frame {
	return {
		raw_id: "/0",
		mangled_name: mangled,
		...(line === null ? {} : { line }),
		...(column === null ? {} : { column }),
		...(source === null ? {} : { source }),
		...(module === null ? {} : { module }),
		in_app: inApp,
		...(resolvedName === null ? {} : { resolved_name: resolvedName }),
		lang: "javascript",
		resolved,
		synthetic: false,
		suspicious: false,
	};
}

const exception = (type: string, value: string, frames?: Frame[]): Exception => ({
	id: ID,
	type,
	value,
	...(frames ? { stacktrace: { type: "resolved" as const, frames } } : {}),
});

const FOO_BAR = [
	frame("foo", "http://example.com/alpha/foo.js", null, "bar", true, true, 10, 5),
	frame("bar", "http://example.com/bar.js", "app.module", "baz", true, true, 20, 15),
];

describe("fingerprint_golden.rs", () => {
	it("golden_no_stack", async () => {
		const got = await automaticFingerprint(
			[exception("TypeError", "Cannot read property 'foo' of undefined")],
			V1,
		);
		expect(got).toEqual({
			value:
				"2cb3f141543f0a80f04e8eede5c890e62baea0357447390eeffcdc6ea047470c76e266df76bdcdb8232e951701b3187942435e75ce384094b8ae192a867e8c61",
			record: [{ type: "exception", id: ID, pieces: ["Exception Type", "Exception Message"] }],
		});
	});

	it("golden_raw_stack_uses_type_and_message", async () => {
		const got = await automaticFingerprint(
			[
				{
					id: ID,
					type: "ReferenceError",
					value: "x is not defined",
					stacktrace: {
						type: "raw",
						frames: [
							{
								platform: "web:javascript",
								fn_name: "eF",
								source_url: "chunk-PGUQKT6S.js",
								location: { line: 64, column: 25112 },
								in_app: true,
								synthetic: false,
							},
						],
					},
				},
			],
			V1,
		);
		expect(got.value).toBe(
			"cfe0ff85d4b448eab8e16c928f8dac7b9758900752626b26e8e8bfc94c9974e8c3235b79c664518a933a6e099137eb2854c66644b582bb1c7eb66eb9d966df08",
		);
	});

	it("golden_all_resolved_in_app", async () => {
		const got = await automaticFingerprint(
			[exception("TypeError", "Cannot read property 'foo' of undefined", FOO_BAR)],
			V1,
		);
		expect(got.value).toBe(
			"d03a8ead4f42a8a315039e016979d6ded265ca61ebe08c5114b17626dc285f133e6a62b80d8122ff6b34198223f75bc4a682968b3608f97e9b341da4a1cc3dec",
		);
		expect(got.record).toEqual([
			{ type: "exception", id: ID, pieces: ["Exception Type"] },
			{ type: "frame", raw_id: "/0", pieces: ["Source file name", "Resolved function name"] },
			{
				type: "frame",
				raw_id: "/0",
				pieces: ["Source file name", "Module name", "Resolved function name"],
			},
		]);
	});

	it("golden_mixed_resolved_unresolved_ignores_unresolved", async () => {
		const got = await automaticFingerprint(
			[
				exception("TypeError", "Cannot read property 'foo' of undefined", [
					frame("foo", "http://example.com/alpha/foo.js", null, "bar", true, true, 10, 5),
					frame("xyz", null, null, null, false, true, 30, 25),
				]),
			],
			V1,
		);
		expect(got.value).toBe(
			"6e90a17bb9377cf9a1c0da2d7d232684d83a3cbcdc5aa274446ac29a8a2fbf183ae1a46a398893e9f7e13c19725b3a0c5106458955849d901b1f9802974a15e0",
		);
	});

	it("golden_no_resolved_frames_uses_all_in_app", async () => {
		const got = await automaticFingerprint(
			[
				exception("TypeError", "Cannot read property 'foo' of undefined", [
					frame("foo", "http://example.com/alpha/foo.js", null, null, false, true, 10, 5),
					frame("xyz", null, null, null, false, true, 30, 25),
				]),
			],
			V1,
		);
		expect(got).toEqual({
			value:
				"3d5a74c21354d860d03b40d21a26f77cd818977efe11d4c27a082f2d3f030199f45d95841480b3ccee1376ed27f0bfa6426ef28227a469c3a67570b3edd87ded",
			record: [
				{ type: "exception", id: ID, pieces: ["Exception Type"] },
				{
					type: "frame",
					raw_id: "/0",
					pieces: [
						"Source file name",
						"Mangled function name",
						"Line number",
						"Column number",
						"Language",
					],
				},
				{
					type: "frame",
					raw_id: "/0",
					pieces: ["Mangled function name", "Line number", "Column number", "Language"],
				},
			],
		});
	});

	it("golden_no_in_app_frames_uses_first_frame", async () => {
		const got = await automaticFingerprint(
			[
				exception("TypeError", "Cannot read property 'foo' of undefined", [
					frame("vendor_a", "http://example.com/vendor.js", null, "vendorA", true, false, 1, 2),
					frame("vendor_b", "http://example.com/vendor.js", null, "vendorB", true, false, 3, 4),
				]),
			],
			V1,
		);
		expect(got.value).toBe(
			"1788821bac39fa21171ae3e767263fb24ebb6c5d76298f47de8c4b64d165db44a26600e7c9b3b089ab3cb62b0c4d46e1be01f8963040d4016c266478194789aa",
		);
	});

	it("golden_chained_exceptions", async () => {
		const got = await automaticFingerprint(
			[
				exception("WrapperError", "wrapped", [
					frame("outer", "http://example.com/outer.js", null, "outerFn", true, true, 1, 1),
				]),
				exception("RootError", "root cause"),
			],
			V1,
		);
		expect(got.value).toBe(
			"6eee563d6d6696de053d8e06bbe9730ba056cf8778441bb38565daf10750791fc241e64de2c3a990b4381b9ff9ee5c89533348f258d736b13b14157134989226",
		);
	});

	it("golden_static_raw_ch_exception_list", async () => {
		const event = JSON.parse(
			readFileSync(
				new URL("./fixtures/raw_ch_exception_list.json", import.meta.url).pathname,
				"utf8",
			),
		) as { uuid: string; properties: string };
		const parsed = parseException(event.uuid, JSON.parse(event.properties));
		if ("error" in parsed) throw new Error(parsed.error);
		// Read as the golden reads it: no ids, which only processing gives.
		const exceptions = parsed.exceptions.map(({ id: _id, ...rest }) => rest);
		const got = await automaticFingerprint(exceptions, V1);
		expect(got).toEqual({
			value:
				"51e4786f1a486b004f9a1f023074954722e48cca7f9205f11c0c851639e0247956209ad8cb2eb31c0809cd4eeaee1da7035b3f44e25575a9c0f1f2413b5c353b",
			record: [{ type: "exception", id: null, pieces: ["Exception Type", "Exception Message"] }],
		});
	});
});

describe("fingerprinting/mod.rs: v2", () => {
	const value = async (strategy: Strategy, exceptions: Exception[]) =>
		(await automaticFingerprint(exceptions, strategy)).value;
	const at = (
		mangled: string,
		source: string | null,
		resolvedName: string | null,
		resolved: boolean,
		inApp: boolean,
		line: number | null,
	) =>
		frame(
			mangled,
			source,
			null,
			resolvedName,
			resolved,
			inApp,
			line,
			line === null ? null : line + 1,
		);

	it("versions_match_the_research_implementation", async () => {
		expect(
			await value(V2, [exception("TypeError", "Cannot read property 'foo' of undefined", FOO_BAR)]),
		).toBe(
			"444724bab3c0330331620497546290eff34b8cfe5363dcf938fc92ab80baff082a3616472e02ffadcb657cd7bdb211fbd9e1dcb04f2aae33e77c5c54e4835820",
		);
	});

	it("v2_hashes_every_chain_entry", async () => {
		const chain = (wrapper: string) => [
			exception("WrapperError", wrapper),
			exception("RootError", "root cause"),
		];
		expect(await value(V2, chain("wrapped: attempt A"))).not.toBe(
			await value(V2, chain("wrapped: attempt B")),
		);
		expect(await value(V2, chain("wrapped: attempt 12"))).toBe(
			await value(V2, chain("wrapped: attempt 47")),
		);
	});

	it("v2_is_stable_when_in_app_flag_flips", async () => {
		const stack = (inApp: boolean) => [
			exception("Error", "boom", [
				at("connect", "connection.py", null, false, true, null),
				at("retry", "retry.py", null, false, inApp, null),
			]),
		];
		expect(await value(V1, stack(true))).not.toBe(await value(V1, stack(false)));
		expect(await value(V2, stack(true))).toBe(await value(V2, stack(false)));
	});

	it("v2_ignores_unresolved_line_drift", async () => {
		const atLine = (line: number) => [
			exception("Error", "boom", [at("connect", "connection.py", null, false, true, line)]),
		];
		expect(await value(V1, atLine(378))).not.toBe(await value(V1, atLine(698)));
		expect(await value(V2, atLine(378))).toBe(await value(V2, atLine(698)));
	});

	it("v2_normalizes_volatile_source_paths", async () => {
		const cases: Array<[string, string]> = [
			["http://x.com/app.js?v=abc123", "http://x.com/app.js?v=def456"],
			["chunk-PGUQKT6S.js", "chunk-Z9XW4B2Q.js"],
			["/static/chunk-SURMLCAQ.js", "/static/chunk-DJSITZHL.js"],
			["/data/app/8CC63366-D88D/bundle.js", "/data/app/A4CD3A3C-8BE6/bundle.js"],
		];
		for (const [a, b] of cases) {
			const withSource = (source: string) => [
				exception("Error", "boom", [at("foo", source, "foo", true, true, 1)]),
			];
			expect(await value(V1, withSource(a)), `v1 splits ${a}`).not.toBe(
				await value(V1, withSource(b)),
			);
			expect(await value(V2, withSource(a)), `v2 merges ${a}`).toBe(await value(V2, withSource(b)));
		}
		expect([
			normalizeSource("chunk-PGUQKT6S.js"),
			normalizeSource("/static/chunk-SURMLCAQ.js"),
		]).toEqual(["chunk-*.js", "chunk-*.js"]);
		expect(normalizeSource("/data/app/8CC63366-D88D/bundle.js")).toBe("bundle.js");
	});

	it("v2_does_not_mask_dotted_module_names_as_chunks", async () => {
		const withModule = (module: string) => [
			exception("Error", "boom", [frame("execute", null, module, "execute", true, true, 1, 2)]),
		];
		expect(await value(V2, withModule("sqlalchemy2.orm"))).not.toBe(
			await value(V2, withModule("customlib2.orm")),
		);
	});

	it("v2_masks_dynamic_message_tokens", async () => {
		const cases: Array<[string, string]> = [
			["timeout after 30s (attempt 2)", "timeout after 45.5s (attempt 7)"],
			["cannot read 'userName'", "cannot read 'accountId'"],
			[
				"session 8cc63366-d88d-41d6-9c39-5c0824fcc036 expired",
				"session a4cd3a3c-8be6-4f3f-93af-7e94d24e78bb expired",
			],
		];
		for (const [a, b] of cases) {
			expect(await value(V1, [exception("Error", a)])).not.toBe(
				await value(V1, [exception("Error", b)]),
			);
			expect(await value(V2, [exception("Error", a)])).toBe(
				await value(V2, [exception("Error", b)]),
			);
		}
		expect(normalizeMessage("session 8cc63366-d88d-41d6-9c39-5c0824fcc036 expired")).toBe(
			"session * expired",
		);
		// Rust's `\d` is any Unicode digit.
		expect(normalizeMessage("retry ٣ of ٥")).toBe("retry # of #");
		expect(Array.from(normalizeMessage("é".repeat(300))).length).toBe(200);
	});
});

describe("stages/grouping/fingerprint.rs: the client's own", () => {
	it("kept as sent up to 64 bytes, hashed past them", async () => {
		expect(await manualFingerprint("short")).toEqual({
			value: "short",
			record: [{ type: "manual" }],
		});
		expect((await manualFingerprint("x".repeat(64))).value).toBe("x".repeat(64));
		expect((await manualFingerprint("x".repeat(65))).value).toMatch(/^[0-9a-f]{128}$/);
		// Bytes, not characters: 33 two-byte characters are 66.
		expect((await manualFingerprint("é".repeat(33))).value).toMatch(/^[0-9a-f]{128}$/);
	});
});
