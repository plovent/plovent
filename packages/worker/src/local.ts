/**
 * A page's flags decided in the site's own server, from the project's local
 * flags feed (`GET /v0/flags/local`, API.md §5.46), by the deployment's own
 * code: `/flags`' answer (`@plovent/flags`' `answerLocally`), its v3 records
 * (`@plovent/edge`'s `v3Records`), and the carried visit opened as `/flags`
 * opens it (`@plovent/cookieless`). So a page's flags are what the visitor's
 * browser would be answered for the same request: never a call per page.
 *
 * Those packages are the deployment's, and not published: for a tarball or
 * the registry this module is built into one with what it imports, its
 * declarations too (`ploventBundle` in package.json,
 * scripts/build-package.mjs). The package's other modules have what they
 * need of them from here, never from them, as nothing else is built so.
 */

import {
	type BeforeAnswer,
	type ConsentRule,
	type CountingMode,
	consentFor,
	cookielessTreatment,
	countingFor,
	decodeCarryKey,
	edgeCookielessId,
	keepsVisit,
	networkOf,
	openCarry,
	readConsentRule,
	readEdgeCookieless,
	STRICT_COUNTRIES,
} from "@plovent/cookieless/portable";
import {
	askingBot,
	botRequestOf,
	cloudflareVerdictOf,
	isSearchCrawl,
	userAgentBot,
} from "@plovent/edge/bots";
import { v3Records } from "@plovent/edge/records";
import { LINK_INTAKE_PATH, SITE_SIGNATURE_HEADER, siteSignature } from "@plovent/edge/sitesigned";
import {
	answerLocally,
	CLICK_ID_KINDS,
	type CloudflareLocation,
	decodePreviewKey,
	geoipProperties,
	indexNowKeyOf,
	isEditToken,
	type LocalFeed,
	PREVIEW_EXIT,
	PREVIEW_PARAMETER,
	pagePath,
	type RequestPlace,
	readEditSession,
	readLocalFeed,
	readPreview,
	requestPropertiesOf,
	routeMatches,
	runtimeOf,
} from "@plovent/flags/portable";

export { linksOfParam, ROUTE_LINKS_PARAM } from "@plovent/flags/portable";

export type { BeforeAnswer, ConsentRule, CountingMode, LocalFeed, RequestPlace };
export {
	CLICK_ID_KINDS,
	indexNowKeyOf,
	isEditToken,
	PREVIEW_EXIT,
	PREVIEW_PARAMETER,
	pagePath,
	readConsentRule,
	readLocalFeed,
	requestPropertiesOf,
	routeMatches,
	LINK_INTAKE_PATH,
	SITE_SIGNATURE_HEADER,
	siteSignature,
};

/** Whether a visitor in `country` is asked before anything is kept on their device, by the project's rule. */
export function requiredFor(
	rule: { readonly required: boolean | readonly string[]; readonly unknown_country: boolean },
	country: string | null,
): boolean {
	return consentFor(country, rule.required, rule.unknown_country).required;
}

/**
 * Whether a page's request is a bot's, by what it says for certain, as
 * `/flags` reads its browser's own (`@plovent/edge`'s `askingBot`): a user
 * agent naming a crawler, an AI agent's fetcher, an automated browser or an
 * HTTP library, Client Hints naming HeadlessChrome, or Cloudflare's verified
 * bot where the site's zone has Bot Management. The page's request is the
 * visitor's own, so it is read as theirs.
 */
export function isBotRequest(request: Request): boolean {
	const cf = (request as { cf?: unknown }).cf;
	return askingBot(botRequestOf(request, true, null, cloudflareVerdictOf(cf))) !== null;
}

/**
 * A search crawl's crawler, as `@plovent/edge`'s `isSearchCrawl` tells one
 * (API.md §5.49): Cloudflare's verified bot of a search category, or a user
 * agent naming a search engine's crawler. Its name as its user agent gives
 * it, lower-cased (`googlebot`), which its own meta tag and `X-Robots-Tag`
 * lines are scoped to; null where it gives none; undefined for a request
 * that is no search crawl.
 */
