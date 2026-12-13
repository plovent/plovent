/**
 * The project's settings (API.md §5.16): what its questions read when they
 * ask, as PostHog's team keeps them. `test_account_filters` are added to a
 * question asking `filter_test_accounts`; `path_cleaning_filters` clean
 * journeys' labels unless one asks `apply_project_path_cleaning: false`, and
 * the pages of one asking `path_replacements`, `do_path_cleaning` or
 * `breakdown_path_cleaning`; `custom_channel_type_rules`, PostHog's
 * `customChannelTypeRules` modifier, come before its default rules wherever
 * a session's channel type is read. Kept in the project's flags object as
 * checked, and fetched before a question that reads one.
 */

import {
	type BeforeAnswer,
	type CookielessMode,
	DEFAULT_BEFORE_ANSWER,
	DEFAULT_COOKIELESS_MODE,
	DEFAULT_PRIVACY_SIGNAL,
	DEFAULT_STRICT_COUNTING,
	type PrivacySignalRule,
	type StrictCounting,
} from "@plovent/cookieless/portable";
import {
	type AgentCallsSettings,
	agentCallsSettingsOf,
	exceptionAutocaptureOf,
	type GuardrailSettings,
	guardrailSettingsOf,
} from "@plovent/flags";
import {
	ATTRIBUTION_MODELS,
	type AttributionModel,
	type ChannelRule,
	FilterProblem,
	LOOKBACK_DAYS,
	type PathCleaning,
	patternOf,
} from "@plovent/query";
import { type CurrencyCode, DEFAULT_BASE_CURRENCY, isCurrencyCode } from "@plovent/schema";
import { inspectPerDayOf, isIndexNowKey, pagesPerDayOf } from "@plovent/warehouse/audit";
import { aiDailyUsdOf, aiPromptsCapOf } from "@plovent/warehouse/visibility";
import type * as v from "valibot";
import { invalid } from "./errors.ts";
import { checkFilters } from "./filters.ts";
import {
	agentHostOf,
	type LinksSettings,
	linksSettingsChanged,
	linksSettingsOf,
	sitePathOf,
} from "./linksettings.ts";
import { type AgentWritesSettings, agentWritesOf } from "./agentpolicy.ts";
import { type ProjectSettingsRequest, Question } from "./schema.ts";
import { type SlotCheckSettings, slotCheckSettingsOf } from "./slotgates.ts";
import { LOCAL_DEVELOPMENT_FILTER } from "./test-accounts.ts";
import type { Clock } from "./time.ts";

