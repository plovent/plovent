// plovent.ts: a variant read from the page's bootstrap, the same on the server and in the browser, so a page
// hydrates as it was rendered. Copied into your app beside plovent.server.ts and plovent.client.ts; it
// imports nothing but types, so either side may use it.

import type { FlagRecord, FlagsBootstrap, FlagsResponse } from "@plovent/browser/flags";

export type { FlagRecord, FlagsBootstrap, FlagsResponse };

/** A flag's record in the bootstrap, as `/flags` decided it. */
export function recordOf(
	bootstrap: FlagsBootstrap | undefined | null,
	key: string,
): FlagRecord | undefined {
	return bootstrap?.response?.flags[key];
}

/** A record's variant: an experiment's variant key, else its string or boolean value, `true` for any other. */
export function variantOfRecord(record: FlagRecord | undefined): string | boolean | undefined {
	if (!record || record.value === null || record.value === undefined) return undefined;
	const variantKey = record.metadata?.variant_key;
	if (typeof variantKey === "string" && variantKey !== "") return variantKey;
	return typeof record.value === "string" || typeof record.value === "boolean"
		? record.value
		: true;
}

/**
 * A flag's variant in the page's bootstrap; undefined where the page has none, which shows the
 * experiment's control. Reading it reports nothing: report what is shown with `reportShown`.
 */
export function variantOf(
	bootstrap: FlagsBootstrap | undefined | null,
	key: string,
): string | boolean | undefined {
	return variantOfRecord(recordOf(bootstrap, key));
}
