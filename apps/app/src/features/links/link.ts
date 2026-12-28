/**
 * Campaign links as the Links page reads and writes them (API.md §5.71):
 * the search its URL keeps, a link's draft and what is wrong with it, the
 * address a draft would land on, the questions the page asks of clicks (each
 * link's over the range, and one link's each period of it) and credit, and the
 * option a site pastes to follow links on its own address.
 */

import * as v from "valibot";

import type { AnswerTo, LinkEdit, LinkInput, LinkObject, Question } from "../../lib/api.ts";
import type { Interval } from "../../lib/format.ts";
import { type Model, MODEL_ORDER } from "../attribution/question.ts";

/** The search the Links page keeps. What doesn't parse is dropped, so a shared link always opens. */
export const LinksSearch = v.object({
	/** The event whose conversions are credited to links. */
	goal: v.fallback(v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(400))), undefined),
	/** Archived links listed too. */
	archived: v.fallback(v.optional(v.literal(true)), undefined),
	/** The link whose clicks over the range are open, by its key. */
	link: v.fallback(v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))), undefined),
	/** The model credit is read under; the project's own where none is named. */
	model: v.fallback(v.optional(v.picklist(MODEL_ORDER)), undefined),
});
export type LinksSearch = v.InferOutput<typeof LinksSearch>;

/** The campaign tags a link holds, in the order a form shows them. */
export const TAGS = [
	{ field: "utm_source", label: "Source", placeholder: "newsletter" },
	{ field: "utm_medium", label: "Medium", placeholder: "email" },
	{ field: "utm_campaign", label: "Campaign", placeholder: "spring-sale" },
	{ field: "utm_term", label: "Term", placeholder: "" },
	{ field: "utm_content", label: "Content", placeholder: "" },
] as const;
export type Tag = (typeof TAGS)[number]["field"];

/** A link as a form holds it: every field text, blank for none. */
export type Draft = Record<Tag, string> & { key: string; url: string; note: string };

export const EMPTY: Draft = {
	key: "",
	url: "",
	note: "",
	utm_source: "",
	utm_medium: "",
	utm_campaign: "",
	utm_term: "",
	utm_content: "",
};

/** A link's fields as a form edits them. */
export const draftOf = (link: LinkObject): Draft => ({
	key: link.key,
	url: link.url,
	note: link.note ?? "",
	utm_source: link.utm_source ?? "",
	utm_medium: link.utm_medium ?? "",
	utm_campaign: link.utm_campaign ?? "",
	utm_term: link.utm_term ?? "",
	utm_content: link.utm_content ?? "",
});

/** A key as the API takes one. */
const KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

/** The parameter a link names itself in on the page it lands on. */
const LINK_PARAM = "plv_l";

/**
 * What is wrong with a draft, by field, as the API would say: nothing where
 * it can be sent. A key is checked only for a new link: a link's never
 * changes.
 */
export function problemsOf(draft: Draft, isNew: boolean): Partial<Record<"url" | "key", string>> {
	const problems: Partial<Record<"url" | "key", string>> = {};
	const url = draft.url.trim();
	if (url !== "") {
		if (!URL.canParse(url))
			problems.url = "A whole address, such as https://www.example.com/pricing";
		else {
			const parsed = new URL(url);
			if (parsed.protocol !== "https:")
				problems.url = "An https: address: a link leads nowhere else";
			else if (parsed.username !== "" || parsed.password !== "")
				problems.url = "No user name or password: whoever follows the link would be sent them";
			else if (parsed.searchParams.has(LINK_PARAM))
				problems.url = `No ${LINK_PARAM}: the redirect sets it to the link's key`;
		}
	}
	const key = draft.key.trim();
	if (isNew && key !== "" && !KEY.test(key))
		problems.key = "Lower case letters, digits, - and _, a letter or a digit first, 64 at most";
	return problems;
}

/** Whether a draft can be sent: a destination, and nothing wrong. */
export const sendable = (draft: Draft, isNew: boolean) =>
	draft.url.trim() !== "" && Object.keys(problemsOf(draft, isNew)).length === 0;

const blankAsNull = (text: string) => (text.trim() === "" ? null : text.trim());

/** A new link, as the API takes one: a blank key left out, for the server to make. */
export function inputOf(draft: Draft): LinkInput {
	return {
		...(draft.key.trim() === "" ? {} : { key: draft.key.trim() }),
		url: draft.url.trim(),
		note: blankAsNull(draft.note),
		...Object.fromEntries(TAGS.map(({ field }) => [field, blankAsNull(draft[field])])),
	};
}

/** What a draft changes of a link: the fields that differ, and only those. */
export function editOf(link: LinkObject, draft: Draft): LinkEdit {
	const before = draftOf(link);
	const edit: Record<string, string | null> = {};
	if (draft.url.trim() !== before.url) edit.url = draft.url.trim();
	for (const field of ["note", ...TAGS.map((tag) => tag.field)] as const) {
		if (draft[field].trim() !== before[field]) edit[field] = blankAsNull(draft[field]);
	}
	return edit;
}

/**
 * Where a draft would land, as the redirect builds it: the destination,
 * each tag where the destination names none of it, then the link's key,
 * `…` until it has one. Null until the destination is an address.
 */
