/**
 * The errors panel's two errors, made for real and caught where they are
 * made: a TypeError and a RangeError, each with this browser's own message
 * and stack. Neither is ever left uncaught, so neither reaches the page's
 * own error tracking; the panel draws the issue from it in the page.
 *
 * The panel reads this file's own text (`?raw`) for the source view, so the
 * lines it names are the lines here, however this file changes.
 */

interface Account {
	subscription?: { plan: string };
}

/** Reads the plan of an account that has none yet: a TypeError. */
export function planLabel(account: Account) {
	return `${(account.subscription as { plan: string }).plan} plan`;
}

/** Formats a date that isn't one: a RangeError. */
export function renewalDate(startedAt: string) {
	return new Date(startedAt).toISOString().slice(0, 10);
}

export type SampleKind = "type" | "range";

/** Runs one of the two and returns what it threw. */
export function makeError(kind: SampleKind): Error {
	try {
		// Its value is used, so a minifier keeps the call that throws.
		const made = kind === "type" ? planLabel({}) : renewalDate("next month");
		return new Error(`The sample did not throw: ${made}`);
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
}