/** The project's settings, as a question reads them. */
export interface ProjectSettings {
	/** As sent: each filter read with the question that asks for them. */
	test_account_filters: unknown[];
	/** Whether a question that says nothing of `filter_test_accounts` leaves test accounts out: true unless set false. */
	test_account_filters_default_checked: boolean;
	path_cleaning_filters: PathCleaning[];
	custom_channel_type_rules: ChannelRule[];
	/** Whether remote config turns posthog-js's surveys on (§5.19). */
	surveys_opt_in: boolean;
	/** Whether remote config turns posthog-js's exception autocapture on (§5.22). */
	autocapture_exceptions_opt_in: boolean;
	/**
	 * The hosts error tracking fetches scripts' source maps from (§5.22): each
	 * a host, or `*.` and a domain, beside the hosts the project's site is
	 * served on; none, and no host served on, and nothing is fetched.
	 */
	source_map_hosts: string[];
	/**
	 * The hosts the project's site is served on, the main one first: the only
	 * ones the deployment fetches a page of, links a preview on unasked, or
	 * offers the editor (`seocheck.ts`' `ownHosts`). Empty unless set, and
	 * then the deployment's own `cloudflare_hosts`, else the hosts the site's
	 * own server served a page on; never the events'.
	 */
	site_hosts: string[];
	/** The page URLs the daily site audit fetches a day (§5.72): 200 unless set, at most 1,000. */
	audit_pages_per_day: number;
	/** The URLs the daily site audit asks Search Console's URL Inspection about a day (§5.72): 100 unless set, 0 for none, at most 2,000. */
	inspect_per_day: number;
	/**
	 * Whether the daily site audit posts the sitemap URLs it finds new or
	 * changed to IndexNow, and the site's Worker serves the key file (§5.72):
	 * off unless set.
	 */
	indexnow: boolean;
	/** The project's IndexNow key, made the first time `indexnow` is set: read only, public by design; null before. */
	indexnow_key: string | null;
	/** The AI visibility prompts asked a day, active at once (§5.72): 25 unless set, 1 to 100. */
	ai_visibility_prompts: number;
	/** What AI visibility's calls may cost a UTC day, in US dollars (§5.72): 1 unless set, 0 to 1,000. */
	ai_visibility_daily_usd: number;
	/** The name an answer naming the brand is looked for by, beside the project's hosts' (§5.72): none unless set. */
	ai_visibility_brand: string | null;
	/** The country answer engines are asked from, ISO 3166-1 alpha-2 (§5.72): `US` unless set. */
	ai_visibility_country: string;
	/** The language answers are asked in, ISO 639-1 (§5.72): `en` unless set. */
	ai_visibility_language: string;
	/** Whether remote config turns click autocapture off, so no SDK loads or runs it (§5.16). */
	autocapture_opt_out: boolean;
	/** The currency revenue is converted to (§5.35). */
	base_currency: CurrencyCode;
	/** The events that are revenue, and whether their views leave out test accounts (§5.35). */
	revenue_analytics: RevenueAnalytics;
	/** The share of sessions recorded, a decimal string in hundredths; null for all. */
	session_recording_sample_rate: string | null;
	/** The monthly budget set by `PATCH /v0/project/budget` (§3.10), in US dollars; null for the deployment's. */
	monthly_budget: number | null;
	session_recording_minimum_duration_milliseconds: number | null;
	session_recording_linked_flag: { id: number; key: string; variant?: string | null } | null;
	session_recording_network_payload_capture_config: {
		recordHeaders?: boolean;
		recordBody?: boolean;
	} | null;
	session_recording_masking_config: {
		maskAllInputs?: boolean;
		maskTextSelector?: string;
		blockSelector?: string;
	} | null;
	session_recording_url_trigger_config: ReplayUrl[];
	session_recording_url_blocklist_config: ReplayUrl[];
	session_recording_event_trigger_config: string[];
	session_recording_trigger_match_type_config: "all" | "any" | null;
	/** Version 2's trigger groups, as sent. */
	session_recording_trigger_groups: Record<string, unknown> | null;
	session_replay_config: { record_canvas?: boolean | null } | null;
	/** Whether remote config turns network timing in recordings on. */
	capture_performance_opt_in: boolean;
	/** How events sent cookieless are counted, PostHog's values: 2 stateful, 1 stateless, 0 dropped (§5.46). */
	cookieless_server_hash_mode: CookielessMode;
	/** Where consent is asked: null for the default countries, everywhere, nowhere, or these (§5.46). */
	consent_required: boolean | string[] | null;
	/** Whether a visitor whose country is unknown is asked, under the default or a list. */
	consent_required_unknown_country: boolean;
	/**
	 * Where even counting without cookies before a yes is contested: null for
	 * the default, Germany, or these countries (§5.46).
	 */
	consent_strict_countries: string[] | null;
	/** How a strict country's visitors are counted before a yes: each event on its own, or not at all. */
	consent_strict_counting: StrictCounting;
	/** What a browser's privacy signal means where consent is asked: counted cookieless, or a no (§5.46). */
	consent_privacy_signal: PrivacySignalRule;
	/**
	 * How a visitor who must be asked and has not answered is counted (§5.46):
	 * as PostHog's cookieless mode counts everyone (`hash`, unless set), or by
	 * each country's regulators' reading (`by_country`), which the strict, hash
	 * and cookie countries then say.
	 */
	consent_before_answer: BeforeAnswer;
	/**
	 * Where a cookieless visit's experiment variants are kept for it in a
	 * session cookie, for experiments that keep visits: null for the default,
	 * the UK, France, the Netherlands and Switzerland, or these countries (§5.46).
	 */
	consent_visit_countries: string[] | null;
	/**
	 * Where a visitor not yet asked is counted by the daily hash, the address
	 * cut: null for the default, France and Switzerland, or these countries (§5.46).
	 */
	consent_hash_countries: string[] | null;
	/**
	 * Where a visitor not yet asked is counted by the count cookie's random
	 * id: null for the default, the UK, Italy, Spain and the Netherlands, or
	 * these countries (§5.46).
	 */
	consent_cookie_countries: string[] | null;
	/** Who runs the site, as its privacy notice names them; null for the deployment's, if any (§5.46). */
	privacy_controller: string | null;
	/** How to reach them about privacy, an email address or a URL; null for the deployment's, if any. */
	privacy_contact: string | null;
	/** What agents may change of flags and experiments, and how fast (§5.45). */
	agent_writes: AgentWritesSettings;
	/** What a widening's guardrails are, and how they are checked (§5.45). */
	guardrails: GuardrailSettings;
	/** Whose REST requests are recorded as agents' calls, and when a failing tool is told (§5.48). */
	agent_calls: AgentCallsSettings;
	/** A proposed slot variant's gates: rendering, how many a day, the vision check (§5.52). */
	slot_checks: SlotCheckSettings;
	/** What an `attribution` question reads where it says nothing (§5.70). */
	attribution: AttributionSettings;
	/** Where the site serves campaign links, and the hosts agents' links may lead to (§5.71). */
	links: LinksSettings;
}

