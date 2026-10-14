/**
 * The `is_date_*` operators' dates, as PostHog's Rust service reads them
 * (`rust/feature-flags/src/properties/property_matching.rs`,
 * `relative_date.rs`):
 * - a number, or text that reads as one, is seconds since the epoch;
 * - `-?N[hdwmy]` is N units before now, the sign ignored, counted on the
 *   project's wall clock, months and years clamped to the month's last day;
 * - an RFC 3339 time keeps its own offset;
 * - a date, or a date and time without an offset, is wall time in the
 *   project's zone. A wall time the clock skips is no date at all, and one it
 *   passes twice is the earlier.
 *
 * PostHog's last resort, `dateparser`, also reads looser forms; those are
 * no date here (FLAGS.md §4).
 */

import { Zone } from "@plovent/query";
import { rustFloat, text } from "./values.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RELATIVE = /^-?([0-9]+)([hdwmy])$/;
const RFC3339 =
	/^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const NAIVE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2})(\.\d+)?)?)?$/;

const lastDay = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** Milliseconds from a fraction's digits, truncated as the wall clock is. */
const millis = (fraction: string | undefined) =>
	fraction ? Math.floor(Number(`0${fraction}`) * 1000) : 0;

/** Whether the fields name a real calendar time. */
function valid(y: number, mo: number, d: number, h: number, mi: number, s: number): boolean {
	return mo >= 1 && mo <= 12 && d >= 1 && d <= lastDay(y, mo) && h <= 23 && mi <= 59 && s <= 59;
}

/** The instant of a wall time in a zone: the earlier of two, none for a skipped one. */
export function wallToInstant(
	zone: Zone,
	y: number,
	mo: number,
	d: number,
	h = 0,
	mi = 0,
	s = 0,
	ms = 0,
): number | null {
	const at = zone.at(y, mo, d, h, mi, s, ms);
	const w = zone.wall(at);
	const same =
		w.year === y &&
		w.month === mo &&
		w.day === d &&
		w.hour === h &&
		w.minute === mi &&
		w.second === s;
	return same ? at : null;
}

/** `-3d`, `3d`, `-2m`: that long before now, on the zone's wall clock. */
export function relativeDate(value: string, zone: Zone, now: number): number | null {
	const m = RELATIVE.exec(value);
	if (!m) return null;
	const n = Number(m[1]);
	if (n >= 10_000) return null;
	const w = zone.wall(now);
	let naive = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second, w.ms);
	switch (m[2]) {
		case "h":
			naive -= n * HOUR;
			break;
		case "d":
			naive -= n * DAY;
			break;
		case "w":
			naive -= n * 7 * DAY;
			break;
		case "m": {
			let [year, month, day] = [w.year, w.month, w.day];
			for (let i = 0; i < n; i++) {
				[year, month] = month === 1 ? [year - 1, 12] : [year, month - 1];
				day = Math.min(day, lastDay(year, month));
			}
			naive = Date.UTC(year, month - 1, day, w.hour, w.minute, w.second, w.ms);
			break;
		}
		case "y": {
			let [year, day] = [w.year, w.day];
			for (let i = 0; i < n; i++) {
				year -= 1;
				if (w.month === 2) day = Math.min(day, lastDay(year, 2));
			}
			naive = Date.UTC(year, w.month - 1, day, w.hour, w.minute, w.second, w.ms);
			break;
		}
	}
	const t = new Date(naive);
	return wallToInstant(
		zone,
		t.getUTCFullYear(),
		t.getUTCMonth() + 1,
		t.getUTCDate(),
		t.getUTCHours(),
		t.getUTCMinutes(),
		t.getUTCSeconds(),
		t.getUTCMilliseconds(),
	);
}

/** A date written as text, as a filter value or a property holds it. */
export function dateOf(value: string, zone: Zone, now: number): number | null {
	const relative = relativeDate(value, zone, now);
	if (relative !== null) return relative;
	const rfc = RFC3339.exec(value);
	if (rfc) {
		const [y, mo, d, h, mi, s] = rfc.slice(1, 7).map(Number) as [
			number,
			number,
			number,
			number,
			number,
			number,
		];
		if (!valid(y, mo, d, h, mi, s)) return null;
		const offset = rfc[8] as string;
		const shift =
			offset === "Z" || offset === "z"
				? 0
				: (offset.startsWith("-") ? -1 : 1) *
					(Number(offset.slice(1, 3)) * HOUR + Number(offset.slice(4, 6)) * 60_000);
		return Date.UTC(y, mo - 1, d, h, mi, s, millis(rfc[7])) - shift;
	}
	const naive = NAIVE.exec(value);
	if (naive) {
		const [y, mo, d] = naive.slice(1, 4).map(Number) as [number, number, number];
		const [h, mi, s] = [naive[4], naive[5], naive[6]].map((p) => Number(p ?? 0)) as [
			number,
			number,
			number,
		];
		if (!valid(y, mo, d, h, mi, s)) return null;
		return wallToInstant(zone, y, mo, d, h, mi, s, millis(naive[7]));
	}
	return null;
}

/** Seconds since the epoch as an instant, as Rust's `parse_float_timestamp` reads them. */
function fromSeconds(seconds: number): number | null {
	if (Number.isNaN(seconds)) return 0;
	if (!Number.isFinite(seconds)) return null;
	const whole = Math.floor(seconds);
	// A negative fraction saturates to zero nanoseconds, as Rust's `as u32` does.
	const nanos = Math.max(0, Math.round((seconds % 1) * 1e9));
	return whole * 1000 + Math.floor(nanos / 1e6);
}

/** A property's value as an instant: seconds since the epoch, or a date as text. */
export function propertyDate(value: unknown, zone: Zone, now: number): number | null {
	if (typeof value === "number") return fromSeconds(value);
	if (typeof value !== "string") return null;
	const seconds = rustFloat(value);
	if (seconds !== null) return fromSeconds(seconds);
	return dateOf(text(value), zone, now);
}