export function searchCrawlerOf(request: Request): string | null | undefined {
	const cf = (request as { cf?: unknown }).cf;
	const userAgent = request.headers.get("user-agent");
	if (!isSearchCrawl(userAgent, cloudflareVerdictOf(cf))) return undefined;
	const name = userAgent ? userAgentBot(userAgent)?.name : null;
	return name ? name.toLowerCase() : null;
}

/**
 * How a visitor in `country` not yet asked is counted before they answer
 * (API.md §5.46, `@plovent/cookieless`' `countingFor`), by the feed's
 * consent rule (`hash` and `cookie`, their defaults where a feed from
 * before names neither) and strict countries, as ingest and `/flags` count
 * them: by the count cookie, by the hash (the address cut where they must be
 * asked), page by page, or not at all. A strict country's is `pages`
 * whatever it is set to: the feed does not say, and neither is a visitor.
 */
export function countingOf(
	feed: LocalFeed,
	country: string | null,
): { counting: CountingMode; truncate: boolean } {
	const rule = readConsentRule(feed.consent);
	if (!rule) return { counting: "pages", truncate: false };
	const policy = {
		required: rule.required,
		unknownCountry: rule.unknown_country,
		strictCountries:
			readEdgeCookieless((feed as { cookieless?: unknown }).cookieless)?.strict ?? STRICT_COUNTRIES,
		strictCounting: "pages" as const,
		privacySignal: rule.signal,
		hashCountries: rule.hash,
		cookieCountries: rule.cookie,
		// As the deployment that made the feed counts: by country where its rule does not say.
		beforeAnswer: rule.before_answer,
	};
	return {
		counting: countingFor(country, policy),
		truncate: cookielessTreatment(country, policy).truncate,
	};
}

/**
 * A cookieless visitor's id today, as `/flags` would evaluate their
 * browser's request (`@plovent/cookieless`'s `edgeCookielessId`): as they
 * are counted before they answer (`countingOf`), their visit's daily hash,
 * from the project's own salts of the days the feed carries (`cookieless`),
 * their address (cut where they must be asked), network and user agent, the
 * page's origin, and the time zone Cloudflare placed them in; or the same
 * keyed by their count cookie's id (`countId`) where it counts them; or
 * posthog-js's sentinel where no visitor is made of them, as `/flags`
 * evaluates them then. Null where the feed carries no salt for their day
 * (cookieless mode off, or a day salted before the deployment's salts were
 * each project's) or the request lacks what is hashed.
 */
export async function cookielessIdOf(
	feed: LocalFeed,
	request: Request,
	now: number,
	country: string | null = null,
	countId?: string,
): Promise<string | null> {
	const given = readEdgeCookieless((feed as { cookieless?: unknown }).cookieless);
	if (!given) return null;
	const { counting, truncate } = countingOf(feed, country);
	if (counting === "pages" || counting === "none" || (counting === "cookie" && !countId)) {
		return COOKIELESS_SENTINEL;
	}
	const cf = (request as { cf?: { timezone?: unknown } }).cf;
	return edgeCookielessId(given, {
		project: feed.project,
		timezone: feed.timezone,
		ip: request.headers.get("cf-connecting-ip"),
		network: networkOf(cf),
		origin: new URL(request.url).origin,
		userAgent: request.headers.get("user-agent"),
		visitorTimezone: typeof cf?.timezone === "string" ? cf.timezone : undefined,
		now,
		counting,
		countId,
		truncate,
	});
}

/** posthog-js's cookieless sentinel: what `/flags` evaluates a visitor of whom no visitor is made. */
const COOKIELESS_SENTINEL = "$posthog_cookieless";