/** An `attribution` question's defaults: the lookback in days, and the model its rows are ordered by. */
export interface AttributionSettings {
	window_days: number;
	model: AttributionModel;
}

/** The project's attribution defaults as kept, each unset one its default. */
export function attributionSettingsOf(kept: unknown): AttributionSettings {
	const given = (typeof kept === "object" && kept !== null ? kept : {}) as Record<string, unknown>;
	const days = given.window_days;
	const model = given.model;
	return {
		window_days:
			typeof days === "number" &&
			Number.isInteger(days) &&
			days >= LOOKBACK_DAYS.min &&
			days <= LOOKBACK_DAYS.max
				? days
				: LOOKBACK_DAYS.default,
		model:
			typeof model === "string" && (ATTRIBUTION_MODELS as readonly string[]).includes(model)
				? (model as AttributionModel)
				: "last_touch",
	};
}

/** A page a recording starts or pauses on, by a regular expression. */
export interface ReplayUrl {
	url: string;
	matching: "regex";
}

/** One revenue event, PostHog's `RevenueAnalyticsEventItem`, its defaults filled in. */
export interface RevenueEventSettings {
	event: string;
	revenue_property: string;
	currency: { property: string } | { static: CurrencyCode };
	currency_aware_decimal: boolean;
	product_property: string | null;
	coupon_property: string | null;
	subscription_property: string | null;
	subscription_dropoff_days: number;
	subscription_dropoff_mode: "last_event" | "after_dropoff_period";
}

export interface RevenueAnalytics {
	filter_test_accounts: boolean;
	events: RevenueEventSettings[];
}

/**
 * A revenue event as kept, PostHog's defaults where it said nothing
 * (`RevenueAnalyticsEventItem`): the amount in dollars, not in cents; a
 * subscription lapsed 45 days after its last event, and ended at it; and an
 * empty property none, as PostHog's setter makes it.
 */
function revenueEventOf(given: Record<string, unknown>): RevenueEventSettings {
	const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
	const currency = given.currency as { property?: unknown; static?: unknown } | undefined;
	return {
		event: String(given.event),
		revenue_property: String(given.revenue_property),
		currency:
			typeof currency?.property === "string"
				? { property: currency.property }
				: {
						static:
							typeof currency?.static === "string" && isCurrencyCode(currency.static)
								? currency.static
								: "USD",
					},
		currency_aware_decimal: given.currency_aware_decimal === true,
		product_property: text(given.product_property),
		coupon_property: text(given.coupon_property),
		subscription_property: text(given.subscription_property),
		subscription_dropoff_days:
			typeof given.subscription_dropoff_days === "number" ? given.subscription_dropoff_days : 45,
		subscription_dropoff_mode:
			given.subscription_dropoff_mode === "after_dropoff_period"
				? "after_dropoff_period"
				: "last_event",
	};
}

/** The revenue settings as kept, or none yet: PostHog's defaults. */
function revenueAnalyticsOf(stored: unknown): RevenueAnalytics {
	const given = (stored ?? {}) as { filter_test_accounts?: unknown; events?: unknown };
	return {
		filter_test_accounts: given.filter_test_accounts === true,
		events: Array.isArray(given.events)
			? given.events.map((event) => revenueEventOf(event as Record<string, unknown>))
			: [],
	};
}

/**
 * A project's test account filters until it sets its own: events from a
 * local development host, `localhost`, a `*.localhost`, a `*.test`,
 * `127.0.0.1` or `::1`, bracketed as a browser's `$host` has it or not, any
 * port. PostHog's new team excludes a cohort of people marked
 * `$internal_or_test_user`, and of the creator's email domain; Plovent knows
 * no creator, and a Vite site's preview and Wrangler's dev serve on these.
 * Set to `[]`, a project excludes nothing.
 */
export const DEFAULT_TEST_ACCOUNT_FILTERS: readonly unknown[] = Object.freeze([
	LOCAL_DEVELOPMENT_FILTER,
]);

/**
 * The question kinds that take `filter_test_accounts`, read off their
 * schemas, as PostHog reads `filterTestAccounts` off its own
 * (`products/product_analytics/backend/insight_test_account_filters.py`,
 * `_kinds_supporting_test_account_filter`, at `7010e51`): one that gains the
 * field is covered without a list to remember.
 */
export const TEST_FILTERED_KINDS: ReadonlySet<string> = new Set(
	kindsTaking("filter_test_accounts", Question.options),
);

function kindsTaking(field: string, options: readonly unknown[]): string[] {
	return options.flatMap((option) => {
		const schema = option as {
			entries?: Record<string, { literal?: unknown }>;
			options?: readonly unknown[];
		};
		if (schema.options) return kindsTaking(field, schema.options);
		const kind = schema.entries?.kind?.literal;
		return schema.entries && field in schema.entries && typeof kind === "string" ? [kind] : [];
	});
}

