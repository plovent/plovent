/**
 * Which failures stop a sync, and what the user is told, as PostHog decides
 * (`products/warehouse_sources/backend/temporal/data_imports/external_data_job.py`,
 * `Any_Source_Errors` and `update_external_data_job_model`, and
 * `workflow_activities/import_data_sync.py`, `_handle_import_error`, at
 * `6e7cc9f`, MIT). A failure matching any non-retryable pattern — the errors
 * shared code raises for every source, then the source's own — turns the
 * schema off, the first match's message shown; anything else is retried. A
 * source's retryable patterns mark the failures it already retries itself,
 * which clear on their own and are logged rather than reported.
 *
 * Some messages name PostHog; they are PostHog's, kept as written. Left out:
 * the rewrite of a retryable failure's text once its retries run out
 * (`Transient_Error_Messages`), and the check that keeps a failure of
 * PostHog's own database from turning a schema off.
 */

import {
	DUPLICATE_PRIMARY_KEY_DISABLED_MESSAGE,
	DUPLICATE_PRIMARY_KEYS_RAW_ERROR,
	MISSING_PRIMARY_KEY_DISABLED_MESSAGE,
	MISSING_PRIMARY_KEYS_RAW_ERROR,
} from "./cursor.ts";
import { errorMessageMatches, matchSourceError } from "./source-config.ts";
import { STRIPE_NON_RETRYABLE_ERRORS, STRIPE_RETRYABLE_ERRORS } from "./stripe.ts";

/** What a deleted or disconnected OAuth integration is reported as (`MISSING_INTEGRATION_MESSAGE`). */
export const MISSING_INTEGRATION_MESSAGE =
	"The connected account for this source is no longer available — it may have been disconnected. Please reconnect the source's account.";

/** Raised for a direct database host that doesn't resolve, or resolves privately (`DATABASE_HOST_NOT_ALLOWED_ERROR`). */
export const DATABASE_HOST_NOT_ALLOWED_ERROR = "Database host not allowed";
export const DATABASE_HOST_NOT_ALLOWED_GUIDANCE =
	"PostHog rejected this source's database host because it either couldn't be resolved, or resolves to a private/internal address. Check the host is spelled correctly and reachable from the public internet, then re-enable the sync.";
/** The same, for an SSH tunnel's host (`SSH_TUNNEL_HOST_NOT_ALLOWED_ERROR`). */
export const SSH_TUNNEL_HOST_NOT_ALLOWED_ERROR = "SSH tunnel host not allowed";

/**
 * The errors no retry mends, whatever the source (`Any_Source_Errors`): a
 * configuration only the customer can fix, a table that can't merge, data
 * that fails the same way every time. A null message shows the error's own
 * text, which names the detail.
 */
export const ANY_SOURCE_ERRORS: Readonly<Record<string, string | null>> = {
	"Could not establish session to SSH gateway": null,
	[DATABASE_HOST_NOT_ALLOWED_ERROR]: DATABASE_HOST_NOT_ALLOWED_GUIDANCE,
	[SSH_TUNNEL_HOST_NOT_ALLOWED_ERROR]:
		"PostHog rejected this source's SSH tunnel host because it either couldn't be resolved, or resolves to a private/internal address. Check the tunnel host is spelled correctly and reachable from the public internet, then re-enable the sync.",
	"SSHTunnel auth is not valid":
		"Your SSH tunnel credentials are not valid. Check the SSH authentication details (private key, passphrase, or username and password) on the source's SSH tunnel configuration, then re-enable the sync.",
	[MISSING_PRIMARY_KEYS_RAW_ERROR]: MISSING_PRIMARY_KEY_DISABLED_MESSAGE,
	[DUPLICATE_PRIMARY_KEYS_RAW_ERROR]: DUPLICATE_PRIMARY_KEY_DISABLED_MESSAGE,
	"Integration matching query does not exist": MISSING_INTEGRATION_MESSAGE,
	// What the OAuth lookup raises instead, which would otherwise echo the integration's id.
	"Integration not found:": MISSING_INTEGRATION_MESSAGE,
	"Missing integration ID": MISSING_INTEGRATION_MESSAGE,
	// A TLS handshake the host refuses is refused the same every time; the alert's name is the stable part.
	SSLV3_ALERT_HANDSHAKE_FAILURE:
		"Could not complete a secure (TLS) connection to the source's server — the handshake was rejected. Please check the configured host/URL is correct and that the server supports a compatible TLS version.",
	"was not found in the data returned by the source":
		"The incremental field configured for this table doesn't exist in the data the source returns. Edit the table's sync method, pick a valid incremental field, then re-enable the sync.",
	"Source column type changed":
		"A column's type changed in your source and no longer fits the type we stored. We can't widen an existing column in place — please reset and fully re-sync this table to adopt the new type.",
	// The enriched message names the column and shows the cells, so it is kept.
	"must be real number, not str": null,
	"Invalid endpoint: ":
		"The object storage endpoint URL isn't valid. Its hostname contains characters that S3 clients reject, such as an underscore. Fix the endpoint URL in your object storage settings, then re-enable the sync.",
	"Rows from this table are not JSON objects":
		"This table's rows aren't objects with named fields, so PostHog has no columns to import. If the source lets you choose which part of the response to read, point it at a list of objects, then re-enable the sync.",
};

/** A source's own patterns (`get_non_retryable_errors`, `get_retryable_errors`). */
export interface SourceErrors {
	nonRetryable: Readonly<Record<string, string | null>>;
	retryable: readonly string[];
}

/** The sources whose errors plovent knows, by PostHog's source type. */
export const SOURCE_ERRORS: Readonly<Record<string, SourceErrors>> = {
	Stripe: { nonRetryable: STRIPE_NON_RETRYABLE_ERRORS, retryable: STRIPE_RETRYABLE_ERRORS },
};

/**
 * The non-retryable patterns a source's failures are matched against, in
 * order: the shared ones, then the source's own, whose message wins where
 * both name a pattern, which keeps its shared place (`{**Any_Source_Errors,
 * **source}`).
 */
export function nonRetryableErrors(
	errors: SourceErrors | undefined,
): Readonly<Record<string, string | null>> {
	return { ...ANY_SOURCE_ERRORS, ...errors?.nonRetryable };
}

export interface SourceErrorClass {
	/** False when no retry can mend it: the schema is turned off. */
	retryable: boolean;
	/** What to show instead of the error's own text; null to show it. */
	userMessage: string | null;
	/** One the source already retries itself, which clears on its own: logged, not reported. */
	transient: boolean;
}

/** A failure's class against a source's patterns, matched ignoring case, line breaks as spaces. */
export function classifyError(message: string, errors: SourceErrors | undefined): SourceErrorClass {
	const match = matchSourceError(message, nonRetryableErrors(errors));
	if (match !== null) return { retryable: false, userMessage: match.message, transient: false };
	return {
		retryable: true,
		userMessage: null,
		transient: errorMessageMatches(message, errors?.retryable ?? []),
	};
}

/**
 * A failure's class for a source type, `Stripe` or another of PostHog's
 * (`update_external_data_job_model`); a source plovent has no errors for is
 * matched against the shared ones alone. `message` is the failure as PostHog
 * finalizes it, `<class>: <message>`, which `String(error)` is for a
 * `StripeApiError`: the class is what Stripe's `PermissionError` catch-all
 * matches.
 */
export function classifySourceError(sourceType: string, message: string): SourceErrorClass {
	return classifyError(
		message,
		Object.hasOwn(SOURCE_ERRORS, sourceType) ? SOURCE_ERRORS[sourceType] : undefined,
	);
}
