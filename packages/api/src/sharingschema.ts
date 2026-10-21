/**
 * Share links' requests and answers (API.md §5.47), PostHog's shapes
 * (`SharingConfigurationSerializer`, `SharePasswordCreateSerializer` and
 * `SharingConfigurationSettings` in `posthog/api/sharing.py` and
 * `frontend/src/queries/schema/schema-general.ts` at `0899a94`), for the
 * OpenAPI document. A request is read with these by `sharing.ts`.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

/** PostHog's `SharingConfigurationSettings`, its names and nothing else. */
export const SharingSettings = v.strictObject({
	whitelabel: v.optional(describe(v.boolean(), "Draw it without plovent's name")),
	theme: v.optional(
		describe(v.picklist(["light", "dark", "system"]), "`light`, `dark` or `system`"),
	),
	noHeader: v.optional(describe(v.boolean(), "Draw it without its name and description")),
	legend: v.optional(describe(v.boolean(), "Draw its legend")),
	detailed: v.optional(
		describe(
			v.boolean(),
			"Show its details: the link then carries each question as it runs, filters and all, and a dashboard's filters",
		),
	),
	hideExtraDetails: v.optional(
		describe(v.boolean(), "Leave out when an insight was made and last changed"),
	),
	showInspector: v.optional(
		describe(v.boolean(), "A recording's, kept as PostHog keeps it: recordings are not shared"),
	),
});

export const SharingChange = v.strictObject({
	enabled: v.optional(
		describe(v.boolean(), "Whether the link shows it: off, the link is 404 as an unknown one"),
	),
	settings: v.optional(
		v.nullable(describe(SharingSettings, "How the shared page draws: replaced whole")),
	),
	password_required: v.optional(
		describe(
			v.boolean(),
			"Whether the link asks for one of its passwords before it shows anything; changed, whoever unlocked it unlocks it again",
		),
	),
});

export const SharePasswordRequest = v.strictObject({
	raw_password: v.optional(
		describe(
			v.pipe(v.string(), v.maxLength(128)),
			"8 to 128 characters; empty or left out, one is made and answered this once",
		),
	),
	note: v.optional(
		describe(v.pipe(v.string(), v.maxLength(100)), "What it is for: up to 100 characters"),
	),
});

export const ShareUnlockRequest = v.strictObject({
	password: describe(v.pipe(v.string(), v.maxLength(128)), "One of the link's passwords"),
});

const SharePassword = v.object({
	id: v.number(),
	created_at: v.string(),
	note: v.string(),
	created_by: describe(v.string(), "The token that added it"),
	is_active: v.boolean(),
});

export const Sharing = v.object({
	created_at: describe(v.nullable(v.string()), "Null until it is first written"),
	enabled: v.boolean(),
	access_token: describe(
		v.nullable(v.string()),
		"The link's secret: whoever has it sees what it shows. Null until it is first written",
	),
	url: describe(
		v.nullable(v.string()),
		"`GET` it for what the link shows, as JSON: under `PUBLIC_URL`, naming `?project=` where the deployment serves several",
	),
	settings: v.record(v.string(), v.unknown()),
	password_required: v.boolean(),
	share_passwords: v.array(SharePassword),
});

export const SharePasswordMade = v.object({
	id: v.number(),
	password: describe(v.string(), "Answered this once: it is kept only as a hash"),
	note: v.string(),
	created_at: v.string(),
	created_by: v.string(),
});

export const Shared = v.object({
	kind: v.picklist(["insight", "dashboard"]),
	settings: v.record(v.string(), v.unknown()),
	insight: v.optional(
		describe(
			v.record(v.string(), v.unknown()),
			"The insight: its short id, name, description and `display`, its question (its kind alone unless `detailed`), and its answer, `kind`, `results` and `meta`'s window, time zone and freshness; or `error`",
		),
	),
	dashboard: v.optional(
		describe(
			v.record(v.string(), v.unknown()),
			"The dashboard's name and description, and its tiles in reading order, each a text's body or an insight and its answer as above",
		),
	),
});

export const ShareUnlocked = v.object({
	share_token: describe(
		v.string(),
		"Sent as `Authorization: Bearer …` to read the link, for 24 hours: PostHog's `shareToken`",
	),
	expires_at: v.string(),
});

/** The components `openapi.ts` lists, by name. */
export const COMPONENTS = {
	SharingSettings,
	SharingChange,
	Sharing,
	SharePasswordRequest,
	SharePasswordMade,
	Shared,
	ShareUnlockRequest,
	ShareUnlocked,
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	id: Doc;
}

