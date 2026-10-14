/** Joins class lists, dropping the ones a condition turned off. */
export const cx = (...classes: ReadonlyArray<string | false | null | undefined>) =>
	classes.filter(Boolean).join(" ");