/**
 * The running experiments a cookieless visitor in `country` is held in the
 * control of whatever their treatment: every one, in a country whose
 * regulators read the rule strictly (the feed's `cookieless.strict`, the
 * project's `consent_strict_countries`), where nothing of the visit is
 * linked to measure a split by; where no visitor is made of them before
 * they answer (`countingOf`: page by page, or by a count cookie they do not
 * have), every one but those that keep visits; none elsewhere. As `/flags`
 * holds their browser's.
 */
export function strictlyHeld(feed: LocalFeed, country: string | null, countId?: string): number[] {
	const given = readEdgeCookieless((feed as { cookieless?: unknown }).cookieless);
	if (!given) return [];
	const treatments = feed.cookielessExperiments as Record<string, { mode?: unknown }>;
	// A router carrying its routes in links is never held: it draws at random, keeping nothing (§5.62).
	if (country !== null && given.strict.includes(country)) {
		return Object.entries(treatments)
			.filter(([, treatment]) => treatment.mode !== "links")
			.map(([id]) => Number(id));
	}
	const { counting } = countingOf(feed, country);
	if (counting !== "pages" && counting !== "none" && !(counting === "cookie" && !countId))
		return [];
	return Object.entries(treatments)
		.filter(([, treatment]) => treatment.mode !== "visits" && treatment.mode !== "links")
		.map(([id]) => Number(id));
}

/**
 * A cookieless visitor's visit, kept (API.md §5.46, `visits`), as `/flags`
 * keeps their browser's: in a country where the project keeps visits (the
 * feed's consent rule's `visit`, never a strict country), what the visit
 * cookie says it kept, and the rest drawn; undefined elsewhere, where every
 * experiment that keeps visits holds them in its control.
 */
export function visitOf(
	feed: LocalFeed,
	country: string | null,
	kept: Readonly<Record<string, string>> | undefined,
): { kept: Readonly<Record<string, string>>; draw: true } | undefined {
	const strict = readEdgeCookieless((feed as { cookieless?: unknown }).cookieless)?.strict;
	if (!keepsVisit(country, feed.consent.visit ?? [], strict)) return undefined;
	return { kept: kept ?? {}, draw: true };
}

/**
 * The page a request is for, as `@plovent/browser` sends its own to `/flags`
 * (`page`): its URL without its fragment, each query value but a UTM tag's,
 * `gad_source`'s and a `plv_` one's sent as `1`, so a click id goes by its
 * name alone; its referrer's scheme and host; and whether the visitor was
 * here before, where it is known. What its `$request.*` properties are
 * worked out from, here or by `/flags`.
 */
export function pageFactsOf(
	request: Request,
	returning?: boolean,
): { url: string; referrer: string; returning?: boolean } {
	const url = new URL(request.url);
	url.hash = "";
	// Named first, then set: setting while iterating the live list would skip names.
	for (const [name, value] of Array.from(url.searchParams)) {
		if (value && !/^(utm_|plv_|gad_source$)/u.test(name)) url.searchParams.set(name, "1");
	}
	let referrer = "";
	try {
		const from = new URL(request.headers.get("referer") ?? "");
		referrer = `${from.protocol}//${from.host}`;
	} catch {
		// None, or none that is a URL: the page was reached directly.
	}
	return { url: url.href, referrer, ...(returning === undefined ? {} : { returning }) };
}

/** A page's flags, as `/flags` answers them, and how many were left to the browser. */
export interface LocalFlags {
	readonly response: {
		readonly flags: Record<string, unknown>;
		readonly errorsWhileComputingFlags: boolean;
		readonly requestId: string;
		readonly evaluatedAt: number;
		/** The routes a cookieless visit's links carry, by router id, `route.token` (API.md §5.62). */
		readonly links?: Readonly<Record<string, string>>;
	};
	readonly unavailable: number;
	/**
	 * The experiments that split the visitor to a variant other than their
	 * control, by flag key: the variant's key. A control, a bot's or a held
	 * out visitor's, a rollout's miss and a holdout are not here: the page
	 * they are shown is the control's. A router is here wherever a route
	 * decided for them, its holdout's control too (API.md §5.62): the slot
	 * is then the router's, not its experiment's.
	 */
	readonly variants: Readonly<Record<string, string>>;
	/**
	 * What a cookieless visit keeps of its experiments, for its visit cookie
	 * (API.md §5.46, `visits`); absent where no visit is kept.
	 */
	readonly visit?: Readonly<Record<string, string>>;
}

