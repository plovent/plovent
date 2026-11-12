/**
 * A self-deployment's projects: one for each site it serves, all sharing its
 * streams and tables, which keep every row's `project_id` (API.md §3.2).
 *
 * `PROJECTS`, a `wrangler.jsonc` var, lists them; without it, the deployment
 * has one, from `PROJECT_TOKEN`, `PROJECT_ID` and the flat setting vars, as it
 * always had. An entry's settings are the flat vars' unless it says: a site
 * names only where it differs. Its own projects are the deployer's, so the registry is
 * Apache-2.0 with the rest of self-deploy (LICENSING.md): a registry of
 * strangers' projects, with billing and quotas, is the hosted one.
 *
 * Read once per isolate and checked whole at startup: a project id is part of
 * every person's id, so a typo, a duplicate or a rename found later is found
 * in the data.
 */

import { assertProjectId, type Tenant, type TenantResolver } from "@plovent/ingest";
import { privacyContactProblem, privacyControllerProblem } from "@plovent/schema";
import { countOrOff, type TenantSettings, tenantSettingsFromVars } from "./tenants.ts";

/** A project, as its entry in `PROJECTS` names it. */
export interface Project {
	id: string;
	token: string;
	/** What people call it; its id where none is given. */
	name: string;
	/** IANA time zone its questions read days in, where it names one. */
	timezone?: string;
	/** Which day its weeks start on, where it names one. */
	week_start?: "sunday" | "monday";
	settings: TenantSettings;
	/**
	 * Who runs its site, and how to reach them, as its privacy notice names
	 * them (API.md §5.46) where its settings do not: its entry's
	 * `privacy_controller` and `privacy_contact`, else the deployment's
	 * `PRIVACY_CONTROLLER` and `PRIVACY_CONTACT`.
	 */
	privacy?: { controller?: string; contact?: string };
	/**
	 * How many days its events, and what is derived from them, are kept
	 * from the day they arrived (API.md §3.10): its entry's
	 * `events_retention_days`, else the deployment's `EVENTS_RETENTION_DAYS`.
	 * Absent, they are kept until they are deleted, as before there was one.
	 */
	events_retention_days?: number;
	/**
	 * The Cloudflare zones its site is served from, by id, and the hosts its
	 * site is served on: what is read of Cloudflare's own analytics of it.
	 * The AI bots report reads the zones (API.md §5.49), each narrowed to
	 * the hosts where it names them; pages served (§5.46), Core Web Vitals
	 * (§5.50) and Turnstile (§4.9) read the hosts alone, of the account,
	 * which needs no zone. Its entry's `cloudflare_zones` and
	 * `cloudflare_hosts`; where the deployment lists no projects,
	 * `CLOUDFLARE_ZONES` and `CLOUDFLARE_HOSTS`, comma-separated.
	 */
	cloudflare_zones?: string[];
	cloudflare_hosts?: string[];
}

/** Each key an entry may have: its own, then its settings, by the vars that set them. */
const ENTRY_KEYS = {
	id: null,
	token: null,
	name: null,
	timezone: null,
	week_start: null,
	privacy_controller: null,
	privacy_contact: null,
	events_retention_days: null,
	cloudflare_zones: null,
	cloudflare_hosts: null,
	// Its own only: the deployment's are the rate limiting bindings' own limits.
	rate_limit: null,
	client_rate_limit: null,
	flag_called_personless: "FLAG_CALLED_PERSONLESS",
	person_processing_opt_out: "PERSON_PROCESSING_OPT_OUT",
	person_last_seen_at_enabled: "PERSON_LAST_SEEN_AT_ENABLED",
	heatmaps_opt_in: "HEATMAPS_OPT_IN",
	capture_dead_clicks: "CAPTURE_DEAD_CLICKS",
	session_recording: "SESSION_RECORDING",
	session_recording_console_logs: "SESSION_RECORDING_CONSOLE_LOGS",
	daily_event_quota: "DAILY_EVENT_QUOTA",
	monthly_budget: "MONTHLY_BUDGET",
	bot_filter: "BOT_FILTER",
} as const;

