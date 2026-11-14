/**
 * PostHog's channel type: how a session came, from its first page's UTM
 * tags, referring domain and ad click ids — `posthog/hogql/database/schema/
 * channel_type.py` at 6e7cc9f, its default rules. PostHog looks sources and
 * mediums up in a ClickHouse dictionary loaded from `channel_definitions.json`,
 * copied here byte for byte (`channel-definitions.json`). Basin SQL has no
 * dictionaries, so each lookup is `IN` lists, one per type the table gives.
 *
 * A source PostHog does not find as given it looks up again cut to its
 * registrable domain, ClickHouse's `cutToFirstSignificantSubdomain`: the last
 * two labels, or the last three where the last two are a public suffix.
 * `news.ycombinator.com` is `ycombinator.com`; `www.google.co.uk`,
 * `google.co.uk`. Here that is a table key ending the source after a dot:
 * the table's two-label keys, none a public suffix, and its three-label keys
 * whose last two labels are one (`SUFFIXES`). The Public Suffix List's ICANN
 * section decides; of the table's keys only `blogspot.com` would differ if
 * ClickHouse's list also holds the private section, which is unverified.
 *
 * A project's own rules (`custom_channel_type_rules`, PostHog's
 * `customChannelTypeRules`) come first, in order: the first that holds names
 * the channel, and the default rules name it where none does.
 */

import definitions from "./channel-definitions.json" with { type: "json" };
import { type Dialect, literal } from "./dialect.ts";

/** PostHog's `DefaultChannelTypes`, in its order; `Display` can also come out. */
export const CHANNEL_TYPES = [
	"Cross Network",
	"Paid Search",
	"Paid Social",
	"Paid Video",
	"Paid Shopping",
	"Paid Unknown",
	"Direct",
	"Organic Search",
	"Organic Social",
	"Organic Video",
	"Organic Shopping",
	"AI",
	"Push",
	"SMS",
	"Audio",
	"Email",
	"Referral",
	"Affiliate",
	"Unknown",
] as const;

/**
 * The two-label ICANN public suffixes (publicsuffix.org, read 2026-10-01)
 * that end one of the table's three-label source keys: the keys a source
 * reaches cut to three labels.
 */
const SUFFIXES = new Set([
	"co.ao",
	"co.bw",
	"co.cr",
	"co.id",
	"co.il",
	"co.in",
	"co.jp",
	"co.ke",
	"co.kr",
	"co.ls",
	"co.ma",
	"co.mz",
	"co.nz",
	"co.th",
	"co.tz",
	"co.ug",
	"co.uk",
	"co.uz",
	"co.ve",
	"co.vi",
	"co.za",
	"co.zm",
	"co.zw",
	"com.af",
	"com.ag",
	"com.ar",
	"com.au",
	"com.bd",
	"com.bh",
	"com.bn",
	"com.bo",
	"com.br",
	"com.bz",
	"com.cn",
	"com.co",
	"com.cu",
	"com.cy",
	"com.do",
	"com.ec",
	"com.eg",
	"com.et",
	"com.fj",
	"com.gh",
	"com.gi",
	"com.gt",
	"com.hk",
	"com.kh",
	"com.kw",
	"com.lb",
	"com.ly",
	"com.mt",
	"com.mx",
	"com.my",
	"com.na",
	"com.ng",
	"com.ni",
	"com.om",
	"com.pa",
	"com.pe",
	"com.ph",
	"com.pk",
	"com.pr",
	"com.py",
	"com.qa",
	"com.sa",
	"com.sb",
	"com.sg",
	"com.sl",
	"com.sv",
	"com.tj",
	"com.tr",
	"com.tw",
	"com.ua",
	"com.uy",
	"com.vc",
	"com.vn",
	"ne.jp",
]);

type Row = [string, "source" | "medium", string | null, string | null, string | null, boolean];

const ROWS = definitions as unknown as Row[];

/**
 * The table's sources fall in eight kinds, each a pair of the type a paid
 * session gets and the type an organic one gets: Social, Search, Video,
 * Shopping, and AI, Email, Push and SMS, which have no paid type.
 */
