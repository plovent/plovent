/**
 * Conversions from a server (API.md §5.61): what their routes take and
 * answer, for the OpenAPI document. The settings change and the signing
 * secret's request are the routes' own valibot schemas (`conversions.ts`).
 */

import * as v from "valibot";
import {
	CONVERSION_EVENT,
	ConversionSettingsChange,
	MAX_CONVERSIONS,
	SigningSecretRequest,
} from "./conversions.ts";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Conversion = describe(
	v.object({
		event_id: describe(
			v.union([v.string(), v.number()]),
			"The same each time it is sent, an order's or a deal's id: with `event`, what it is deduplicated by in the project for 7 days",
		),
		event: v.optional(
			describe(
				v.string(),
				`Its name: \`${CONVERSION_EVENT}\` unless sent, and none other starting with \`$\``,
			),
		),
		timestamp: v.optional(
			describe(
				v.union([v.string(), v.number()]),
				"When it happened, ISO 8601 or epoch ms: any time past, up to a day ahead; now unless sent",
			),
		),
		distinct_id: v.optional(describe(v.string(), "Whose it is, first")),
		plovent_id: v.optional(
			describe(v.string(), "Else the browser's own id, passed through a form's hidden field"),
		),
		email_sha256: v.optional(
			describe(
				v.string(),
				"Else the hex SHA-256 of the email trimmed and lower-cased, matched where the project turned matching on",
			),
		),
		revenue: v.optional(describe(v.number(), "Its value: negative for a refund")),
		currency: v.optional(describe(v.string(), "ISO 4217: `USD`")),
		source: v.optional(describe(v.string(), "What sent it: `server` unless sent")),
		properties: v.optional(
			describe(
				v.record(v.string(), v.unknown()),
				"Kept on the event; never `$set`, `$set_once` or `$unset`",
			),
		),
	}),
	"A conversion",
);

const ConversionsRequest = describe(
	v.union([v.object({ conversions: v.array(Conversion) }), v.array(Conversion), Conversion]),
	`One conversion, a list, or \`{"conversions": [...]}\`: at most ${MAX_CONVERSIONS}`,
);

const ConversionResult = describe(
	v.object({
		index: v.number(),
		event_id: v.nullable(v.string()),
		status: v.picklist(["accepted", "duplicate", "rejected", "retry"]),
		reason: v.optional(v.string()),
		detail: v.optional(v.string()),
		uuid: v.optional(describe(v.string(), "The event's uuid, the same each time it is sent")),
		matched_by: v.optional(v.picklist(["distinct_id", "plovent_id", "email"])),
	}),
	"What became of one conversion",
);

const ConversionsAnswer = describe(
	v.object({
		accepted: v.number(),
		duplicate: v.number(),
		rejected: v.number(),
		retry: v.number(),
		signed: v.boolean(),
		results: v.array(ConversionResult),
	}),
	"Each conversion answered, in the order sent; 503 where any is `retry`",
);

const ConversionSettings = describe(
	v.object({
		email_match: v.boolean(),
		email_match_available: v.boolean(),
		signatures: v.picklist(["optional", "required"]),
		signing_secrets: v.array(
			v.object({ id: v.string(), created_at: v.string(), expires_at: v.nullable(v.string()) }),
		),
		signing_available: v.boolean(),
		tolerance_seconds: v.number(),
		dedupe_days: v.number(),
		max_batch: v.number(),
	}),
	"The project's conversions settings: never a secret",
);

const SigningSecret = describe(
	v.object({
		id: v.string(),
		secret: describe(v.string(), "`whsec_…`, shown this once"),
		created_at: v.string(),
		settings: ConversionSettings,
	}),
	"A new signing secret",
);

export const COMPONENTS = {
	ConversionsRequest,
	ConversionsAnswer,
	ConversionSettings,
	SigningSecret,
	ConversionSettingsChange: describe(
		ConversionSettingsChange,
		"Email matching on or off; signatures optional or required",
	),
	SigningSecretRequest: describe(
		SigningSecretRequest,
		"How long the secrets before it still verify",
	),
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
}

type ConversionsOperation = Extract<
	OperationId,
	| "sendConversions"
	| "conversionSettings"
	| "updateConversionSettings"
	| "newConversionSigningSecret"
>;

/** What each of the conversions' operations does, takes and answers. */
export function conversionDocs(h: DocHelpers): Record<ConversionsOperation, Doc> {
	const { answer, body, failures } = h;
	return {
		sendConversions: {
			summary:
				"Conversions from a server, with their revenue (§5.61): each deduplicated in the project for 7 days by its event and `event_id`, matched by `distinct_id`, `plovent_id` or a hashed email, and stored as an event experiments and findings count; optionally signed with Standard Webhooks headers",
			requestBody: { required: true, ...body("ConversionsRequest") },
			responses: {
				"200": answer("Each conversion answered", "ConversionsAnswer"),
				"503": answer("Some to send again: each answered", "ConversionsAnswer"),
				...failures(400, 401, 403, 404, 413, 429),
			},
		},
		conversionSettings: {
			summary:
				"The project's conversions settings (§5.61): email matching, whether a signature is required, the live signing secrets by id",
			responses: {
				"200": answer("The settings", "ConversionSettings"),
				...failures(401, 403, 404),
			},
		},
		updateConversionSettings: {
			summary: "Turn email matching on or off, or require signatures (§5.61)",
			requestBody: { required: true, ...body("ConversionSettingsChange") },
			responses: {
				"200": answer("The settings", "ConversionSettings"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		newConversionSigningSecret: {
			summary:
				"A new signing secret, shown once (§5.61): the ones before verify for 24 hours more unless said",
			requestBody: { required: false, ...body("SigningSecretRequest") },
			responses: {
				"201": answer("The secret", "SigningSecret"),
				...failures(400, 401, 403, 404, 409),
			},
		},
	};
}
