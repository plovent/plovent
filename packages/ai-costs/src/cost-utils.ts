/**
 * Reading numbers and strings off an event's properties, carefully.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/cost-utils.ts. The one change
 * throughout this package: each function takes the properties bag rather than
 * the event, because nothing here needs anything else about the event.
 */

export type Properties = Record<string, unknown>;

/**
 * A number a rate can be multiplied by, or `undefined`. Deliberately narrower
 * than `Number()`, which reads `'0x10'` as 16 and `''` as 0: billing cannot
 * invent a count out of a radix prefix or a blank string.
 */
const DECIMAL_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

export function finiteNumberOrUndefined(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : undefined;
	}
	if (typeof value === "string" && DECIMAL_NUMBER.test(value.trim())) {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

/**
 * A token count, defaulting to zero. Numeric strings count: SDKs and OTel
 * collectors sometimes serialize counts as strings, and those tokens were
 * still spent.
 */
export function numericProperty(properties: Properties, key: string): number {
	return finiteNumberOrUndefined(properties[key]) ?? 0;
}

/**
 * A string property, or `undefined` when it is not a string — a `$ai_model`
 * that arrives as a number would otherwise throw on `.toLowerCase()`, and the
 * event would lose every cost with no error to explain it.
 */
export function stringProperty(properties: Properties, key: string): string | undefined {
	const value = properties[key];
	return typeof value === "string" ? value : undefined;
}
