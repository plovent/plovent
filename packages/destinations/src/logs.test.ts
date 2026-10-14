/**
 * PostHog's CDP log tests (`nodejs/src/cdp/utils.test.ts` at `6e7cc9f`):
 * masking secrets, cutting long lines, and ordering logs a millisecond apart.
 */

import { compileHog } from "@plovent/hog";
import { describe, expect, it } from "vitest";
import { filterFunction } from "./filtering.ts";
import type { FilterGlobals } from "./globals.ts";
import {
	addLogTo,
	keptLogMessage,
	MAX_LOG_LENGTH,
	orderedLogs,
	sanitizeLogMessage,
	sensitiveValues,
} from "./logs.ts";
import type { InputSchema, LogEntry } from "./types.ts";

describe("orderedLogs", () => {
	it("orders logs and moves equal times a millisecond apart", () => {
		const start = 1620000000000;
		const logs = orderedLogs([
			{ level: "info" as const, timestamp: start + 2, message: "Third log message" },
			{ level: "info" as const, timestamp: start, message: "First log message" },
			{ level: "info" as const, timestamp: start + 1, message: "Second log message" },
			{ level: "info" as const, timestamp: start + 2, message: "Duplicate log message" },
		]);
		expect(logs.map((log) => [log.message, new Date(log.timestamp).toISOString()])).toEqual([
			["First log message", "2021-05-03T00:00:00.000Z"],
			["Second log message", "2021-05-03T00:00:00.001Z"],
			["Third log message", "2021-05-03T00:00:00.002Z"],
			["Duplicate log message", "2021-05-03T00:00:00.003Z"],
		]);
	});
});

describe("sensitiveValues", () => {
	const webhookWithHeaders: InputSchema[] = [{ key: "headers", type: "dictionary", secret: false }];

	it.each([
		["Authorization", "Bearer sk_live_abc", ["Bearer sk_live_abc", "sk_live_abc"]],
		["x-api-key", "sk_live_abc", ["sk_live_abc"]],
	])("masks the credential under a non-secret %s header", (header, value, expected) => {
		expect(sensitiveValues(webhookWithHeaders, { headers: { [header]: value } })).toEqual(expected);
	});

	it("leaves headers that carry no credential alone", () => {
		expect(
			sensitiveValues(webhookWithHeaders, { headers: { "Content-Type": "application/json" } }),
		).toEqual([]);
	});

	it.each([
		["integration", { $integration_id: 1, key_info: { private_key: "nested-private-key" } }],
		[
			"integration_multi",
			[{ $integration_id: 1, key_info: { private_key: "nested-private-key" } }],
		],
	])("masks a nested secret in an %s input", (type, value) => {
		expect(sensitiveValues([{ key: "connection", type }], { connection: value })).toContain(
			"nested-private-key",
		);
	});

	it("masks a credential-named input that the stored schema leaves non-secret", () => {
		expect(
			sensitiveValues([{ key: "apiKey", type: "string", secret: false }], {
				apiKey: "stale-schema-key",
			}),
		).toEqual(["stale-schema-key"]);
	});
});

describe("addLogTo", () => {
	it.each([
		[
			"a derived credential header",
			{ headers: { Authorization: "Basic ZGVyaXZlZC1rZXk6" } },
			"ZGVyaXZlZC1rZXk6",
		],
		[
			"a credential under an unlisted header name",
			{ headers: { "PRIVATE-TOKEN": "glpat-abc123" } },
			"abc123",
		],
		["a response cookie", { headers: { "set-cookie": "session=abc123" } }, "abc123"],
		[
			"a multi-line secret in a stringified body",
			{ body: JSON.stringify({ key: "line1\nline2" }) },
			"line2",
		],
	])("redacts %s in a logged object", (_name, logged, leaked) => {
		const logs: LogEntry[] = [];
		addLogTo(logs, Date.now, ["line1\nline2"])("debug", "options", logged);
		expect(logs[0]?.message).toContain("***REDACTED***");
		expect(logs[0]?.message).not.toContain(leaked);
	});
});

