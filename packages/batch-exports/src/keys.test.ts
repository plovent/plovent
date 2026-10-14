/**
 * PostHog's tests of a batch export's object keys
 * (`products/batch_exports/backend/tests/temporal/destinations/test_utils.py`
 * at `6e7cc9f`, `test_get_object_key`), and of its prefixes' templates
 * (`tests/temporal/destinations/s3/test_workflow_with_local_object_storage.py`,
 * the prefixes it runs). PostHog's `S3InsertInputs` defaults
 * `legacy_parquet_extension` on; new exports have it off, and plovent keeps
 * no such option, so its Parquet case is named without the codec.
 */

import { describe, expect, it } from "vitest";
import {
	type Compression,
	type FileFormat,
	keyPrefix,
	manifestKey,
	objectKey,
	pythonFormat,
} from "./keys.ts";

const START = "2023-01-01 00:00:00";
const END = "2023-01-01 01:00:00";

describe("test_get_object_key", () => {
	const cases: [
		string,
		{ fileFormat?: FileFormat; compression?: Compression; split?: boolean },
		string,
	][] = [
		["/", {}, "2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl"],
		[
			"invalid-template-variables-{invalid}",
			{},
			"invalid-template-variables-{invalid}/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl",
		],
		[
			"invalid-format-spec-{data_interval_start:hour}",
			{},
			"invalid-format-spec-{data_interval_start:hour}/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl",
		],
		["", {}, "2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl"],
		["", { compression: "gzip" }, "2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl.gz"],
		["", { compression: "brotli" }, "2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl.br"],
		["my-fancy-prefix", {}, "my-fancy-prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl"],
		["/my-fancy-prefix", {}, "my-fancy-prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl"],
		[
			"my-fancy-prefix",
			{ compression: "gzip" },
			"my-fancy-prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl.gz",
		],
		[
			"my-fancy-prefix",
			{ compression: "brotli" },
			"my-fancy-prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl.br",
		],
		[
			"my-fancy-prefix-with-a-forwardslash/",
			{},
			"my-fancy-prefix-with-a-forwardslash/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl",
		],
		[
			"/my-fancy-prefix-with-a-forwardslash/",
			{},
			"my-fancy-prefix-with-a-forwardslash/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl",
		],
		["nested/prefix/", {}, "nested/prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl"],
		["/nested/prefix/", {}, "nested/prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl"],
		[
			"/nested/prefix/",
			{ compression: "gzip" },
			"nested/prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl.gz",
		],
		[
			"/nested/prefix/",
			{ compression: "brotli" },
			"nested/prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.jsonl.br",
		],
		// PostHog's legacy-extension default would name it `.parquet.sz`.
		[
			"/nested/prefix/",
			{ fileFormat: "Parquet", compression: "snappy" },
			"nested/prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.parquet",
		],
		[
			"/nested/prefix/",
			{ fileFormat: "Parquet" },
			"nested/prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.parquet",
		],
		[
			"/nested/prefix/",
			{ fileFormat: "Parquet", compression: "gzip" },
			"nested/prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.parquet",
		],
		[
			"/nested/prefix/",
			{ fileFormat: "Parquet", compression: "brotli" },
			"nested/prefix/2023-01-01 00:00:00-2023-01-01 01:00:00.parquet",
		],
		["/", { split: true }, "2023-01-01 00:00:00-2023-01-01 01:00:00-0.jsonl"],
	];
	it.each(cases)("%s %j", (prefix, options, expected) => {
		expect(
			objectKey({
				prefix,
				dataIntervalStart: START,
				dataIntervalEnd: END,
				model: null,
				fileFormat: options.fileFormat ?? "JSONLines",
				compression: options.compression ?? null,
				includeFileNumber: options.split ?? false,
			}),
		).toBe(expected);
	});
});

describe("prefixes as templates", () => {
	const start = "2023-04-20T14:00:00+00:00";
	const end = "2023-04-20T15:00:00+00:00";
	it.each([
		[
			"posthog-{table}/{year}-{month}-{day}/{hour}:{minute}:{second}",
			"events",
			"posthog-events/2023-04-20/15:00:00",
		],
		["posthog-{table}/{hour}:{minute}:{second}", "persons", "posthog-persons/15:00:00"],
		["my-fancy-prefix-{data_interval_start}", "events", `my-fancy-prefix-${start}`],
		["{table}/{data_interval_end}", "persons", `persons/${end}`],
	] as const)("%s, %s", (prefix, model, expected) => {
		expect(keyPrefix(prefix, start, end, model)).toBe(expected);
	});

	it("names the date by the run's end, as PostHog does", () => {
		expect(
			keyPrefix(
				"{year}/{month}/{day}",
				"2024-01-01T00:00:00+00:00",
				"2024-01-02T00:00:00+00:00",
				"events",
			),
		).toBe("2024/01/02");
	});

	it("says when a prefix is used as written", () => {
		const warnings: string[] = [];
		expect(keyPrefix("{nope}", start, end, "events", (message) => warnings.push(message))).toBe(
			"{nope}",
		);
		expect(warnings).toEqual([
			"The key prefix '{nope}' will be used as-is since it contains invalid template variables: 'nope'",
		]);
	});

	it("is Python's format: escapes, indexes, conversions and a string's spec", () => {
		const values = { year: "2023", table: "events" };
		expect(pythonFormat("{{year}}-{year}", values)).toBe("{year}-2023");
		expect(pythonFormat("{year[2]}{year[3]}", values)).toBe("23");
		expect(pythonFormat("{table!r}", values)).toBe("'events'");
		expect(pythonFormat("{table:>8}|{table:*^10}|{table:.3}", values)).toBe(
			"  events|**events**|eve",
		);
		for (const bad of ["{year:d}", "{}", "{0}", "{year", "year}", "{table.real}", "{year[9]}"]) {
			expect(() => pythonFormat(bad, values), bad).toThrow();
		}
	});

	it("names a split run's manifest beside its files", () => {
		expect(manifestKey("exports/{table}", START, END, "events")).toBe(
			`exports/events/${START}-${END}_manifest.json`,
		);
	});

	it("writes a run from the beginning of time's start as Python writes None, and its template's as START", () => {
		expect(
			objectKey({
				prefix: "{table}/{data_interval_start}",
				dataIntervalStart: null,
				dataIntervalEnd: END,
				model: "persons",
				fileFormat: "JSONLines",
				compression: "gzip",
				fileNumber: 2,
				includeFileNumber: true,
			}),
		).toBe(`persons/START/None-${END}-2.jsonl.gz`);
		expect(manifestKey("exports", null, END, "persons")).toBe(`exports/None-${END}_manifest.json`);
	});
});
