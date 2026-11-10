// @vitest-environment node
import * as v from "valibot";
import { describe, expect, it } from "vitest";

import { recordingsQuestion, ReplaySearch } from "./filters.ts";

describe("the Replays screen's filters", () => {
	it("ask for every recording in the range, newest first, where none is set", () => {
		expect(recordingsQuestion({}, "-7d")).toEqual({ kind: "recordings", window: { from: "-7d" } });
	});

	it("ask for a length, a failure, a page, an event, an order and an email searched", () => {
		expect(
			recordingsQuestion(
				{
					length: "1m",
					failed: "exception",
					page: "/checkout",
					event: "signed_up",
					order: "duration",
				},
				"-30d",
				" ada@ ",
			),
		).toEqual({
			kind: "recordings",
			window: { from: "-30d" },
			events: ["signed_up", "$exception"],
			having_predicates: [{ key: "duration", operator: "gte", value: 60 }],
			filters: [
				{ type: "recording", key: "visited_page", operator: "icontains", value: "/checkout" },
				{ type: "person", key: "email", operator: "icontains", value: "ada@" },
			],
			order: "duration",
		});
		expect(recordingsQuestion({ failed: "console" }, "-24h")).toMatchObject({
			having_predicates: [{ key: "console_error_count", operator: "gt", value: 0 }],
		});
	});

	it("drop from the URL what doesn't parse, so a shared link always opens", () => {
		expect(
			v.parse(ReplaySearch, { length: "2h", failed: "exception", order: "nope", page: " /a " }),
		).toEqual({
			length: undefined,
			failed: "exception",
			order: undefined,
			page: "/a",
			event: undefined,
		});
	});
});
