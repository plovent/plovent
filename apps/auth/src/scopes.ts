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
 * the app (API.md §8), which the API asks both of. Granted to no assistant:
 * the consent page and every token OAuth issues leave them out.
 */
export const APP_WRITES: readonly Scope[] = ["token:write", "project:write"];

/**
 * Erasing a person (API.md §7.4), from the app, confirmed on the person's
 * page: held only by a cap holding everything (`capOf`), as the owner's
 * and `admin`'s do; never named for a cap, nor granted to an assistant.
 */
export const ERASE: Scope = "person:write";

/** What a cap may hold: OAuth's, the app's own writes, and, holding everything, erasure. */
export const CAP_SCOPES: readonly string[] = [...SCOPES, ...APP_WRITES, ERASE];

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
 * when it was given, so a scope added since reaches no one; but a cap
 * holding everything, full access and the app's own writes, which only
 * `*` gives (`admin`, `all_access`, the owner's link), holds every scope
 * there is now too. Without it the owner's account, made before
 * `error_tracking:write` was offered, could never triage an issue in the app.
 */
export function capOf(text: unknown): string[] {
	const held = parseScopes(text);
	const everything = held.includes(FULL) && APP_WRITES.every((scope) => held.includes(scope));
	return everything ? [...new Set([...held, ...CAP_SCOPES])] : held;
}

/**
 * Scopes and presets (`packages/api/src/scopes.ts`) as what a cap holds:
 * each scope OAuth offers as itself, each preset as what it covers of them,
 * so `editor` and `admin` give the analyst's reads and the writes OAuth
 * offers, and full access where the names give it (`givesFullAccess`); the
 * app's own writes where named, or `admin` gives them (`APP_WRITES`); and
 * the names that are none of these.
 */
export function oauthScopes(names: readonly string[]): { scopes: string[]; unknown: string[] } {
	const unknown = names.filter(
		(name) =>
			name !== FULL &&
			!(API_SCOPES as readonly string[]).includes(name) &&
			!(APP_WRITES as readonly string[]).includes(name) &&
			!Object.hasOwn(PRESETS, name),
	);
	const known = names.filter((name) => !unknown.includes(name) && name !== FULL);
	const expanded = expandScopes(known);
	const covered: string[] = [...coveredBy(expanded), ...appWritesOf(expanded)];
	return { scopes: givesFullAccess(names) ? [...covered, FULL] : covered, unknown };
}

/** What a name that is neither scope nor preset is told: what there is. */
export const NAMEABLE = `${API_SCOPES.join(", ")}, ${APP_WRITES.join(", ")}, ${FULL}, or the presets ${PRESET_NAMES.join(", ")}`;