type Rule = LocalFeed["flags"][number]["filters"]["rules"][number];
type ExperimentRule = Extract<Rule, { rule_type: "experiment" }>;

/** Whether a flag of the feed is a router's (API.md §5.62): every rule a route. */
const isRouter = (flag: LocalFeed["flags"][number]): boolean =>
	flag.filters.rules.length > 0 &&
	flag.filters.rules.every(
		(rule) => rule.rule_type === "experiment" && rule.metadata?.router === true,
	);

const experimentRules = (flag: LocalFeed["flags"][number]): ExperimentRule[] =>
	flag.filters.rules.filter((rule): rule is ExperimentRule => rule.rule_type === "experiment");

/**
 * An experiment's control, as `/flags` gives it to a visitor it holds out:
 * a running experiment's baseline (`cookielessExperiments`), else its
 * variant keyed `control`, else its first.
 */
function controlOf(feed: LocalFeed, flagKey: string, experimentId: number): string | undefined {
	const running = feed.cookielessExperiments[String(experimentId)]?.control;
	if (running !== undefined) return running;
	const flag = feed.flags.find((candidate) => candidate.key === flagKey);
	const rule = flag && experimentRules(flag).find((one) => one.experiment_id === experimentId);
	return rule?.variants.find((variant) => variant.key === "control")?.key ?? rule?.variants[0]?.key;
}

/**
 * How many pages the experiments among `flagKeys` (all of the feed's where
 * none are named) can make a page into: each active flag with an experiment
 * that is not paused gives as many as its variants, and the pages are their
 * product, the control's one of them. Those in `skip` (a route's slot
 * experiments on other routes, `offRouteFlags`) make none.
 */
export function pagesOf(
	feed: LocalFeed,
	flagKeys?: readonly string[],
	skip?: ReadonlySet<string>,
): number {
	const named = flagKeys ? new Set(flagKeys) : undefined;
	let pages = 1;
	for (const flag of feed.flags) {
		if (!flag.active || (named && !named.has(flag.key)) || skip?.has(flag.key)) continue;
		const keys = new Set(
			experimentRules(flag)
				.filter((rule) => !rule.paused)
				.flatMap((rule) => rule.variants.map((variant) => variant.key)),
		);
		// A router's page where no route decided, besides each of its variants'.
		if (keys.size > 1) pages *= keys.size + (isRouter(flag) ? 1 : 0);
	}
	return pages;
}

/**
 * A variant a page shows, as anyone shown it is: its key, the value its
 * experiment gives it, and whether it is the experiment's control (`true`
 * only), which a browser's navigation shows a visitor in no arm of it, as
 * the server did.
 */
export interface ShownVariant {
	readonly variant: string;
	readonly value: unknown;
	readonly control?: true;
	/** A router's (API.md §5.62), shown only where a route decided: a slot it names is its. */
	readonly router?: true;
}

/**
 * The experiments a page shows, as anyone shown its variants is shown them:
 * each running experiment among `flagKeys` (every one in the feed where none
 * are named) that `pagesOf` counts, at the variant `variants` names, else at
 * its control, with the value its rule gives that variant. A function of the
 * page's variants and the feed alone, never of the visitor: a control, a
 * rollout's miss, a holdout and a flag left to the browser are each shown
 * the control's page, as its cache key (`variantVector`) has them. What a
 * kept page is keyed by besides its variants (`viewDigest`), so a change to
 * any of it is a page of its own. Those in `skip` (slot experiments on other
 * routes than the page's, `offRouteFlags`) are not shown.
 */
