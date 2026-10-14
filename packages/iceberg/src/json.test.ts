import { describe, expect, it } from "vitest";
import { parseJson, stringifyJson } from "./json.ts";

describe("JSON with 64-bit ids", () => {
	it("keeps a snapshot id a number would round", () => {
		const parsed = parseJson('{"current-snapshot-id":3271760341381217680}') as Record<
			string,
			unknown
		>;
		expect(parsed["current-snapshot-id"]).toBe(3271760341381217680n);
		expect(JSON.parse('{"id":3271760341381217680}').id).toBe(3271760341381218000);
	});

	it("reads every snapshot id as a bigint, however small, so there is one type to handle", () => {
		const parsed = parseJson(
			'{"snapshot-id":12,"parent-snapshot-id":7,"sequence-number":12}',
		) as Record<string, unknown>;
		expect(parsed).toEqual({ "snapshot-id": 12n, "parent-snapshot-id": 7n, "sequence-number": 12 });
	});

	it("leaves every other number, and null ids, as they are", () => {
		expect(parseJson('{"a":1.5,"b":-3,"c":1e3,"snapshot-id":null}')).toEqual({
			a: 1.5,
			b: -3,
			c: 1000,
			"snapshot-id": null,
		});
	});

	it("writes a bigint back exactly", () => {
		const text = stringifyJson({
			"snapshot-id": 3271760341381217680n,
			list: [9223372036854775807n],
			n: 2,
		});
		expect(text).toBe('{"snapshot-id":3271760341381217680,"list":[9223372036854775807],"n":2}');
		expect(parseJson(text)).toEqual({
			"snapshot-id": 3271760341381217680n,
			list: [9223372036854775807n],
			n: 2,
		});
	});
});
