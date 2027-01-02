import {
	expandScopes,
	FULL_ACCESS,
	FULL_ACCESS_PRESETS,
	OAUTH_SCOPES,
	OAUTH_WRITES,
	type Preset,
	PRESET_NAMES,
	PRESETS,
	type Scope,
} from "@plovent/api/scopes";

/**
 * What a grant may carry: every one of the API's read scopes; the writes
 * OAuth offers (API.md §5.45, §9): annotations, which only add, flags and
 * experiments, and surveys, early access features and cohorts, which the
 * project's agent policy holds; event and property definitions; the
 * project's skills and destinations, which a limited grant's write asks of
 * a person wherever it would send anew; `full_access`, which lifts that policy, for
 * a person whose own role has it; and `offline_access`, for a refresh token.
 * No other write is offered.
 */
export const API_SCOPES: readonly Scope[] = OAUTH_SCOPES;
export type ApiScope = Scope;
/** The writes among them. */
export const WRITES: readonly Scope[] = OAUTH_WRITES;
export const OFFLINE = "offline_access";
/** Full access (API.md §3.2): a grant, not an API scope. Never ticked unasked. */
export const FULL = FULL_ACCESS;
export const SCOPES: readonly string[] = [...API_SCOPES, FULL, OFFLINE];

/**
 * The app's own writes, which a person's cap may hold beside what OAuth
 * offers, and OAuth never offers: managing the project's proxy secrets in
 * the app (API.md §8), which the API asks both of, and counting local
 * development or leaving it out (§5.16, `project:write`). Granted to no assistant:
 * the consent page and every token OAuth issues leave them out.
 */
export const APP_WRITES: readonly Scope[] = ["token:write", "project:write"];

/**
 * Erasing a person (API.md §7.4), from the app, confirmed on the person's
 * page: held only by a cap holding everything (`capOf`), as the owner's
 * and `admin`'s do; never named for a cap, nor granted to an assistant.
 */
export const ERASE: Scope = "person:write";

/**
 * Deciding change requests (API.md §5.45): the `approver` role's, a person's
 * own, in the app and on the approval page. Never named for an assistant:
 * the consent page and every token OAuth issues leave it out, so an agent
 * never decides a request.
 */
export const DECIDE: Scope = "change_request:write";

/**
 * Editing a slot's props by hand in the props editor (API.md §5.67): the
 * `marketer` role's, and the editor's, a person's own, in the app only.
 * Never named for an assistant: the consent page and every token OAuth
 * issues leave it out, so an agent proposes variants instead.
 */
export const EDIT_PROPS: Scope = "slot_draft:write";

/** The props editor a Plovent token's grants cover: `*`, or the scope by name. */
export const editPropsOf = (grants: readonly string[]): Scope[] =>
	grants.includes("*") || grants.includes(EDIT_PROPS) ? [EDIT_PROPS] : [];

/**
 * The person's own decisions a Plovent token's grants cover, as the API
 * reads them (`approves`, API.md §3.2): the scope by name, or `*` with full
 * access. A `limited` token issued `*` decides nothing, so gives no one the
 * deciding it lacks; limited unless the API says otherwise.
 */
export const decideOf = (grants: readonly string[], limited: boolean | undefined): Scope[] =>
	grants.includes(DECIDE) || (grants.includes("*") && limited === false) ? [DECIDE] : [];

/** What a cap may hold: OAuth's, the app's own writes, deciding requests and, holding everything, erasure. */
export const CAP_SCOPES: readonly string[] = [
	...SCOPES,
	...APP_WRITES,
	DECIDE,
	EDIT_PROPS,
	ERASE,
	// Additional dashboard writes for a cap holding everything. OAuth grants are unchanged.
	"notebook:write",
	"llm_prompt:write",
	"evaluation:write",
	"warehouse_view:write",
	"endpoint:write",
	"subscription:write",
	"batch_export:write",
];

/**
 * What a cap that holds everything is stored with, among its scopes: `*`,
 * as the API writes everything. Stored only where everything was given: by
 * the owner's link; to an account whose maker's token holds everything and
 * names it (`admin`, `all_access`); to someone Access lets in where
 * `ACCESS_SCOPES` or a group of theirs names it; and to a person signed in
 * as an API token that holds everything, with full access. No scope
 * itself: `capOf` reads it, and gives none of it on.
 */
export const EVERYTHING = "*";

/**
 * What a cap that held everything was stored with before it was marked
 * (2026-11-12), at the least: every scope OAuth offered when a cap first
 * held the app's own writes (2026-11-05) that the API has still.
 */
const EVERYTHING_BEFORE =
	"query:read event:read person:read sql:read feature_flag:read cohort:read action:read group:read session_recording:read project:read ingestion_warning:read heatmap:read survey:read early_access_feature:read experiment:read activity_log:read error_tracking:read llm_analytics:read evaluation:read llm_provider_key:read hog_function:read batch_export:read integration:read external_data_source:read insight:read dashboard:read alert:read subscription:read annotation:read notebook:read session_recording_playlist:read endpoint:read warehouse_view:read llm_skill:read llm_prompt:read annotation:write feature_flag:write experiment:write event_definition:write property_definition:write llm_skill:write hog_function:write insight:write alert:write survey:write early_access_feature:write cohort:write dashboard:write budget:write".split(
		" ",
	);