export function landingOf(draft: Draft): string | null {
	const url = draft.url.trim();
	if (!URL.canParse(url) || Object.keys(problemsOf(draft, false)).length > 0) return null;
	const landing = new URL(url);
	for (const { field } of TAGS) {
		const value = draft[field].trim();
		if (value !== "" && !landing.searchParams.has(field)) landing.searchParams.set(field, value);
	}
	// A key the server will make, or one it would refuse, shows as one to come.
	const key = draft.key.trim();
	landing.searchParams.set(LINK_PARAM, KEY.test(key) ? key : "…");
	return landing.href.replace(`${LINK_PARAM}=%E2%80%A6`, `${LINK_PARAM}=…`);
}

/** The question whose answer is each link's clicks over the range: one number a key. */
export const clicksQuestion = (from: string, keys?: string[]): Question<"trend"> => ({
	kind: "trend",
	window: { from },
	interval: "total",
	series: [{ event: "$link_click", math: "total" }],
	breakdowns: [{ type: "event", property: "$link_key" }],
	breakdown_limit: COUNTED_AT_MOST,
	...(keys
		? {
				filters: [
					{
						any: Array.from({ length: Math.ceil(keys.length / 100) }, (_, i) => ({
							type: "event" as const,
							key: "$link_key",
							operator: "exact" as const,
							value: keys.slice(i * 100, i * 100 + 100),
						})),
					},
				],
			}
		: {}),
});

/**
 * The most links the clicks and credit questions answer for, the most clicked
 * or credited first: a link missing from an answer this full may have been
 * left out rather than have none.
 */
export const COUNTED_AT_MOST = 1000;

/** Keep each request under 64 KiB even for 64-character keys. */
export function missingBatches(
	links: readonly Pick<LinkObject, "key">[],
	counts: ReadonlyMap<string, number>,
) {
	const keys = links.map((link) => link.key).filter((key) => !counts.has(key));
	return Array.from({ length: Math.ceil(keys.length / 500) }, (_, i) =>
		keys.slice(i * 500, i * 500 + 500),
	);
}

/** The question whose answer is one link's clicks in each period of the range, and of the range before. */
export const linkClicksQuestion = (
	key: string,
	from: string,
	interval: Interval,
): Question<"trend"> => ({
	kind: "trend",
	window: { from },
	interval,
	series: [{ event: "$link_click", math: "total" }],
	filters: [{ type: "event", key: "$link_key", operator: "exact", value: key }],
	compare: true,
});

/** Each link's clicks, by key, from the answer. */
export function clicksByKey(answer: AnswerTo<Question<"trend">>): Map<string, number> {
	const clicks = new Map<string, number>();
	for (const series of answer.results?.series ?? []) {
		const key = series.breakdown?.[0];
		if (typeof key === "string") clicks.set(key, (clicks.get(key) ?? 0) + series.total);
	}
	return clicks;
}

/** The question whose answer is each link's credited conversions of a goal, under the project's own model. */
export const creditQuestion = (
	goal: string,
	from: string,
	keys?: string[],
): Question<"attribution"> => ({
	kind: "attribution",
	window: { from },
	conversion_goal: { event: goal },
	breakdown: "link",
	...(keys ? { link_keys: keys } : {}),
	exclude_unattributed: true,
	limit: COUNTED_AT_MOST,
});

/**
 * Each link's credit, by key, under the model asked for, else the one the
 * answer is ordered by: the project's own. Every model's credit is in each
 * row, so another model is read from the same answer, never asked again.
 */
export function creditByKey(
	answer: AnswerTo<Question<"attribution">>,
	asked?: Model,
): {
	model: Model;
	credit: Map<string, number>;
} | null {
	const results = answer.results;
	if (!results) return null;
	const model = asked ?? results.order_by.model;
	const credit = new Map<string, number>();
	for (const row of results.rows) {
		if (row.breakdown_value !== null) credit.set(row.breakdown_value, row[model].conversions);
	}
	return { model, credit };
}

/** A path links are followed under on the site, as the API takes one: `/go`, `/r/links`. */
export function pathProblem(path: string): string | undefined {
	const trimmed = path.trim();
	if (trimmed === "") return undefined;
	if (!/^\/[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/u.test(trimmed))
		return "A path such as /go: it starts with / and holds letters, digits, . _ ~ and -";
	return undefined;
}

/** A host an agent's link may lead to: a name, or `*.` and a name for every name under it. */
export function hostProblem(host: string): string | undefined {
	const trimmed = host.trim().toLowerCase();
	if (trimmed === "") return undefined;
	const name = trimmed.startsWith("*.") ? trimmed.slice(2) : trimmed;
	const named =
		/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/u.test(
			name,
		);
	// An address is not a name: its last label is all digits.
	if (!named || /^[0-9]+$/u.test(name.slice(name.lastIndexOf(".") + 1)))
		return "A host name such as apps.apple.com, or *.partner.com for every name under it";
	return undefined;
}

/**
 * The option a site's config takes to follow links under the project's
 * path, every former path with it, as `@plovent/worker` reads it: what to
 * paste. Null where the project names no path.
 */
export function workerOption(sitePath: string | null, former: readonly string[]): string | null {
	if (sitePath === null) return null;
	const others = former.filter((path) => path !== sitePath);
	if (others.length === 0)
		return sitePath === "/go" ? "links: true" : `links: { path: ${JSON.stringify(sitePath)} }`;
	return `links: { path: ${JSON.stringify(sitePath)}, former: [${others.map((path) => JSON.stringify(path)).join(", ")}] }`;
}
