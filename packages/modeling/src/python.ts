/**
 * The few Python behaviours the ported rules print or compute with, so
 * their words and numbers come out as PostHog's do.
 */

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Python's `ZeroDivisionError` text. */
export const ZERO_DIVISION = "integer division or modulo by zero";

/** Python's `x % y`, which takes the sign of the divisor and refuses zero. */
export function pythonMod(value: number, divisor: number): number {
	if (divisor === 0) throw new RangeError(ZERO_DIVISION);
	return ((value % divisor) + divisor) % divisor;
}

/** Python's `x // y`, which floors and refuses zero. */
export function pythonFloorDiv(value: number, divisor: number): number {
	if (divisor === 0) throw new RangeError(ZERO_DIVISION);
	return Math.floor(value / divisor);
}

/** Python's `str(timedelta(seconds=...))`: `[-]D day[s], H:MM:SS[.ffffff]`. */
export function pythonTimedelta(seconds: number): string {
	const micros = Math.round(seconds * 1_000_000);
	const days = Math.floor(micros / (DAY * 1_000_000));
	const rest = micros - days * DAY * 1_000_000;
	const whole = Math.floor(rest / 1_000_000);
	const fraction = rest % 1_000_000;
	const clock = `${Math.floor(whole / HOUR)}:${String(Math.floor(whole / MINUTE) % 60).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
	const prefix = days === 0 ? "" : `${days} day${Math.abs(days) === 1 ? "" : "s"}, `;
	return prefix + clock + (fraction ? `.${String(fraction).padStart(6, "0")}` : "");
}

/** A list of strings as Python's `repr` prints it. */
export function pythonStringList(items: readonly string[]): string {
	const repr = (text: string) =>
		text.includes("'") && !text.includes('"')
			? `"${text.replaceAll("\\", "\\\\")}"`
			: `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
	return `[${items.map(repr).join(", ")}]`;
}