/**
 * How a cap ended as the owner's link and `/setup` stored one with the
 * app's own writes and full access, before caps were marked: the app's
 * writes named before full access, as nothing stores one now (`oauthScopes`).
 */
const STORED_BEFORE = /(?:^| )token:write project:write full_access offline_access$/;

/** The app's own writes a Plovent token's grants cover: `*`, or each by name. */
export const appWritesOf = (grants: readonly string[]): Scope[] =>
	APP_WRITES.filter((scope) => grants.includes("*") || grants.includes(scope));

/**
 * Whether names given for a person's cap give them full access to grant:
 * a full-access template (`editor`, `admin`, `all_access`), `*`, or
 * `full_access` itself (API.md §3.2).
 */
export const givesFullAccess = (names: readonly string[]): boolean =>
	names.some(
		(name) =>
			name === FULL ||
			name === "*" ||
			(Object.hasOwn(PRESETS, name) && FULL_ACCESS_PRESETS.includes(name as Preset)),
	);

/**
 * The API scopes a Plovent token's grants cover, as the API reads them
 * (`packages/api/src/scopes.ts`): `*` is everything, and `x:write` holds
 * `x:read`.
 */
export function coveredBy(grants: readonly string[]): ApiScope[] {
	return API_SCOPES.filter(
		(scope) =>
			grants.includes("*") ||
			grants.includes(scope) ||
			grants.includes(scope.replace(/:read$/, ":write")),
	);
}

/** A person's cap, as stored: space-separated. */
export const parseScopes = (text: unknown): string[] =>
	typeof text === "string" ? text.split(/\s+/).filter(Boolean) : [];

/**
 * A person's cap as it stands today. A cap is stored as the scopes it held
 * when it was given, so a scope added since reaches no one, and it holds
 * exactly those; but a cap given everything, stored with the marker
 * (`EVERYTHING`), holds every scope there is now too. Without it the
 * owner's account, made before `error_tracking:write` was offered, could
 * never triage an issue in the app.
 *
 * Never inferred from what a cap happens to hold: full access and the app's
 * own writes are an account's to be given without everything (at `/setup`,
 * by an API token, by Access's groups together), and gave it every read,
 * erasure among the writes, while they were read as everything (until
 * 2026-11-12).
 *
 * A cap stored before the marker is everything where it was stored as the
 * owner's link and `/setup` stored one (`STORED_BEFORE`) with every scope
 * there was then (`EVERYTHING_BEFORE`): the owner's, and an `admin`'s. One
 * that only held full access and the app's writes, with less, holds what it
 * was given.
 *
 * Everything is every scope, and no refresh token: `offline_access` is held
 * only where it is stored, as it is for all but a person signed in as an
 * API token, who has none whatever the token holds (until 2026-11-12 one
 * signed in as a `*` token was given it, read as everything).
 */
export function capOf(text: unknown): string[] {
	const stored = parseScopes(text);
	const held = stored.filter((scope) => scope !== EVERYTHING);
	const everything =
		stored.includes(EVERYTHING) ||
		(STORED_BEFORE.test(stored.join(" ")) &&
			EVERYTHING_BEFORE.every((scope) => held.includes(scope)));
	return everything
		? [...new Set([...held, ...CAP_SCOPES.filter((scope) => scope !== OFFLINE)])]
		: held;
}

/**
 * Scopes and presets (`packages/api/src/scopes.ts`) as what a cap holds:
 * each scope OAuth offers as itself, each preset as what it covers of them,
 * so `editor` and `admin` give the analyst's reads and the writes OAuth
 * offers, and full access where the names give it (`givesFullAccess`); the
 * app's own writes where named, or `admin` gives them (`APP_WRITES`); the
 * marker of everything where a name is everything (`admin`, `all_access`:
 * `EVERYTHING`), which whoever stores the cap gives only where its giver
 * holds everything too; and the names that are none of these. Full access
 * is named before the app's writes, as no cap from before the marker was
 * (`STORED_BEFORE`).
 */
export function oauthScopes(names: readonly string[]): { scopes: string[]; unknown: string[] } {
	const unknown = names.filter(
		(name) =>
			name !== FULL &&
			name !== DECIDE &&
			name !== EDIT_PROPS &&
			!(API_SCOPES as readonly string[]).includes(name) &&
			!(APP_WRITES as readonly string[]).includes(name) &&
			!Object.hasOwn(PRESETS, name),
	);
	const known = names.filter((name) => !unknown.includes(name) && name !== FULL);
	const expanded = expandScopes(known);
	return {
		scopes: [
			...coveredBy(expanded),
			// Deciding change requests, where named or `approver` is (API.md §5.45).
			// A name that is everything gives full access too (`givesFullAccess`).
			...decideOf(expanded, false),
			// The props editor, where named or `marketer` or `editor` is (API.md §5.67).
			...editPropsOf(expanded),
			...(givesFullAccess(names) ? [FULL] : []),
			...appWritesOf(expanded),
			...(expanded.includes("*") ? [EVERYTHING] : []),
		],
		unknown,
	};
}

/** What a name that is neither scope nor preset is told: what there is. */
export const NAMEABLE = `${API_SCOPES.join(", ")}, ${APP_WRITES.join(", ")}, ${DECIDE}, ${EDIT_PROPS}, ${FULL}, or the presets ${PRESET_NAMES.join(", ")}`;
