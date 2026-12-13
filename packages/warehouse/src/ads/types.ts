/**
 * Ad account reads (API.md §5.64): what an ad account
 * connected to a project is, what each daily read of it was, and how a read
 * fails. Customer-owned credentials, no vendor app: a Google service
 * account's JSON key, a Meta system user's token, an OpenAI Advertiser API
 * key, each sealed with `ENCRYPTION_KEY` bound to the project and the
 * account, and never said back.
 */

export const AD_PLATFORMS = ["google", "meta", "openai"] as const;
export type AdPlatform = (typeof AD_PLATFORMS)[number];

/** A Google service account's key, the JSON Google gives: what a read signs its token request with. */
export interface GoogleServiceAccount {
	client_email: string;
	private_key: string;
	/** Its Cloud project, whose Google Ads API access level the reads use. */
	project_id?: string;
}

/** What each platform's credential is, as kept sealed. */
export type AdCredential =
	| { platform: "google"; service_account: GoogleServiceAccount }
	| { platform: "meta"; access_token: string }
	| { platform: "openai"; api_key: string };

/** How the account's credential is shown: never the credential. */
export interface CredentialHint {
	kind: "service_account" | "system_user_token" | "api_key";
	/** The service account's email, or the last four characters of a token or key. */
	hint: string;
	/** Google: the service account's Cloud project. */
	cloud_project?: string | null;
}

/** What a read takes of the account, its own settings. */
export interface AdAccountSettings {
	/** Days read again each day, today's among them: platforms revise recent days' conversions. */
	lookback_days: number;
	/** Days read on the first read. */
	backfill_days: number;
	/** Meta's `action_type`s counted as conversions, summed. */
	meta_conversion_actions: string[];
	/** Google: the operations a day this project's reads may use of the Cloud project's. */
	google_daily_operations: number;
}

/** Why an account cannot be read until a person does something outside Plovent. */
export interface SetupProblem {
	/** `cloud_project_not_approved`, `permission_denied`, `token_invalid` and the rest. */
	code: string;
	/** What the platform said, in short. */
	message: string;
	/** What to do, exactly where. */
	fix: string;
}

/** `removing`: its rows are being deleted, after which it is gone. */
export type AdAccountStatus = "active" | "paused" | "needs_setup" | "removing";

/** An ad account as kept: never its credential, which is sealed apart. */
export interface AdAccount {
	id: string;
	platform: AdPlatform;
	/** Google's customer id (ten digits), Meta's ad account id (digits, no `act_`), OpenAI's `adacct_…`. */
	account_id: string;
	/** Google: the manager account a service account reaches the account through, ten digits. */
	login_customer_id: string | null;
	name: string | null;
	currency: string | null;
	time_zone: string | null;
	credential: CredentialHint;
	settings: AdAccountSettings;
	status: AdAccountStatus;
	setup: SetupProblem | null;
	created_at: number;
	created_by: string | null;
	updated_at: number;
	/** When the next daily read starts, epoch ms; null while paused. */
	next_read_at: number | null;
	/** The last read's day that completed, `YYYY-MM-DD`. */
	last_read_day: string | null;
	last_success_at: number | null;
	/** Whether a first read has completed: until then a read backfills. */
	backfilled: boolean;
	/**
	 * The earliest day any read of it started for, `YYYY-MM-DD`: what its
	 * removal deletes from, whatever its backfill and look-back say since.
	 * Absent in one kept before it was.
	 */
	read_from?: string;
}

export type AdRunStatus = "running" | "completed" | "failed" | "deferred";

/** One read of one account. */
export interface AdRun {
	id: string;
	account: string;
	trigger: "daily" | "manual" | "remove";
	/** The UTC day it was started for, `YYYY-MM-DD`. */
	day: string;
	/** The days read, inclusive, `YYYY-MM-DD`. */
	from: string;
	to: string;
	status: AdRunStatus;
	started_at: number;
	finished_at: number | null;
	created_by: string | null;
	/** Rows written, by table. */
	rows: Record<string, number>;
	/** Google: operations used; Meta and OpenAI: requests made. */
	requests: number;
	/** Google: whether it reserved its operations before it started. */
	reserved?: boolean;
	error: SetupProblem | null;
}