/** Safe in a Durable Object's name, an R2 key, a URL and a header. */
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** A project token as a remote config path takes it (`configTokenProblem`). */
const PROJECT_TOKEN = /^[A-Za-z0-9_-]{1,200}$/;

function knownZone(zone: string): boolean {
	try {
		return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone !== "";
	} catch {
		return false;
	}
}

/**
 * Who runs a project's site, and how to reach them: its entry's, else the
 * deployment's vars, each checked as the project's settings check them.
 */
function privacyOf(
	fields: Record<string, unknown>,
	deployment: Record<string, unknown>,
	at: string,
): Project["privacy"] {
	const privacy: NonNullable<Project["privacy"]> = {};
	for (const [key, variable, problem] of [
		["privacy_controller", "PRIVACY_CONTROLLER", privacyControllerProblem],
		["privacy_contact", "PRIVACY_CONTACT", privacyContactProblem],
	] as const) {
		const own = fields[key];
		const value = own !== undefined ? own : deployment[variable];
		const named = own !== undefined ? `${at}.${key}` : variable;
		if (value === undefined || value === "") continue;
		if (typeof value !== "string") throw new Error(`${named} must be text`);
		const trimmed = value.trim();
		const wrong = problem(trimmed);
		if (wrong) throw new Error(`${named} must be ${wrong}`);
		privacy[key === "privacy_controller" ? "controller" : "contact"] = trimmed;
	}
	return Object.keys(privacy).length > 0 ? privacy : undefined;
}

/**
 * How many days a project's events are kept: its entry's
 * `events_retention_days`, else the deployment's `EVENTS_RETENTION_DAYS`;
 * undefined, kept until deleted, where neither says or the entry says false.
 */
function eventsRetentionOf(
	fields: Record<string, unknown>,
	deployment: Record<string, unknown>,
	at: string,
): number | undefined {
	const own = fields.events_retention_days;
	const days =
		own !== undefined
			? countOrOff(`${at}.events_retention_days`, own === null ? false : own)
			: countOrOff("EVENTS_RETENTION_DAYS", deployment.EVENTS_RETENTION_DAYS);
	return days === false ? undefined : days;
}

/** A zone's id, as its dashboard's overview shows it. */
const ZONE_ID = /^[0-9a-f]{32}$/;
/** A host as a request names it: letters, digits, `-` and `.`, with no scheme, port or path. */
const HOST =
	/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * A project's Cloudflare zones or hosts (API.md §5.49): a list, or text
 * separated by commas, as a var holds it; each in lower case, once. Empty
 * where none are given.
 */
function cloudflareOf(value: unknown, named: string, kind: "zones" | "hosts"): string[] {
	if (value === undefined || value === null || value === "") return [];
	const parts =
		typeof value === "string"
			? value.split(",")
			: Array.isArray(value) && value.every((part) => typeof part === "string")
				? (value as string[])
				: null;
	if (!parts) {
		throw new Error(`${named} must be a list of ${kind === "zones" ? "zone ids" : "hosts"}`);
	}
	const listed = [...new Set(parts.map((part) => part.trim().toLowerCase()).filter(Boolean))];
	for (const part of listed) {
		if (kind === "zones" && !ZONE_ID.test(part)) {
			throw new Error(
				`${named}: ${JSON.stringify(part)} is not a zone id, 32 hex characters as a zone's overview shows it`,
			);
		}
		if (kind === "hosts" && !HOST.test(part)) {
			throw new Error(
				`${named}: ${JSON.stringify(part)} is not a host, such as \`www.example.com\``,
			);
		}
	}
	const most = kind === "zones" ? 20 : 50;
	if (listed.length > most) throw new Error(`${named} names at most ${most} ${kind}`);
	return listed;
}

