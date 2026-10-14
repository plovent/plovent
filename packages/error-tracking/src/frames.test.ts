/**
 * Frames, held to PostHog's: the snapshots `event__resolves_javascript_raw_frames`
 * and `event__resolves_python_raw_frames`, `tests/types.rs`, and the
 * language modules' own tests (`langs/{js,node,python}.rs`), at `6e7cc9f`.
 * The fixtures are PostHog's (`rust/cymbal/tests/static`).
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	type FrameContexts,
	parseException,
	resolveExceptions,
	truncateWithEllipsis,
} from "./exceptions.ts";
import {
	jsDependency,
	NO_SOURCE_MAPS,
	type RawFrame,
	readRawFrame,
	resolveFrame,
	sanitizeLong,
	scriptUrl,
} from "./frames.ts";
import { sha512Hex, u32be } from "./hash.ts";

const fixture = (name: string) =>
	JSON.parse(
		readFileSync(new URL(`./fixtures/${name}`, import.meta.url).pathname, "utf8"),
	) as Record<string, unknown>;

async function resolvedOf(properties: Record<string, unknown>, contexts?: FrameContexts) {
	const parsed = parseException("019295b1-519f-71a6-aacf-c97b5db73696", properties);
	if ("error" in parsed) throw new Error(parsed.error);
	return resolveExceptions(parsed.exceptions, NO_SOURCE_MAPS, contexts);
}

describe("event.rs: resolved frames", () => {
	it("resolves_javascript_raw_frames: a frame without a column is unminified", async () => {
		const [exception] = await resolvedOf(
			(fixture("event_javascript.json") as { properties: Record<string, unknown> }).properties,
		);
		const raw = {
			raw_id:
				"2c9fcb311eaf187f8c0d5cec46b66471a73b2ff003bbaf6c7170f03d141b4d4f8d3f76232ac201259ea81d22fcde989ddd6dd98c53f4d461420965e66009afaf/0",
			mangled_name: "onClick",
			in_app: true,
			resolved_name: "onClick",
			lang: "javascript",
			resolved: true,
			synthetic: false,
			suspicious: false,
			junk_drawer: {
				raw_frame: { filename: "main.js", function: "onClick", in_app: true, synthetic: false },
			},
		};
		expect(exception?.stacktrace).toEqual({ type: "resolved", frames: [raw, raw] });
		expect([exception?.type, exception?.value]).toEqual(["CustomError", "Custom error message"]);
	});

	it("resolves_python_raw_frames", async () => {
		const [exception] = await resolvedOf(
			(fixture("event_python.json") as { properties: Record<string, unknown> }).properties,
		);
		expect(exception?.stacktrace).toEqual({
			type: "resolved",
			frames: [
				{
					raw_id:
						"2375ee94d027b45da7088eb8f0fede5d755838eb40b39351e0f27f6258cb89e2a4297a35bf4463b4cf89c33925ab5553826762e69abaf066b072c5192ba1157e/0",
					mangled_name: "create_database",
					line: 14,
					source: "main.py",
					module: "testing",
					in_app: false,
					resolved_name: "create_database",
					lang: "python",
					resolved: true,
					synthetic: false,
					suspicious: false,
				},
				{
					raw_id:
						"8ded6c9d7e6735556f474a70059a7d8cdc4f9265f60065b9ee1b71e7bd58e14ba68d6e58760e858952a6044be2b57ead6dd0b8c2aba7f4498bfbade78f414d99/0",
					mangled_name: "migrate_database",
					line: 14,
					source: "main.py",
					module: "testing",
					in_app: false,
					resolved_name: "migrate_database",
					lang: "python",
					resolved: true,
					synthetic: false,
					suspicious: false,
				},
			],
		});
	});

	it("a web frame's id is its function, position and URL: the snapshot's `onClick 14 10 main.js`", async () => {
		expect(await sha512Hex(["onClick", "14", "10", "main.js"])).toMatch(/^cceb91e8/);
		const [resolved] = await resolveFrame(
			readRawFrame({
				platform: "web:javascript",
				function: "onClick",
				filename: "main.js",
				lineno: 14,
				colno: 10,
			}),
			NO_SOURCE_MAPS,
		);
		expect(resolved?.frame.raw_id).toMatch(/^cceb91e8/);
	});
});

describe("tests/types.rs", () => {
	it("it_deserialises_error_props: the raw capture payload", async () => {
		const event = fixture("raw_ch_exception_list.json") as { properties: string };
		const parsed = parseException("x", JSON.parse(event.properties));
		if ("error" in parsed) throw new Error(parsed.error);
		const [exception] = parsed.exceptions;
		expect([exception?.type, exception?.value, exception?.mechanism]).toEqual([
			"UnhandledRejection",
			"Unexpected usage",
			{ handled: false, synthetic: false },
		]);
		const frames = exception?.stacktrace?.frames as RawFrame[];
		expect(frames.length).toBe(2);
		expect(frames[0]).toMatchObject({
			platform: "web:javascript",
			source_url: "https://app-static.eu.posthog.com/static/chunk-PGUQKT6S.js",
			fn_name: "?",
			in_app: true,
			location: { line: 64, column: 25112 },
		});
		expect(frames[1]).toMatchObject({
			fn_name: "n.loadForeignModule",
			location: { line: 64, column: 15003 },
		});
	});

	it("python_exceptions: 31 frames", async () => {
		const resolved = await resolvedOf(fixture("python_err_props.json"));
		expect(
			resolved.flatMap((one) => (one.stacktrace?.type === "resolved" ? one.stacktrace.frames : []))
				.length,
		).toBe(31);
	});

	it("node_exceptions: the context lines, in display order", async () => {
		const contexts: FrameContexts = new Map();
		const resolved = await resolvedOf(fixture("node_err_props.json"), contexts);
		const frames = resolved.flatMap((one) =>
			one.stacktrace?.type === "resolved" ? one.stacktrace.frames : [],
		);
		expect(frames.length).toBe(4);
		const context = contexts.get(frames[3]?.raw_id as string);
		expect(context?.line).toEqual({
			number: 27,
			line: '  throw new Error("My first PostHog error!");',
		});
		expect(context?.before.length).toBe(7);
		expect(context?.before[0]).toEqual({
			number: 26,
			line: '  posthog.capture({ event: "Test event", distinctId: "test" });',
		});
		expect(context?.before[6]).toEqual({ number: 20, line: "});" });
	});

	it("php_exceptions", async () => {
		const contexts: FrameContexts = new Map();
		const resolved = await resolvedOf(fixture("php_err_props.json"), contexts);
		const frames = resolved.flatMap((one) =>
			one.stacktrace?.type === "resolved" ? one.stacktrace.frames : [],
		);
		expect(frames.length).toBe(2);
		expect([frames[0]?.lang, frames[0]?.source, frames[0]?.resolved_name]).toEqual([
			"php",
			"ExceptionCapture.php",
			"PostHog\\ExceptionCapture::buildParsedException",
		]);
		const context = contexts.get(frames[0]?.raw_id as string);
		expect(context).toEqual({
			before: [
				{ number: 41, line: "    $throwLine = __LINE__ + 1;" },
				{ number: 40, line: "try {" },
			],
			line: { number: 42, line: "throw new \\RuntimeException('boom');" },
			after: [
				{ number: 43, line: "} catch (\\RuntimeException $e) {" },
				{ number: 44, line: "    return [$e, $throwLine];" },
			],
		});
		expect([frames[1]?.mangled_name, frames[1]?.resolved_name]).toEqual(["<unknown>", undefined]);
	});

	it("it_rejects_invalid_error_props: no type fails, no value is empty", () => {
		expect(
			parseException("u", { $exception_list: [{ typo: "UnhandledRejection", value: "x" }] }),
		).toEqual({
			error: "Invalid properties on event u, serde error: missing field `type`",
		});
		const parsed = parseException("u", { $exception_list: [{ type: "UnhandledRejection" }] });
		expect("error" in parsed ? parsed.error : parsed.exceptions[0]?.value).toBe("");
		expect(parseException("u", { $exception_list: [] })).toEqual({
			error: "Empty exception list on event u",
		});
	});
});

describe("langs: in-app normalization", () => {
	const inAppOf = async (frame: Record<string, unknown>) =>
		(await resolveFrame(readRawFrame(frame), NO_SOURCE_MAPS))[0]?.frame.in_app;

	it("python.rs: test_in_app_normalization", async () => {
		const cases: Array<[string, Record<string, unknown>, boolean]> = [
			[
				"site-packages frames are demoted",
				{
					abs_path: "/usr/local/lib/python3.11/site-packages/redis/connection.py",
					filename: "redis/connection.py",
					function: "connect",
					module: "redis.connection",
					in_app: true,
				},
				false,
			],
			[
				"dist-packages filename is demoted without abs_path",
				{
					filename: "/usr/lib/python3/dist-packages/click/core.py",
					function: "invoke",
					in_app: true,
				},
				false,
			],
			[
				"stdlib path is demoted",
				{
					abs_path: "/usr/local/lib/python3.11/socket.py",
					filename: "socket.py",
					function: "getaddrinfo",
					in_app: true,
				},
				false,
			],
			[
				"stdlib module is demoted without path",
				{ filename: "functools.py", function: "__get__", module: "functools", in_app: true },
				false,
			],
			[
				"unset in_app defaults true but library code is still demoted",
				{
					abs_path: "/app/.venv/lib/python3.12/site-packages/kombu/utils/objects.py",
					filename: "kombu/utils/objects.py",
					function: "__get__",
				},
				false,
			],
			[
				"application frames stay in_app",
				{
					abs_path: "/app/myapp/views.py",
					filename: "myapp/views.py",
					function: "get_user",
					module: "myapp.views",
					in_app: true,
				},
				true,
			],
			[
				"app module sharing a stdlib prefix stays in_app",
				{
					abs_path: "/app/jsonapi/render.py",
					filename: "jsonapi/render.py",
					function: "render",
					module: "jsonapi.render",
					in_app: true,
				},
				true,
			],
			[
				"app package shadowing a stdlib module stays in_app",
				{
					abs_path: "/app/logging/views.py",
					filename: "logging/views.py",
					function: "index",
					module: "logging.views",
					in_app: true,
				},
				true,
			],
			[
				"pathless stdlib package submodule is demoted",
				{
					filename: "concurrent/futures/thread.py",
					function: "run",
					module: "concurrent.futures.thread",
					in_app: true,
				},
				false,
			],
			[
				"stdlib pseudo filename is demoted even with sdk-made abs_path",
				{
					abs_path: "/app/<frozen importlib._bootstrap>",
					filename: "<frozen importlib._bootstrap>",
					function: "_find_and_load",
					module: "importlib._bootstrap",
					in_app: true,
				},
				false,
			],
			[
				"explicit client false is never promoted",
				{
					abs_path: "/app/myapp/views.py",
					filename: "myapp/views.py",
					function: "get_user",
					module: "myapp.views",
					in_app: false,
				},
				false,
			],
		];
		for (const [name, frame, expected] of cases) {
			expect(await inAppOf({ platform: "python", ...frame }), name).toBe(expected);
		}
	});

	it("node.rs: test_in_app_normalization", async () => {
		const cases: Array<[string, Record<string, unknown>, boolean]> = [
			[
				"node_modules frames are demoted",
				{
					filename: "/app/node_modules/express/lib/router/index.js",
					function: "handle",
					in_app: true,
				},
				false,
			],
			[
				"node builtin modules are demoted",
				{
					filename: "node:internal/process/task_queues",
					function: "processTicksAndRejections",
					in_app: true,
				},
				false,
			],
			[
				"unset in_app defaults true but dependency code is still demoted",
				{ filename: "/app/node_modules/pg/lib/client.js", function: "query" },
				false,
			],
			[
				"application frames stay in_app",
				{ filename: "/app/src/handlers/user.js", function: "getUser", in_app: true },
				true,
			],
			[
				"application frame with no in_app field defaults to true",
				{ filename: "/app/src/index.js", function: "main" },
				true,
			],
			[
				"explicit client false is never promoted",
				{ filename: "/app/src/handlers/user.js", function: "getUser", in_app: false },
				false,
			],
		];
		for (const [name, frame, expected] of cases) {
			expect(await inAppOf({ platform: "node:javascript", ...frame }), name).toBe(expected);
		}
	});

	it("node.rs: frame_id_distinguishes_columns_on_the_same_line", async () => {
		const id = async (colno: number) =>
			(
				await resolveFrame(
					readRawFrame({
						platform: "node:javascript",
						filename: "dist/index.js",
						function: "?",
						lineno: 1,
						colno,
						module: "index",
						context_line: '!function(){try{var e=global}catch(e){}}();(()=>{"use strict"})();',
					}),
					NO_SOURCE_MAPS,
				)
			)[0]?.frame.raw_id;
		expect(await id(1345)).not.toBe(await id(1453));
		expect(await id(1345)).toBe(await id(1345));
	});

	it("js.rs: detects_dependency_sources and source_ref_generation", () => {
		const cases: Array<[string, boolean]> = [
			["webpack:///app/node_modules/react/index.js", true],
			[
				"webpack:///app/../dependencies/compose/ui/src/commonMain/kotlin/androidx/compose/ui/Button.kt",
				true,
			],
			[
				"webpack:///app/../dependencies/compose/resources/src/commonMain/kotlin/org/jetbrains/compose/resources/Resource.kt",
				true,
			],
			["webpack:///app/src/commonMain/kotlin/com/example/checkout/App.kt", false],
		];
		for (const [source, expected] of cases) expect(jsDependency(source), source).toBe(expected);
		expect(scriptUrl("http://example.com/path/to/file.js:1:2")?.href).toBe(
			"http://example.com/path/to/file.js",
		);
		expect(scriptUrl("http://example.com/path/to/file.js")?.href).toBe(
			"http://example.com/path/to/file.js",
		);
		expect(scriptUrl("/static/relative.js")).toBeUndefined();
	});
});

describe("a JavaScript frame no map was found for", () => {
	const resolve = async (frame: Record<string, unknown>) =>
		(await resolveFrame(readRawFrame({ platform: "web:javascript", ...frame }), NO_SOURCE_MAPS))[0]
			?.frame;

	it("keeps its position, says why, and is unminified only on a short line (`js.rs`)", async () => {
		const short = await resolve({
			function: "onClick",
			filename: "https://example.com/static/app.js",
			lineno: 14,
			colno: 10,
		});
		expect(short).toMatchObject({
			line: 14,
			column: 10,
			source: "/static/app.js",
			resolved_name: "onClick",
			resolved: true,
			resolve_failure: "Could not find sourcemap for source url: https://example.com/static/app.js",
		});
		const long = await resolve({
			function: "a",
			filename: "https://example.com/static/app.js",
			lineno: 1,
			colno: 25112,
		});
		expect([long?.resolved, long?.resolved_name]).toEqual([false, undefined]);
		const chunk = await resolve({ function: "a", lineno: 1, colno: 5, chunkId: "1234" });
		expect(chunk).toMatchObject({
			resolved: false,
			resolve_failure: "No sourcemap uploaded for chunk id: 1234",
		});
		const nowhere = await resolve({ function: "f", filename: "main.js", lineno: 3, colno: 4 });
		expect(nowhere).toMatchObject({
			resolved: true,
			resolved_name: "f",
			resolve_failure: "This frame had no source url or chunk id",
		});
	});
});

describe("sanitize.rs and truncation", () => {
	it("NUL replaced, long whitespace runs cut, short ones kept", () => {
		expect(sanitizeLong("hello\u0000world")).toBe("hello�world");
		expect(sanitizeLong(`hello${"\n".repeat(60)}world`)).toBe("hello<ws trimmed>world");
		expect(sanitizeLong("hello     world")).toBe("hello     world");
		expect(sanitizeLong(`hello\u0000${"\n".repeat(60)}world`)).toBe("hello�<ws trimmed>world");
	});

	it("only strings over 512 bytes, or with a NUL, are touched", () => {
		const shortRun = `a${" ".repeat(60)}b`;
		const parsed = parseException("u", {
			$exception_list: [
				{ type: "E", value: shortRun },
				{ type: "E", value: `${"x".repeat(500)}${" ".repeat(60)}` },
			],
		});
		if ("error" in parsed) throw new Error(parsed.error);
		expect(parsed.exceptions.map((one) => one.value)).toEqual([
			shortRun,
			`${"x".repeat(500)}<ws trimmed>`,
		]);
	});

	it("truncated in bytes, ellipsis included, on a character boundary", () => {
		expect(truncateWithEllipsis("abc", 3)).toBe("abc");
		expect(truncateWithEllipsis("abcd", 3)).toBe("...");
		expect(truncateWithEllipsis("éééé", 6)).toBe("é...");
		const parsed = parseException("u", {
			$exception_list: [{ type: "T".repeat(300), value: "v".repeat(10_001) }],
		});
		if ("error" in parsed) throw new Error(parsed.error);
		expect([parsed.exceptions[0]?.type.length, parsed.exceptions[0]?.value.length]).toEqual([
			255, 10_000,
		]);
	});

	it("a frame id's numbers are big-endian u32s", () => {
		expect([...u32be(14)]).toEqual([0, 0, 0, 14]);
		expect([...u32be(0x01020304)]).toEqual([1, 2, 3, 4]);
	});
});
