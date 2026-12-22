import { describe, expect, it } from "vitest";

import { occurrenceOf, placeOf, traceText } from "./exception.ts";

describe("an occurrence", () => {
	it("reads its exceptions, their frames most recent first, as resolved", () => {
		const occurrence = occurrenceOf(
			JSON.stringify({
				$exception_list: [
					{
						type: "TypeError",
						value: "x is undefined",
						mechanism: { handled: false },
						stacktrace: {
							frames: [
								{
									mangled_name: "?",
									in_app: false,
									junk_drawer: { raw_frame: { filename: "https://cdn/lib.js" } },
								},
								{
									resolved_name: "drill",
									source: "src/drill.ts",
									line: 23,
									column: 14,
									in_app: true,
								},
							],
						},
					},
				],
				$current_url: "https://example.com/?drill=1",
				$app_version: "3637cb8",
				$browser: "Chrome",
				$browser_version: 130,
				$os: "Mac OS X",
			}),
		);
		expect(occurrence.exceptions).toEqual([
			{
				type: "TypeError",
				message: "x is undefined",
				handled: false,
				frames: [
					{ name: "drill", source: "src/drill.ts", line: 23, column: 14, inApp: true },
					{
						name: "<anonymous>",
						source: "https://cdn/lib.js",
						line: null,
						column: null,
						inApp: false,
					},
				],
			},
		]);
		expect(occurrence).toMatchObject({
			url: "https://example.com/?drill=1",
			release: "3637cb8",
			browser: "Chrome 130",
			os: "Mac OS X",
			sessionId: null,
		});
		const [first] = occurrence.exceptions[0]?.frames ?? [];
		expect(first && placeOf(first)).toBe("src/drill.ts:23:14");
		expect(traceText(occurrence.exceptions)).toBe(
			"TypeError: x is undefined\n    at drill (src/drill.ts:23:14)\n    at <anonymous> (https://cdn/lib.js)",
		);
	});

	it("reads nothing from properties that aren't an object, or carry no exceptions", () => {
		expect(occurrenceOf("not json").exceptions).toEqual([]);
		expect(occurrenceOf("[]").exceptions).toEqual([]);
		expect(occurrenceOf("{}").browser).toBeNull();
	});
});