/** A project's zones and hosts, as `Project` keeps them: hosts need no zone, as the account's analytics are read by host. */
function zonesOf(
	zones: unknown,
	hosts: unknown,
	at: { zones: string; hosts: string },
): Pick<Project, "cloudflare_zones" | "cloudflare_hosts"> {
	const ids = cloudflareOf(zones, at.zones, "zones");
	const names = cloudflareOf(hosts, at.hosts, "hosts");
	return {
		...(ids.length > 0 ? { cloudflare_zones: ids } : {}),
		...(names.length > 0 ? { cloudflare_hosts: names } : {}),
	};
}

function projectOf(entry: unknown, at: string, deployment: Record<string, unknown>): Project {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
		throw new Error(`${at} must be an object with an id and a token`);
	}
	const fields = entry as Record<string, unknown>;
	for (const key of Object.keys(fields)) {
		if (!Object.hasOwn(ENTRY_KEYS, key)) throw new Error(`${at} has no setting \`${key}\``);
	}
	const { id, token, name, timezone, week_start } = fields;
	if (typeof id !== "string" || !PROJECT_ID.test(id)) {
		throw new Error(`${at}.id must be letters, digits, '_', '-' or '.', not ${JSON.stringify(id)}`);
	}
	if (typeof token !== "string" || !PROJECT_TOKEN.test(token) || token.startsWith("phx_")) {
		throw new Error(`${at}.token must be a project token, \`phc_…\``);
	}
	if (name !== undefined && typeof name !== "string") throw new Error(`${at}.name must be text`);
	if (timezone !== undefined && (typeof timezone !== "string" || !knownZone(timezone))) {
		throw new Error(`${at}.timezone must be an IANA time zone, not ${JSON.stringify(timezone)}`);
	}
	if (week_start !== undefined && week_start !== "sunday" && week_start !== "monday") {
		throw new Error(`${at}.week_start must be sunday or monday`);
	}
	// The flat vars' own rules, so an entry is refused where a var would be;
	// the deployment's vars where it says nothing.
	const vars: Record<string, unknown> = {};
	for (const [key, variable] of Object.entries(ENTRY_KEYS)) {
		if (variable === null) continue;
		const value = fields[key] !== undefined ? fields[key] : deployment[variable];
		if (value !== undefined) vars[variable] = value;
	}
	let settings: TenantSettings;
	try {
		settings = tenantSettingsFromVars(vars);
	} catch (error) {
		throw new Error(`${at}: ${(error as Error).message}`, { cause: error });
	}
	// Its ingest's own rate limits, where it says: more, fewer, or none (API.md §3.10).
	for (const key of ["rate_limit", "client_rate_limit"] as const) {
		const limit = countOrOff(`${at}.${key}`, fields[key]);
		if (limit !== undefined) settings[key] = limit;
	}
	const privacy = privacyOf(fields, deployment, at);
	const retention = eventsRetentionOf(fields, deployment, at);
	// Its own alone, never the deployment's: one site's zones are not another's.
	const cloudflare = zonesOf(fields.cloudflare_zones, fields.cloudflare_hosts, {
		zones: `${at}.cloudflare_zones`,
		hosts: `${at}.cloudflare_hosts`,
	});
	return {
		id,
		token,
		name: typeof name === "string" && name !== "" ? name : id,
		...(timezone === undefined ? {} : { timezone: timezone as string }),
		...(week_start === undefined ? {} : { week_start }),
		settings,
		...(privacy ? { privacy } : {}),
		...(retention === undefined ? {} : { events_retention_days: retention }),
		...cloudflare,
	};
}

export class StaticProjectRegistry implements TenantResolver {
	readonly #projects: readonly Project[];
	readonly #byToken = new Map<string, Tenant>();
	readonly #byId = new Map<string, Project>();
	/** The project a request that names none acts on: the first, unless said. */
	readonly defaultProject: Project;

