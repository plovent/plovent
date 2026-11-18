/**
 * Conversions to ad platforms (API.md §5.63): what `test_conversion` takes
 * and answers, for the OpenAPI document.
 */

import * as v from "valibot";
import { ConversionTestRequest } from "./adconversions.ts";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const ConversionTest = v.object({
	platform: describe(v.string(), "`Meta`, `Google Ads`, `OpenAI` or `Microsoft Advertising`"),
	check: describe(
		v.picklist(["validate_only", "test_event", "local"]),
		"`validate_only`: the platform's own dry run, nothing stored (Google, OpenAI); `test_event`: one event with Meta's test event code, shown in Events Manager's Test Events, not a dry run; `local`: Plovent's own validation, nothing sent",
	),
	visible: describe(v.boolean(), "Whether anything reached the platform where it can be seen"),
	ok: describe(v.boolean(), "Whether it would be, or was, taken"),
	detail: describe(v.string(), "What it found, and which kind of check it was"),
	event: v.optional(
		describe(
			v.record(v.string(), v.unknown()),
			"The event as the platform would be sent it, hashed by its rules, never its credentials",
		),
	),
	outcome: v.optional(
		describe(
			v.object({
				kind: v.picklist(["sent", "skipped", "dropped", "rejected", "retry"]),
				reason: v.optional(v.string()),
			}),
			"What became of it",
		),
	),
	response: v.optional(
		describe(
			v.object({ status: v.nullable(v.number()), body: v.unknown() }),
			"What the platform answered, where it was asked",
		),
	),
});

export const COMPONENTS = {
	ConversionTestRequest: describe(
		ConversionTestRequest,
		"The event to check (`event`, `distinct_id`, `timestamp`, `uuid`, `properties`), else a synthetic purchase of 1 USD; `test_event_code` for Meta's test event",
	),
	ConversionTest,
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
}

/** What `test_conversion` does, takes and answers. */
export function adConversionDocs(
	h: DocHelpers,
): Record<Extract<OperationId, "testConversion">, Doc> {
	const { answer, body, failures } = h;
	return {
		testConversion: {
			summary:
				"Check a conversions destination (§5.63) with one conversion, saying which kind of check ran: a dry run at Google and OpenAI, a visible test event at Meta with `test_event_code`, Plovent's own validation at Microsoft",
			parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
			requestBody: { required: false, ...body("ConversionTestRequest") },
			responses: {
				"200": answer("What the check found", "ConversionTest"),
				...failures(400, 401, 403, 404, 413, 501),
			},
		},
	};
}
