/**
 * Ad accounts (API.md §5.64): what their routes take and answer, for the
 * OpenAPI document. The requests are the routes' own valibot schemas
 * (`ads.ts`).
 */

import * as v from "valibot";
import { AdPerformanceRequest, ChangeAdAccount, ConnectAdAccount } from "./ads.ts";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Problem = describe(
	v.object({ code: v.string(), message: v.string(), fix: v.string() }),
	"Why the account cannot be read, and exactly what to do where",
);

const AdAccount = describe(
	v.object({
		id: v.string(),
		platform: v.picklist(["google", "meta", "openai"]),
		account_id: v.string(),
		login_customer_id: v.nullable(v.string()),
		name: v.nullable(v.string()),
		currency: v.nullable(v.string()),
		time_zone: v.nullable(v.string()),
		credential: describe(
			v.object({
				kind: v.picklist(["service_account", "system_user_token", "api_key"]),
				hint: v.string(),
				cloud_project: v.optional(v.nullable(v.string())),
			}),
			"How the credential is shown: the service account's email, or a token's last four characters; never the credential",
		),
		settings: v.object({
			lookback_days: v.number(),
			backfill_days: v.number(),
			meta_conversion_actions: v.array(v.string()),
			google_daily_operations: v.number(),
		}),
		status: v.picklist(["active", "paused", "needs_setup", "removing"]),
		setup: v.nullable(Problem),
		created_at: v.number(),
		created_by: v.nullable(v.string()),
		updated_at: v.number(),
		next_read_at: v.nullable(v.number()),
		last_read_day: v.nullable(v.string()),
		last_success_at: v.nullable(v.number()),
		backfilled: v.boolean(),
	}),
	"An ad account: never its credential",
);

const AdTest = describe(
	v.object({
		ok: v.boolean(),
		account: v.optional(v.record(v.string(), v.unknown())),
		notes: v.optional(v.array(v.string())),
		kind: v.optional(v.picklist(["setup", "rate_limited", "invalid"])),
		problem: v.optional(Problem),
	}),
	"The cheapest read of the account: what it read, or what to do first",
);

const AdRun = describe(
	v.object({
		id: v.string(),
		account: v.string(),
		trigger: v.picklist(["daily", "manual", "remove"]),
		day: v.string(),
		from: v.string(),
		to: v.string(),
		status: v.picklist(["running", "completed", "failed", "deferred"]),
		started_at: v.number(),
		finished_at: v.nullable(v.number()),
		created_by: v.nullable(v.string()),
		rows: v.record(v.string(), v.number()),
		requests: v.number(),
		error: v.nullable(Problem),
	}),
	"One read of the account",
);

const AdAccounts = describe(
	v.object({
		results: v.array(AdAccount),
		tables: v.array(v.object({ name: v.string(), description: v.string() })),
	}),
	"The project's ad accounts, and the tables SQL reads them in",
);

const AdAccountConnected = describe(
	v.object({ account: AdAccount, test: v.nullable(AdTest) }),
	"The account kept, and its test",
);

const AdAccountDetail = describe(
	v.object({
		account: AdAccount,
		runs: v.array(AdRun),
		operations: v.nullable(v.object({ day: v.string(), used: v.number(), limit: v.number() })),
	}),
	"The account, its last ten runs, and Google's operations used today of the account's share",
);

const AdRunStarted = describe(v.object({ run: AdRun }), "The read started");

const AdPerformanceAnswer = describe(
	v.object({
		kind: v.literal("ad_performance"),
		results: v.nullable(
			v.object({
				level: v.picklist(["campaign", "ad_group"]),
				goal: v.nullable(v.object({ event: v.string(), source: v.string() })),
				from: v.string(),
				to: v.string(),
				spend_read: v.boolean(),
				rows: v.array(v.record(v.string(), v.unknown())),
			}),
		),
		meta: v.record(v.string(), v.unknown()),
	}),
	"Each campaign's or ad group's spend, clicks and the platform's conversions beside the sessions it sent, their conversions and revenue, cost per conversion and return on spend",
);

export const COMPONENTS = {
	AdAccount,
	AdAccounts,
	AdAccountConnected,
	AdAccountDetail,
	AdRun,
	AdRunStarted,
	AdTest,
	AdPerformanceAnswer,
	ConnectAdAccount: describe(
		ConnectAdAccount,
		"A platform, its account's id (OpenAI's key names its one), and its credential: Google's service account JSON key, Meta's system user token with `ads_read`, OpenAI's Advertiser API key",
	),
	ChangeAdAccount: describe(ChangeAdAccount, "Settings, paused or not, a new credential (tested)"),
	AdPerformanceRequest: describe(
		AdPerformanceRequest,
		"The days, `-7d` to now unless said; `ad_group` or `campaign`; the goal, the project's unless said",
	),
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
}

type AdsOperation = Extract<
	OperationId,
	| "listAdAccounts"
	| "connectAdAccount"
	| "adAccount"
	| "updateAdAccount"
	| "removeAdAccount"
	| "testAdAccount"
	| "syncAdAccount"
	| "adPerformance"
>;

export function adDocs(h: DocHelpers): Record<AdsOperation, Doc> {
	const { answer, body, failures } = h;
	return {
		listAdAccounts: {
			summary: "The project's ad accounts (§5.64), and the `ad_*` tables SQL reads them in",
			responses: { "200": answer("The accounts", "AdAccounts"), ...failures(401, 403, 404) },
		},
		connectAdAccount: {
			summary:
				"Connect a Google Ads, Meta or OpenAI ad account with the customer's own credential (§5.64): tested with the cheapest read, sealed, never said back, read daily; a person's, never the agent template's",
			requestBody: { required: true, ...body("ConnectAdAccount") },
			responses: {
				"201": answer("The account kept, read at once where its test passed", "AdAccountConnected"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		adAccount: {
			summary: "An ad account, its last runs, and Google's operations used today (§5.64)",
			responses: { "200": answer("The account", "AdAccountDetail"), ...failures(401, 403, 404) },
		},
		updateAdAccount: {
			summary:
				"Change an ad account's settings, pause or resume it, or give it a new credential, which is tested (§5.64)",
			requestBody: { required: true, ...body("ChangeAdAccount") },
			responses: {
				"200": answer("The account", "AdAccountConnected"),
				...failures(400, 401, 403, 404),
			},
		},
		removeAdAccount: {
			summary: "Remove an ad account (§5.64): its rows deleted from every table, then it is gone",
			responses: {
				"202": answer("The account, removing", "AdAccountConnected"),
				...failures(401, 403, 404),
			},
		},
		testAdAccount: {
			summary:
				"Test an ad account (§5.64): the cheapest read, its setup problem said as what to do (apply for Explorer access, add the service account as a user, a new token)",
			responses: {
				"200": answer("The test", "AdAccountConnected"),
				...failures(401, 403, 404, 409),
			},
		},
		syncAdAccount: {
			summary: "Read an ad account now (§5.64), where no read runs and the day's four allow it",
			responses: {
				"202": answer("The read started", "AdRunStarted"),
				...failures(401, 403, 404, 409),
			},
		},
		adPerformance: {
			summary:
				"Spend against the sessions it sent (§5.64): each campaign's or ad group's spend, clicks and platform conversions from `ad_metrics`, beside the sessions its ads sent (by the tracking suffix's `plv_*` and the click ids), their conversions on the goal and revenue",
			requestBody: { required: false, ...body("AdPerformanceRequest") },
			responses: { "200": answer("The rows", "AdPerformanceAnswer"), ...failures(400, 401, 403) },
		},
	};
}
