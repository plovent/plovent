/**
 * The page's one console: failures a developer should see, which a visitor
 * never does. Everything else in the site goes through here (no-console).
 */
export const reportError = (what: string, error: unknown): void => {
	// oxlint-disable-next-line no-console -- the one place the site writes to the console
	console.error(what, error);
};