export function shownExperiments(
	feed: LocalFeed,
	variants: Readonly<Record<string, string>>,
	flagKeys?: readonly string[],
	skip?: ReadonlySet<string>,
): Record<string, ShownVariant> {
	const named = flagKeys ? new Set(flagKeys) : undefined;
	const shown: Record<string, ShownVariant> = {};
	for (const flag of feed.flags) {
		if (!flag.active || (named && !named.has(flag.key)) || skip?.has(flag.key)) continue;
		const rules = experimentRules(flag);
		const running = rules.filter((rule) => !rule.paused);
		const keys = new Set(running.flatMap((rule) => rule.variants.map((variant) => variant.key)));
		const first = running[0];
		if (keys.size <= 1 || !first) continue;
		const control = controlOf(feed, flag.key, first.experiment_id);
		const router = isRouter(flag);
		// A router no route decided for decides nothing of the page: its slot is its experiment's.
		if (router && !Object.hasOwn(variants, flag.key)) continue;
		const variant = Object.hasOwn(variants, flag.key) ? variants[flag.key] : control;
		if (variant === undefined) continue;
		const arm = [...running, ...rules]
			.flatMap((rule) => rule.variants)
			.find((candidate) => candidate.key === variant);
		if (arm) {
			shown[flag.key] = {
				variant,
				value: arm.value,
				...(variant === control ? { control: true as const } : {}),
				...(router ? { router: true as const } : {}),
			};
		}
	}
	return shown;
}

/**
 * The visitor's flags from the feed, as their browser's `/flags` would be
 * answered: the same request the site's server would have sent
 * (`evaluation_runtime: "client"`, their distinct id, their carried visit),
 * placed where they are (`cf`); a bot's (`isBotRequest`) shown every
 * experiment's control, as `/flags` shows its browser. The flags that need what only `/flags` has —
 * the stored person, a cohort, a stored group — and every flag depending on
 * one are left out, for the browser to ask.
 */
