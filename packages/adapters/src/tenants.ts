/**
 * Tenant resolution, one implementation per deploy shape.
 *
 * Note on secrecy: a project token is **not** a secret. It ships in the page's
 * JavaScript, exactly as PostHog's does, and anyone can read it. It identifies
 * a project; it does not authorize anything but writing events to that project.
 * So neither implementation does constant-time comparison, and neither should
 * be extended to gate reads.
 */

import { assertProjectId, type BotFilter, type Tenant, type TenantResolver } from "@plovent/ingest";

/**
 * A project's person-processing switches, under PostHog's names. Every one is
 * off unless set, as in PostHog; `Tenant` says what each does.
 */
export type TenantSettings = Pick<
	Tenant,
	| "flag_called_personless"
	| "person_processing_opt_out"
	| "person_last_seen_at_enabled"
	| "session_recording"
	| "heatmaps_opt_in"
	| "capture_dead_clicks"
	| "daily_event_quota"
	| "monthly_budget"
	| "rate_limit"
	| "client_rate_limit"
	| "bot_filter"
>;

/** The `wrangler.jsonc` vars that set them, for self-deploy. */
const SETTING_VARS = {
	FLAG_CALLED_PERSONLESS: "flag_called_personless",
	PERSON_PROCESSING_OPT_OUT: "person_processing_opt_out",
	PERSON_LAST_SEEN_AT_ENABLED: "person_last_seen_at_enabled",
	HEATMAPS_OPT_IN: "heatmaps_opt_in",
	CAPTURE_DEAD_CLICKS: "capture_dead_clicks",
} as const satisfies Record<string, keyof TenantSettings>;

/**
 * Reads the settings from vars. A var may be a JSON boolean or the string
 * "true" or "false"; anything else is refused at startup, because a typo that
 * silently leaves a switch off is found months later, in the data.
 *
 * Session replay (REPLAY.md) is `SESSION_RECORDING`: off unless set, and set
 * to how long recordings are kept, `30d`, `90d`, `1y` or `5y`, or to `true`
 * for PostHog's default of 30 days. `SESSION_RECORDING_CONSOLE_LOGS` turns
 * console lines off, which PostHog records unless told not to.
 */
export function tenantSettingsFromVars(vars: object): TenantSettings {
	const settings: TenantSettings = {};
	const read = (name: string) => {
		const value = (vars as Record<string, unknown>)[name];
		return value === "" ? undefined : value;
	};
	const flag = (name: string): boolean | undefined => {
		const value = read(name);
		if (value === undefined) return undefined;
		if (value !== true && value !== false && value !== "true" && value !== "false") {
			throw new Error(`${name} must be true or false, not ${JSON.stringify(value)}`);
		}
		return value === true || value === "true";
	};
	for (const [name, key] of Object.entries(SETTING_VARS)) {
		const value = flag(name);
		if (value !== undefined) settings[key] = value;
	}
	// The day's events, where set: false for none; unset, the default holds where it is counted.
	const quota = countOrOff("DAILY_EVENT_QUOTA", read("DAILY_EVENT_QUOTA"));
	if (quota !== undefined) settings.daily_event_quota = quota === false ? null : quota;
	// The month's budget in whole dollars, where set: false for none; unset, the default.
	const budget = countOrOff("MONTHLY_BUDGET", read("MONTHLY_BUDGET"));
	if (budget !== undefined) settings.monthly_budget = budget === false ? null : budget;
	const recording = read("SESSION_RECORDING");
	if (recording !== undefined && recording !== false && recording !== "false") {
		const retention = recording === true || recording === "true" ? "30d" : recording;
		if (retention !== "30d" && retention !== "90d" && retention !== "1y" && retention !== "5y") {
			throw new Error(
				`SESSION_RECORDING must be 30d, 90d, 1y, 5y, true or false, not ${JSON.stringify(recording)}`,
			);
		}
		settings.session_recording = {
			retention,
			console_logs: flag("SESSION_RECORDING_CONSOLE_LOGS") ?? true,
		};
	}
	const bots = botFilterOf("BOT_FILTER", read("BOT_FILTER"));
	if (bots !== undefined) settings.bot_filter = bots;
	return settings;
}

/**
 * What capture does with a bot's events (API.md §4.9), as a var or a
 * `PROJECTS` entry sets it: `drop`, `mark` or `off`, or false for off.
 * Undefined where unset; anything else refused at startup, as a switch is.
 */