const KINDS: Array<[string | null, string]> = [];
const kindOf = (paid: string | null, organic: string) => {
	let at = KINDS.findIndex(([p, o]) => p === paid && o === organic);
	if (at < 0) at = KINDS.push([paid, organic]) - 1;
	return at + 1;
};
/** Source keys by kind: all of them, and those a cut source reaches at two and at three labels. */
const SOURCES = {
	all: new Map<number, string[]>(),
	two: new Map<number, string[]>(),
	three: new Map<number, string[]>(),
};
for (const [key, kind, , paid, organic] of ROWS) {
	if (kind !== "source" || organic === null) continue;
	const at = kindOf(paid, organic);
	const add = (to: Map<number, string[]>) => to.set(at, [...(to.get(at) ?? []), key]);
	add(SOURCES.all);
	const labels = key.split(".");
	if (labels.length === 2) add(SOURCES.two);
	if (labels.length === 3 && SUFFIXES.has(labels.slice(1).join("."))) add(SOURCES.three);
}

/** `CASE WHEN x IN (…) THEN kind …`: the kind of a source, null if none. */
function kindSql(x: string, by: Map<number, string[]>): string {
	const cases = [...by.entries()].map(
		([kind, keys]) => `WHEN ${x} IN (${keys.map(literal).join(", ")}) THEN ${kind}`,
	);
	return `CASE ${cases.join(" ")} END`;
}

/** The last `n` dot-separated labels of `x`, or `x` itself when it has fewer. */
function lastLabels(x: string, n: number): string {
	const labels = Array.from({ length: n }, () => "[^.]+").join("\\.");
	return `regexp_replace(${x}, '^(?:.*\\.)?(${labels})$', '\\1')`;
}

/** The kind of a source cut to its registrable domain, as ClickHouse cuts it. */
function cutKindSql(x: string): string {
	const two = lastLabels(x, 2);
	return `CASE WHEN ${two} IN (${[...SUFFIXES].map(literal).join(", ")}) THEN ${kindSql(lastLabels(x, 3), SOURCES.three)} WHEN ${x} LIKE '%.%' THEN ${kindSql(two, SOURCES.two)} END`;
}

/** The table's source keys whose organic type is `type`: `AI`'s are its assistants' domains and names. */
export function sourcesOfType(type: string): string[] {
	return ROWS.filter(([, kind, , , organic]) => kind === "source" && organic === type).map(
		([key]) => key,
	);
}

/**
 * Which of `keys` a source is, as the channel type looks it up: as given,
 * then cut to its registrable domain as `cutKindSql` cuts it; null where it
 * is none of them. So `www.chatgpt.com` is `chatgpt.com`, as it is `AI`.
 */
export function sourceKeySql(x: string, keys: readonly string[]): string {
	const all = keys.map(literal).join(", ");
	const at = (labels: number) =>
		keys
			.filter((key) => {
				const parts = key.split(".");
				return labels === 2
					? parts.length === 2
					: parts.length === 3 && SUFFIXES.has(parts.slice(1).join("."));
			})
			.map(literal);
	const cut = (n: number, listed: string[]) =>
		listed.length === 0
			? "NULL"
			: `CASE WHEN ${lastLabels(x, n)} IN (${listed.join(", ")}) THEN ${lastLabels(x, n)} END`;
	return `CASE WHEN ${x} IN (${all}) THEN ${x} WHEN ${lastLabels(x, 2)} IN (${[...SUFFIXES].map(literal).join(", ")}) THEN ${cut(3, at(3))} WHEN ${x} LIKE '%.%' THEN ${cut(2, at(2))} END`;
}

/** A medium's paid or organic type: looked up as given only. */
function mediumSql(x: string, paid: boolean): string {
	const by = new Map<string, string[]>();
	for (const [key, kind, , paidType, organicType] of ROWS) {
		const type = paid ? paidType : organicType;
		if (kind !== "medium" || type === null) continue;
		by.set(type, [...(by.get(type) ?? []), key]);
	}
	const cases = [...by.entries()].map(
		([type, keys]) => `WHEN ${x} IN (${keys.map(literal).join(", ")}) THEN ${literal(type)}`,
	);
	return `CASE ${cases.join(" ")} END`;
}

/** What a project's own rule reads: PostHog's `CustomChannelField`. */
export type ChannelField =
	| "utm_source"
	| "utm_medium"
	| "utm_campaign"
	| "referring_domain"
	| "url"
	| "hostname"
	| "pathname";

/** How a condition of a project's own rule compares: PostHog's `CustomChannelOperator`. */
export type ChannelOperator =
	| "exact"
	| "is_not"
	| "is_set"
	| "is_not_set"
	| "icontains"
	| "not_icontains"
	| "regex"
	| "not_regex";

