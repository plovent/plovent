/**
 * Conversions to ad platforms, the internal plan's F7 (API.md §5.63):
 * native destinations on the destinations queue, one per platform (Meta's
 * Conversions API, Google's Data Manager API, OpenAI's and Microsoft
 * Advertising's Conversions APIs), each with the customer's own
 * credentials, its own normaliser and hasher, consent mapped from
 * Plovent's, and its own way of reading a batch's failure; and
 * `test_conversion`, which says which kind of check it ran.
 */

import type { Fetcher } from "../fetch.ts";
import type { Inputs, InvocationGlobals, RunnableFunction } from "../types.ts";
import type { ConsentRequiredRule, Conversion } from "./conversion.ts";
import { adConsentModeOf, consentOf, conversionOf } from "./conversion.ts";
import { deliver, type Outcome, type Sent } from "./deliver.ts";
import { googlePlatform } from "./google.ts";
import { metaPlatform } from "./meta.ts";
import { microsoftPlatform } from "./microsoft.ts";
import { openaiPlatform } from "./openai.ts";
import type { CheckKind, Platform } from "./platform.ts";

export {
	AD_ANSWER_PROPERTY,
	AD_CONSENT_COUNTRIES,
	AD_CONSENT_MODES,
	adConsentModeOf,
	CONVERSIONS_LIB,
	consentOf,
	conversionOf,
	minorUnits,
} from "./conversion.ts";
export type { AdConsentMode, AdUserData, ConsentRequiredRule, Conversion } from "./conversion.ts";
export { deliver, NEAR_LIMIT_MS } from "./deliver.ts";
export type { Outcome, Sent } from "./deliver.ts";
export { forgetGoogleTokens } from "./google-auth.ts";
export * as normalize from "./normalize.ts";
export type { CheckKind, Platform, Verdict } from "./platform.ts";
export { CONVERSION_TEMPLATES, NATIVE_CODE } from "./templates.ts";

/** Each platform's sender, by the template its destinations are made from. */
// oxlint-disable-next-line typescript/no-explicit-any -- each platform's settings are its own
const PLATFORMS: ReadonlyMap<string, Platform<any>> = new Map(
	[metaPlatform, googlePlatform, openaiPlatform, microsoftPlatform].map((one) => [
		one.templateId,
		one,
	]),
);

/** The platform a function sends to, where it is a conversions destination. */
export const conversionPlatformOf = (
	templateId: string | null | undefined,
): Platform<unknown> | undefined => (templateId ? PLATFORMS.get(templateId) : undefined);

/** A function's inputs as values, its secret ones opened. */
export function inputValues(
	fn: Pick<RunnableFunction, "inputs" | "encrypted_inputs">,
): Record<string, unknown> {
	const values: Record<string, unknown> = {};
	const read = (inputs: Inputs) => {
		for (const [key, input] of Object.entries(inputs))
			if (input && input.value !== undefined && input.value !== null) values[key] = input.value;
	};
	read(fn.inputs);
	read(fn.encrypted_inputs);
	return values;
}

/** What a run of one destination's conversions did: each event's outcome, in order, and its requests. */
export interface ConversionsRun {
	outcomes: Outcome[];
	sent: Sent[];
	/** Where the destination's settings are wrong: every event waits, for the queue and its dead letters. */
	settings?: string;
}

/** One destination's conversions of a queue batch, sent. */
export async function sendConversions(
	fn: RunnableFunction,
	globals: readonly InvocationGlobals[],
	deps: { fetch: Fetcher; now: () => number; consentRequired?: ConsentRequiredRule },
): Promise<ConversionsRun> {
	const platform = conversionPlatformOf(fn.template_id);
	if (!platform) throw new Error(`${fn.template_id ?? "none"} is not a conversions template`);
	const settings = platform.settings(inputValues(fn));
	if (typeof settings === "string") {
		return {
			outcomes: globals.map(() => ({ kind: "retry", reason: `its settings: ${settings}` })),
			sent: [],
			settings,
		};
	}
	return deliver(platform, settings, globals, {
		...deps,
		adConsent: adConsentModeOf(inputValues(fn)),
	});
}

/** What `test_conversion` answers. */
export interface ConversionTest {
	platform: string;
	/** The kind of check run: a true dry run, a visible test event, or Plovent's own validation only. */
	check: CheckKind;
	/** Whether anything reached the platform where it can be seen: Meta's Test Events. */
	visible: boolean;
	ok: boolean;
	/** What it says, one sentence a check. */
	detail: string;
	/** The event as it would be sent, its hashes as they would go, its credentials never. */
	event?: Record<string, unknown>;
	outcome?: Outcome;
	/** What the platform answered, where it was asked. */
	response?: { status: number | null; body: unknown };
}