describe("sanitizeLogMessage", () => {
	it("should sanitize the log message", () => {
		expect(sanitizeLogMessage(["test", "test2"])).toBe("test, test2");
	});

	it.each([
		["a string argument", ["test", "test2"], ["test2"], "test, ***REDACTED***"],
		[
			"a multi-line value in an object",
			[{ key: "line1\nline2" }],
			["line1\nline2"],
			'{"key":"***REDACTED***"}',
		],
		[
			"a quoted value in an object",
			[{ key: 'say "hi"' }],
			['say "hi"'],
			'{"key":"***REDACTED***"}',
		],
		[
			"repeated values that occur inside the marker",
			[{ key: "*" }],
			["*", "*", "*", "*", "*", "*", "*", "*", "R"],
			'{"key":"***REDACTED***"}',
		],
	])("should redact a sensitive value in %s", (_name, args, values, expected) => {
		expect(sanitizeLogMessage(args, values)).toBe(expected);
	});

	it("should sanitize a range of values types", () => {
		expect(
			sanitizeLogMessage(["test", "test2", 1, true, false, null, undefined, { test: "test" }]),
		).toBe('test, test2, 1, true, false, null, , {"test":"test"}');
	});

	it("should truncate the log message if it is too long", () => {
		expect(sanitizeLogMessage([Array(10000).fill("test").join("")], [], 10)).toBe(
			"testtestte... (truncated)",
		);
	});

	it("should not truncate through Unicode surrogate pairs", () => {
		const message = sanitizeLogMessage([`🚀🎉💯🔥${Array(1000).fill("a").join("")}`], [], 10);
		expect(message).not.toMatch(/[\uD800-\uDBFF]$/);
		expect(message).not.toMatch(/[\uDC00-\uDFFF]$/);
		expect(message).toMatch(/\.\.\. \(truncated\)$/);
	});

	it("should handle truncation at exact surrogate pair boundary", () => {
		expect(sanitizeLogMessage(["🎂"], [], 1)).not.toContain("\ud83c");
		expect(sanitizeLogMessage(["🚀🚀🚀🚀🚀"], [], 2)).toBe("🚀... (truncated)");
		expect(sanitizeLogMessage(["🚀🚀🚀🚀🚀"], [], 3)).toBe("🚀... (truncated)");
		expect(sanitizeLogMessage(["🚀🚀🚀🚀🚀"], [], 4)).toBe("🚀🚀... (truncated)");
	});
});

describe("keptLogMessage", () => {
	const longest = MAX_LOG_LENGTH + "... (truncated)".length;

	it("leaves a line as long as any `sanitizeLogMessage` leaves, and cuts one longer as it would", () => {
		const cut = sanitizeLogMessage(["x".repeat(3_000_000)]);
		expect(cut).toHaveLength(longest);
		expect(keptLogMessage(cut)).toBe(cut);
		const atMost = "y".repeat(longest);
		expect(keptLogMessage(atMost)).toBe(atMost);
		// One past it: a line made without the cut, cut.
		expect(keptLogMessage(`${atMost}y`)).toBe(sanitizeLogMessage([`${atMost}y`]));
		expect(keptLogMessage(`${atMost}y`)).toHaveLength(longest);
	});

	it("holds a filter's failure, which PostHog writes whole, to the same length", () => {
		const globals = {
			event: "$pageview",
			uuid: "0199a3c1-0000-7000-8000-000000000001",
			properties: { big: "z".repeat(3_000_000) },
		} as unknown as FilterGlobals;
		// Filters that are more than their bytecode run it.
		const result = filterFunction(
			{ events: [], bytecode: compileHog("throw HogError('FilterError', properties.big)") },
			globals,
		);
		expect(result.error).toContain("zzz");
		const [line] = result.logs;
		expect(line?.message.startsWith(`Error filtering event ${globals.uuid}: `)).toBe(true);
		expect(line?.message).toHaveLength(longest);
	});
});
