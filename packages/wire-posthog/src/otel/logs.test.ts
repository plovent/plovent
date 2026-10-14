/**
 * The logs intake, held to PostHog's capture-logs tests at `6e7cc9f`:
 * `tests/service_test.rs` (decoding), `src/log_record.rs` (the timestamp
 * override), `src/authorizer.rs` and `rust/capture/src/token.rs` (the token),
 * `src/middleware.rs` (`?compression=`) and `src/service.rs` (gzip by its
 * magic bytes). The record-to-row rules, which no PostHog test covers, are
 * held to its code, on a request the official protobuf library encoded
 * (`logs-fixtures.ts`).
 */

import { describe, expect, it } from "vitest";
import { clickhouseDouble, ryuDouble, serdeJson, storedValue } from "./jsontext.ts";
import { OFFICIAL_LOGS_REQUEST } from "./logs-fixtures.ts";
import { parseLogsJson } from "./logs-json.ts";
import { countLogRecords, emptyLogRecord, type LogRecord, type LogValue } from "./logs-model.ts";
import { decodeExportLogsServiceRequest } from "./logs-protobuf.ts";
import { decodeLogs, extractSeverity, logRow, logRows } from "./logs.ts";
import { contentEncoding, rfc3339Nanos, signalBody, signalToken } from "./signal.ts";
import { WireDecodeError } from "../types.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const official = () => Uint8Array.from(atob(OFFICIAL_LOGS_REQUEST), (char) => char.charCodeAt(0));