type SharingOperation = Extract<
	OperationId,
	| "insightSharing"
	| "updateInsightSharing"
	| "refreshInsightSharing"
	| "createInsightSharePassword"
	| "deleteInsightSharePassword"
	| "dashboardSharing"
	| "updateDashboardSharing"
	| "refreshDashboardSharing"
	| "createDashboardSharePassword"
	| "deleteDashboardSharePassword"
	| "shared"
	| "unlockShared"
>;

/** What each share link operation does, takes and answers. */
export function sharingDocs(h: DocHelpers): Record<SharingOperation, Doc> {
	const { answer, body, failures, id } = h;
	const password = {
		name: "password",
		in: "path",
		required: true,
		description: "The password's id",
		schema: { type: "integer" },
	};
	const token = {
		name: "token",
		in: "path",
		required: true,
		description: "The share's access token",
		schema: { type: "string" },
	};
	const docs = (kind: "insight" | "dashboard") => {
		const read = kind === "insight" ? "insight:read" : "dashboard:read";
		const write = kind === "insight" ? "insight:write" : "dashboard:write";
		return {
			read: {
				summary: `The ${kind}'s share link, PostHog's sharing configuration: whether it is on, its token and link, its settings and passwords. Needs \`${read}\` and what its questions need, since the link shows their answers`,
				parameters: [id],
				responses: { "200": answer("Its share", "Sharing"), ...failures(401, 403, 404) },
			},
			update: {
				summary: `Turn the ${kind}'s share link on or off, or change its settings or whether it asks for a password: made on its first write. Needs \`${write}\` and what its questions need`,
				parameters: [id],
				requestBody: { required: true, ...body("SharingChange") },
				responses: {
					"200": answer("Its share, changed", "Sharing"),
					...failures(400, 401, 403, 404),
				},
			},
			refresh: {
				summary: `A new token for the ${kind}'s share link: the old link stops at once, here, and within a minute everywhere. Needs \`${write}\` and what its questions need`,
				parameters: [id],
				responses: {
					"200": answer("Its share, with its new token", "Sharing"),
					...failures(401, 403, 404),
				},
			},
			createPassword: {
				summary: `A password for the ${kind}'s share link, which must ask for one: answered this once, kept as a hash`,
				parameters: [id],
				requestBody: { required: false, ...body("SharePasswordRequest") },
				responses: {
					"201": answer("The password", "SharePasswordMade"),
					...failures(400, 401, 403, 404),
				},
			},
			deletePassword: {
				summary: `A password of the ${kind}'s share link taken off: whoever unlocked the link with it unlocks it again`,
				parameters: [id, password],
				responses: { "204": { description: "Taken off" }, ...failures(401, 403, 404) },
			},
		};
	};
	const insight = docs("insight");
	const dashboard = docs("dashboard");
	return {
		insightSharing: insight.read,
		updateInsightSharing: insight.update,
		refreshInsightSharing: insight.refresh,
		createInsightSharePassword: insight.createPassword,
		deleteInsightSharePassword: insight.deletePassword,
		dashboardSharing: dashboard.read,
		updateDashboardSharing: dashboard.update,
		refreshDashboardSharing: dashboard.refresh,
		createDashboardSharePassword: dashboard.createPassword,
		deleteDashboardSharePassword: dashboard.deletePassword,
		shared: {
			summary:
				"What a share link shows, to anyone with it: the insight or the dashboard and its answers, from the cache, asked again only as the cache's own freshness allows. Never its SQL, rows of events or people, or anything else of the project. A token unknown, rotated or off, or what it shared deleted, is 404 alike. Public: the token is the credential, and a link that asks for a password takes the share token its unlock answered as a bearer",
			parameters: [token],
			responses: {
				"200": answer("What the link shows", "Shared"),
				"304": { description: "Unchanged since the `ETag` sent as `If-None-Match`" },
				...failures(401, 404, 429),
			},
		},
		unlockShared: {
			summary:
				"A link that asks for a password, unlocked: one of its passwords for a share token, good for 24 hours. Ten wrong guesses a minute a link, then 429",
			parameters: [token],
			requestBody: { required: true, ...body("ShareUnlockRequest") },
			responses: {
				"200": answer("The share token", "ShareUnlocked"),
				...failures(400, 401, 404, 429),
			},
		},
	};
}
