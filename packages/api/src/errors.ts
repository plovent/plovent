/**
 * Errors, laid out as PostHog lays out its own: `type`, `code`, `detail` and
 * `attr`, plus `extra` when there is more to say. A PostHog client already
 * knows how to read one; the types and codes are this API's. API.md §3.6.
 */

export type ErrorType =
	| "validation_error"
	| "authentication_error"
	| "permission_denied"
	| "invalid_request"
	| "throttled_error"
	| "server_error";

export const ERROR_TYPES: readonly ErrorType[] = [
	"validation_error",
	"authentication_error",
	"permission_denied",
	"invalid_request",
	"throttled_error",
	"server_error",
];

export interface ErrorBody {
	type: ErrorType;
	code: string;
	detail: string;
	/** The field at fault, as a path: `series[0].math`. */
	attr?: string;
	extra?: Record<string, unknown>;
	/** An agent policy refusal's (§5.45): the seconds `Retry-After` says, where waiting lifts it. */
	retry_after?: number;
	/** And when, as an instant. */
	retry_at?: string;
	/** Every way the policy holds the write, the one answered with first. */
	blockers?: Record<string, unknown>[];
	/** Whether the write itself, rather than a dry run of it, would be asked of a person instead. */
	asks_person?: boolean;
}

export class ApiError extends Error {
	readonly status: number;
	readonly body: ErrorBody;
	readonly headers: Record<string, string>;

	constructor(status: number, body: ErrorBody, headers: Record<string, string> = {}) {
		super(body.detail);
		this.name = "ApiError";
		this.status = status;
		this.body = body;
		this.headers = headers;
	}

	response(): Response {
		return json(this.body, this.status, this.headers);
	}
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function withAttr(body: ErrorBody, attr: string | undefined): ErrorBody {
	return attr === undefined ? body : { ...body, attr };
}

export const invalid = (code: string, detail: string, attr?: string): ApiError =>
	new ApiError(400, withAttr({ type: "validation_error", code, detail }, attr));

export const unauthorized = (detail: string): ApiError =>
	new ApiError(
		401,
		{ type: "authentication_error", code: "unauthorized", detail },
		{ "www-authenticate": 'Bearer realm="plovent"' },
	);

export const missingScope = (scope: string): ApiError =>
	new ApiError(403, {
		type: "permission_denied",
		code: "missing_scope",
		detail: `this token does not have \`${scope}\``,
		extra: { scope },
	});

export const notFound = (detail: string): ApiError =>
	new ApiError(404, { type: "invalid_request", code: "not_found", detail });

export const notConfigured = (detail: string): ApiError =>
	new ApiError(404, { type: "invalid_request", code: "not_configured", detail });

export const methodNotAllowed = (allowed: readonly string[]): ApiError =>
	new ApiError(
		405,
		{ type: "invalid_request", code: "method_not_allowed", detail: `use ${allowed.join(" or ")}` },
		{ allow: allowed.join(", ") },
	);

export const conflict = (detail: string): ApiError =>
	new ApiError(409, { type: "invalid_request", code: "conflict", detail });

export const tooLarge = (limit: number): ApiError =>
	new ApiError(413, {
		type: "invalid_request",
		code: "too_large",
		detail: `the body is over ${limit} bytes`,
	});

/**
 * Part of the contract, not built yet. Says so rather than answering a
 * different question: a filter quietly ignored counts everything.
 */
export const notImplemented = (detail: string, attr?: string): ApiError =>
	new ApiError(501, withAttr({ type: "invalid_request", code: "not_implemented", detail }, attr));

/** Seconds `catalogBusy` says to wait: the catalog's own backoff has been waited already. */
export const CATALOG_BUSY_RETRY_S = 10;

/**
 * A table's commits still refused as too many once the catalog client has
 * waited and sent its commit again (`@plovent/iceberg`'s `CatalogError`, 429):
 * 503 `catalog_busy` with `Retry-After`, as nothing was done and asking again
 * shortly works, where any other failure is a 500. Null for anything else.
 */
export function catalogBusy(error: unknown): ApiError | null {
	if (!(error instanceof Error) || error.name !== "CatalogError") return null;
	if ((error as { status?: unknown }).status !== 429) return null;
	return new ApiError(
		503,
		{
			type: "server_error",
			code: "catalog_busy",
			detail:
				"the table is taking too many changes at once; nothing was changed, so ask again shortly",
			retry_after: CATALOG_BUSY_RETRY_S,
		},
		{ "Retry-After": String(CATALOG_BUSY_RETRY_S) },
	);
}