async function gzip(data: Uint8Array): Promise<Uint8Array> {
	const stream = new Response(data).body?.pipeThrough(new CompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

function refusal(run: () => unknown): { status: number; message: string } {
	try {
		run();
	} catch (error) {
		if (error instanceof WireDecodeError) return { status: error.status, message: error.message };
		throw error;
	}
	throw new Error("not refused");
}

async function refusalOf(
	run: () => Promise<unknown>,
): Promise<{ status: number; message: string }> {
	try {
		await run();
	} catch (error) {
		if (error instanceof WireDecodeError) return { status: error.status, message: error.message };
		throw error;
	}
	throw new Error("not refused");
}

const ONE =
	'{"resourceLogs":[{"resource":{"attributes":[]},"scopeLogs":[{"scope":{"name":"test"},"logRecords":[{"timeUnixNano":"1234567890","severityText":"INFO","body":{"stringValue":"test message"}}]}]}]}';

describe("service_test.rs: parse_otel_message", () => {
	it("test_parse_single_json_otel_message", () => {
		const request = parseLogsJson(bytes(ONE));
		expect(request.resourceLogs).toHaveLength(1);
		expect(request.resourceLogs[0]?.scopeLogs).toHaveLength(1);
		expect(request.resourceLogs[0]?.scopeLogs[0]?.logRecords).toHaveLength(1);
	});

	it("test_parse_single_json_otel_message_with_newlines: one value, not lines", () => {
		const request = parseLogsJson(
			bytes(`{"resourceLogs":
        [{"resource":{"attributes":[]},
        "scopeLogs":[{"scope":{"name":"test"},"logRecords":[{"timeUnixNano":"1234567890","severityText":"INFO","body":{"stringValue":"test message"}}]}]}]
    }`),
		);
		expect(countLogRecords(request)).toBe(1);
	});

	const line = (scope: string, time: string, severity: string, body: string) =>
		`{"resourceLogs":[{"resource":{"attributes":[]},"scopeLogs":[{"scope":{"name":"${scope}"},"logRecords":[{"timeUnixNano":"${time}","severityText":"${severity}","body":{"stringValue":"${body}"}}]}]}]}`;

	it("test_parse_jsonl_otel_message: lines merged in order", () => {
		const request = parseLogsJson(
			bytes(
				[
					line("test1", "1234567890", "INFO", "message 1"),
					line("test2", "1234567891", "WARN", "message 2"),
					line("test3", "1234567892", "ERROR", "message 3"),
				].join("\n"),
			),
		);
		expect(request.resourceLogs).toHaveLength(3);
		expect(request.resourceLogs.map((rl) => rl.scopeLogs[0]?.scope?.name)).toEqual([
			"test1",
			"test2",
			"test3",
		]);
		expect(request.resourceLogs.map((rl) => rl.scopeLogs[0]?.logRecords[0]?.body)).toEqual([
			{ kind: "string", value: "message 1" },
			{ kind: "string", value: "message 2" },
			{ kind: "string", value: "message 3" },
		]);
	});

	it("test_parse_jsonl_with_empty_lines", () => {
		const request = parseLogsJson(
			bytes(
				`\n${line("test1", "1234567890", "INFO", "message 1")}\n\n${line("test2", "1234567891", "WARN", "message 2")}\n\n`,
			),
		);
		expect(request.resourceLogs).toHaveLength(2);
	});

	it("test_parse_invalid_jsonl", () => {
		expect(() =>
			parseLogsJson(bytes('{"resourceLogs":[]}\ninvalid json line\n{"resourceLogs":[]}')),
		).toThrow();
	});

	it("test_parse_otel_message_with_empty_body: `{}` is no body", () => {
		const request = parseLogsJson(bytes(ONE.replace('{"stringValue":"test message"}', "{}")));
		expect(request.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.body).toBeUndefined();
	});

	it("test_parse_otel_message_with_empty_value_in_attributes: `{}` is no value", () => {
		const request = parseLogsJson(
			bytes(
				'{"resourceLogs":[{"resource":{"attributes":[{"key":"test_key","value":{}}]},"scopeLogs":[{"scope":{"name":"test"},"logRecords":[{"timeUnixNano":"1234567890","severityText":"INFO","body":{"stringValue":"test message"},"attributes":[{"key":"attr_key","value":{}}]}]}]}]}',
			),
		);
		const resource = request.resourceLogs[0]?.resource?.attributes ?? [];
		expect(resource).toEqual([{ key: "test_key" }]);
		expect(request.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.attributes).toEqual([
			{ key: "attr_key" },
		]);
	});

	it("test_parse_otel_message_with_mixed_empty_and_valid_values", () => {
		const request = parseLogsJson(
			bytes(
				'{"resourceLogs":[{"resource":{"attributes":[{"key":"valid_key","value":{"stringValue":"valid_value"}},{"key":"empty_key","value":{}}]},"scopeLogs":[{"scope":{"name":"test"},"logRecords":[{"timeUnixNano":"1234567890","severityText":"INFO","body":{},"attributes":[{"key":"valid_attr","value":{"intValue":42}},{"key":"empty_attr","value":{}}]}]}]}]}',
			),
		);
		expect(request.resourceLogs[0]?.resource?.attributes).toEqual([
			{ key: "valid_key", value: { kind: "string", value: "valid_value" } },
			{ key: "empty_key" },
		]);
		const record = request.resourceLogs[0]?.scopeLogs[0]?.logRecords[0];
		expect(record?.body).toBeUndefined();
		expect(record?.attributes).toEqual([
			{ key: "valid_attr", value: { kind: "int", value: 42n } },
			{ key: "empty_attr" },
		]);
	});

	it("test_parse_otel_message_with_nested_empty_values", () => {
		const request = parseLogsJson(
			bytes(
				'{"resourceLogs":[{"resource":{"attributes":[]},"scopeLogs":[{"scope":{"name":"test"},"logRecords":[{"timeUnixNano":"1234567890","severityText":"INFO","body":{"kvlistValue":{"values":[{"key":"nested_key","value":{}}]}},"attributes":[{"key":"nested_attr","value":{"kvlistValue":{"values":[{"key":"inner_key","value":{}}]}}}]}]}]}]}',
			),
		);
		const record = request.resourceLogs[0]?.scopeLogs[0]?.logRecords[0];
		expect(record?.body).toEqual({ kind: "kvlist", values: [{ key: "nested_key" }] });
		expect(record?.attributes).toHaveLength(1);
	});

	it("test_parse_empty_json_otel_message, …empty_scope_logs, …empty_log_records, …multiple_empty_scopes", () => {
		expect(parseLogsJson(bytes('{"resourceLogs":[]}')).resourceLogs).toEqual([]);
		const noScopes = parseLogsJson(
			bytes('{"resourceLogs":[{"resource":{"attributes":[]},"scopeLogs":[]}]}'),
		);
		expect(noScopes.resourceLogs[0]?.scopeLogs).toEqual([]);
		const noRecords = parseLogsJson(
			bytes(
				'{"resourceLogs":[{"resource":{"attributes":[]},"scopeLogs":[{"scope":{"name":"test"},"logRecords":[]}]}]}',
			),
		);
		expect(noRecords.resourceLogs[0]?.scopeLogs[0]?.logRecords).toEqual([]);
		const empties = parseLogsJson(
			bytes(
				'{"resourceLogs":[{"resource":{"attributes":[]},"scopeLogs":[{"scope":{"name":"scope1"},"logRecords":[]},{"scope":{"name":"scope2"},"logRecords":[]}]},{"resource":{"attributes":[]},"scopeLogs":[{"scope":{"name":"scope3"},"logRecords":[]}]}]}',
			),
		);
		expect(empties.resourceLogs.map((rl) => rl.scopeLogs.length)).toEqual([2, 1]);
		expect(countLogRecords(empties)).toBe(0);
	});

	it("test_parse_empty_protobuf_otel_message: no bytes are an empty request", () => {
		expect(decodeExportLogsServiceRequest(new Uint8Array(0))).toEqual({ resourceLogs: [] });
		expect(decodeLogs(new Uint8Array(0))).toEqual({ resourceLogs: [] });
	});

	it("test_parse_empty_jsonl_otel_message, test_parse_jsonl_with_empty_resource_logs", () => {
		expect(parseLogsJson(bytes("\n\n\n")).resourceLogs).toEqual([]);
		expect(parseLogsJson(bytes('{"resourceLogs":[]}\n{"resourceLogs":[]}')).resourceLogs).toEqual(
			[],
		);
	});

	it("refuses what serde refuses: a request without `resourceLogs`, an `AnyValue` with no known key, odd hex", () => {
		expect(() => parseLogsJson(bytes("{}"))).toThrow("missing field `resourceLogs`");
		expect(() =>
			parseLogsJson(bytes(ONE.replace('{"stringValue":"test message"}', '{"foo":1}'))),
		).toThrow("Invalid data for Value, no known keys found");
		expect(() =>
			parseLogsJson(bytes(ONE.replace('"severityText":"INFO"', '"traceId":"abc"'))),
		).toThrow();
		expect(refusal(() => decodeLogs(bytes("{}")))).toMatchObject({ status: 400 });
		expect(refusal(() => decodeLogs(bytes("{}"))).message).toMatch(
			/^Failed to decode JSON: .* or Protobuf: /,
		);
	});

	it("takes a time as a number as well as a string, as OTLP asks of a receiver", () => {
		const request = parseLogsJson(bytes(ONE.replace('"1234567890"', "1234567890")));
		expect(request.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.timeUnixNano).toBe(1234567890n);
	});
});

describe("protobuf, as the official library encodes it", () => {
	it("reads every field capture-logs reads", () => {
		const request = decodeExportLogsServiceRequest(official());
		expect(request.resourceLogs).toHaveLength(2);
		const [first, second] = request.resourceLogs;
		expect(first?.resource?.attributes).toEqual([
			{ key: "service.name", value: { kind: "string", value: "web" } },
			{ key: "k8s.pod.name", value: { kind: "string", value: "web-1" } },
			{ key: "deployment.count", value: { kind: "int", value: 3n } },
			{ key: "ratio", value: { kind: "double", value: 0.5 } },
			{ key: "enabled", value: { kind: "bool", value: true } },
			{ key: "blob", value: { kind: "bytes", value: Uint8Array.from([0, 1, 254, 255]) } },
			{ key: "empty", value: null },
			{ key: "missing" },
		]);
		const scope = first?.scopeLogs[0];
		expect(scope?.scope).toEqual({ name: "web", version: "1.435.6" });
		const [one, two, three, four] = scope?.logRecords ?? [];
		expect(one).toEqual({
			...emptyLogRecord(),
			timeUnixNano: 1765875682139425000n,
			observedTimeUnixNano: 1765875682200000000n,
			severityText: "WARNING",
			body: { kind: "string", value: "GET /api/thing 200" },
			attributes: [
				{ key: "http.method", value: { kind: "string", value: "GET" } },
				{ key: "http.status_code", value: { kind: "int", value: 200n } },
				{
					key: "tags",
					value: {
						kind: "array",
						values: [{ kind: "string", value: "a/b" }, { kind: "int", value: -7n }, null],
					},
				},
				{
					key: "user",
					value: {
						kind: "kvlist",
						values: [
							{ key: "id", value: { kind: "int", value: 5n } },
							{ key: "name", value: { kind: "string", value: "Ann" } },
							{ key: "gone" },
						],
					},
				},
			],
			flags: 0x101,
			traceId: Uint8Array.from(Buffer.from("0123456789abcdef0123456789abcdef", "hex")),
			spanId: Uint8Array.from(Buffer.from("fedcba9876543210", "hex")),
			eventName: "request",
		});
		expect([two?.timeUnixNano, two?.severityNumber, two?.body]).toEqual([
			1765875682139426000n,
			17,
			{ kind: "string", value: '{"level": "info", "msg": "hi"}' },
		]);
		expect([
			three?.severityNumber,
			three?.body,
			three?.traceId.length,
			three?.spanId.length,
		]).toEqual([
			30,
			{
				kind: "kvlist",
				values: [
					{ key: "a", value: { kind: "double", value: 1 } },
					{ key: "b", value: { kind: "array", values: [{ kind: "bool", value: false }] } },
				],
			},
			12,
			8,
		]);
		expect(four).toEqual(emptyLogRecord());
		expect(second?.resource).toBeNull();
		expect(second?.scopeLogs[0]?.scope).toBeNull();
		expect(second?.scopeLogs[0]?.logRecords[0]?.body).toEqual({ kind: "int", value: 42n });
	});

	it("is tried first, and JSON only where it does not read", () => {
		expect(countLogRecords(decodeLogs(official()))).toBe(5);
		expect(countLogRecords(decodeLogs(bytes(ONE)))).toBe(1);
	});
});

describe("records to rows (`KafkaLogRow::new`)", () => {
	const NOW = Date.parse("2025-12-16T10:00:00Z");

	it("maps the official request's records as capture-logs maps them, and keeps attributes as PostHog's table does", async () => {
		const { rows, overridden } = await logRows(decodeLogs(official()), "proj", NOW);
		expect(overridden).toBe(0);
		const [one, two, three, four, five] = rows;
		const resource = {
			"service.name": "web",
			"k8s.pod.name": "web-1",
			"deployment.count": "3",
			ratio: "0.5",
			enabled: "true",
			blob: "AAH+/w==",
			empty: "",
			missing: "",
		};
		expect({ ...one, uuid: "", attributes: { ...one?.attributes } }).toEqual({
			project_id: "proj",
			uuid: "",
			trace_id: "0123456789ABCDEF0123456789ABCDEF",
			span_id: "FEDCBA9876543210",
			trace_flags: 0x101,
			timestamp: 1765875682139425,
			observed_timestamp: NOW * 1000,
			body: "GET /api/thing 200",
			severity_text: "warn",
			severity_number: 13,
			service_name: "web",
			resource_attributes: resource,
			resource_fingerprint: one?.resource_fingerprint,
			instrumentation_scope: "web@1.435.6",
			event_name: "request",
			attributes: {
				"http.method": "GET",
				"http.status_code": "200",
				tags: '["a\\/b",-7,null]',
				user: '{"id":5,"name":"Ann"}',
			},
			// The body's 18 bytes, the resource's 104 and the attributes' 79, each
			// key with its value's serde text: a missing value `""`, an empty one `null`.
			bytes_uncompressed: 201,
		});
		expect(one?.uuid).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		expect(one?.resource_fingerprint).toMatch(/^\d+$/);
		// A JSON body's level names the number, and the record's number the text.
		expect([two?.severity_text, two?.severity_number, two?.timestamp]).toEqual([
			"error",
			9,
			1765875682139426,
		]);
		// A number past 24 is unknown; a body that is not a string is its JSON, as serde writes it.
		expect([three?.severity_text, three?.severity_number, three?.body]).toEqual([
			"unknown",
			30,
			'{"a":1.0,"b":[false]}',
		]);
		expect([three?.trace_id, three?.span_id]).toEqual(["0".repeat(32), "0".repeat(16)]);
		// Nothing set: no body, `info`, and arrival's time.
		expect([four?.body, four?.severity_text, four?.severity_number, four?.timestamp]).toEqual([
			"",
			"info",
			9,
			NOW * 1000,
		]);
		expect([four?.instrumentation_scope, four?.event_name]).toEqual(["web@1.435.6", ""]);
		// No resource, no scope.
		expect([five?.service_name, five?.instrumentation_scope, five?.body]).toEqual(["", "", "42"]);
		expect({ ...five?.resource_attributes }).toEqual({});
		expect(five?.resource_fingerprint).not.toBe(one?.resource_fingerprint);
	});

	const record = (fields: Partial<LogRecord>): LogRecord => ({ ...emptyLogRecord(), ...fields });
	const rowOf = (fields: Partial<LogRecord>) =>
		logRow(record(fields), {}, "", "0", null, "p", NOW).row;

	it("folds severity text, and lets a JSON body's level override it", () => {
		const severity = (fields: Partial<LogRecord>) => {
			const row = rowOf(fields);
			return [row.severity_text, row.severity_number];
		};
		expect(severity({ severityText: "CRITICAL" })).toEqual(["fatal", 21]);
		expect(severity({ severityText: "Eror" })).toEqual(["error", 17]);
		expect(severity({ severityText: "informational" })).toEqual(["info", 9]);
		expect(severity({ severityText: "verbose" })).toEqual(["info", 9]);
		expect(severity({ severityText: "dbug" })).toEqual(["debug", 5]);
		expect(severity({ severityNumber: 3 })).toEqual(["trace", 3]);
		expect(severity({ severityNumber: 15, severityText: "debug" })).toEqual(["warn", 15]);
		const body = (text: string): LogValue => ({ kind: "string", value: text });
		expect(severity({ body: body('  {"severity": "WARNING"}') })).toEqual(["warn", 13]);
		expect(severity({ body: body('{"level": "loud", "log.level": "err"}') })).toEqual([
			"error",
			17,
		]);
		expect(severity({ body: body('{"level": 5}'), severityText: "debug" })).toEqual(["debug", 5]);
		expect(severity({ body: body("level=error") })).toEqual(["info", 9]);
		expect(extractSeverity('{"config.log_level": "Fatal"}')).toBe("fatal");
		expect(extractSeverity('{"config": {"log_level": "fatal"}}')).toBeNull();
	});

	it("reads service.name as capture-logs does: a string's text, else serde's JSON", async () => {
		const service = async (value: LogValue | null | undefined) => {
			const request = {
				resourceLogs: [
					{
						resource: {
							attributes: [{ key: "service.name", ...(value === undefined ? {} : { value }) }],
						},
						scopeLogs: [{ scope: null, logRecords: [emptyLogRecord()] }],
					},
				],
			};
			const { rows } = await logRows(request, "p", NOW);
			return [rows[0]?.service_name, rows[0]?.resource_attributes["service.name"]];
		};
		expect(await service({ kind: "string", value: "api" })).toEqual(["api", "api"]);
		expect(await service({ kind: "int", value: 5n })).toEqual(["5", "5"]);
		expect(await service({ kind: "double", value: 1 })).toEqual(["1.0", "1"]);
		expect(await service(null)).toEqual(["null", ""]);
		expect(await service(undefined)).toEqual(["", ""]);
	});

	it("keeps ids of the right length only, and their flags whole", () => {
		const row = rowOf({
			traceId: new Uint8Array(15),
			spanId: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
			flags: 0xffffffff,
		});
		expect([row.trace_id, row.span_id, row.trace_flags]).toEqual([
			"0".repeat(32),
			"0102030405060708",
			0xffffffff,
		]);
	});

	it("test_otel_log_row_overridden_timestamp_tracking, and log_record.rs's override boundaries", () => {
		const hours = (h: number) => BigInt(NOW + h * 3_600_000) * 1_000_000n;
		const at = (nanos: bigint) =>
			logRow(record({ timeUnixNano: nanos }), {}, "", "0", null, "p", NOW);
		for (const [nanos, overridden] of [
			[hours(-48), true],
			[hours(25), true],
			[hours(48), true],
			[hours(-1), false],
			[hours(-22), false],
			[hours(-24) - 1_000_000_000n, true],
			[hours(-24), false],
		] as const) {
			const made = at(nanos);
			expect(made.overridden, String(nanos)).toBe(overridden);
			expect(made.row.timestamp, String(nanos)).toBe(
				overridden ? NOW * 1000 : Number(nanos / 1000n),
			);
			expect(made.row.attributes.$originalTimestamp, String(nanos)).toBe(
				overridden ? rfc3339Nanos(nanos) : undefined,
			);
		}
		expect(rfc3339Nanos(1765875682139425000n)).toBe("2025-12-16T09:01:22.139425+00:00");
		expect(rfc3339Nanos(1765875682000000000n)).toBe("2025-12-16T09:01:22+00:00");
		expect(rfc3339Nanos(1765875682100000000n)).toBe("2025-12-16T09:01:22.100+00:00");
		expect(rfc3339Nanos(1765875682100000001n)).toBe("2025-12-16T09:01:22.100000001+00:00");
		// Past i64 is `Bad input format provided`.
		expect(() => at(2n ** 63n)).toThrow("Bad input format provided");
	});
});

describe("the token (`authorizer.rs`, `token.rs`)", () => {
	const ask = (url: string, authorization?: string) =>
		new Request(url, {
			method: "POST",
			...(authorization === undefined ? {} : { headers: { authorization } }),
		});
	const URL_BASE = "https://h/i/v1/logs";

	it("token_comes_from_the_bearer_header_then_the_query_param", () => {
		expect(signalToken(ask(URL_BASE, "Bearer phc_header"))).toBe("phc_header");
		expect(signalToken(ask(`${URL_BASE}?token=phc_query`, "Bearer phc_header"))).toBe("phc_header");
		expect(signalToken(ask(`${URL_BASE}?token=phc_query`))).toBe("phc_query");
		expect(signalToken(ask(URL_BASE, "phc_bare"))).toBe("phc_bare");
		for (const [url, header] of [
			[URL_BASE, undefined],
			[`${URL_BASE}?token=`, undefined],
			[URL_BASE, "Bearer "],
			[`${URL_BASE}?token=phc_query`, "Bearer "],
		] as const) {
			expect(refusal(() => signalToken(ask(url, header)))).toEqual({
				status: 401,
				message: "No token provided",
			});
		}
	});

	it("structurally_impossible_tokens_are_rejected, a_personal_api_key_is_rejected_instead_of_silently_accepted", () => {
		// By the query: a header cannot carry a NUL or a crab.
		const refused = (token: string) =>
			refusal(() => signalToken(ask(`${URL_BASE}?token=${encodeURIComponent(token)}`)));
		for (const [token, reason] of [
			["a".repeat(65), "too_long"],
			["tokenwith\0nullbyte", "null_byte"],
			["🦀", "not_ascii"],
			["phx_personal_api_key", "personal_api_key"],
		] as const) {
			expect(refused(token)).toEqual({
				status: 401,
				message: `Invalid project API key (${reason}). Use your project API key, which you can find in your PostHog project settings.`,
			});
		}
		expect(signalToken(ask(URL_BASE, "Bearer phc_well_formed"))).toBe("phc_well_formed");
	});
});

describe("the body (`middleware.rs`, `service.rs`)", () => {
	it("translates_compression_query_param", () => {
		const encoding = (url: string, header?: string) =>
			contentEncoding(
				new Request(`https://h${url}`, header ? { headers: { "content-encoding": header } } : {}),
			);
		expect(encoding("/x?compression=gzip-js")).toBe("gzip");
		expect(encoding("/x?compression=gzip")).toBe("gzip");
		expect(encoding("/x")).toBe("");
		expect(encoding("/x?token=abc&ver=1.2.3")).toBe("");
		expect(encoding("/x?compression=base64")).toBe("");
		expect(encoding("/x?compression=gzip-js", "deflate")).toBe("deflate");
		expect(encoding("/x?token=abc&ip=0&_=123&compression=gzip-js&ver=1.2.3")).toBe("gzip");
	});

	const post = (
		body: Uint8Array,
		url = "https://h/i/v1/logs",
		headers: Record<string, string> = {},
	) => new Request(url, { method: "POST", body, headers });

	it("decode_body_if_gzip_magic_decompresses_without_header, …preserves_plain_body, …rejects_oversized_output", async () => {
		const payload = bytes('{"resourceLogs":[]}');
		expect(await signalBody(post(await gzip(payload)), 1024)).toEqual(payload);
		expect(await signalBody(post(payload), 1024)).toEqual(payload);
		const big = await gzip(new Uint8Array(2048).fill(97));
		expect(await refusalOf(() => signalBody(post(big), 1024))).toMatchObject({ status: 413 });
	});

	it("middleware_decompresses_gzip_js_query_param: posthog-js's gzip as text/plain", async () => {
		const payload = bytes('{"resourceLogs":[]}');
		const request = post(
			await gzip(payload),
			"https://h/i/v1/logs?token=phc_test&compression=gzip-js",
			{ "content-type": "text/plain" },
		);
		expect(await signalBody(request)).toEqual(payload);
	});

	it("refuses an encoding it does not take, and a body that is not what it says", async () => {
		const payload = bytes('{"resourceLogs":[]}');
		expect(
			await refusalOf(() => signalBody(post(payload, undefined, { "content-encoding": "snappy" }))),
		).toMatchObject({ status: 415 });
		expect(
			await refusalOf(() => signalBody(post(payload, undefined, { "content-encoding": "gzip" }))),
		).toMatchObject({ status: 400 });
		expect(await signalBody(post(payload, undefined, { "content-encoding": "identity" }))).toEqual(
			payload,
		);
	});
});

describe("values as text", () => {
	it("serde writes doubles as ryu does", () => {
		expect(
			[0.5, 1, 100, 1e15, 1e16, 1.5e17, 0.0001, 0.00001, 1e-7, -2.5, -0, 1e21].map(ryuDouble),
		).toEqual([
			"0.5",
			"1.0",
			"100.0",
			"1000000000000000.0",
			"1e16",
			"1.5e17",
			"0.0001",
			"0.00001",
			"1e-7",
			"-2.5",
			"-0.0",
			"1e21",
		]);
	});

	it("ClickHouse writes them back whole where whole", () => {
		expect([0.5, 1, 1e15, 1e-7, 1e21, -3].map(clickhouseDouble)).toEqual([
			"0.5",
			"1",
			"1000000000000000",
			"1e-7",
			"1e21",
			"-3",
		]);
	});

	it("an attribute's stored text", () => {
		expect(storedValue(undefined)).toBe("");
		expect(storedValue(null)).toBe("");
		expect(storedValue({ kind: "string", value: 'a"/b' })).toBe('a"/b');
		expect(storedValue({ kind: "double", value: Number.NaN })).toBe("");
		expect(storedValue({ kind: "double", value: 2.5 })).toBe("2.5");
		expect(storedValue({ kind: "bool", value: false })).toBe("false");
		expect(
			storedValue({
				kind: "kvlist",
				values: [
					{ key: "url", value: { kind: "string", value: "http://x\n" } },
					{ key: "url", value: { kind: "string", value: "http://y" } },
					{ key: "n", value: { kind: "double", value: 3 } },
				],
			}),
		).toBe('{"url":"http:\\/\\/y","n":3}');
		expect(
			serdeJson({ kind: "array", values: [{ kind: "bytes", value: Uint8Array.from([255]) }] }),
		).toBe('["/w=="]');
	});
});
