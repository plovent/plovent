/**
 * Text another system wrote, as the imports object keeps it: Basin SQL's and
 * Stripe's errors in an import's or a view's job, schema and view, the
 * exchange rates' last error, and every line of their logs. PostHog keeps
 * such text whole (`latest_error` and a job's `error` are Postgres text,
 * `products/warehouse_sources/backend/temporal/data_imports/external_data_job.py`
 * and `posthog/temporal/data_modeling/activities/fail_materialization.py` at
 * `019dfc5109`); here one kept whole could pass the 2 MB a Durable Object's
 * row holds and fail the write that records the failure. So each is cut
 * where it is made, and again where it is kept, at 10,000 characters:
 * PostHog's cap on a line of a function's logs (`MAX_LOG_LENGTH`,
 * `nodejs/src/cdp/utils.ts`), which destinations' logs keep too
 * (`packages/destinations/src/logs.ts`). At most 30 KB of UTF-8, it is a
 * sliver of any row.
 */

/** The most characters of another system's text kept, its suffix counted. */
export const MAX_KEPT_TEXT = 10_000;

/** What a cut text ends with, as PostHog's cut log lines do. */
export const KEPT_TEXT_SUFFIX = "... (truncated)";

/**
 * `text` as it is kept: whole to `MAX_KEPT_TEXT` characters; past that, its
 * start and the suffix, `MAX_KEPT_TEXT` in all, never between the halves of
 * a surrogate pair. Cutting what was cut changes nothing.
 */
export function keptText(text: string): string {
	if (text.length <= MAX_KEPT_TEXT) return text;
	let end = MAX_KEPT_TEXT - KEPT_TEXT_SUFFIX.length;
	if ((text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
	return text.slice(0, end) + KEPT_TEXT_SUFFIX;
}