export function botFilterOf(name: string, value: unknown): BotFilter | undefined {
	if (value === undefined || value === "") return undefined;
	if (value === false || value === "false") return "off";
	if (value === "drop" || value === "mark" || value === "off") return value;
	throw new Error(`${name} must be drop, mark, off or false, not ${JSON.stringify(value)}`);
}

/**
 * A count a var or a `PROJECTS` entry sets — a quota, a limit, a number of
 * days — as a JSON number or its digits: a positive whole number, or false
 * for none. Undefined where unset; anything else refused at startup, as a
 * switch is.
 */
export function countOrOff(name: string, value: unknown): number | false | undefined {
	if (value === undefined || value === "") return undefined;
	if (value === false || value === "false") return false;
	const n =
		typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
	if (!Number.isSafeInteger(n) || n < 1) {
		throw new Error(
			`${name} must be a positive whole number, or false for none, not ${JSON.stringify(value)}`,
		);
	}
	return n;
}

/**
 * One project, given directly: no lookup, no network, no cache to go stale.
 * Self-deploy reads its projects, one or several, with
 * `StaticProjectRegistry` (`projects.ts`), which is this for each.
 */
export class StaticTenantResolver implements TenantResolver {
	private readonly tenant: Tenant;
	private readonly token: string;

	constructor(token: string, projectId: string, settings: TenantSettings = {}) {
		// Person ids hash `<project>:<distinct_id>`, so a ':' in the project would
		// let two projects share persons. Refuse it at startup, not per event.
		assertProjectId(projectId);
		this.token = token;
		// Nobody to bill: the customer pays Cloudflare directly. A daily quota is
		// the usage meter's to hold (`usage.ts`).
		this.tenant = { project_id: projectId, enabled: true, quota: null, ...settings };
	}

	async byToken(token: string): Promise<Tenant | null> {
		return token === this.token ? this.tenant : null;
	}
}

export interface TenantRecord extends TenantSettings {
	project_id: string;
	enabled: boolean;
	events_remaining: number;
	over_limit: boolean;
}

/**
 * Hosted: a KV-backed registry, read once per request and cached per isolate.
 *
 * KV is eventually consistent, so a revoked token keeps working for up to the
 * cache TTL plus KV's own propagation window. That is acceptable for ingest —
 * the worst case is accepting events for a project that just stopped paying —
 * and is not acceptable for anything that reads data, which must go to the
 * authoritative store.
 */
export class KVTenantResolver implements TenantResolver {
	private static readonly TTL_MS = 60_000;
	private static readonly cache = new Map<string, { tenant: Tenant | null; expires: number }>();

	private readonly kv: KVNamespace;
	private readonly now: () => number;

	constructor(kv: KVNamespace, now: () => number = () => Date.now()) {
		this.kv = kv;
		this.now = now;
	}

	async byToken(token: string): Promise<Tenant | null> {
		const cached = KVTenantResolver.cache.get(token);
		if (cached && cached.expires > this.now()) return cached.tenant;

		const record = await this.kv.get<TenantRecord>(`token:${token}`, "json");
		// A registry entry whose project id cannot key a person is a
		// provisioning bug; failing loudly beats sharing persons across projects.
		if (record) assertProjectId(record.project_id);
		const tenant: Tenant | null = record
			? {
					project_id: record.project_id,
					enabled: record.enabled,
					quota: {
						events_remaining: record.events_remaining,
						over_limit: record.over_limit,
					},
					flag_called_personless: record.flag_called_personless === true,
					person_processing_opt_out: record.person_processing_opt_out === true,
					person_last_seen_at_enabled: record.person_last_seen_at_enabled === true,
					heatmaps_opt_in: record.heatmaps_opt_in === true,
					capture_dead_clicks: record.capture_dead_clicks === true,
					...(record.bot_filter === "drop" ||
					record.bot_filter === "mark" ||
					record.bot_filter === "off"
						? { bot_filter: record.bot_filter }
						: {}),
				}
			: null;

		// Unknown tokens are cached too, so a misconfigured site cannot turn into
		// a KV read on every single event it sends.
		KVTenantResolver.cache.set(token, {
			tenant,
			expires: this.now() + KVTenantResolver.TTL_MS,
		});
		return tenant;
	}

	/** Test seam: the cache is static by design, shared across the isolate. */
	static clearCache(): void {
		KVTenantResolver.cache.clear();
	}
}
