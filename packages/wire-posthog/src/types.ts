/**
 * The PostHog wire format, as the SDKs actually send it.
 *
 * Deliberately permissive: this is untrusted input from a client we do not
 * control and whose shape changes between SDK versions. Validation happens in
 * `normalize`, not here.
 */

export interface WireEvent {
	event?: string;
	/** Some SDK versions put it here, most put it in `properties`. */
	distinct_id?: string;
	properties?: Record<string, unknown>;
	/** ISO 8601 or epoch. */
	timestamp?: string | number;
	/** Per-event token, when the batch does not carry one. */
	api_key?: string;
	/** Client-generated idempotency key. */
	uuid?: string;
	/** `$set`/`$set_once`/`$unset` appear both here and under `properties`. */
	$set?: Record<string, unknown>;
	$set_once?: Record<string, unknown>;
	$unset?: string[];
	/** Serde aliases the server accepts for the project token. */
	token?: string;
	$token?: string;
	/** A single bare event carries the envelope's sent_at itself. */
	sent_at?: string | number;
	[key: string]: unknown;
}

export interface WirePayload {
	/** Project token. From `api_key`, `token`, a query param, or per-event. */
	token: string | null;
	events: WireEvent[];
	/** When the client sent the request, for skew correction. */
	sent_at: string | number | null;
	/** Total decoded body size, for metering. */
	bytes: number;
	/**
	 * Distinct ids whose events are processed without a person and without
	 * looking one up: v1's known-bad ids. Absent for v0, which has none.
	 */
	force_personless?: ReadonlySet<string>;
}

export class WireDecodeError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = "WireDecodeError";
		this.status = status;
	}
}