/**
 * Whether a question is asked with the project's default for test accounts:
 * its kind takes `filter_test_accounts`, and it says nothing of it.
 */
export function defaultsTestAccounts(question: { kind: string }): boolean {
	return (
		TEST_FILTERED_KINDS.has(question.kind) &&
		(question as { filter_test_accounts?: unknown }).filter_test_accounts === undefined
	);
}

/** The settings the flags object keeps, each as set, or none yet. */
/** The monthly budget a project's settings keep (§3.10): whole dollars, or null for the deployment's. */
export function budgetSetOf(stored: Readonly<Record<string, unknown>>): number | null {
	const kept = stored.monthly_budget;
	return typeof kept === "number" && Number.isSafeInteger(kept) && kept > 0 ? kept : null;
}

export function settingsOf(stored: Readonly<Record<string, unknown>>): ProjectSettings {
	const listed = <T>(value: unknown) => (Array.isArray(value) ? (value as T[]) : []);
	return {
		test_account_filters:
			stored.test_account_filters === undefined
				? [...DEFAULT_TEST_ACCOUNT_FILTERS]
				: listed(stored.test_account_filters),
		// On unless set false: Plovent's default, where PostHog's is off (API.md §5.16).
		test_account_filters_default_checked: stored.test_account_filters_default_checked !== false,
		path_cleaning_filters: listed(stored.path_cleaning_filters),
		custom_channel_type_rules: listed(stored.custom_channel_type_rules),
		surveys_opt_in: stored.surveys_opt_in === true,
		// On unless set false: Plovent's default, where PostHog's is off (API.md §5.16).
		autocapture_exceptions_opt_in: exceptionAutocaptureOf(stored),
		source_map_hosts: listed<unknown>(stored.source_map_hosts).filter(
			(host): host is string => typeof host === "string",
		),
		site_hosts: listed<unknown>(stored.site_hosts).filter(
			(host): host is string => typeof host === "string",
		),
		audit_pages_per_day: pagesPerDayOf(stored.audit_pages_per_day),
		inspect_per_day: inspectPerDayOf(stored.inspect_per_day),
		indexnow: stored.indexnow === true,
		indexnow_key: isIndexNowKey(stored.indexnow_key) ? stored.indexnow_key : null,
		ai_visibility_prompts: aiPromptsCapOf(stored.ai_visibility_prompts),
		ai_visibility_daily_usd: aiDailyUsdOf(stored.ai_visibility_daily_usd),
		ai_visibility_brand:
			typeof stored.ai_visibility_brand === "string" && stored.ai_visibility_brand.trim()
				? stored.ai_visibility_brand
				: null,
		ai_visibility_country:
			typeof stored.ai_visibility_country === "string" &&
			/^[A-Z]{2}$/.test(stored.ai_visibility_country)
				? stored.ai_visibility_country
				: "US",
		ai_visibility_language:
			typeof stored.ai_visibility_language === "string" &&
			/^[a-z]{2}$/.test(stored.ai_visibility_language)
				? stored.ai_visibility_language
				: "en",
		autocapture_opt_out: stored.autocapture_opt_out === true,
		base_currency:
			typeof stored.base_currency === "string" && isCurrencyCode(stored.base_currency)
				? stored.base_currency
				: DEFAULT_BASE_CURRENCY,
		revenue_analytics: revenueAnalyticsOf(stored.revenue_analytics),
		session_recording_sample_rate:
			typeof stored.session_recording_sample_rate === "string"
				? stored.session_recording_sample_rate
				: null,
		monthly_budget: budgetSetOf(stored),
		session_recording_minimum_duration_milliseconds:
			typeof stored.session_recording_minimum_duration_milliseconds === "number"
				? stored.session_recording_minimum_duration_milliseconds
				: null,
		session_recording_linked_flag: recordOrNull<
			NonNullable<ProjectSettings["session_recording_linked_flag"]>
		>(stored.session_recording_linked_flag),
		session_recording_network_payload_capture_config: recordOrNull(
			stored.session_recording_network_payload_capture_config,
		),
		session_recording_masking_config: recordOrNull(stored.session_recording_masking_config),
		session_recording_url_trigger_config: listed(stored.session_recording_url_trigger_config),
		session_recording_url_blocklist_config: listed(stored.session_recording_url_blocklist_config),
		session_recording_event_trigger_config: listed(stored.session_recording_event_trigger_config),
		session_recording_trigger_match_type_config:
			stored.session_recording_trigger_match_type_config === "all" ||
			stored.session_recording_trigger_match_type_config === "any"
				? stored.session_recording_trigger_match_type_config
				: null,
		session_recording_trigger_groups: recordOrNull(stored.session_recording_trigger_groups),
		session_replay_config: recordOrNull(stored.session_replay_config),
		capture_performance_opt_in: stored.capture_performance_opt_in === true,
		...consentSettingsOf(stored),
		privacy_controller:
			typeof stored.privacy_controller === "string" ? stored.privacy_controller : null,
		privacy_contact: typeof stored.privacy_contact === "string" ? stored.privacy_contact : null,
		agent_writes: agentWritesOf(stored.agent_writes),
		guardrails: guardrailSettingsOf(stored.guardrails),
		agent_calls: agentCallsSettingsOf(stored.agent_calls),
		slot_checks: slotCheckSettingsOf(stored.slot_checks),
		attribution: attributionSettingsOf(stored.attribution),
		links: linksSettingsOf(stored.links),
	};
}

