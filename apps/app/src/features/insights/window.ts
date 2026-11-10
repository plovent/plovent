/**
 * A saved question's window as the app's range (`lib/search.ts`), so a
 * saved insight opens back into its page over the window it was saved with.
 */

import { DEFAULT_RANGE, RANGES, TYPED_RANGE } from "../../lib/search.ts";

/**
 * The range a window is: undefined for the default, the last 7 days, and
 * for none; null for one the range can't say, a fixed date or an end.
 */
export function rangeFrom(window: { from?: string; to?: string } | undefined) {
	if (window === undefined || (window.from === undefined && window.to === undefined)) {
		return undefined;
	}
	if (window.to !== undefined || window.from === undefined) return null;
	const range = /^-(.+)$/.exec(window.from)?.[1];
	if (range === undefined || !(range in RANGES || TYPED_RANGE.test(range))) return null;
	return range === DEFAULT_RANGE ? undefined : range;
}
