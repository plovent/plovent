/**
 * Conversions to ad platforms (API.md §5.63): `POST
 * /v0/hog_functions/{id}/test_conversion`, one conversion checked against
 * a conversions destination's platform, saying which kind of check it ran:
 * a true dry run at Google (`validateOnly`) and OpenAI (`validate_only`);
 * at Meta, one test event with the `test_event_code` sent, which Events
 * Manager shows (not a dry run; without a code, Plovent's own validation);
 * at Microsoft, Plovent's own validation only. The destinations themselves
 * are hog functions made from their templates (`@plovent/destinations`'
 * `conversions/`), run by the queue's consumer.
 */

import {
	type ConversionTest,
	conversionPlatformOf,
	type DestinationsObject,
	type Fetcher,
	type InvocationGlobals,
	runnableOf,
	type SecretBox,
	type StoredHogFunction,
	testConversion,
	testGlobals,
} from "@plovent/destinations";
import * as v from "valibot";
import { ApiError, invalid } from "./errors.ts";

/** What a test takes: the event to check, else a synthetic purchase; Meta's test event code. */
export const ConversionTestRequest = v.strictObject({
	event: v.optional(
		v.strictObject({
			event: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
			distinct_id: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
			timestamp: v.optional(v.pipe(v.string(), v.isoTimestamp())),
			uuid: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
			properties: v.optional(v.record(v.string(), v.unknown())),
		}),
	),
	test_event_code: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(100))),
});

/** A test's body at most: an event's properties, not a batch. */
export const MAX_CONVERSION_TEST_BYTES = 64 * 1024;

export interface ConversionTestDeps {
	box: SecretBox | null;
	fetch: Fetcher;
	/** Only so the type matches what the API's hog functions take. */
	object?: DestinationsObject;
}

/** `POST /v0/hog_functions/{id}/test_conversion` (§5.63). */
export async function testHogFunctionConversion(
	body: unknown,
	fn: StoredHogFunction,
	deps: ConversionTestDeps,
	context: { project: string; now: number; newId: () => string; limited: boolean },
): Promise<ConversionTest> {
	if (!conversionPlatformOf(fn.template_id))
		throw invalid(
			"not_a_conversions_destination",
			"`test_conversion` checks a destination made from a conversions template: Meta, Google Ads, OpenAI or Microsoft Advertising",
		);
	const parsed = v.safeParse(ConversionTestRequest, body ?? {});
	if (!parsed.success) {
		const issue = parsed.issues[0];
		throw invalid("invalid_input", issue.message, v.getDotPath(issue) ?? undefined);
	}
	const request = parsed.output;
	// A limited credential's test sends nothing anyone sees: Meta's test event is a real send (§5.25).
	if (context.limited && request.test_event_code !== undefined)
		throw new ApiError(403, {
			type: "permission_denied",
			code: "agent_real_send",
			detail:
				"A limited credential's conversion test sends nothing that shows: leave `test_event_code` out for Plovent's own check. One with full access can send Meta's test event.",
		});
	if (fn.encrypted_inputs && !deps.box)
		throw new ApiError(501, {
			type: "server_error",
			code: "not_configured",
			detail:
				"hog functions' secret inputs need the ENCRYPTION_KEY secret: 32 random bytes in base64, `wrangler secret put ENCRYPTION_KEY`",
		});
	const runnable = await runnableOf(fn, context.project, deps.box);
	const uuid = request.event?.uuid ?? context.newId();
	const synthetic = testGlobals(context.project, context.now, uuid);
	const globals: InvocationGlobals = request.event
		? {
				...synthetic,
				event: {
					...synthetic.event,
					uuid,
					event: request.event.event ?? "$conversion",
					distinct_id: request.event.distinct_id ?? synthetic.event.distinct_id,
					timestamp: request.event.timestamp ?? synthetic.event.timestamp,
					properties: request.event.properties ?? {},
				},
			}
		: synthetic;
	return testConversion(runnable, globals, {
		fetch: deps.fetch,
		now: () => context.now,
		...(request.test_event_code ? { testEventCode: request.test_event_code } : {}),
	});
}
