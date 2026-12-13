/**
 * An ad account as the routes answer it (API.md §5.64): valibot alone, so
 * the app reads its type without the reads behind the routes
 * (`adschema.ts` holds the rest).
 */

import * as v from "valibot";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

export const Problem = describe(
	v.object({ code: v.string(), message: v.string(), fix: v.string() }),
	"Why the account cannot be read, and exactly what to do where",
);

export const AdAccount = describe(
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
