/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f, rust/capture/src/v1/:
 *
 *   context.rs               the header tests
 *   analytics/process.rs     batch and event validation
 *   analytics/types.rs       parsing, options, and what reaches ingestion
 *   analytics/response.rs    the response
 *   analytics/handler.rs     whole requests
 *   util.rs                  decompression
 *
 * and rust/capture/src/v0_request.rs, for the AI endpoint's event names; at
 * commit 32e0679b710122a757add9471be29002d32b993c, the AI endpoint's drops
 * and brotli and zstd; and from PostHog PR #108097 at its head
 * 42b68385d121ee2dc2ad6bbfd1eb242445ad79f7, open and so ahead of its merge,
 * the options' tests in analytics/types.rs and analytics/process.rs.
 *
 * Each `it` names the PostHog test it ports. Skew correction happens in the
 * ingest pipeline here, so its tests are in packages/ingest.
 */

import { brotliCompressSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
	onlyAiEvents,
	parseUuid,
	readV1Batch,
	readV1Context,
	sdkLibAndVersion,
	V1Error,
	v1ErrorResponse,
	v1Preflight,
	v1Response,
} from "./v1.ts";

const URL_ = "https://ingest.example.com/i/v1/analytics/events";
const UUID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

function validHeaders(overrides: Record<string, string | null> = {}): Headers {
	const headers = new Headers({
		authorization: "Bearer phc_test_token_123",
		"PostHog-Sdk-Info": "posthog-rs/1.0.0",
		"PostHog-Attempt": "1",
		"PostHog-Request-Id": "0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b",
		"PostHog-Request-Timestamp": "2025-01-15T10:30:00Z",
		"content-type": "application/json",
		"user-agent": "test-agent/1.0",
	});
	for (const [name, value] of Object.entries(overrides)) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	return headers;
}

function thrown(fn: () => unknown): V1Error {
	try {
		fn();
	} catch (error) {
		if (error instanceof V1Error) return error;
		throw error;
	}
	throw new Error("did not throw");
}

async function thrownAsync(promise: Promise<unknown>): Promise<V1Error> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof V1Error) return error;
		throw error;
	}
	throw new Error("did not throw");
}

function validEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		event: "$pageview",
		uuid: UUID,
		distinct_id: "user-42",
		timestamp: "2026-03-19T14:29:58.123Z",
		properties: {},
		...overrides,
	};
}

function batchBody(events: unknown[], extra: Record<string, unknown> = {}): string {
	return JSON.stringify({ created_at: "2026-03-19T14:30:00.000Z", batch: events, ...extra });
}

async function read(body: BodyInit, headers = validHeaders()) {
	const context = readV1Context(headers);
	return readV1Batch(new Request(URL_, { method: "POST", body, headers }), context);
}

