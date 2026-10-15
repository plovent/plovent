/**
 * What a project's browsers capture of its own accord, from its settings as
 * kept: read where remote config is made, where guardrails are checked, and
 * where the API answers the settings, so all three agree.
 */

/**
 * Whether a project's browsers capture uncaught errors and rejected promises:
 * on unless its `autocapture_exceptions_opt_in` is false. plovent's default,
 * where PostHog's is off: errors are the loop's first diagnosis, and an
 * exceptions guardrail sees nothing a page throws without them. Before
 * consent they are captured cookieless, as every event is (API.md §5.46).
 */
export function exceptionAutocaptureOf(settings: Readonly<Record<string, unknown>>): boolean {
	return settings.autocapture_exceptions_opt_in !== false;
}
