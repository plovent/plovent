/**
 * Which of a deployment's projects a request acts on (API.md §3.2).
 *
 * A self-deployment can serve several sites, each a project with its own
 * token, people, flags and saved things, all in the same tables. A request
 * names one with the `X-Plovent-Project` header or `?project=`, and where it
 * names none acts on the default, if its token reaches it, else its token's
 * first. Its token decides whether it may: a token acts on a list of
 * projects, or on every one (`*`), with the same scopes in each, as a
 * PostHog personal API key's `scopes` apply to each of its `scoped_teams`.
 * `ADMIN_TOKEN` acts on all of them. A token issued before tokens had
 * projects acts on the default.
 *
 * A deployment that lists no projects has one, and none of this is asked.
 */

import type { Caller } from "./auth.ts";
import { ApiError, notFound } from "./errors.ts";
import { EVERY_PROJECT } from "./tokens.ts";

/** A project, as the API needs it. */
export interface ApiProject {
	id: string;
	/** The token its SDKs send, which `/flags/definitions` is asked with. */
	token: string;
	name: string;
	/** Its time zone, where it has its own: else `PROJECT_TIMEZONE`. */
	timezone?: string;
	/** The day its weeks start on, where it says: else `WEEK_START`. */
	week_start?: "sunday" | "monday";
	/**
	 * The Cloudflare zones its site is served from, by id, and the hosts of
	 * them that are its site, where not all: what `web_ai_bots` reads (§5.49).
	 * Its own alone: one site's zones are not another's.
	 */
	cloudflare_zones?: readonly string[];
	cloudflare_hosts?: readonly string[];
}

/** What a request's project is chosen from: every project, and the default. */
export interface ProjectList {
	list(): readonly ApiProject[];
	readonly defaultProject: ApiProject;
}

/** The header a request names its project with. `?project=` names it too. */
export const PROJECT_HEADER = "x-plovent-project";

/** The project a request names, if it names one. */
export function namedProject(request: Request, url: URL): string | null {
	const named = request.headers.get(PROJECT_HEADER) ?? url.searchParams.get("project");
	return named === null || named === "" ? null : named;
}

/** The projects a caller acts on, `["*"]` for every one: a token issued before projects, the default. */
export function ownProjects(caller: Caller, projects: ProjectList): readonly string[] {
	return caller.projects ?? [projects.defaultProject.id];
}

/** Whether a caller may act on a project: one of its own, or any where it may act on every one. */
export function reaches(caller: Caller, id: string, projects: ProjectList): boolean {
	const own = ownProjects(caller, projects);
	return own.includes(EVERY_PROJECT) || own.includes(id);
}

/** Projects as a sentence names them: `a`, `b` and `c`. */
export function namesOf(ids: readonly string[]): string {
	const named = ids.map((id) => `\`${id}\``);
	return named.length <= 1
		? (named[0] ?? "no project")
		: `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
}

export const wrongProject = (detail: string, attr?: string) =>
	new ApiError(403, {
		type: "permission_denied",
		code: "wrong_project",
		detail,
		...(attr ? { attr } : {}),
	});

/**
 * The project a request acts on: the one it names; else the default, where
 * its token reaches it; else its token's first. 404 for one the deployment
 * does not have; 403 for one its token does not act on, and for a token
 * that acts on none. With no caller, what needs no token, the named or the
 * default: what it reads is checked by its own credential.
 */
export function projectFor(
	projects: ProjectList,
	caller: Caller | null,
	named: string | null,
): ApiProject {
	const own = caller ? ownProjects(caller, projects) : [EVERY_PROJECT];
	if (own.length === 0) {
		throw wrongProject(
			"this token acts on no project: whoever runs this deployment can give it one",
		);
	}
	const fallback = projects.defaultProject.id;
	const id =
		named ??
		(own.includes(EVERY_PROJECT) || own.includes(fallback) ? fallback : (own[0] as string));
	const project = projects.list().find((candidate) => candidate.id === id);
	if (!project) {
		throw notFound(
			named === null
				? `this token's project, \`${id}\`, is not one this deployment has`
				: `there is no project \`${id}\` here; GET /v0 lists the projects this token acts on`,
		);
	}
	if (caller && !reaches(caller, id, projects)) {
		throw wrongProject(`this token acts on ${namesOf(own)}, not \`${id}\``);
	}
	return project;
}

/** The project whose SDKs send this token: the one `/flags/definitions` is asked of. */
export function projectByToken(projects: ProjectList, caller: Caller, token: string): ApiProject {
	const project = projects.list().find((candidate) => candidate.token === token);
	// 403, which posthog-node stops on: a 404 it would ask again on every flag.
	if (!project)
		throw wrongProject("that is not the token of any of this deployment's projects", "token");
	if (!reaches(caller, project.id, projects)) {
		throw wrongProject(
			`that is the project \`${project.id}\`'s token, which this token does not act on`,
			"token",
		);
	}
	return project;
}

/**
 * The vars a project's requests read: the deployment's, with the project's
 * own over them. Its Cloudflare zones and hosts are its own or none, never
 * the deployment's: `CLOUDFLARE_ZONES` names the zones of a deployment that
 * lists no projects.
 */
export function projectEnv<
	E extends {
		PROJECT_ID?: string;
		PROJECT_TOKEN?: string;
		PROJECT_TIMEZONE?: string;
		WEEK_START?: string;
		CLOUDFLARE_ZONES?: string;
		CLOUDFLARE_HOSTS?: string;
	},
>(env: E, project: ApiProject): E {
	return {
		...env,
		PROJECT_ID: project.id,
		PROJECT_TOKEN: project.token,
		...(project.timezone ? { PROJECT_TIMEZONE: project.timezone } : {}),
		...(project.week_start ? { WEEK_START: project.week_start } : {}),
		CLOUDFLARE_ZONES: (project.cloudflare_zones ?? []).join(","),
		CLOUDFLARE_HOSTS: (project.cloudflare_hosts ?? []).join(","),
	};
}

/** A project as `GET /v0` lists it. */
export function projectJson(project: ApiProject) {
	return {
		id: project.id,
		name: project.name,
		token: project.token,
		...(project.timezone ? { timezone: project.timezone } : {}),
		...(project.week_start ? { week_start: project.week_start } : {}),
	};
}