export async function localFlags(
	feed: LocalFeed,
	visitor: {
		readonly distinctId: string;
		readonly cookielessCarry?: string | undefined;
		readonly bot?: boolean | undefined;
		/** A cookieless visitor, `distinctId` their visit's daily hash (`cookielessIdOf`), as `/flags` evaluates them. */
		readonly cookieless?: boolean | undefined;
		/** The experiments that hold them in their control whatever their treatment says, by id. */
		readonly held?: readonly number[] | undefined;
		/** A cookieless visitor's visit, kept where the project keeps visits (`visitOf`). */
		readonly visit?:
			| { readonly kept: Readonly<Record<string, string>>; readonly draw: true }
			| undefined;
		/** The routes a cookieless visit's page address carries (`plv_rt`), drawn where it carries none (API.md §5.62). */
		readonly links?:
			| { readonly kept: Readonly<Record<string, string>>; readonly draw: true }
			| undefined;
		/** Whether they were here before this page: their identity was known; undefined where it is not known. */
		readonly returning?: boolean | undefined;
	},
	input: {
		/** The page's own request: its `$request.*` properties are read of it, as `/flags` reads its browser's. */
		readonly request?: Request | undefined;
		readonly cf?: unknown;
		readonly flagKeys?: readonly string[] | undefined;
		readonly now: number;
		/**
		 * The visitor's place read by no rule, as `/flags` reads none where the
		 * site's browser asks it with `geoip_disable`: no `$geoip_*` property,
		 * and no `$request.country`, `region` or `is_eu`.
		 */
		readonly geoipDisable?: boolean | undefined;
	},
): Promise<LocalFlags> {
	let carried:
		| { hashKey: string; held: readonly number[]; kept?: Readonly<Record<string, string>> }
		| undefined;
	if (visitor.cookielessCarry && feed.carryKey) {
		const key = decodeCarryKey(feed.carryKey);
		const visit = key ? await openCarry(key, feed.project, visitor.cookielessCarry) : null;
		if (visit) {
			carried = {
				hashKey: visit.hash,
				held: visit.held,
				...(visit.kept ? { kept: visit.kept } : {}),
			};
		}
	}
	const answer = await answerLocally(
		feed,
		{
			token: null,
			distinctId: visitor.distinctId,
			personProperties: {},
			groups: {},
			groupProperties: {},
			...(input.flagKeys ? { keys: [...input.flagKeys] } : {}),
			runtime: "client",
			disableFlags: false,
			geoipDisable: input.geoipDisable === true,
			...(carried ? { hashKey: carried.hashKey } : {}),
			...(carried && carried.held.length > 0 ? { held: [...carried.held] } : {}),
			...(visitor.held && visitor.held.length > 0 ? { held: [...visitor.held] } : {}),
			...(visitor.cookieless ? { cookieless: true } : {}),
			// A visit kept: a cookieless visitor's, drawn where it kept nothing; a carried one's, as kept.
			...(visitor.visit
				? { visit: visitor.visit }
				: carried?.kept
					? { visit: { kept: carried.kept, draw: false } }
					: {}),
			// The routes its links carry: a cookieless visitor's, drawn where they carry none; a
			// carried one's, as sealed with the visit.
			...(visitor.links
				? { links: visitor.links }
				: carried?.kept
					? { links: { kept: carried.kept, draw: false } }
					: {}),
			...(visitor.bot ? { bot: true } : {}),
			...(input.request
				? {
						request: requestPropertiesOf({
							headers: input.request.headers,
							place: input.geoipDisable ? undefined : (input.cf as RequestPlace | undefined),
							page: pageFactsOf(input.request, visitor.returning),
							bot: visitor.bot === true,
						}),
					}
				: {}),
		},
		runtimeOf("client", new Headers()),
		geoipProperties(input.cf as CloudflareLocation | undefined),
		input.now,
	);
	const variants: Record<string, string> = {};
	for (const [key, result] of answer.flags) {
		const { outcome } = result;
		// A route decided: the router's, its holdout's control too, so its slot is the router's.
		if (outcome.reason === "router") {
			variants[key] = outcome.variant_key;
			continue;
		}
		if (outcome.reason !== "experiment_split") continue;
		if (outcome.variant_key !== controlOf(feed, key, outcome.experiment_id)) {
			variants[key] = outcome.variant_key;
		}
	}
	return {
		response: {
			flags: v3Records(answer.flags),
			errorsWhileComputingFlags: answer.errors,
			requestId: crypto.randomUUID(),
			evaluatedAt: input.now,
			// What the page's links carry, as `/flags` answers it, for the browser to carry (§5.62).
			...(answer.links ? { links: answer.links } : {}),
		},
		unavailable: answer.unavailable.size,
		variants,
		...(answer.visit ? { visit: answer.visit } : {}),
	};
}

/** A preview link's flag and variant, as the page shows them: checked, and its record. */
export interface Previewed {
	readonly flag: string;
	readonly variant: string;
	/** Whether it is its experiment's control, whose page is the handler's own. */
	readonly control: boolean;
	/** Until when the link lasts, epoch ms. */
	readonly expiresAt: number;
	/** The flag's `/flags` v3 record as shown, its reason `preview`: no split, never an exposure. */
	readonly record: ReturnType<typeof v3Records>[string];
}

/**
 * What a preview link's token shows (`@plovent/flags`' `preview.ts`), checked
 * with the project's preview key the feed carries: the flag and variant it
 * names, where the feed has the flag (on or off, a draft's too) and an
 * experiment of it gives that variant; else why not: `unchecked` where the
 * feed carries no key, `invalid` for a token this key did not sign for this
 * project, or that names no variant the flag has, `expired` past its lapse.
 */
export async function previewOf(
	feed: LocalFeed,
	token: string,
	now: number,
): Promise<Previewed | "unchecked" | "invalid" | "expired"> {
	const key = decodePreviewKey(feed.previewKey);
	if (!key) return "unchecked";
	const grant = await readPreview(key, feed.project, token, now);
	if (grant === "expired") return "expired";
	if (typeof grant === "string") return "invalid";
	return shownOf(feed, grant);
}