/**
 * Cookieless mode's and consent's settings as kept, or their defaults: stateful,
 * the default countries, and a visitor of unknown country asked (§5.46).
 */
export function consentSettingsOf(
	stored: Readonly<Record<string, unknown>>,
): Pick<
	ProjectSettings,
	| "cookieless_server_hash_mode"
	| "consent_required"
	| "consent_required_unknown_country"
	| "consent_strict_countries"
	| "consent_strict_counting"
	| "consent_privacy_signal"
	| "consent_before_answer"
	| "consent_visit_countries"
	| "consent_hash_countries"
	| "consent_cookie_countries"
> {
	const mode = stored.cookieless_server_hash_mode;
	const required = stored.consent_required;
	const strict = stored.consent_strict_countries;
	return {
		cookieless_server_hash_mode:
			mode === 0 || mode === 1 || mode === 2 ? mode : DEFAULT_COOKIELESS_MODE,
		consent_required:
			typeof required === "boolean"
				? required
				: Array.isArray(required)
					? [...new Set(required.filter((code): code is string => typeof code === "string"))]
					: null,
		consent_required_unknown_country: stored.consent_required_unknown_country !== false,
		consent_strict_countries: Array.isArray(strict)
			? [...new Set(strict.filter((code): code is string => typeof code === "string"))]
			: null,
		consent_strict_counting:
			stored.consent_strict_counting === "none" ? "none" : DEFAULT_STRICT_COUNTING,
		consent_privacy_signal:
			stored.consent_privacy_signal === "refuse" ? "refuse" : DEFAULT_PRIVACY_SIGNAL,
		consent_before_answer:
			stored.consent_before_answer === "by_country" ? "by_country" : DEFAULT_BEFORE_ANSWER,
		consent_visit_countries: countriesOrNull(stored.consent_visit_countries),
		consent_hash_countries: countriesOrNull(stored.consent_hash_countries),
		consent_cookie_countries: countriesOrNull(stored.consent_cookie_countries),
	};
}

/** A list of countries as stored, each once; null for none set. */
function countriesOrNull(value: unknown): string[] | null {
	return Array.isArray(value)
		? [...new Set(value.filter((code): code is string => typeof code === "string"))]
		: null;
}

/** A setting kept as an object, or none. */
function recordOrNull<T extends object = Record<string, unknown>>(value: unknown): T | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as T) : null;
}

type Change = v.InferOutput<typeof ProjectSettingsRequest>;

/**
 * A change, checked as questions will read it: each filter as an action's
 * step's are, each regular expression RE2's, and each condition of a rule
 * with a value where its operator compares one.
 */
export function checkSettings(change: Change, clock: Clock): void {
	checkRevenueEvents(change);
	checkReplaySettings(change);
	checkLinksSettings(change);
	if (change.test_account_filters) {
		checkFilters(change.test_account_filters, "test_account_filters", clock, {
			behavioral:
				"the project's test account filters do not filter by what a person did: a question's own filters do",
			sessions: true,
		});
	}
	for (const [i, cleaning] of (change.path_cleaning_filters ?? []).entries()) {
		pattern(cleaning.regex, `path_cleaning_filters[${i}].regex`);
	}
	for (const [i, rule] of (change.custom_channel_type_rules ?? []).entries()) {
		for (const [j, item] of rule.items.entries()) {
			const at = `custom_channel_type_rules[${i}].items[${j}].value`;
			if (item.op === "is_set" || item.op === "is_not_set") continue;
			const given = item.value;
			const values =
				given === undefined || given === null ? [] : typeof given === "string" ? [given] : given;
			// PostHog leaves such a condition out, so that its rule holds for every session.
			if (values.length === 0) {
				throw invalid(
					"invalid_value",
					`\`${item.op}\` compares a value: \`${at}\` must be one, or a list of them`,
					at,
				);
			}
			if (item.op !== "regex" && item.op !== "not_regex") continue;
			for (const [k, value] of values.entries()) {
				pattern(value, typeof given === "string" ? at : `${at}[${k}]`);
			}
		}
	}
}