	constructor(projects: readonly Project[], defaultId?: string) {
		if (projects.length === 0) throw new Error("a deployment has at least one project");
		for (const project of projects) {
			assertProjectId(project.id);
			if (this.#byId.has(project.id)) throw new Error(`two projects are \`${project.id}\``);
			if (this.#byToken.has(project.token)) {
				throw new Error(`two projects have the token of \`${project.id}\``);
			}
			this.#byId.set(project.id, project);
			// Nobody is billed, the deployer paying Cloudflare directly; what is left
			// of each project's daily quota is the usage meter's to say (`usage.ts`).
			this.#byToken.set(project.token, {
				project_id: project.id,
				enabled: true,
				quota: null,
				...project.settings,
			});
		}
		this.#projects = projects;
		const chosen = defaultId === undefined ? projects[0] : this.#byId.get(defaultId);
		if (!chosen) throw new Error(`the default project \`${defaultId}\` is none of PROJECTS`);
		this.defaultProject = chosen;
	}

	/**
	 * The deployment's projects from its vars: `PROJECTS`, a JSON array or the
	 * array itself, else the one `PROJECT_TOKEN` and `PROJECT_ID` name. Where
	 * both are set, `PROJECT_ID` names the default, and its token must be its
	 * entry's.
	 */
	static fromVars(vars: object): StaticProjectRegistry {
		const read = (name: string) => (vars as Record<string, unknown>)[name];
		const token = read("PROJECT_TOKEN");
		const id = read("PROJECT_ID");
		let listed = read("PROJECTS");
		if (listed === undefined || listed === "") {
			if (typeof token !== "string" || typeof id !== "string") {
				throw new Error("PROJECTS, or PROJECT_TOKEN and PROJECT_ID, name the projects");
			}
			const privacy = privacyOf({}, vars as Record<string, unknown>, "PROJECT_ID");
			const retention = eventsRetentionOf({}, vars as Record<string, unknown>, "PROJECT_ID");
			const cloudflare = zonesOf(read("CLOUDFLARE_ZONES"), read("CLOUDFLARE_HOSTS"), {
				zones: "CLOUDFLARE_ZONES",
				hosts: "CLOUDFLARE_HOSTS",
			});
			return new StaticProjectRegistry([
				{
					id,
					token,
					name: id,
					settings: tenantSettingsFromVars(vars),
					...(privacy ? { privacy } : {}),
					...(retention === undefined ? {} : { events_retention_days: retention }),
					...cloudflare,
				},
			]);
		}
		if (typeof listed === "string") {
			try {
				listed = JSON.parse(listed);
			} catch {
				throw new Error("PROJECTS must be a JSON array of projects");
			}
		}
		if (!Array.isArray(listed)) throw new Error("PROJECTS must be an array of projects");
		// The flat vars first, so a mistake in one is named as its own.
		tenantSettingsFromVars(vars);
		const projects = listed.map((entry, i) =>
			projectOf(entry, `PROJECTS[${i}]`, vars as Record<string, unknown>),
		);
		if (typeof id === "string") {
			const named = projects.find((project) => project.id === id);
			if (!named) throw new Error(`PROJECT_ID \`${id}\` is none of PROJECTS`);
			if (typeof token === "string" && token !== named.token) {
				throw new Error(`PROJECT_TOKEN is not the token PROJECTS gives \`${id}\``);
			}
		}
		return new StaticProjectRegistry(projects, typeof id === "string" ? id : undefined);
	}

	async byToken(token: string): Promise<Tenant | null> {
		return this.#byToken.get(token) ?? null;
	}

	/** The project of this id, or null. */
	byId(id: string): Project | null {
		return this.#byId.get(id) ?? null;
	}

	/** Every project, in the order `PROJECTS` lists them. */
	list(): readonly Project[] {
		return this.#projects;
	}
}
