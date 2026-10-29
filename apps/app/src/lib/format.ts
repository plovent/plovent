const count = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });

/** A count: in full below 100,000, compact above. */
export const formatCount = (n: number) => (n < 100_000 ? count.format(n) : compact.format(n));

/** Seconds as a duration a person reads: 42s, 3m 05s, 1h 02m. */
export function formatDuration(seconds: number) {
	const s = Math.round(seconds);
	if (s < 60) return `${s}s`;
	const pad = (n: number) => String(n).padStart(2, "0");
	if (s < 3600) return `${Math.floor(s / 60)}m ${pad(s % 60)}s`;
	return `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m`;
}

/** A percent given as percent, 0 to 100. */
export const formatPercent = (n: number) => `${percent.format(n)}%`;

/** A figure as the web overview kinds it. */
export function formatFigure(kind: "unit" | "duration_s" | "percentage", value: number | null) {
	if (value === null) return "–";
	if (kind === "duration_s") return formatDuration(value);
	if (kind === "percentage") return formatPercent(value);
	return formatCount(value);
}

/** A period's start on an axis, in the zone the answer was counted in. */
export function formatPeriod(iso: string, interval: "hour" | "day" | "week", timeZone: string) {
	const date = new Date(iso);
	return interval === "hour"
		? new Intl.DateTimeFormat("en", { hour: "numeric", timeZone }).format(date)
		: new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone }).format(date);
}

/** A period in full, as a chart's tooltip heads it: Oct 28, 3 PM. */
export function formatPeriodTitle(
	iso: string,
	interval: "hour" | "day" | "week",
	timeZone: string,
) {
	const date = new Date(iso);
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