/** How a read ended, as its Workflow reports it. */
export type AdRunOutcome =
	| { status: "completed"; rows: Record<string, number>; requests: number }
	| {
			status: "failed";
			error: SetupProblem;
			setup: boolean;
			rows: Record<string, number>;
			requests: number;
	  }
	| {
			status: "deferred";
			error: SetupProblem;
			retry_after_ms: number;
			rows: Record<string, number>;
			requests: number;
	  };

/** What a Workflow is started with. */
export interface AdReadParams {
	project: string;
	account: string;
	run: string;
	/** Whether this run removes the account's rows and reads nothing. */
	purge?: boolean;
	/**
	 * A Search Console property's read (API.md §5.72), `account` its connection's id; or the
	 * project's daily site audit (§5.72), `account` `site_audit`; or a Bing Webmaster Tools
	 * connection's read (§5.72), `account` its connection's id; or the project's day of AI
	 * visibility checks (§5.72), `account` `ai_visibility`: the same Workflow.
	 */
	source?: "search_console" | "site_audit" | "bing_webmaster" | "ai_visibility";
}

/**
 * A read refused by the platform. `setup`: a person must change something
 * (a permission, an access level, a token) before any read can work.
 * `rate_limited`: wait `retry_after_ms` and try again; `daily` where the
 * quota is the day's. `invalid`: Plovent's request was wrong, which no
 * retry mends.
 */
export class AdReadError extends Error {
	override name = "AdReadError";
	readonly kind: "setup" | "rate_limited" | "invalid";
	readonly problem: SetupProblem;
	readonly retryAfterMs: number;
	readonly daily: boolean;
	constructor(
		kind: "setup" | "rate_limited" | "invalid",
		problem: SetupProblem,
		retryAfterMs = 0,
		daily = false,
	) {
		super(`${problem.code}: ${problem.message}`);
		this.kind = kind;
		this.problem = problem;
		this.retryAfterMs = retryAfterMs;
		this.daily = daily;
	}
}

export const isAdPlatform = (value: unknown): value is AdPlatform =>
	typeof value === "string" && (AD_PLATFORMS as readonly string[]).includes(value);

/** What an account's credential is sealed to: the project and the account, so it opens nowhere else. */
export const adSealedFor = (project: string, account: string) => `ad-account:${project}:${account}`;

/** The defaults, and their bounds. */
export const DEFAULT_LOOKBACK_DAYS = 7;
export const MAX_LOOKBACK_DAYS = 30;
export const DEFAULT_BACKFILL_DAYS = 30;
export const MAX_BACKFILL_DAYS = 90;
/** Meta's conversions unless the account says: purchases its pixel saw. */
export const DEFAULT_META_CONVERSION_ACTIONS = ["offsite_conversion.fb_pixel_purchase"];
/**
 * Google: the operations a day one project's reads may use of its Cloud
 * project's. Explorer access allows 2,880 against production accounts a
 * day; half is left for the customer's own tools (the official MCP server
 * among them). A daily read uses 11.
 */
export const DEFAULT_GOOGLE_DAILY_OPERATIONS = 1_440;
export const MAX_GOOGLE_DAILY_OPERATIONS = 15_000;

/** A UTC day, `YYYY-MM-DD`. */
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The day `days` after `day`, `YYYY-MM-DD`. */
export function addDays(day: string, days: number): string {
	return dayOf(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000);
}

/** The days from `from` to `to`, inclusive. */
export function daysBetween(from: string, to: string): string[] {
	const out: string[] = [];
	for (let day = from; day <= to; day = addDays(day, 1)) out.push(day);
	return out;
}

/** A value as text: a string, number or boolean as itself, anything else as its JSON; null for none. */
export function plainText(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
		return String(value);
	return JSON.stringify(value);
}
