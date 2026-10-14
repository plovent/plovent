/**
 * When a snooze ends, as PostHog reads `snoozed_until`
 * (`relative_date_parse(value, UTC, increase=True, always_truncate=True)`,
 * `posthog/utils.py` at `6e7cc9f`): a forward relative form — `2h`, `1d`,
 * `1w`, `1m`, `1q`, `1y` — is now plus that much, in UTC, truncated to the
 * hour for hours and to midnight otherwise, so `1d` at 15:00 is midnight
 * after next; a date-time with an offset is that instant.
 *
 * A string that is neither is refused, where PostHog reads it as now, and
 * a date-time without an offset too, as every instant here is (API.md §3.4).
 */

import { UTC, type ZoneUnit } from "@plovent/query";

const UNITS: Record<string, { unit: ZoneUnit; times: number }> = {
	h: { unit: "hour", times: 1 },
	d: { unit: "day", times: 1 },
	w: { unit: "week", times: 1 },
	m: { unit: "month", times: 1 },
	q: { unit: "month", times: 3 },
	y: { unit: "year", times: 1 },
};

const RELATIVE = /^([0-9]{1,6})([hdwmqy])$/;
const WITH_OFFSET =
	/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

/** The forms `snoozed_until` takes, for a refusal to name. */
export const SNOOZE_FORMS =
	"a time from now, such as `2h`, `1d` or `1w` (hours, days, weeks, months, quarters, years), or an ISO 8601 date-time with an offset";

/** The instant a snooze ends, epoch ms; null for a string of no form here. */
export function snoozedUntil(value: string, now: number): number | null {
	const text = value.trim();
	const relative = RELATIVE.exec(text);
	if (relative) {
		const { unit, times } = UNITS[relative[2] as string] as { unit: ZoneUnit; times: number };
		const at = UTC.add(now, unit, Number(relative[1]) * times);
		return UTC.startOf(at, unit === "hour" ? "hour" : "day", "sunday");
	}
	if (!WITH_OFFSET.test(text)) return null;
	const at = Date.parse(text.replace(" ", "T"));
	return Number.isNaN(at) ? null : at;
}