/** One condition of a rule: PostHog's `CustomChannelCondition`. */
export interface ChannelCondition {
	key: ChannelField;
	op: ChannelOperator;
	/** Any of several holds; for `is_not`, `not_icontains` and `not_regex`, none of them. */
	value?: string | readonly string[] | null;
}

/** A project's own channel type, and when a session has it: PostHog's `CustomChannelRule`. */
export interface ChannelRule {
	channel_type: string;
	/** Whether every condition must hold, or any. */
	combiner: "AND" | "OR";
	items: readonly ChannelCondition[];
}

/** A project's rules, and the SQL each field they read is. */
export interface CustomChannels {
	rules: readonly ChannelRule[];
	fields: Readonly<Record<ChannelField, string>>;
}

/**
 * One condition, as PostHog's `custom_condition_to_expr` has it: a missing
 * value fails a positive operator and passes a negative one. Text matches
 * literally, as the property filters' does; a regular expression's `.`
 * matches a line break, as ClickHouse's. Null when it has no value to
 * compare, which PostHog leaves out of its rule.
 */
function conditionSql(condition: ChannelCondition, x: string, dialect: Dialect): string | null {
	if (condition.op === "is_set") return `${x} IS NOT NULL`;
	if (condition.op === "is_not_set") return `${x} IS NULL`;
	const given = condition.value;
	const values =
		given === undefined || given === null ? [] : typeof given === "string" ? [given] : given;
	if (values.length === 0) return null;
	const contains = (v: string) => `strpos(lower(${x}), lower(${literal(v)}))`;
	const matches = (v: string) => dialect.regex(x, literal(`(?s)${v}`));
	const any = (test: (v: string) => string) =>
		`coalesce(${values.length === 1 ? test(values[0] as string) : `(${values.map(test).join(" OR ")})`}, FALSE)`;
	const none = (test: (v: string) => string) =>
		`coalesce(${values.length === 1 ? test(values[0] as string) : `(${values.map(test).join(" AND ")})`}, TRUE)`;
	switch (condition.op) {
		case "exact":
			return any((v) => `${x} = ${literal(v)}`);
		case "is_not":
			return none((v) => `${x} <> ${literal(v)}`);
		case "icontains":
			return any((v) => `${contains(v)} > 0`);
		case "not_icontains":
			return none((v) => `${contains(v)} = 0`);
		case "regex":
			return any(matches);
		case "not_regex":
			return none((v) => `NOT ${matches(v)}`);
	}
}

/**
 * A project's rules as PostHog's `create_channel_type_expr` has them: the
 * channel type of the first whose conditions hold, or null. A rule left
 * with no condition always holds, as PostHog's does.
 */
export function customChannelSql(custom: CustomChannels, dialect: Dialect): string | null {
	if (custom.rules.length === 0) return null;
	const cases = custom.rules.map((rule) => {
		const conditions = rule.items
			.map((condition) => conditionSql(condition, custom.fields[condition.key], dialect))
			.filter((sql): sql is string => sql !== null);
		const holds =
			conditions.length === 0
				? "TRUE"
				: conditions.length === 1
					? (conditions[0] as string)
					: `(${conditions.join(rule.combiner === "OR" ? " OR " : " AND ")})`;
		return `WHEN ${holds} THEN ${literal(rule.channel_type)}`;
	});
	return `CASE ${cases.join(" ")} END`;
}

/** What PostHog's default rules read, as SQL; `has_*` are booleans. */
export interface ChannelInputs {
	source: string;
	medium: string;
	campaign: string;
	referring_domain: string;
	has_gclid: string;
	has_fbclid: string;
	gad_source: string;
}

/**
 * PostHog's `_defaultChannelType`, as three stages of columns, each to be
 * selected over the last: the inputs as the rules read them, then each
 * source's kind as given and cut, then `channel_type`. UTM tags are
 * lowercased and their empty and `"null"` values nulled; the referring
 * domain is taken as it is. A project's own rules, where it has them, come
 * before the default ones.
 */