/** A flag's variant as a preview shows it: its record, reason `preview`; `invalid` where the feed's flag gives none. */
function shownOf(
	feed: LocalFeed,
	grant: { readonly flag: string; readonly variant: string; readonly expiresAt: number },
): Previewed | "invalid" {
	const flag = feed.flags.find((candidate) => candidate.key === grant.flag && !candidate.deleted);
	if (!flag) return "invalid";
	for (const [index, rule] of flag.filters.rules.entries()) {
		if (rule.rule_type !== "experiment") continue;
		const variant = rule.variants.find((one) => one.key === grant.variant);
		if (!variant) continue;
		const record = v3Records(
			new Map([
				[
					flag.key,
					{
						key: flag.key,
						id: flag.id,
						version: flag.version ?? 0,
						has_experiment: true,
						outcome: {
							reason: "experiment_split",
							value: variant.value,
							rule: { id: rule.id, rule_type: "experiment", index },
							experiment_id: rule.experiment_id,
							variant_key: variant.key,
						},
					},
				],
			]),
		)[flag.key];
		if (!record) return "invalid";
		return {
			flag: flag.key,
			variant: variant.key,
			control: variant.key === controlOf(feed, flag.key, rule.experiment_id),
			expiresAt: grant.expiresAt,
			record: {
				...record,
				reason: { code: "preview", condition_index: index, description: "Shown by a preview link" },
			},
		};
	}
	return "invalid";
}

/** An editor's session, as the page is shown in the app's frame (§5.67). */
export interface EditSession {
	/** The person it was made for: `oauth:<id>`. */
	readonly person: string;
	/** The one origin that may frame the page: the app's. */
	readonly origin: string;
	readonly expiresAt: number;
	/** The slot experiment's variant it shows; none for the page as decided. */
	readonly preview?: Previewed | undefined;
}

/**
 * What an editor's session token grants (`@plovent/flags`' `preview.ts`),
 * checked with the project's preview key as a preview link's is; its
 * variant shown as a preview's, where it names one the feed's flag has,
 * else none is shown (`invalid`). Why not, as `previewOf` says it.
 */
export async function editSessionOf(
	feed: LocalFeed,
	token: string,
	now: number,
): Promise<EditSession | "unchecked" | "invalid" | "expired"> {
	const key = decodePreviewKey(feed.previewKey);
	if (!key) return "unchecked";
	const grant = await readEditSession(key, feed.project, token, now);
	if (grant === "expired") return "expired";
	if (typeof grant === "string") return "invalid";
	const session = { person: grant.person, origin: grant.origin, expiresAt: grant.expiresAt };
	if (grant.flag === null || grant.variant === null) return session;
	const shown = shownOf(feed, {
		flag: grant.flag,
		variant: grant.variant,
		expiresAt: grant.expiresAt,
	});
	return shown === "invalid" ? "invalid" : { ...session, preview: shown };
}

// Landing pages made without a merge (API.md §5.68), and the near-duplicate measure a table's
// pages and a project's are held to: the deployment's own, had from here as the rest are.
export {
	type ComparedText,
	NEAR_DUPLICATE_FAIL,
	NEAR_DUPLICATE_WARN,
	type NearDuplicate,
	type NearDuplicateOptions,
	nearDuplicates,
	PAGE_PREVIEW_PARAMETER,
	type PageContent,
	type PageIndexEntry,
	type PagePreviewGrant,
	type PageSection,
	pageCanonical,
	pageHash,
	proseOf,
	readPagePreview,
} from "@plovent/flags/portable";

/** The project's preview key, as its local feed carries it; null where it carries none. */
export const previewKeyOf = (feed: LocalFeed): Uint8Array | null =>
	decodePreviewKey(feed.previewKey);