/** The campaign links' settings sent (§5.71): each path a path, each host a host name, by its place. */
function checkLinksSettings(change: Change): void {
	const links = change.links;
	if (!links) return;
	const path = (value: string, at: string) => {
		if (sitePathOf(value) !== null) return;
		throw invalid(
			"invalid_value",
			`\`${at}\` is a path the site serves links under, such as \`/go\`: it starts with \`/\`, is not the root, holds no \`?\` or \`#\`, and is not under \`/_p\`. \`${value}\` is not one`,
			at,
		);
	};
	if (typeof links.site_path === "string") path(links.site_path, "links.site_path");
	for (const [i, former] of (links.former_site_paths ?? []).entries()) {
		path(former, `links.former_site_paths[${i}]`);
	}
	for (const [i, host] of (links.agent_hosts ?? []).entries()) {
		if (agentHostOf(host) !== null) continue;
		throw invalid(
			"invalid_value",
			`\`links.agent_hosts[${i}]\` is a host name, such as \`apps.apple.com\`, or \`*.\` and a host name for every name under it: no scheme, port or path, and never \`*\` alone. \`${host}\` is not one`,
			`links.agent_hosts[${i}]`,
		);
	}
}

/** The settings after a change: each setting sent replaces the one kept. */
export function changedSettings(kept: ProjectSettings, change: Change): ProjectSettings {
	return {
		test_account_filters: change.test_account_filters ?? kept.test_account_filters,
		// Changed only by `PATCH /v0/project/budget`, where agents are held to the policy.
		monthly_budget: kept.monthly_budget,
		test_account_filters_default_checked:
			change.test_account_filters_default_checked ?? kept.test_account_filters_default_checked,
		path_cleaning_filters: change.path_cleaning_filters ?? kept.path_cleaning_filters,
		custom_channel_type_rules: change.custom_channel_type_rules ?? kept.custom_channel_type_rules,
		surveys_opt_in: change.surveys_opt_in ?? kept.surveys_opt_in,
		autocapture_exceptions_opt_in:
			change.autocapture_exceptions_opt_in ?? kept.autocapture_exceptions_opt_in,
		source_map_hosts: change.source_map_hosts
			? [...new Set(change.source_map_hosts)]
			: kept.source_map_hosts,
		site_hosts: change.site_hosts ? [...new Set(change.site_hosts)] : kept.site_hosts,
		audit_pages_per_day: change.audit_pages_per_day ?? kept.audit_pages_per_day,
		inspect_per_day: change.inspect_per_day ?? kept.inspect_per_day,
		indexnow: change.indexnow ?? kept.indexnow,
		// Made by the route the first time `indexnow` is set, never sent.
		indexnow_key: kept.indexnow_key,
		ai_visibility_prompts: change.ai_visibility_prompts ?? kept.ai_visibility_prompts,
		ai_visibility_daily_usd: change.ai_visibility_daily_usd ?? kept.ai_visibility_daily_usd,
		ai_visibility_brand:
			change.ai_visibility_brand === undefined
				? kept.ai_visibility_brand
				: change.ai_visibility_brand,
		ai_visibility_country: change.ai_visibility_country ?? kept.ai_visibility_country,
		ai_visibility_language: change.ai_visibility_language ?? kept.ai_visibility_language,
		autocapture_opt_out: change.autocapture_opt_out ?? kept.autocapture_opt_out,
		base_currency: change.base_currency ?? kept.base_currency,
		revenue_analytics: change.revenue_analytics
			? revenueAnalyticsOf({ ...kept.revenue_analytics, ...change.revenue_analytics })
			: kept.revenue_analytics,
		...replaySettingsOf(settingsOf({ ...kept, ...withReplayKept(change, { ...kept }) })),
		cookieless_server_hash_mode:
			change.cookieless_server_hash_mode ?? kept.cookieless_server_hash_mode,
		consent_required:
			change.consent_required === undefined
				? kept.consent_required
				: change.consent_required === null || typeof change.consent_required === "boolean"
					? change.consent_required
					: [...new Set(change.consent_required)],
		consent_required_unknown_country:
			change.consent_required_unknown_country ?? kept.consent_required_unknown_country,
		consent_strict_countries:
			change.consent_strict_countries === undefined
				? kept.consent_strict_countries
				: change.consent_strict_countries === null
					? null
					: [...new Set(change.consent_strict_countries)],
		consent_strict_counting: change.consent_strict_counting ?? kept.consent_strict_counting,
		consent_privacy_signal: change.consent_privacy_signal ?? kept.consent_privacy_signal,
		consent_before_answer: change.consent_before_answer ?? kept.consent_before_answer,
		consent_visit_countries:
			change.consent_visit_countries === undefined
				? kept.consent_visit_countries
				: change.consent_visit_countries === null
					? null
					: [...new Set(change.consent_visit_countries)],
		consent_hash_countries:
			change.consent_hash_countries === undefined
				? kept.consent_hash_countries
				: change.consent_hash_countries === null
					? null
					: [...new Set(change.consent_hash_countries)],
		consent_cookie_countries:
			change.consent_cookie_countries === undefined
				? kept.consent_cookie_countries
				: change.consent_cookie_countries === null
					? null
					: [...new Set(change.consent_cookie_countries)],
		privacy_controller:
			change.privacy_controller === undefined ? kept.privacy_controller : change.privacy_controller,
		privacy_contact:
			change.privacy_contact === undefined ? kept.privacy_contact : change.privacy_contact,
		agent_writes: change.agent_writes
			? agentWritesOf({ ...kept.agent_writes, ...change.agent_writes })
			: kept.agent_writes,
		guardrails: change.guardrails
			? guardrailSettingsOf({ ...kept.guardrails, ...change.guardrails })
			: kept.guardrails,
		agent_calls: change.agent_calls
			? agentCallsSettingsOf({ ...kept.agent_calls, ...change.agent_calls })
			: kept.agent_calls,
		slot_checks: change.slot_checks
			? slotCheckSettingsOf({ ...kept.slot_checks, ...change.slot_checks })
			: kept.slot_checks,
		attribution: change.attribution
			? attributionSettingsOf({ ...kept.attribution, ...change.attribution })
			: kept.attribution,
		links: change.links ? linksSettingsChanged(kept.links, change.links) : kept.links,
	};
}