export function channelStages(
	inputs: ChannelInputs,
	dialect: Dialect,
	custom?: CustomChannels,
): string[][] {
	const blank = (x: string) => `nullif(nullif(${x}, ''), 'null')`;
	const normal = [
		`lower(${blank(inputs.source)}) AS ch_source`,
		`lower(${blank(inputs.medium)}) AS ch_medium`,
		`lower(${blank(inputs.campaign)}) AS ch_campaign`,
		`${inputs.referring_domain} AS ch_referrer`,
		`${inputs.has_gclid} AS ch_gclid`,
		`${inputs.has_fbclid} AS ch_fbclid`,
		`${blank(inputs.gad_source)} AS ch_gad`,
	];
	const kinds = [
		`${kindSql("coalesce(ch_source, '')", SOURCES.all)} AS ch_source_kind`,
		`${cutKindSql("coalesce(ch_source, '')")} AS ch_source_cut`,
		`${kindSql("coalesce(ch_referrer, '')", SOURCES.all)} AS ch_referrer_kind`,
		`${cutKindSql("coalesce(ch_referrer, '')")} AS ch_referrer_cut`,
		`${mediumSql("coalesce(ch_medium, '')", true)} AS ch_medium_paid`,
		`${mediumSql("coalesce(ch_medium, '')", false)} AS ch_medium_organic`,
	];
	// PostHog's lookups: the kind as given, then cut, each through its type.
	const typeOf = (kind: string, paid: boolean) =>
		`CASE ${kind} ${KINDS.map(([p, o], i) => {
			const type = paid ? p : o;
			return type === null ? "" : `WHEN ${i + 1} THEN ${literal(type)}`;
		})
			.filter(Boolean)
			.join(" ")} END`;
	const source = (column: string, paid: boolean) =>
		`coalesce(${typeOf(`${column}_kind`, paid)}, ${typeOf(`${column}_cut`, paid)})`;
	const match = (x: string, pattern: string) => dialect.regex(x, literal(pattern));
	const shopping = "^(.*(([^a-df-z]|^)shop|shopping).*)$";
	const paid = `(ch_medium IN ('cpc', 'cpm', 'cpv', 'cpa', 'ppc', 'retargeting') OR starts_with(ch_medium, 'paid') OR ch_gclid OR ch_gad IS NOT NULL)`;
	const direct = `(ch_referrer = '$direct' AND ch_medium IS NULL AND (ch_source IS NULL OR ch_source IN ('(direct)', 'direct', '$direct')) AND NOT ch_fbclid)`;
	const builtin = `CASE
    WHEN ${match("ch_campaign", "cross-network")} THEN 'Cross Network'
    WHEN ${paid} THEN coalesce(
        ${source("ch_source", true)},
        CASE WHEN ${match("ch_campaign", shopping)} THEN 'Paid Shopping' END,
        ch_medium_paid,
        ${source("ch_referrer", true)},
        CASE WHEN ch_gad = '1' THEN 'Paid Search'
            WHEN ${match("ch_campaign", "^(.*video.*)$")} THEN 'Paid Video'
            WHEN ch_fbclid THEN 'Paid Social'
            ELSE 'Paid Unknown' END)
    WHEN ${direct} THEN 'Direct'
    ELSE coalesce(
        ${source("ch_source", false)},
        CASE WHEN ${match("ch_campaign", shopping)} THEN 'Organic Shopping' END,
        ch_medium_organic,
        ${source("ch_referrer", false)},
        CASE WHEN ${match("ch_campaign", "^(.*video.*)$")} THEN 'Organic Video'
            WHEN ${match("ch_medium", "push$")} THEN 'Push'
            WHEN ch_fbclid THEN 'Organic Social'
            WHEN ch_referrer = '$direct' THEN 'Direct'
            WHEN ch_referrer IS NOT NULL THEN 'Referral'
            ELSE 'Unknown' END)
END`;
	const own = custom ? customChannelSql(custom, dialect) : null;
	const channel = own === null ? builtin : `coalesce(${own}, ${builtin})`;
	return [normal, kinds, [`${channel} AS channel_type`]];
}

/** One visit's inputs to the default channel type, as values: `channelStages`' `ChannelInputs`. */
export interface ChannelGiven {
	source?: string | null;
	medium?: string | null;
	campaign?: string | null;
	/** The referrer's host, `$direct` for none: posthog-js's `$referring_domain`. */
	referring_domain?: string | null;
	has_gclid?: boolean;
	has_fbclid?: boolean;
	gad_source?: string | null;
}

/** Each source key's kind, the lowest where the SQL's `CASE` would find two; by how a source reaches it. */
let lookups: {
	all: Map<string, number>;
	two: Map<string, number>;
	three: Map<string, number>;
	paid: Map<string, string>;
	organic: Map<string, string>;
} | null = null;