const CHECKS: Record<CheckKind, string> = {
	validate_only: "a dry run: the platform validated the request and stored nothing",
	test_event:
		"not a dry run: one test event sent with your test event code, which shows in Events Manager's Test Events and is not used for ads",
	local:
		"Plovent's own validation only: the platform has no validate-only mode, so nothing was sent",
};

/** The synthetic conversion a test sends where none is given: a purchase of 1 USD from an identified test person. */
export function testGlobals(project: string, now: number, uuid: string): InvocationGlobals {
	return {
		project: { id: project, name: "", url: "" },
		event: {
			uuid,
			event: "$conversion",
			distinct_id: "plovent-test-conversion",
			properties: {
				$lib: "plovent-conversions",
				$conversion_event_id: `plovent-test-${uuid}`,
				$conversion_matched_by: "distinct_id",
				// The test person's yes to advertising, so every platform checks the whole event.
				ad_consent: true,
				revenue: 1,
				currency: "USD",
				email: "test-conversion@example.com",
			},
			elements_chain: "",
			timestamp: new Date(now - 60_000).toISOString(),
			url: "",
		},
	};
}

/**
 * `test_conversion`: one conversion (the globals given, else a synthetic
 * one) built by the destination's platform and checked as that platform
 * allows: Google's `validateOnly` and OpenAI's `validate_only` are true
 * dry runs; Meta has none, so a test event goes with the destination's
 * `test_event_code`, which Events Manager shows (none given, nothing is
 * sent and the check is local); Microsoft has none, so Plovent's own
 * validation is all it is.
 */
export async function testConversion(
	fn: RunnableFunction,
	globals: InvocationGlobals,
	deps: { fetch: Fetcher; now: () => number; testEventCode?: string },
): Promise<ConversionTest> {
	const platform = conversionPlatformOf(fn.template_id);
	if (!platform) throw new Error(`${fn.template_id ?? "none"} is not a conversions template`);
	const settings = platform.settings(inputValues(fn));
	const base = { platform: platform.name };
	const local = (
		ok: boolean,
		detail: string,
		more: Partial<ConversionTest> = {},
	): ConversionTest => ({
		...base,
		check: "local",
		visible: false,
		ok,
		detail,
		...more,
	});
	if (typeof settings === "string") return local(false, `Its settings are wrong: ${settings}.`);
	const adConsent = adConsentModeOf(inputValues(fn));
	const consent = consentOf(globals, adConsent);
	if (!consent.send) return local(false, `Not sent: ${consent.reason}.`);
	if (consent.adUserData === "denied" && !platform.consentField)
		return local(
			false,
			`Not sent: ${consent.reason ?? "ad user data denied"}; ${platform.name} has no consent field to say so.`,
		);
	const conversion: Conversion = conversionOf(globals, consent.adUserData);
	const built = await platform.build(conversion, settings, deps.now());
	if (!built.ok) return local(false, `It would be dropped: ${built.reason}.`);
	const check: CheckKind =
		platform.check === "test_event" && !deps.testEventCode ? "local" : platform.check;
	if (check === "local") {
		const why =
			platform.check === "test_event"
				? `${CHECKS.local.replace("the platform has no validate-only mode", "no `test_event_code` was given, and Meta has no dry run")}.`
				: `${CHECKS.local}.`;
		return local(true, `Valid as ${platform.name} takes it: ${why}`, { event: built.event });
	}
	const run = await deliver(platform, settings, [globals], {
		fetch: deps.fetch,
		now: deps.now,
		test:
			check === "validate_only"
				? { validateOnly: true }
				: { testEventCode: deps.testEventCode ?? "" },
		maxRequests: 1,
		adConsent,
	});
	const outcome = run.outcomes[0] as Outcome;
	const response = run.sent[0];
	return {
		...base,
		check,
		visible: check === "test_event" && response !== undefined,
		ok: outcome.kind === "sent",
		detail:
			outcome.kind === "sent"
				? `${platform.name} took it: ${CHECKS[check]}.`
				: `${platform.name} did not take it (${outcome.reason}): ${CHECKS[check]}.`,
		event: built.event,
		outcome,
		...(response ? { response: { status: response.status, body: response.body } } : {}),
	};
}