/**
 * The revenue events, checked as PostHog's UI checks them where its API
 * does not: each event once, as a second of the same name would only count
 * its revenue twice; and a currency from a property or a static one, not both.
 */
function checkRevenueEvents(change: Change): void {
	const seen = new Set<string>();
	for (const [i, event] of (change.revenue_analytics?.events ?? []).entries()) {
		const at = `revenue_analytics.events[${i}]`;
		if (seen.has(event.event)) {
			throw invalid(
				"invalid_value",
				`\`${event.event}\` is a revenue event already: each event once`,
				`${at}.event`,
			);
		}
		seen.add(event.event);
		const currency = event.currency;
		if (currency && (currency.property === undefined) === (currency.static === undefined)) {
			throw invalid(
				"invalid_value",
				"an event's currency is a `property` naming it or one `static` currency: one of the two",
				`${at}.currency`,
			);
		}
	}
}

/**
 * A change to the revenue settings merged over those kept, as PostHog's
 * serializer merges `revenue_analytics_config`: each of its two fields sent
 * replaces its own, the other kept.
 */
export function withRevenueKept(change: Change, kept: Readonly<Record<string, unknown>>): Change {
	if (!change.revenue_analytics) return change;
	const before = revenueAnalyticsOf(kept.revenue_analytics);
	return {
		...change,
		revenue_analytics: revenueAnalyticsOf({ ...before, ...change.revenue_analytics }),
	};
}

/**
 * PostHog's revenue settings' fields that are not this API's, refused by
 * name before the rest is read: the base currency is the project's own, and
 * goals went with PostHog's revenue dashboard.
 */
export function refuseRevenueSettings(body: unknown): void {
	const revenue = (body as { revenue_analytics?: unknown } | null)?.revenue_analytics;
	if (revenue === null || typeof revenue !== "object" || Array.isArray(revenue)) return;
	if ("base_currency" in revenue) {
		throw invalid(
			"unknown_field",
			"the base currency is the project's, not revenue analytics': send it as `base_currency`, as PostHog's team now keeps it",
			"revenue_analytics.base_currency",
		);
	}
	if ("goals" in revenue) {
		throw invalid(
			"unknown_field",
			"PostHog deleted revenue goals with its revenue dashboard on 2026-07-24: there are none to set",
			"revenue_analytics.goals",
		);
	}
}

/** The replay settings (API.md §5.16), under PostHog's team's names. */
const REPLAY_SETTING_NAMES = [
	"session_recording_sample_rate",
	"session_recording_minimum_duration_milliseconds",
	"session_recording_linked_flag",
	"session_recording_network_payload_capture_config",
	"session_recording_masking_config",
	"session_recording_url_trigger_config",
	"session_recording_url_blocklist_config",
	"session_recording_event_trigger_config",
	"session_recording_trigger_match_type_config",
	"session_recording_trigger_groups",
	"session_replay_config",
	"capture_performance_opt_in",
] as const;

type ReplaySettings = Pick<ProjectSettings, (typeof REPLAY_SETTING_NAMES)[number]>;

function replaySettingsOf(settings: ProjectSettings): ReplaySettings {
	const picked: Partial<Record<keyof ReplaySettings, unknown>> = {};
	for (const name of REPLAY_SETTING_NAMES) picked[name] = settings[name];
	return picked as ReplaySettings;
}

/** Whether a change touches what remote config's `sessionRecording` or `capturePerformance` says. */
export function changesReplay(change: Change): boolean {
	return REPLAY_SETTING_NAMES.some((name) => change[name] !== undefined);
}