async function compressed(
	text: string,
	format: "gzip" | "deflate" | "deflate-raw" | "br" | "zstd",
): Promise<Uint8Array> {
	if (format === "br") return new Uint8Array(brotliCompressSync(text));
	if (format === "zstd") return new Uint8Array(zstdCompressSync(text));
	const stream = new Response(text).body?.pipeThrough(new CompressionStream(format));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * PR #108097's `READABLE_BOOLS`: each value as JSON, and what a boolean option
 * reads it as, null being not set.
 */
const READABLE_BOOLS: ReadonlyArray<readonly [string, boolean | null]> = [
	["true", true],
	["false", false],
	['"true"', true],
	['"false"', false],
	['"t"', true],
	['"f"', false],
	['"yes"', true],
	['"no"', false],
	['"y"', true],
	['"n"', false],
	['"on"', true],
	['"off"', false],
	['"1"', true],
	['"0"', false],
	['"FALSE"', false],
	['"Yes"', true],
	['"  true  "', true],
	['"1.0"', true],
	['"0.0"', false],
	['"-0"', false],
	['"-1"', true],
	["1", true],
	["0", false],
	["0.0", false],
	["1.5", true],
	["42", true],
	["-1", true],
	["null", null],
	['""', null],
	['"   "', null],
];

/** PR #108097's `UNREADABLE_BOOLS`: values no boolean option can be read from. */
const UNREADABLE_BOOLS: readonly string[] = [
	"[1, 2, 3]",
	'{"nested": true}',
	'"maybe"',
	'"[Filtered]"',
	'"nan"',
	'"inf"',
];

describe("RequestContext::new", () => {
	it("all_valid_headers_returns_ok", () => {
		expect(readV1Context(validHeaders())).toMatchObject({
			token: "phc_test_token_123",
			attempt: 1,
			encoding: null,
			sentAt: Date.parse("2025-01-15T10:30:00Z"),
		});
	});

	it("missing_authorization_returns_401", () => {
		expect(thrown(() => readV1Context(validHeaders({ authorization: null })))).toMatchObject({
			tag: "missing_authorization",
			status: 401,
		});
	});

	it("missing_single_required_header", () => {
		const error = thrown(() => readV1Context(validHeaders({ "user-agent": null })));
		expect(error).toMatchObject({ tag: "missing_required_headers", status: 400 });
		expect(error.message).toContain('["user-agent"]');
	});

	it("missing_multiple_required_headers", () => {
		const error = thrown(() =>
			readV1Context(validHeaders({ "user-agent": null, "content-type": null })),
		);
		expect(error.message).toContain("user-agent");
		expect(error.message).toContain("content-type");
	});

	it("invalid_token_returns_error", () => {
		expect(
			thrown(() => readV1Context(validHeaders({ authorization: "Bearer phx_personal_key" }))),
		).toMatchObject({ tag: "invalid_api_token", status: 401 });
	});

	it("bearer_token_whitespace_trimmed", () => {
		expect(
			readV1Context(validHeaders({ authorization: "Bearer   phc_test_token_123  " })).token,
		).toBe("phc_test_token_123");
	});

	it.each(["bearer ", "BEARER ", "beaRER "])("bearer_scheme_case_insensitive: %s", (scheme) => {
		expect(
			readV1Context(validHeaders({ authorization: `${scheme}phc_test_token_123` })).token,
		).toBe("phc_test_token_123");
	});

	it("bad_authorization_format", () => {
		expect(
			thrown(() => readV1Context(validHeaders({ authorization: "Basic abc123" }))),
		).toMatchObject({ tag: "invalid_header_value", status: 400 });
	});

	it("wrong_content_type", () => {
		expect(
			thrown(() => readV1Context(validHeaders({ "content-type": "text/plain" }))),
		).toMatchObject({ tag: "unsupported_content_type", status: 415 });
	});

	it("content_type_with_charset", () => {
		expect(() =>
			readV1Context(validHeaders({ "content-type": "application/json; charset=utf-8" })),
		).not.toThrow();
	});

	it("content_type_case_insensitive", () => {
		expect(() => readV1Context(validHeaders({ "content-type": "Application/JSON" }))).not.toThrow();
	});

	it("bad_content_encoding", () => {
		expect(thrown(() => readV1Context(validHeaders({ "content-encoding": "lz4" })))).toMatchObject({
			tag: "unsupported_encoding",
			status: 415,
		});
	});

	// valid_content_encoding, for each of PostHog's SUPPORTED_ENCODINGS, which
	// it lowercases.
	it.each([
		["gzip", "gzip"],
		["deflate", "deflate"],
		["br", "br"],
		["zstd", "zstd"],
		["BR", "br"],
		["Zstd", "zstd"],
	])("valid_content_encoding: %s", (header, encoding) => {
		expect(readV1Context(validHeaders({ "content-encoding": header })).encoding).toBe(encoding);
	});

	it("invalid_uuid_request_id", () => {
		expect(
			thrown(() => readV1Context(validHeaders({ "PostHog-Request-Id": "not-a-uuid" }))),
		).toMatchObject({ tag: "invalid_header_value" });
	});

	it.each(["abc", "0"])("non_numeric_attempt / zero_attempt_returns_error: %s", (attempt) => {
		expect(thrown(() => readV1Context(validHeaders({ "PostHog-Attempt": attempt })))).toMatchObject(
			{
				tag: "invalid_header_value",
			},
		);
	});

	it("invalid_rfc3339_timestamp", () => {
		expect(
			thrown(() => readV1Context(validHeaders({ "PostHog-Request-Timestamp": "yesterday" }))),
		).toMatchObject({ tag: "invalid_header_value" });
	});
});

describe("sdk_lib_and_version", () => {
	it("sdk_lib_and_version_parses_canonical_format", () => {
		expect(sdkLibAndVersion("posthog-rs/1.0.0")).toEqual({ lib: "posthog-rs", version: "1.0.0" });
	});

	it("sdk_lib_and_version_splits_at_last_slash", () => {
		expect(sdkLibAndVersion("posthog/sub-sdk/2.3.4")).toEqual({
			lib: "posthog/sub-sdk",
			version: "2.3.4",
		});
	});

	it("sdk_lib_and_version_trims_whitespace", () => {
		expect(sdkLibAndVersion("  posthog-rs / 1.2.3  ")).toEqual({
			lib: "posthog-rs",
			version: "1.2.3",
		});
	});

	it("sdk_lib_and_version_rejects_oversized_value", () => {
		expect(sdkLibAndVersion(`posthog-rs/${"9".repeat(200)}`)).toBeNull();
	});

	it.each(["no-slash", "/1.0.0", "posthog-rs/", "/", "", "   /   "])(
		"sdk_lib_and_version_rejects_malformed_values: %j",
		(bad) => {
			expect(sdkLibAndVersion(bad)).toBeNull();
		},
	);
});

describe("validate_batch and parsing", () => {
	it("batch_empty", async () => {
		expect(await thrownAsync(read(batchBody([])))).toMatchObject({
			tag: "empty_batch",
			status: 400,
		});
	});

	it("batch_bad_created_at", async () => {
		expect(
			await thrownAsync(read(batchBody([validEvent()], { created_at: "not a date" }))),
		).toMatchObject({ tag: "invalid_batch", status: 400 });
	});

	it("empty_body", async () => {
		expect(await thrownAsync(read(""))).toMatchObject({ tag: "empty_body", status: 400 });
	});

	it("malformed_json", async () => {
		expect(await thrownAsync(read("{not json"))).toMatchObject({
			tag: "request_parsing_error",
			status: 400,
		});
	});

	it.each(["created_at", "batch"])("parse_batch_missing_%s", async (field) => {
		const body = JSON.parse(batchBody([validEvent()]));
		delete body[field];
		expect(await thrownAsync(read(JSON.stringify(body)))).toMatchObject({
			tag: "request_parsing_error",
		});
	});

	it.each(["event", "uuid", "distinct_id", "timestamp"])(
		"parse_event_missing_required_fields: %s",
		async (field) => {
			const event = validEvent();
			delete event[field];
			expect(await thrownAsync(read(batchBody([event])))).toMatchObject({
				tag: "request_parsing_error",
			});
		},
	);

	it("parse_batch_extra_fields_ignored", async () => {
		const batch = await read(batchBody([validEvent({ unknown: 1 })], { also_unknown: true }));
		expect(batch.events[0]?.outcome).toEqual({ result: "ok" });
	});

	it("parse_event_trims_uuid_and_distinct_id", async () => {
		const batch = await read(
			batchBody([validEvent({ uuid: `  ${UUID}  `, distinct_id: "  user-42  " })]),
		);
		expect(batch.events[0]?.uuid).toBe(UUID);
		expect(batch.events[0]?.wire?.distinct_id).toBe("user-42");
	});

	it("parse_event_whitespace_only_distinct_id_collapses_to_empty", async () => {
		const batch = await read(batchBody([validEvent({ distinct_id: "   " })]));
		expect(batch.events[0]?.outcome).toEqual({ result: "drop", details: "missing_distinct_id" });
	});

	it("parse_event_missing_options_defaults, parse_event_empty_options_ok", async () => {
		const batch = await read(
			batchBody([validEvent(), validEvent({ uuid: parseUuid(crypto.randomUUID()), options: {} })]),
		);
		expect(batch.events.map((e) => e.outcome.result)).toEqual(["ok", "ok"]);
	});

	// Nothing here reads either flag, so what there is to port is that no
	// value of either, readable or not, fails the batch.
	it("parse_batch_flags_are_lenient", async () => {
		for (const source of [...READABLE_BOOLS.map(([json]) => json), ...UNREADABLE_BOOLS]) {
			const value = JSON.parse(source);
			const batch = await read(
				batchBody([validEvent()], { capture_internal: value, historical_migration: value }),
			);
			expect(batch.events[0]?.outcome, source).toEqual({ result: "ok" });
		}
	});
});

describe("validate_event", () => {
	const drop = async (overrides: Record<string, unknown>) =>
		(await read(batchBody([validEvent(overrides)]))).events[0]?.outcome;

	it("event_valid", async () => {
		expect(await drop({})).toEqual({ result: "ok" });
	});

	it("event_empty_name", async () => {
		expect(await drop({ event: "" })).toEqual({ result: "drop", details: "missing_event_name" });
	});

	it("event_name_too_long, event_name_at_max_length_ok", async () => {
		expect(await drop({ event: "x".repeat(201) })).toEqual({
			result: "drop",
			details: "event_name_too_long",
		});
		expect(await drop({ event: "x".repeat(200) })).toEqual({ result: "ok" });
	});

	it("event_distinct_id_too_large, event_distinct_id_at_max_size_ok", async () => {
		expect(await drop({ distinct_id: "d".repeat(201) })).toEqual({
			result: "drop",
			details: "distinct_id_too_large",
		});
		expect(await drop({ distinct_id: "d".repeat(200) })).toEqual({ result: "ok" });
	});

	it("event_distinct_id_length_checked_after_trim", async () => {
		expect(await drop({ distinct_id: `  ${"d".repeat(200)}  ` })).toEqual({ result: "ok" });
		expect(await drop({ distinct_id: `  ${"d".repeat(201)}  ` })).toMatchObject({ result: "drop" });
	});

	// Rust's String::len is bytes: 67 three-byte characters are 201 bytes.
	it("measures a distinct id in bytes, as Rust's len() does", async () => {
		expect(await drop({ distinct_id: "€".repeat(67) })).toMatchObject({
			details: "distinct_id_too_large",
		});
	});

	it.each(["", "not a date", "2026-03-19"])("event_bad_timestamp: %j", async (timestamp) => {
		expect(await drop({ timestamp })).toEqual({
			result: "drop",
			details: "invalid_event_timestamp",
		});
	});

	it("event_performance_event_rejected", async () => {
		expect(await drop({ event: "$performance_event" })).toEqual({
			result: "drop",
			details: "dropped_performance_event",
		});
	});

	it.each([[[1, 2, 3]], ["a string"], [null]])(
		"event_malformed_properties: %j",
		async (properties) => {
			expect(await drop({ properties })).toEqual({
				result: "drop",
				details: "malformed_event_properties",
			});
		},
	);

	it("validate_events_structural_error_takes_precedence_over_invalid_options", async () => {
		expect(await drop({ event: "", options: { cookieless_mode: [1, 2, 3] } })).toEqual({
			result: "drop",
			details: "missing_event_name",
		});
	});

	it.each([
		["bad_value", "user-1", { cookieless_mode: [1, 2, 3] }, "invalid_options"],
		["placeholder_without_option", "$posthog_cookieless", null, "cookieless_mode_required"],
		[
			"padded_placeholder_is_trimmed_first",
			"  $posthog_cookieless ",
			{},
			"cookieless_mode_required",
		],
		["placeholder_with_option", "$posthog_cookieless", { cookieless_mode: true }, null],
	])(
		"validate_events_option_rules_drop_only_the_offending_event: %s",
		async (_case, distinct_id, options, drop) => {
			const other = "b1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5e";
			const batch = await read(
				batchBody([
					validEvent({ distinct_id: "user-ok" }),
					validEvent({ uuid: other, distinct_id, options }),
				]),
			);
			expect(batch.events.map((e) => e.outcome)).toEqual([
				{ result: "ok" },
				drop ? { result: "drop", details: drop } : { result: "ok" },
			]);
		},
	);

	it("validate_events_illegal_distinct_id_flags_person_processing_disabled", async () => {
		const batch = await read(batchBody([validEvent({ distinct_id: "  NULL  " })]));
		expect(batch.events[0]).toMatchObject({
			outcome: { result: "ok", details: "person_processing_disabled" },
			personless: true,
		});
		expect([...batch.personless]).toEqual(["NULL"]);
	});

	it("event_legal_distinct_ids_accepted", async () => {
		const batch = await read(batchBody([validEvent({ distinct_id: "user_null" })]));
		expect(batch.events[0]?.personless).toBe(false);
	});

	it.each([
		[
			"validate_events_duplicate_uuid_bails_batch",
			[validEvent(), validEvent()],
			"duplicate_event_uuid",
		],
		[
			"validate_events_invalid_uuid_bails_batch",
			[validEvent({ uuid: "nope" })],
			"invalid_event_uuid",
		],
		["validate_events_empty_uuid_bails_batch", [validEvent({ uuid: "" })], "missing_event_uuid"],
	])("%s", async (_name, events, tag) => {
		expect(await thrownAsync(read(batchBody(events)))).toMatchObject({ tag, status: 400 });
	});

	// A duplicate is a duplicate however the uuid is written.
	it("validate_events_duplicate_uuid_via_realistic_pair", async () => {
		const upper = UUID.toUpperCase();
		expect(
			await thrownAsync(read(batchBody([validEvent(), validEvent({ uuid: upper })]))),
		).toMatchObject({
			tag: "duplicate_event_uuid",
		});
	});

	it("validate_events_preserves_input_order", async () => {
		const uuids = Array.from({ length: 5 }, () => parseUuid(crypto.randomUUID()) as string);
		const batch = await read(batchBody(uuids.map((uuid) => validEvent({ uuid }))));
		expect(batch.events.map((e) => e.uuid)).toEqual(uuids);
	});
});

describe("RawOptions::validate_for", () => {
	const wire = async (options: unknown, distinct_id = "user-42") =>
		(await read(batchBody([validEvent({ options, distinct_id })]))).events[0];
	const INVALID = { result: "drop", details: "invalid_options" };

	/** Each boolean option, and the property ingestion takes it back in. */
	const BOOLEAN_OPTIONS = [
		["cookieless_mode", "$cookieless_mode"],
		["disable_skew_correction", "$ignore_sent_at"],
		["process_person_profile", "$process_person_profile"],
	] as const;

	it.each(BOOLEAN_OPTIONS)("raw_options_bool_coercion_valid: %s", async (key, property) => {
		for (const [source, expected] of READABLE_BOOLS) {
			const event = await wire({ [key]: JSON.parse(source) });
			expect(event?.outcome, source).toEqual({ result: "ok" });
			const properties = event?.wire?.properties ?? {};
			if (expected === null) expect(properties, source).not.toHaveProperty(property);
			else expect(properties[property], source).toBe(expected);
		}
	});

	it.each(BOOLEAN_OPTIONS)("raw_options_bool_uncoercible: %s", async (key) => {
		for (const source of UNREADABLE_BOOLS) {
			expect((await wire({ [key]: JSON.parse(source) }))?.outcome, source).toEqual(INVALID);
		}
	});

	// Not PostHog's: where Rust's float grammar, which PostHog reads numeric
	// strings with, and JavaScript's Number part.
	it.each([
		["0x10", null],
		["0b1", null],
		["1_000", null],
		["Infinity", null],
		["1e999", null],
		[".5", true],
		["1.", true],
		["+1", true],
		["-0.0", false],
		["1e-999", false],
	])("reads the numeric string %j as Rust does", async (value, expected) => {
		const event = await wire({ process_person_profile: value });
		if (expected === null) expect(event?.outcome).toEqual(INVALID);
		else expect(event?.wire?.properties?.$process_person_profile).toBe(expected);
	});

	it.each([
		["string", "tour-123", "tour-123"],
		["padded_kept_unchanged", " tour-123 ", " tour-123 "],
		["null_is_unset", null, undefined],
		["empty_is_unset", "", undefined],
		["blank_is_unset", "  ", undefined],
	])("raw_options_product_tour_id_coercion_valid: %s", async (_case, input, expected) => {
		const event = await wire({ product_tour_id: input });
		expect(event?.outcome).toEqual({ result: "ok" });
		expect(event?.wire?.properties?.$product_tour_id).toBe(expected);
	});

	it.each([
		["integer", 999],
		["negative_integer", -5],
		["float", 1.5],
		["bool", true],
		["array", ["a"]],
		["object", { nested: true }],
	])("raw_options_product_tour_id_uncoercible: %s", async (_case, input) => {
		expect((await wire({ product_tour_id: input }))?.outcome).toEqual(INVALID);
	});

	// Which keys failed is for PostHog's ingestion warning, not ported; the
	// event is dropped all the same.
	it("raw_options_invalid_keys_reported_once_in_check_order", async () => {
		const event = await wire({
			product_tour_id: 7,
			disable_skew_correction: [false],
			cookieless_mode: { bad: true },
			process_person_profile: null,
		});
		expect(event?.outcome).toEqual(INVALID);
	});

	it.each([["just a string"], [[1]], [true], [42]])(
		"raw_options_non_object_value_returns_error: %j",
		async (options) => {
			expect((await wire(options))?.outcome).toEqual(INVALID);
		},
	);

	it("raw_options_unknown_fields_ignored", async () => {
		const event = await wire({ cookieless_mode: true, some_unknown_future_field: 42 });
		expect(event?.outcome).toEqual({ result: "ok" });
		expect(event?.wire?.properties?.$cookieless_mode).toBe(true);
	});

	// 999 is read as true; "banana" cannot be read, and drops the event.
	it("batch_deserialization_survives_mistyped_options", async () => {
		const event = await wire({ disable_skew_correction: 999, cookieless_mode: "banana" });
		expect(event?.outcome).toEqual(INVALID);
	});

	it.each([
		["placeholder_with_true", "$posthog_cookieless", { cookieless_mode: true }, null],
		["placeholder_with_yes", "$posthog_cookieless", { cookieless_mode: "yes" }, null],
		["placeholder_with_one", "$posthog_cookieless", { cookieless_mode: 1 }, null],
		["placeholder_without_options", "$posthog_cookieless", null, "cookieless_mode_required"],
		["placeholder_empty_options", "$posthog_cookieless", {}, "cookieless_mode_required"],
		[
			"placeholder_null_option",
			"$posthog_cookieless",
			{ cookieless_mode: null },
			"cookieless_mode_required",
		],
		[
			"placeholder_blank_option",
			"$posthog_cookieless",
			{ cookieless_mode: "" },
			"cookieless_mode_required",
		],
		[
			"placeholder_false",
			"$posthog_cookieless",
			{ cookieless_mode: false },
			"cookieless_mode_required",
		],
		[
			"placeholder_no",
			"$posthog_cookieless",
			{ cookieless_mode: "no" },
			"cookieless_mode_required",
		],
		["bad_value_wins", "$posthog_cookieless", { cookieless_mode: "maybe" }, "invalid_options"],
		[
			"other_bad_value_wins",
			"$posthog_cookieless",
			{ cookieless_mode: true, product_tour_id: 5 },
			"invalid_options",
		],
		["real_id_without_options", "user-1", null, null],
		["uppercase_is_not_placeholder", "$POSTHOG_COOKIELESS", null, null],
		["suffix_is_not_placeholder", "$posthog_cookieless_1", null, null],
		// Not in PostHog's table: an unreadable value wins even where the
		// placeholder rule would also drop the event.
		[
			"other_bad_value_wins_without_the_option",
			"$posthog_cookieless",
			{ product_tour_id: 5 },
			"invalid_options",
		],
	])("raw_options_validate_for_placeholder: %s", async (_case, distinctId, options, drop) => {
		expect((await wire(options, distinctId))?.outcome).toEqual(
			drop ? { result: "drop", details: drop } : { result: "ok" },
		);
	});

	// Ingestion turns person processing off only for a JSON false, so what goes
	// back into properties is the boolean read, never the sender's own form.
	it.each([
		["cookieless_yes", "cookieless_mode", "YES", "$cookieless_mode", true],
		["skew_off", "disable_skew_correction", "off", "$ignore_sent_at", false],
		["skew_t", "disable_skew_correction", "t", "$ignore_sent_at", true],
		["person_profile_float_zero", "process_person_profile", 0.0, "$process_person_profile", false],
		["person_profile_no", "process_person_profile", " no ", "$process_person_profile", false],
	])(
		"serialize_injects_lenient_options_as_booleans: %s",
		async (_case, key, raw, property, expected) => {
			expect((await wire({ [key]: raw }))?.wire?.properties?.[property]).toBe(expected);
		},
	);

	// option_drops_report_their_reason_and_share_one_warning, less the
	// warning: each event's answer, on the analytics endpoint and the AI one.
	it.each([
		["analytics_deployment", "$pageview", false],
		["ai_deployment", "$ai_generation", true],
	])("option_drops_report_their_reason: %s", async (_case, event, aiOnly) => {
		const sent: Array<[string, unknown, unknown]> = [
			["$posthog_cookieless", null, { result: "drop", details: "cookieless_mode_required" }],
			[
				"$posthog_cookieless",
				{ cookieless_mode: false },
				{ result: "drop", details: "cookieless_mode_required" },
			],
			["user-1", { product_tour_id: 5 }, INVALID],
			["$posthog_cookieless", { cookieless_mode: true }, { result: "ok" }],
			[
				"user-2",
				{ cookieless_mode: "YES", disable_skew_correction: "off", process_person_profile: 0.0 },
				{ result: "ok" },
			],
			[
				"$posthog_cookieless",
				{ cookieless_mode: " t ", disable_skew_correction: 1, process_person_profile: "n" },
				{ result: "ok" },
			],
		];
		const batch = await read(
			batchBody(
				sent.map(([distinct_id, options]) =>
					validEvent({ event, uuid: crypto.randomUUID(), distinct_id, options }),
				),
			),
		);
		const events = aiOnly ? onlyAiEvents(batch.events) : batch.events;
		expect(events.map((e) => e.outcome)).toEqual(sent.map(([, , outcome]) => outcome));
	});
});

describe("serialize: what reaches ingestion", () => {
	it("serialize_injects_lib_from_sdk_info_header, header wins over client properties", async () => {
		const batch = await read(
			batchBody([
				validEvent({ properties: { $lib: "client-lib", $lib_version: "9.9.9", custom_prop: 42 } }),
			]),
		);
		expect(batch.events[0]?.wire?.properties).toMatchObject({
			$lib: "posthog-rs",
			$lib_version: "1.0.0",
			custom_prop: 42,
		});
	});

	it("serialize_malformed_sdk_info_skips_lib_injection", async () => {
		const batch = await read(
			batchBody([validEvent({ properties: { $lib: "client-lib" } })]),
			validHeaders({ "PostHog-Sdk-Info": "no-slash" }),
		);
		expect(batch.events[0]?.wire?.properties?.$lib).toBe("client-lib");
	});

	it("serialize_all_options_injected, with session and window", async () => {
		const batch = await read(
			batchBody([
				validEvent({
					session_id: "sess-1",
					window_id: "win-1",
					options: {
						cookieless_mode: true,
						disable_skew_correction: true,
						product_tour_id: "tour-1",
						process_person_profile: false,
					},
				}),
			]),
		);
		expect(batch.events[0]?.wire?.properties).toEqual({
			$session_id: "sess-1",
			$window_id: "win-1",
			$cookieless_mode: true,
			$ignore_sent_at: true,
			$product_tour_id: "tour-1",
			$process_person_profile: false,
			$lib: "posthog-rs",
			$lib_version: "1.0.0",
		});
	});

	it("serialize_data_timestamp_is_original_not_adjusted", async () => {
		const batch = await read(batchBody([validEvent()]));
		expect(batch.events[0]?.wire?.timestamp).toBe("2026-03-19T14:29:58.123Z");
	});

	it("serialize_existing_properties_preserved, $set in properties", async () => {
		const batch = await read(
			batchBody([
				validEvent({ event: "$identify", properties: { $set: { name: "Test User" }, a: 1 } }),
			]),
		);
		expect(batch.events[0]?.wire).toMatchObject({
			event: "$identify",
			distinct_id: "user-42",
			uuid: UUID,
			properties: { $set: { name: "Test User" }, a: 1 },
		});
	});
});

describe("decompress_payload", () => {
	const json = batchBody([validEvent()]);

	it("gzip_compressed_payload", async () => {
		const batch = await read(
			await compressed(json, "gzip"),
			validHeaders({ "content-encoding": "gzip" }),
		);
		expect(batch.events[0]?.outcome).toEqual({ result: "ok" });
	});

	it("decompress_deflate_zlib_wrapped_valid", async () => {
		const body = await compressed(json, "deflate");
		expect(body[0]).toBe(0x78);
		const batch = await read(body, validHeaders({ "content-encoding": "deflate" }));
		expect(batch.events[0]?.outcome).toEqual({ result: "ok" });
	});

	it("decompress_deflate_raw_valid", async () => {
		const body = await compressed(json, "deflate-raw");
		expect(body[0]).not.toBe(0x78);
		const batch = await read(body, validHeaders({ "content-encoding": "deflate" }));
		expect(batch.events[0]?.outcome).toEqual({ result: "ok" });
	});

	it.each(["br", "zstd"] as const)(
		"decompress_%s_valid, split_limits_both_within_bounds_succeeds",
		async (format) => {
			const batch = await read(
				await compressed(json, format),
				validHeaders({ "content-encoding": format }),
			);
			expect(batch.events[0]?.outcome).toEqual({ result: "ok" });
		},
	);

	it("decompress_invalid_gzip_data", async () => {
		expect(
			await thrownAsync(
				read(new Uint8Array([1, 2, 3, 4]), validHeaders({ "content-encoding": "gzip" })),
			),
		).toMatchObject({ tag: "request_decoding_error", status: 400 });
	});

	it.each([
		["br", "this is not brotli"],
		["zstd", "this is not zstd"],
	])("decompress_invalid_%s_data", async (format, garbage) => {
		expect(
			await thrownAsync(read(garbage, validHeaders({ "content-encoding": format }))),
		).toMatchObject({ tag: "request_decoding_error", status: 400 });
	});

	it.each(["gzip", "br", "zstd"] as const)(
		"split_limits_%s_bomb_rejected_at_decompression",
		async (format) => {
			const bomb = await compressed(`{"pad":"${"x".repeat(11 * 1024 * 1024)}"}`, format);
			expect(
				await thrownAsync(read(bomb, validHeaders({ "content-encoding": format }))),
			).toMatchObject({ tag: "payload_too_large", status: 413 });
		},
	);

	it("split_limits_compressed_over_wire_limit_rejected", async () => {
		const huge = new Uint8Array(10 * 1024 * 1024 + 1);
		expect(await thrownAsync(read(huge))).toMatchObject({ tag: "payload_too_large", status: 413 });
	});
});

describe("BatchResponse", () => {
	const request = new Request(URL_, {
		method: "POST",
		headers: {
			"PostHog-Request-Id": "0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b",
			origin: "https://a.dev",
		},
	});

	it("into_response_body_json_shape, batch_response_preserves_insertion_order", async () => {
		const response = v1Response(request, [
			{ uuid: "b", outcome: { result: "ok" } },
			{ uuid: "a", outcome: { result: "drop", details: "missing_event_name" } },
		]);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/json");
		expect(await response.text()).toBe(
			'{"results":{"b":{"result":"ok"},"a":{"result":"drop","details":"missing_event_name"}}}',
		);
	});

	it("into_response_retry_after_present_when_retry, absent otherwise", () => {
		expect(
			v1Response(request, [
				{ uuid: "a", outcome: { result: "retry", details: "not_persisted" } },
			]).headers.get("retry-after"),
		).toBe("1");
		expect(
			v1Response(request, [{ uuid: "a", outcome: { result: "ok" } }]).headers.get("retry-after"),
		).toBeNull();
	});

	it("common_headers_passes_through_request_id", () => {
		const response = v1Response(request, []);
		expect(response.headers.get("PostHog-Request-Id")).toBe("0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b");
		expect(response.headers.get("access-control-allow-origin")).toBe("https://a.dev");
		expect(response.headers.get("access-control-allow-credentials")).toBe("true");
	});

	it("an error has PostHog's body, and Retry-After only when retryable", async () => {
		const refused = v1ErrorResponse(
			request,
			new V1Error("empty_batch", 400, "request batch is empty"),
		);
		expect(refused.status).toBe(400);
		expect(refused.headers.get("retry-after")).toBeNull();
		expect(await refused.json()).toEqual({
			error: "empty_batch",
			error_description: "request batch is empty",
			error_uri: "https://posthog.com/docs/api",
		});
		const unavailable = v1ErrorResponse(request, new V1Error("service_unavailable", 503, "down"));
		expect(unavailable.headers.get("retry-after")).toBe("1");
	});

	it("preflight_answered_by_v1_cors", () => {
		const response = v1Preflight(
			new Request(URL_, {
				method: "OPTIONS",
				headers: {
					origin: "https://a.dev",
					"access-control-request-headers": "authorization, posthog-sdk-info",
				},
			}),
		);
		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
		expect(response.headers.get("access-control-allow-headers")).toBe(
			"authorization, posthog-sdk-info",
		);
	});
});

describe("parseUuid", () => {
	it.each([
		[UUID, UUID],
		[UUID.toUpperCase(), UUID],
		[UUID.replaceAll("-", ""), UUID],
		[`{${UUID}}`, UUID],
		[`urn:uuid:${UUID}`, UUID],
		["not-a-uuid", null],
	])("%s", (input, expected) => {
		expect(parseUuid(input)).toBe(expected);
	});
});

describe("the AI endpoint's events", () => {
	// ai_mode_gates_on_the_ai_lane_predicate, under the prefix predicate, with
	// the names of from_event_name_mapping.
	it.each([
		["$ai_generation", true],
		["$ai_span", true],
		["$ai_trace", true],
		["$ai_generation_summary", true],
		["$ai_embedding", true],
		["$ai_evaluation", true],
		["$ai_metric", true],
		["$ai_feedback", true],
		["$ai_tag", true],
		["$ai_trace_summary", true],
		["$ai_evaluation_report", true],
		// Any name with the prefix, on PostHog's old list or not.
		["$ai_not_a_real_event", true],
		["$ai_call", true],
		["$ai_generation_enriched", true],
		["$ai_model_failover", true],
		["$aigeneration", false],
		["$AI_generation", false],
		["ai_generation", false],
		["$pageview", false],
		["$exception", false],
		["$$heatmap", false],
		["custom_event", false],
	])("%s is taken: %s", async (event, taken) => {
		const batch = await read(batchBody([validEvent({ event })]));
		const [only] = onlyAiEvents(batch.events);
		expect(only?.outcome).toEqual(
			taken ? { result: "ok" } : { result: "drop", details: "misrouted_event" },
		);
		expect(only?.wire === null).toBe(!taken);
	});

	it("keeps a drop made earlier as it was", async () => {
		const batch = await read(batchBody([validEvent({ event: "" })]));
		expect(onlyAiEvents(batch.events)[0]?.outcome).toEqual({
			result: "drop",
			details: "missing_event_name",
		});
	});

	it("an AI event keeps what validation said; any other event is dropped", async () => {
		const other = "b1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
		const batch = await read(
			batchBody([
				validEvent({ event: "$ai_generation", distinct_id: "anonymous" }),
				validEvent({ uuid: other, distinct_id: "anonymous" }),
			]),
		);
		const [ai, pageview] = onlyAiEvents(batch.events);
		expect(ai?.outcome).toEqual({ result: "ok", details: "person_processing_disabled" });
		expect(ai?.personless).toBe(true);
		expect(pageview?.outcome).toEqual({ result: "drop", details: "misrouted_event" });
		expect(pageview?.personless).toBe(false);
	});
});