function lookupsOf() {
	if (lookups) return lookups;
	const index = (by: Map<number, string[]>) => {
		const keyed = new Map<string, number>();
		for (const [kind, keys] of [...by].sort(([a], [b]) => a - b)) {
			for (const key of keys) if (!keyed.has(key)) keyed.set(key, kind);
		}
		return keyed;
	};
	const paid = new Map<string, string>();
	const organic = new Map<string, string>();
	for (const [key, kind, , paidType, organicType] of ROWS) {
		if (kind !== "medium") continue;
		if (paidType !== null && !paid.has(key)) paid.set(key, paidType);
		if (organicType !== null && !organic.has(key)) organic.set(key, organicType);
	}
	lookups = {
		all: index(SOURCES.all),
		two: index(SOURCES.two),
		three: index(SOURCES.three),
		paid,
		organic,
	};
	return lookups;
}

/** `lastLabels`, as a value: the last `n` labels, or the text itself where it has fewer. */
function lastLabelsOf(x: string, n: number): string {
	const labels = Array.from({ length: n }, () => "[^.]+").join("\\.");
	return x.replace(new RegExp(`^(?:.*\\.)?(${labels})$`, "u"), "$1");
}

/** `cutKindSql`, as a value. */
function cutKindOf(x: string): number | undefined {
	const found = lookupsOf();
	const two = lastLabelsOf(x, 2);
	if (SUFFIXES.has(two)) return found.three.get(lastLabelsOf(x, 3));
	return x.includes(".") ? found.two.get(two) : undefined;
}

/**
 * PostHog's default channel type of one visit, as values rather than SQL:
 * `channelStages`' default rules, from the same table, step for step, held
 * to them by `channels.test.ts`. No project's own rules: what reads a single
 * request (`$request.referrer_class` in `@plovent/flags`) classes every
 * project's alike.
 */
export function defaultChannelType(given: ChannelGiven): string {
	const blank = (x: string | null | undefined) =>
		x === undefined || x === null || x === "" || x === "null" ? null : x;
	const source = blank(given.source)?.toLowerCase() ?? null;
	const medium = blank(given.medium)?.toLowerCase() ?? null;
	const campaign = blank(given.campaign)?.toLowerCase() ?? null;
	const referrer = given.referring_domain ?? null;
	const gclid = given.has_gclid === true;
	const fbclid = given.has_fbclid === true;
	const gad = blank(given.gad_source);
	const found = lookupsOf();
	const typeOf = (kind: number | undefined, paid: boolean) => {
		if (kind === undefined) return null;
		const pair = KINDS[kind - 1];
		return pair ? (paid ? pair[0] : pair[1]) : null;
	};
	const sourceType = (x: string | null, paid: boolean) =>
		typeOf(found.all.get(x ?? ""), paid) ?? typeOf(cutKindOf(x ?? ""), paid);
	const matches = (x: string | null, re: RegExp) => x !== null && re.test(x);
	const shopping = /^(.*(([^a-df-z]|^)shop|shopping).*)$/u;
	const video = /^(.*video.*)$/u;
	if (matches(campaign, /cross-network/u)) return "Cross Network";
	const paid =
		(medium !== null &&
			(["cpc", "cpm", "cpv", "cpa", "ppc", "retargeting"].includes(medium) ||
				medium.startsWith("paid"))) ||
		gclid ||
		gad !== null;
	if (paid) {
		return (
			sourceType(source, true) ??
			(matches(campaign, shopping) ? "Paid Shopping" : null) ??
			found.paid.get(medium ?? "") ??
			sourceType(referrer, true) ??
			(gad === "1"
				? "Paid Search"
				: matches(campaign, video)
					? "Paid Video"
					: fbclid
						? "Paid Social"
						: "Paid Unknown")
		);
	}
	const direct =
		referrer === "$direct" &&
		medium === null &&
		(source === null || ["(direct)", "direct", "$direct"].includes(source)) &&
		!fbclid;
	if (direct) return "Direct";
	return (
		sourceType(source, false) ??
		(matches(campaign, shopping) ? "Organic Shopping" : null) ??
		found.organic.get(medium ?? "") ??
		sourceType(referrer, false) ??
		(matches(campaign, video)
			? "Organic Video"
			: matches(medium, /push$/u)
				? "Push"
				: fbclid
					? "Organic Social"
					: referrer === "$direct"
						? "Direct"
						: referrer !== null
							? "Referral"
							: "Unknown")
	);
}
