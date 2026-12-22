const count = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });

/** A count: in full below 100,000, compact above. */
export const formatCount = (n: number) => (n < 100_000 ? count.format(n) : compact.format(n));

const units = ["B", "KB", "MB", "GB", "TB"];

/** Bytes as a person reads them: 8.3 MB. */
export function formatBytes(bytes: number) {
	let n = bytes;
	let unit = 0;
	while (n >= 1000 && unit < units.length - 1) {
		n /= 1000;
		unit++;
	}
	return `${unit === 0 ? n : n.toFixed(n < 10 ? 1 : 0)} ${units[unit]}`;
}

/** Seconds as a duration a person reads: 42s, 3m 05s, 1h 02m. */
export function formatDuration(seconds: number) {
	const s = Math.round(seconds);
	if (s < 60) return `${s}s`;
	const pad = (n: number) => String(n).padStart(2, "0");
	if (s < 3600) return `${Math.floor(s / 60)}m ${pad(s % 60)}s`;
	return `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m`;
}

/** An id short enough for a list, its end kept, as ids made together begin alike: `…b4c4514ed168`. */
export const shortId = (id: string) => (id.length > 16 ? `…${id.slice(-12)}` : id);

/** A count and its noun: 1 event, 2 events. */
export const formatPlural = (n: number, one: string, many = `${one}s`) =>
	`${formatCount(n)} ${n === 1 ? one : many}`;

/** A percent given as percent, 0 to 100. */
export const formatPercent = (n: number) => `${percent.format(n)}%`;

/** A figure as the web overview kinds it. */
export function formatFigure(kind: "unit" | "duration_s" | "percentage", value: number | null) {
	if (value === null) return "–";
	if (kind === "duration_s") return formatDuration(value);
	if (kind === "percentage") return formatPercent(value);
	return formatCount(value);
}

/** The intervals a line is drawn by. */
export type Interval = "hour" | "day" | "week" | "month";

/** A period's start on an axis, in the zone the answer was counted in. */
export function formatPeriod(iso: string, interval: Interval, timeZone: string) {
	const date = new Date(iso);
	if (interval === "hour")
		return new Intl.DateTimeFormat("en", { hour: "numeric", timeZone }).format(date);
	if (interval === "month")
		return new Intl.DateTimeFormat("en", { month: "short", year: "2-digit", timeZone }).format(
			date,
		);
	return new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone }).format(date);
}

/** A period in full, as a chart's tooltip heads it: Oct 28, 3 PM. */
export function formatPeriodTitle(iso: string, interval: Interval, timeZone: string) {
	const date = new Date(iso);
	if (interval === "month")
		return new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone }).format(date);
	const day = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone }).format(
		date,
	);
	if (interval === "week") return `Week of ${day}`;
	return interval === "hour" ? `${day}, ${formatPeriod(iso, "hour", timeZone)}` : day;
}

/** Whether a period begins a day where it was counted. */
export function startsDay(iso: string, timeZone: string) {
	const hour = new Intl.DateTimeFormat("en", {
		hour: "numeric",
		hourCycle: "h23",
		timeZone,
	}).format(new Date(iso));
	return Number(hour) === 0;
}

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "narrow" });

/** How long ago, as a list says it: 5 min. ago, 3 hr. ago, yesterday; a date past a month. */
export function formatAgo(iso: string, now = Date.now()) {
	const seconds = (new Date(iso).getTime() - now) / 1000;
	const ago = Math.abs(seconds);
	if (ago < 60) return "just now";
	if (ago < 3600) return relative.format(Math.round(seconds / 60), "minute");
	if (ago < 86_400) return relative.format(Math.round(seconds / 3600), "hour");
	if (ago < 30 * 86_400) return relative.format(Math.round(seconds / 86_400), "day");
	return formatDate(iso);
}

/** A day: Oct 15, and its year where it isn't this one. */
export function formatDate(iso: string, now = Date.now()) {
	const date = new Date(iso);
	const thisYear = date.getFullYear() === new Date(now).getFullYear();
	return new Intl.DateTimeFormat("en", {
		month: "short",
		day: "numeric",
		...(thisYear ? {} : { year: "numeric" }),
	}).format(date);
}

/** A moment in full, for a title: Oct 15, 2026, 11:26 AM. */
export const formatMoment = (iso: string) =>
	new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

/** Each note on the period it falls in: the last whose start is at or before it; none before the first. */
export function notesOn(
	periods: readonly string[],
	notes: readonly { at: string; text: string }[],
) {
	const starts = periods.map((period) => Date.parse(period));
	return notes.flatMap((note) => {
		const at = Date.parse(note.at);
		const i = starts.findLastIndex((start) => start <= at);
		return i < 0 || Number.isNaN(at) ? [] : [{ i, text: note.text }];
	});
}

/**
 * The period before's values as a chart draws them beside this one's: by
 * place from the start, as many as this one has periods. The period before
 * may have one more or fewer than this one (five weeks against six, a whole
 * day's hours against a day still running): it is drawn all the same, each
 * of its periods against this one's of the same place.
 */
export const alignedBefore = (previous: readonly number[] | undefined, periods: number) =>
	(previous ?? []).slice(0, periods);
