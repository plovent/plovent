/**
 * The test account filter that leaves out a local development host's events
 * (API.md §5.16): `localhost`, a `*.localhost`, a `*.test`, `127.0.0.1` or
 * `::1`, bracketed as a browser's `$host` has it or not, any port; an event
 * without a `$host` kept. A project's whole default until it sets its own
 * (`settings.ts`), and what the app's "Local development" switch takes out
 * and puts back. Its own module, with nothing imported, so the app's page
 * takes it without the schema.
 */
export const LOCAL_DEVELOPMENT_FILTER = Object.freeze({
	type: "event",
	key: "$host",
	operator: "not_regex",
	value: "^((.+\\.)?localhost|.+\\.test|127\\.0\\.0\\.1|\\[::1\\]|::1)(:\\d+)?$",
} as const);

/** Whether a test account filter is the local development one, however it was sent back. */
export const isLocalDevelopmentFilter = (filter: unknown): boolean => {
	const one = filter as Record<string, unknown> | null;
	return (
		typeof one === "object" &&
		one !== null &&
		one.type === LOCAL_DEVELOPMENT_FILTER.type &&
		one.key === LOCAL_DEVELOPMENT_FILTER.key &&
		one.operator === LOCAL_DEVELOPMENT_FILTER.operator &&
		one.value === LOCAL_DEVELOPMENT_FILTER.value
	);
};
