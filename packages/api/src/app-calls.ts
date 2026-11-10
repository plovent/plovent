/**
 * Every call the dashboard app (`apps/app`) makes of a deployment's API, by
 * method and path under `/v0` (`""` being `/v0` itself). Three places read
 * this one list, so they cannot drift apart:
 *
 * - the app, whose test fails on a call it makes that is not here
 *   (`apps/app/src/lib/app-calls.test.ts`);
 * - the auth Worker, which answers these alone from the app's page, each with
 *   a short token of the person's (`apps/auth/src/app.ts`, `changes.ts`,
 *   `proxy-secrets.ts`);
 * - edge-self, which sends these, from the page, to the auth Worker, and
 *   takes each kind's token on these routes alone (`apps/edge-self/src/app-page.ts`).
 *
 * A call missing from it reached the API with no token, and its 401 sent the
 * person back to sign in (the Funnels page's event names, 2026-11-10), or
 * the auth Worker answered it 404 (an issue's diagnosis, the same day).
 */

export type AppMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface AppCall {
	method: AppMethod;
	/** The path under `/v0`, its query aside. */
	path: RegExp;
}

/** A change, and the fields its JSON body may name: no others. */
export interface AppChange extends AppCall {
	fields: readonly string[];
}

const ISSUE = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
/** A flag's key, never `local`: `/v0/flags/local` is a site's server's feed, its carry key in it. */
const FLAG = "(?!local(?:/|$))[A-Za-z0-9_-]+";
/** A person's id, as the person objects make one: never `erase`. */
const PERSON = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** A cohort's id. */
const COHORT = "[1-9][0-9]{0,15}";

/** What the app reads, with a token carrying the person's reads (`purpose: "app"`). */
export const APP_READS: readonly AppCall[] = [
	// Discovery: the projects, their limits and what they have spent.
	{ method: "GET", path: /^$/ },
	{ method: "POST", path: /^\/query$/ },
	{ method: "GET", path: new RegExp(`^/flags(/${FLAG}(/activity)?)?$`) },
	{ method: "GET", path: /^\/experiments(\/[A-Za-z0-9_-]+(\/results)?)?$/ },
	{ method: "GET", path: new RegExp(`^/error_tracking/issues/${ISSUE}/diagnosis$`) },
	// The pickers' event names, the charts' annotations and the bot audit.
	{ method: "GET", path: /^\/(events|annotations|bots)$/ },
	// People: one by a distinct id (`?distinct_id=`), or by their id (§7.1, §7.2).
	{ method: "GET", path: new RegExp(`^/persons(/${PERSON})?$`) },
	// Cohorts, each, and a static one's people (FLAGS.md §5).
	{ method: "GET", path: new RegExp(`^/cohorts(/${COHORT}(/persons)?)?$`) },
];

/**
 * What the app changes, with a token of its own (`purpose: "app_change"`):
 * an issue's status or severity, an issue diagnosed again, and a flag turned
 * on or off; a cohort made, changed or deleted, and a static one's people
 * added and taken out; and a person erased (§7.4).
 */
export const APP_CHANGES: readonly AppChange[] = [
	{
		method: "PATCH",
		path: new RegExp(`^/error_tracking/issues/${ISSUE}$`),
		fields: ["status", "severity"],
	},
	{ method: "POST", path: new RegExp(`^/error_tracking/issues/${ISSUE}/diagnosis$`), fields: [] },
	{
		method: "POST",
		path: new RegExp(`^/flags/${FLAG}/(enable|disable)$`),
		fields: ["expected_version", "reason"],
	},
	{ method: "POST", path: /^\/cohorts$/, fields: ["name", "description", "filters", "is_static"] },
	{
		method: "PATCH",
		path: new RegExp(`^/cohorts/${COHORT}$`),
		fields: ["name", "description", "filters"],
	},
	{ method: "DELETE", path: new RegExp(`^/cohorts/${COHORT}$`), fields: [] },
	{
		method: "POST",
		path: new RegExp(`^/cohorts/${COHORT}/persons(/remove)?$`),
		fields: ["person_ids", "distinct_ids"],
	},
	{ method: "POST", path: /^\/persons\/erase$/, fields: ["distinct_id"] },
];

/**
 * The project's proxy secrets (API.md §8), listed, issued and revoked, with
 * a token of their own (`purpose: "proxy_secrets"`).
 */
export const APP_PROXY_SECRETS: readonly AppCall[] = [
	{ method: "GET", path: /^\/tokens$/ },
	{ method: "POST", path: /^\/tokens$/ },
	{ method: "DELETE", path: /^\/tokens\/tok_[0-9a-f]{20}$/ },
];

/** Every call the app makes. */
export const APP_CALLS: readonly AppCall[] = [...APP_READS, ...APP_CHANGES, ...APP_PROXY_SECRETS];

/** A pathname's route under `/v0`: `""` for `/v0`, null for a path elsewhere. */
export const routeUnderV0 = (pathname: string): string | null =>
	pathname === "/v0" ? "" : pathname.startsWith("/v0/") ? pathname.slice("/v0".length) : null;

/** The call among `calls` a method and a route under `/v0` are, if any. */
export const callAt = <C extends AppCall>(
	calls: readonly C[],
	method: string,
	route: string,
): C | undefined => calls.find((call) => call.method === method && call.path.test(route));

/** Whether a route under `/v0` is one of `calls`, by any method. */
export const anyCallAt = (calls: readonly AppCall[], route: string): boolean =>
	calls.some((call) => call.path.test(route));