/** The sample rate as a number of hundredths, or why it is none (PostHog's `DecimalField` messages). */
function hundredthsOf(rate: number | string): number | string {
	const share = typeof rate === "number" ? rate : rate.trim() === "" ? Number.NaN : Number(rate);
	if (!Number.isFinite(share)) return "A valid number is required.";
	if (share < 0) return "Ensure this value is greater than or equal to 0.";
	if (share > 1) return "Ensure this value is less than or equal to 1.";
	const hundredths = Math.round(share * 100);
	if (Math.abs(share * 100 - hundredths) > 1e-9) {
		return "Ensure that there are no more than 2 decimal places.";
	}
	return hundredths;
}

/**
 * The replay settings, checked as PostHog's team serializer checks them,
 * and as the SDK that reads them will: each URL's regular expression one
 * JavaScript compiles, where PostHog's compiles it in Python.
 */
function checkReplaySettings(change: Change): void {
	const rate = change.session_recording_sample_rate;
	if (rate !== undefined && rate !== null) {
		const hundredths = hundredthsOf(rate);
		if (typeof hundredths === "string") {
			throw invalid("invalid_value", hundredths, "session_recording_sample_rate");
		}
	}
	const urls = (list: readonly ReplayUrl[] | undefined, at: string) => {
		for (const [i, url] of (list ?? []).entries()) javascriptPattern(url.url, `${at}[${i}].url`);
	};
	urls(change.session_recording_url_trigger_config, "session_recording_url_trigger_config");
	urls(change.session_recording_url_blocklist_config, "session_recording_url_blocklist_config");
	for (const [i, group] of (change.session_recording_trigger_groups?.groups ?? []).entries()) {
		urls(group.conditions.urls, `session_recording_trigger_groups.groups[${i}].conditions.urls`);
	}
}

function javascriptPattern(value: string, attr: string): RegExp {
	try {
		return new RegExp(value);
	} catch {
		throw invalid(
			"invalid_value",
			`\`${value}\` is not a regular expression JavaScript reads`,
			attr,
		);
	}
}

/**
 * A replay change as it is kept: the sample rate a decimal string in
 * hundredths, as PostHog's API answers it; a linked flag's numeric string id
 * a number, as PostHog's validator makes it; and `session_replay_config`
 * merged one level deep over the one kept, as PostHog's serializer merges it.
 */
export function withReplayKept(change: Change, kept: Readonly<Record<string, unknown>>): Change {
	const made: Record<string, unknown> = { ...change };
	const rate = change.session_recording_sample_rate;
	if (rate !== undefined && rate !== null) {
		made.session_recording_sample_rate = ((hundredthsOf(rate) as number) / 100).toFixed(2);
	}
	const linked = change.session_recording_linked_flag;
	if (linked) made.session_recording_linked_flag = { ...linked, id: Number(linked.id) };
	const replay = change.session_replay_config;
	const before = kept.session_replay_config;
	if (replay && before !== null && typeof before === "object" && !Array.isArray(before)) {
		made.session_replay_config = { ...before, ...replay };
	}
	return made as Change;
}

function pattern(value: string, attr: string): void {
	try {
		patternOf(value, attr);
	} catch (error) {
		if (error instanceof FilterProblem) throw invalid(error.code, error.message, attr);
		throw error;
	}
}

/** What asks for a setting: a flag naming one, as PostHog's queries name them. */
const ASKS = [
	"filter_test_accounts",
	"path_replacements",
	"do_path_cleaning",
	"breakdown_path_cleaning",
];

/** Whether a question, or one within it, asks for its project's test account filters. */
export function filtersTestAccounts(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(filtersTestAccounts);
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return record.filter_test_accounts === true || Object.values(record).some(filtersTestAccounts);
}

/**
 * Whether a question, or an action it names, reads the project's settings:
 * one asking for them by a flag, or reading a session's channel type, which
 * the project's own rules can name.
 */
export function readsSettings(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(readsSettings);
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	if (ASKS.some((flag) => record[flag] === true)) return true;
	// Journeys clean their labels by the project's rules unless asked not to.
	if (record.kind === "paths" && record.apply_project_path_cleaning !== false) return true;
	if (record.key === "$channel_type" || record.property === "$channel_type") return true;
	if (record.operator === "is_cleaned_path_exact") return true;
	if (record.kind === "web_stats" && record.breakdown === "initial_channel_type") return true;
	// Its lookback and model where it names none, and the project's own channel types.
	if (record.kind === "attribution") return true;
	// A revenue conversion is to the project's base currency.
	if (record.math_property_revenue_currency !== undefined) return true;
	return Object.values(record).some(readsSettings);
}

export { type LinksSettings, linksSettingsChanged, linksSettingsOf } from "./linksettings.ts";
