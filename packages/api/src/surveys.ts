/**
 * PostHog's surveys (API.md §5.19), as its survey API keeps and reads them
 * (`products/surveys/backend` at `6e7cc9f`): written through the project's
 * flags object, which checks a survey and writes its flags with it
 * (`@plovent/flags`'s `surveys.ts`), and read back from its events
 * (`@plovent/query`'s `surveys.ts`).
 *
 * The HTML a survey holds is cleaned here, before the object checks it, as
 * PostHog's checks clean it (`html.ts`).
 */

import {
	type ActivityNote,
	conditionsWithActions,
	type FlagStore,
	type StoredAction,
	type StoredFlag,
	type StoredSurvey,
	type SurveyFields,
	truthy,
} from "@plovent/flags";
import {
	parseInstant,
	perQuestionQuery,
	pythonRound,
	readSurveyStats,
	responsesCountQuery,
	type SurveyQuestionRef,
	type SurveyRates,
	surveyResponsesQuery,
	surveySentQuery,
	surveyStatsQuery,
	type SurveyWindow,
} from "@plovent/query";
import type * as v from "valibot";
import { actionJson } from "./actions.ts";
import { invalid, notFound } from "./errors.ts";
import { flagJson } from "./flagjson.ts";
import { cleanIfHtml } from "./html.ts";
import { one, readParams } from "./params.ts";
import { type Answering, answerAll, settingOf } from "./question.ts";
import type { SurveyRequest } from "./schema.ts";
import { searchTerm, trigramSearch } from "./search.ts";
import { iso } from "./time.ts";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Written: the request's fields, read, with their HTML cleaned.

/** The fields that are instants, read from their text. */
const INSTANTS = new Set([
	"start_date",
	"end_date",
	"current_iteration_start_date",
	"response_sampling_start_date",
]);

/** What a write sends but PostHog derives, or keeps elsewhere: read, then not kept. */
const NOT_KEPT = new Set([
	"iteration_start_dates",
	"response_sampling_daily_limits",
	"_create_in_folder",
]);

const APPEARANCE_HTML = [
	"thankYouMessageHeader",
	"thankYouMessageDescription",
	"thankYouMessageCloseButtonText",
	"introScreenHeader",
	"introScreenDescription",
	"introScreenButtonText",
];
const QUESTION_HTML = [
	"question",
	"description",
	"buttonText",
	"lowerBoundLabel",
	"upperBoundLabel",
];
const TRANSLATION_HTML = [
	"name",
	"description",
	"thankYouMessageHeader",
	"thankYouMessageDescription",
	"thankYouMessageCloseButtonText",
];

/** A record with these of its fields cleaned, where they are text. */
function cleanFields(record: Json, fields: readonly string[]): Json {
	const out = { ...record };
	for (const field of fields) {
		const value = out[field];
		if (typeof value === "string") out[field] = cleanIfHtml(value);
	}
	return out;
}

const cleanList = (list: unknown) =>
	Array.isArray(list)
		? list.map((one) => (typeof one === "string" ? cleanIfHtml(one) : one))
		: list;

/** A question's HTML cleaned: its texts, its choices, its link and its translations'. */
function cleanQuestion(question: Json): Json {
	const out = cleanFields(question, QUESTION_HTML);
	if (Object.hasOwn(out, "choices")) out.choices = cleanList(out.choices);
	if (typeof out.link === "string") out.link = cleanIfHtml(out.link);
	if (isObject(out.translations)) {
		out.translations = Object.fromEntries(
			Object.entries(out.translations).map(([language, translation]) => {
				if (!isObject(translation)) return [language, translation];
				const kept = cleanFields(translation, QUESTION_HTML);
				if (Object.hasOwn(kept, "choices")) kept.choices = cleanList(kept.choices);
				if (typeof kept.link === "string") kept.link = cleanIfHtml(kept.link);
				return [language, kept];
			}),
		);
	}
	return out;
}

/**
 * A survey's fields from a request: its instants read, what PostHog derives
 * left out, and its HTML cleaned as PostHog's checks clean it, where it is
 * HTML. What is not of the type PostHog checks is left as sent, for the
 * object's checks to refuse.
 */
export function surveyFieldsOf(input: Partial<v.InferOutput<typeof SurveyRequest>>): SurveyFields {
	const fields: Json = {};
	for (const [key, value] of Object.entries(input)) {
		if (value === undefined || NOT_KEPT.has(key)) continue;
		fields[key] = INSTANTS.has(key) && typeof value === "string" ? parseInstant(value) : value;
	}
	if (isObject(fields.appearance))
		fields.appearance = cleanFields(fields.appearance, APPEARANCE_HTML);
	if (Array.isArray(fields.questions)) {
		fields.questions = fields.questions.map((question) =>
			isObject(question) ? cleanQuestion(question) : question,
		);
	}
	if (isObject(fields.translations)) {
		fields.translations = Object.fromEntries(
			Object.entries(fields.translations).map(([language, translation]) => [
				language,
				isObject(translation) ? cleanFields(translation, TRANSLATION_HTML) : translation,
			]),
		);
	}
	return fields as SurveyFields;
}

// ---------------------------------------------------------------------------
// Read: a survey as the API answers with it.

/** The project's flags and actions a survey's answer names, by id. */
export interface SurveyContext {
	flags: ReadonlyMap<number, StoredFlag>;
	actions: ReadonlyMap<number, StoredAction>;
}

export async function surveyContextOf(store: FlagStore): Promise<SurveyContext> {
	const [listed, actions] = await Promise.all([store.list(), store.listActions()]);
	return {
		flags: new Map(listed.flags.map((flag) => [flag.id, flag])),
		actions: new Map(actions.map((action) => [action.id, action])),
	};
}

/**
 * A survey as PostHog's `SurveySerializer` gives it, but for its access
 * level, which PostHog's access control sets: each flag it names as the
 * flags API gives one, gone where it was deleted; its actions in place of
 * what was written of them; and the key of each flag it names.
 */
export function surveyJson(
	survey: StoredSurvey,
	context: SurveyContext,
	match?: "exact" | "similar",
) {
	const flag = (id: number | null) => (id === null ? undefined : context.flags.get(id));
	const linked = flag(survey.linked_flag_id);
	const targeting = flag(survey.targeting_flag_id);
	const internal = flag(survey.internal_targeting_flag_id);
	const sampling = flag(survey.internal_response_sampling_flag_id);
	const at = (ms: number | null) => (ms === null ? null : iso(ms));
	return {
		id: survey.id,
		name: survey.name,
		description: survey.description,
		type: survey.type,
		schedule: survey.schedule,
		linked_flag: linked ? flagJson(linked) : null,
		linked_flag_id: linked?.id ?? null,
		linked_insight_id: null,
		targeting_flag: targeting ? flagJson(targeting) : null,
		internal_targeting_flag: internal ? flagJson(internal) : null,
		questions: survey.questions,
		conditions: conditionsWithActions(survey, context.actions, (action) => actionJson(action, iso)),
		appearance: survey.appearance,
		created_at: iso(survey.created_at),
		created_by: survey.created_by,
		start_date: at(survey.start_date),
		end_date: at(survey.end_date),
		archived: survey.archived,
		responses_limit: survey.responses_limit,
		feature_flag_keys: [
			{ key: "linked_flag_key", value: linked?.key ?? null },
			{ key: "targeting_flag_key", value: targeting?.key ?? null },
			{ key: "internal_targeting_flag_key", value: internal?.key ?? null },
			{ key: "internal_response_sampling_flag_key", value: sampling?.key ?? null },
		],
		iteration_count: survey.iteration_count,
		iteration_frequency_days: survey.iteration_frequency_days,
		iteration_start_dates: survey.iteration_start_dates?.map((start) => iso(start)) ?? null,
		current_iteration: survey.current_iteration,
		current_iteration_start_date: at(survey.current_iteration_start_date),
		response_sampling_start_date: at(survey.response_sampling_start_date),
		response_sampling_interval_type: survey.response_sampling_interval_type,
		response_sampling_interval: survey.response_sampling_interval,
		response_sampling_limit: survey.response_sampling_limit,
		response_sampling_daily_limits: survey.response_sampling_daily_limits,
		enable_partial_responses: survey.enable_partial_responses,
		enable_iframe_embedding: survey.enable_iframe_embedding,
		base_language: survey.base_language,
		translations: survey.translations,
		form_content: survey.form_content,
		...(match ? { search_match_type: match } : {}),
	};
}

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** A UUID as Python's `UUID` reads one, written as PostHog writes it; null for none. */
export function uuidOf(raw: string): string | null {
	const text = raw
		.trim()
		.replace(/^urn:uuid:/i, "")
		.replace(/^\{(.*)\}$/, "$1");
	if (!UUID.test(text)) return null;
	const hex = text.replaceAll("-", "").toLowerCase();
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const TRUE_FALSE = new Map([
	["true", true],
	["false", false],
	["1", true],
	["0", false],
]);

/**
 * The surveys a list asks for, as PostHog's `SurveyFilterSet` and search
 * pick them: by archived, type, status, ids and maker; then by `search`,
 * best first, or else newest first.
 */
export function listedSurveys(
	url: URL,
	surveys: readonly StoredSurvey[],
): Array<{ survey: StoredSurvey; match?: "exact" | "similar" }> {
	const params = readParams(url, ["search", "archived", "type", "status", "ids", "created_by"]);
	const archived = one(params, "archived", 5);
	const archivedValue = archived === undefined ? undefined : TRUE_FALSE.get(archived.toLowerCase());
	if (archived !== undefined && archivedValue === undefined) {
		throw invalid("invalid_value", "`archived` must be `true` or `false`", "archived");
	}
	const type = one(params, "type", 20);
	if (type !== undefined && !["popover", "widget", "external_survey", "api"].includes(type)) {
		throw invalid(
			"invalid_value",
			"`type` must be `popover`, `widget`, `external_survey` or `api`",
			"type",
		);
	}
	const status = one(params, "status", 20);
	if (status !== undefined && !["draft", "running", "complete"].includes(status)) {
		throw invalid("invalid_value", "`status` must be `draft`, `running` or `complete`", "status");
	}
	const idsParam = one(params, "ids", 40_000);
	const ids = idsParam?.split(",").map((raw) => {
		const id = uuidOf(raw);
		if (id === null)
			throw invalid("invalid_value", `\`ids\` holds ${raw}, which is no UUID`, "ids");
		return id;
	});
	const createdBy = one(params, "created_by", 200);
	const kept = surveys.filter(
		(survey) =>
			(archivedValue === undefined || survey.archived === archivedValue) &&
			(type === undefined || survey.type === type) &&
			(status === undefined ||
				(status === "draft"
					? survey.start_date === null
					: status === "running"
						? survey.start_date !== null && survey.end_date === null
						: survey.end_date !== null)) &&
			(ids === undefined || ids.includes(survey.id)) &&
			(createdBy === undefined || survey.created_by === createdBy),
	);
	const term = searchTerm(params.get("search"));
	if (term === null) {
		return [...kept]
			.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1))
			.map((survey) => ({ survey }));
	}
	return trigramSearch(kept, term, (survey) => ({
		name: survey.name,
		description: survey.description,
	})).map(({ row, match }) => ({ survey: row, match }));
}

// ---------------------------------------------------------------------------
// Results: read from the events.

/** `get_survey_stats`'s dates: ISO 8601, a time zone or not (UTC). */
function statsDate(raw: string | undefined): number | null {
	if (raw === undefined) return null;
	const naive = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw) ? `${raw}Z` : raw;
	const at = parseInstant(naive);
	if (at === null) {
		throw invalid(
			"invalid_value",
			"Invalid date format. Please use ISO 8601 format with timezone info (e.g. 2024-01-01T00:00:00Z or 2024-01-01T00:00:00+00:00)",
		);
	}
	return at;
}

/** The two dates of a stats request, read and in order. */
function statsDates(params: URLSearchParams): { from: number | null; to: number | null } {
	const from = statsDate(one(params, "date_from", 64));
	const to = statsDate(one(params, "date_to", 64));
	if (from !== null && to !== null && from > to) {
		throw invalid("invalid_value", "date_from must be before date_to");
	}
	return { from, to };
}

const ZERO_RATES: SurveyRates = {
	response_rate: 0,
	dismissal_rate: 0,
	unique_users_response_rate: 0,
	unique_users_dismissal_rate: 0,
};

/** The stats of these surveys in this window: one plan, read as PostHog reads its two. */
async function statsOf(
	surveys: readonly string[],
	window: SurveyWindow,
	excluded: readonly string[],
	answering: Answering,
) {
	const setting = settingOf({}, answering);
	const now = new Date(answering.now());
	const query = { surveys, window, excluded, now };
	const [outcome] = await answerAll(
		[
			{
				build: (given) => surveyStatsQuery(query, given),
				window: { from: window.from, to: window.to ?? now },
			},
		],
		{},
		setting,
		answering,
	);
	if (!outcome || outcome.dry) throw new Error("a survey's stats answered nothing");
	return readSurveyStats(outcome.answered.result.rows, pythonRound);
}

/** A survey's questions, as PostHog's `resolve_question_metadata` reads them. */
export function questionsOf(survey: StoredSurvey): Array<SurveyQuestionRef & { text: string }> {
	return (survey.questions ?? []).flatMap((question, index) =>
		isObject(question)
			? [
					{
						id: typeof question.id === "string" ? question.id : "",
						index,
						type: typeof question.type === "string" ? question.type : "open",
						text: typeof question.question === "string" ? question.question : "",
					},
				]
			: [],
	);
}

/** A multiple choice answer, decoded: the JSON array of its choices. Null where it is none. */
function choicesOf(answer: string): string[] | null {
	try {
		const parsed: unknown = JSON.parse(answer);
		return Array.isArray(parsed) ? parsed.map((choice) => String(choice)) : null;
	} catch {
		return null;
	}
}

/**
 * PostHog's `build_choice_translation_map` (`fetch_rows.py:45-93`): each
 * translation's choice to the base choice in its place, where the lists are
 * the same length; then every base choice to itself, so that none is
 * remapped.
 */
export function choiceMap(question: Json): Map<string, string> {
	const map = new Map<string, string>();
	const base = Array.isArray(question.choices) ? question.choices : null;
	if (!base) return map;
	const translations = isObject(question.translations) ? question.translations : {};
	for (const translation of Object.values(translations)) {
		if (!isObject(translation) || !Array.isArray(translation.choices)) continue;
		if (translation.choices.length !== base.length) continue;
		translation.choices.forEach((choice, i) => {
			const to = base[i];
			if (typeof choice !== "string" || typeof to !== "string") return;
			if (choice.trim() === "" || choice === "[Translation needed]") return;
			map.set(choice, to);
		});
	}
	for (const choice of base) if (typeof choice === "string") map.set(choice, choice);
	return map;
}

/**
 * Each question's stats (`fetch_per_question_stats`): how many answered it,
 * and but for an open one, how many gave each answer — a choice question's
 * other answers counted together as `<other>`, so a respondent's own words
 * stay out — and a rating's average. A multiple choice answer counts each
 * of its choices, where PostHog reads the list as one answer of text.
 */
async function perQuestionOf(
	survey: StoredSurvey,
	window: SurveyWindow,
	answering: Answering,
): Promise<Json[]> {
	const questions = questionsOf(survey);
	if (questions.length === 0) return [];
	const setting = settingOf({}, answering);
	const now = new Date(answering.now());
	const query = { survey: survey.id, questions, window, now };
	const [outcome] = await answerAll(
		[
			{
				build: (given) => perQuestionQuery(query, given),
				window: { from: window.from, to: window.to ?? now },
			},
		],
		{},
		setting,
		answering,
	);
	if (!outcome || outcome.dry) throw new Error("a survey's questions answered nothing");
	const rows = outcome.answered.result.rows;
	return questions.map((question, i) => {
		const mine = rows.filter((row) => Number(row.q) === i);
		const base = {
			question_id: question.id,
			question_index: question.index,
			question_text: question.text,
			question_type: question.type,
		};
		if (question.type === "open") {
			return {
				...base,
				response_count: Number(mine[0]?.n ?? 0),
				distribution: {},
				average: null,
			};
		}
		const raw = (survey.questions?.[question.index] ?? {}) as Json;
		const distribution: Record<string, number> = {};
		let other = 0;
		let total = 0;
		let weighted = 0;
		let rated = 0;
		const add = (label: string, n: number) => {
			distribution[label] = (distribution[label] ?? 0) + n;
		};
		const map = choiceMap(raw);
		for (const row of mine) {
			const answer = String(row.answer);
			const n = Number(row.n);
			if (question.type === "multiple_choice") {
				const choices = choicesOf(answer) ?? [answer];
				total += n;
				for (const choice of choices) {
					const to = map.get(choice);
					if (to === undefined) other += n;
					else add(to, n);
				}
				continue;
			}
			total += n;
			if (question.type === "single_choice") {
				const to = map.get(answer);
				if (to === undefined) other += n;
				else add(to, n);
				continue;
			}
			add(answer, n);
			if (question.type === "rating") {
				const value = Number.parseFloat(answer);
				if (
					Number.isFinite(value) &&
					/^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(answer)
				) {
					weighted += value * n;
					rated += n;
				}
			}
		}
		if (other > 0) distribution["<other>"] = other;
		return {
			...base,
			response_count: total,
			distribution,
			average: question.type === "rating" && rated > 0 ? weighted / rated : null,
		};
	});
}

/**
 * `GET /v0/surveys/{id}/stats` (`survey_stats`): its stats within its own
 * dates and the ones asked, its archived responses left out where asked,
 * and each question's where asked.
 */
export async function surveyStats(
	survey: StoredSurvey,
	url: URL,
	store: FlagStore,
	answering: Answering,
): Promise<Json> {
	const params = readParams(url, [
		"date_from",
		"date_to",
		"exclude_archived",
		"include_per_question_stats",
	]);
	const dates = statsDates(params);
	const start = survey.start_date ?? survey.created_at;
	const from = dates.from === null ? start : Math.max(dates.from, start);
	const to =
		survey.end_date !== null ? Math.min(dates.to ?? survey.end_date, survey.end_date) : dates.to;
	const excluded =
		params.get("exclude_archived")?.toLowerCase() === "true"
			? ((await store.archivedSurveyResponses(survey.id)) ?? [])
			: [];
	const window = { from: new Date(from), to: to === null ? null : new Date(to) };
	const { stats, rates } = await statsOf([survey.id], window, excluded, answering);
	const answer: Json = {
		stats,
		rates,
		survey_id: survey.id,
		start_date: survey.start_date === null ? null : iso(survey.start_date),
		end_date: survey.end_date === null ? null : iso(survey.end_date),
	};
	if (params.get("include_per_question_stats")?.toLowerCase() === "true") {
		// Not held to the survey's dates, and every response, as PostHog's.
		const since = dates.from ?? start;
		const until = dates.to ?? survey.end_date;
		answer.per_question_stats = await perQuestionOf(
			survey,
			{ from: new Date(since), to: until === null ? null : new Date(until) },
			answering,
		);
	}
	return answer;
}

/** `GET /v0/surveys/stats` (`global_stats`): every survey not archived, in the dates asked. */
export async function globalSurveyStats(
	surveys: readonly StoredSurvey[],
	url: URL,
	answering: () => Answering,
): Promise<Json> {
	const params = readParams(url, ["date_from", "date_to"]);
	const dates = statsDates(params);
	const ids = surveys.filter((survey) => !survey.archived).map((survey) => survey.id);
	if (ids.length === 0) return { stats: {}, rates: ZERO_RATES };
	const window = {
		from: new Date(dates.from ?? 0),
		to: dates.to === null ? null : new Date(dates.to),
	};
	return statsOf(ids, window, [], answering());
}

/**
 * `GET /v0/surveys/responses_count` (`responses_count`): each survey's
 * submissions since the first was launched, archived ones left out where
 * asked; those of only the surveys named, where named.
 */
export async function responsesCount(
	surveys: readonly StoredSurvey[],
	url: URL,
	store: FlagStore,
	asking: () => Answering,
): Promise<Record<string, number>> {
	const params = readParams(url, ["exclude_archived", "survey_ids"]);
	const starts = surveys
		.map((survey) => survey.start_date)
		.filter((start): start is number => start !== null);
	if (starts.length === 0) return {};
	const answering = asking();
	// Empty is all of them, as PostHog reads it.
	const named = params
		.get("survey_ids")
		?.split(",")
		.map((id) => id.trim())
		.filter(Boolean);
	const excluded =
		params.get("exclude_archived")?.toLowerCase() === "true"
			? ((await store.archivedSurveyResponses(null)) ?? [])
			: [];
	const now = new Date(answering.now());
	const query = {
		since: new Date(Math.min(...starts)),
		surveys: named && named.length > 0 ? named : null,
		excluded,
		now,
	};
	const [outcome] = await answerAll(
		[
			{
				build: (given) => responsesCountQuery(query, given),
				window: { from: query.since, to: now },
			},
		],
		{},
		settingOf({}, answering),
		answering,
	);
	if (!outcome || outcome.dry) throw new Error("the responses count answered nothing");
	return Object.fromEntries(
		outcome.answered.result.rows.map((row) => [String(row.survey_id), Number(row.responses)]),
	);
}

const MAX_RESPONSE_ROWS = 500;

/** A whole number from a parameter, within bounds. */
function whole(
	params: URLSearchParams,
	name: string,
	min: number,
	max: number,
): number | undefined {
	const raw = one(params, name, 20);
	if (raw === undefined) return undefined;
	const n = Number(raw);
	if (!/^-?\d+$/.test(raw) || n < min || n > max) {
		throw invalid(
			"invalid_value",
			`\`${name}\` must be a whole number from ${min} to ${max}`,
			name,
		);
	}
	return n;
}

/** A number from a parameter. */
function numberParam(params: URLSearchParams, name: string): number | undefined {
	const raw = one(params, name, 40);
	if (raw === undefined) return undefined;
	const n = Number(raw);
	if (raw.trim() === "" || !Number.isFinite(n)) {
		throw invalid("invalid_value", `\`${name}\` must be a number`, name);
	}
	return n;
}

/**
 * `GET /v0/surveys/{id}/responses` (`survey_responses_list`): a submission
 * a row, newest first, its answers merged across its events. A multiple
 * choice answer is its list of choices, as PostHog's API documents.
 */
export async function surveyResponses(
	survey: StoredSurvey,
	url: URL,
	store: FlagStore,
	answering: Answering,
): Promise<Json> {
	const params = readParams(url, [
		"since",
		"until",
		"question_id",
		"score_lte",
		"score_gte",
		"exclude_archived",
		"limit",
		"offset",
	]);
	const instant = (name: string) => {
		const raw = one(params, name, 64);
		if (raw === undefined) return undefined;
		const at = parseInstant(raw);
		if (at === null) {
			throw invalid(
				"invalid_value",
				`\`${name}\` must be an ISO 8601 date-time with an offset`,
				name,
			);
		}
		return at;
	};
	const since = instant("since") ?? survey.start_date ?? survey.created_at;
	const until = instant("until") ?? survey.end_date ?? answering.now();
	const questionId = one(params, "question_id", 400);
	const scoreLte = numberParam(params, "score_lte");
	const scoreGte = numberParam(params, "score_gte");
	if ((scoreLte !== undefined || scoreGte !== undefined) && questionId === undefined) {
		throw invalid("invalid_value", "score_lte and score_gte require question_id to be specified");
	}
	const limit = whole(params, "limit", 1, MAX_RESPONSE_ROWS) ?? 100;
	const offset = whole(params, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
	const questions = questionsOf(survey);
	const question =
		questionId === undefined ? undefined : questions.find((q) => q.id === questionId);
	const empty = { results: [], has_more: false, limit, offset };
	if (questionId !== undefined && !question) return empty;
	const inScope = question ? [question] : questions;
	const excluded = ["true", "1"].includes(params.get("exclude_archived")?.toLowerCase() ?? "")
		? ((await store.archivedSurveyResponses(survey.id)) ?? [])
		: [];
	const now = new Date(answering.now());
	const window = { from: new Date(since), to: new Date(until) };
	const query = {
		survey: survey.id,
		questions,
		window,
		...(question ? { question } : {}),
		...(scoreLte === undefined ? {} : { scoreLte }),
		...(scoreGte === undefined ? {} : { scoreGte }),
		excluded,
		limit,
		offset,
		now,
	};
	const [outcome] = await answerAll(
		[
			{
				build: (given) => surveyResponsesQuery(query, given),
				window: { from: window.from, to: window.to },
			},
		],
		{},
		settingOf({}, answering),
		answering,
	);
	if (!outcome || outcome.dry) throw new Error("a survey's responses answered nothing");
	const rows = outcome.answered.result.rows;
	const text = (value: unknown) =>
		value === null || value === undefined || value === "" ? null : String(value);
	return {
		results: rows.slice(0, limit).map((row) => ({
			uuid: String(row.uuid),
			distinct_id: String(row.distinct_id),
			session_id: text(row.x_session_id),
			submitted_at: utcIso(Number(row.submitted_at)),
			answers: inScope.flatMap((q, i) => {
				const value = row[`m${i}`];
				if (value === null || value === undefined || value === "") return [];
				const answer =
					q.type === "multiple_choice"
						? (choicesOf(String(value)) ?? String(value))
						: String(value);
				return [
					{
						question_id: q.id,
						question_index: q.index,
						question_text: q.text,
						question_type: q.type,
						answer,
					},
				];
			}),
			extra: {
				device_type: text(row.x_device_type),
				browser: text(row.x_browser),
				os: text(row.x_os),
				geoip_country_code: text(row.x_geoip_country_code),
				geoip_country_name: text(row.x_geoip_country_name),
				geoip_city_name: text(row.x_geoip_city_name),
				current_url: text(row.x_current_url),
				iteration: text(row.x_iteration),
			},
		})),
		has_more: rows.length > limit,
		limit,
		offset,
	};
}

/** An instant from microseconds, as the API writes instants. */
function utcIso(microseconds: number): string {
	return iso(Math.floor(microseconds / 1000));
}

/**
 * `GET /v0/surveys/question_labels` (`question_labels`): every question
 * with an id, of every survey, with where it is and the survey it is in.
 */
export function questionLabels(surveys: readonly StoredSurvey[]) {
	return {
		labels: surveys.flatMap((survey) =>
			(survey.questions ?? []).flatMap((question, index) =>
				isObject(question) && truthy(question.id)
					? [
							{
								question_id: String(question.id),
								question_text: typeof question.question === "string" ? question.question : "",
								question_index: index,
								survey_id: survey.id,
								survey_name: survey.name,
							},
						]
					: [],
			),
		),
	};
}

/** A survey's response uuid from a request: PostHog's `Invalid UUID format` where it is none. */
export function responseUuidOf(raw: string): string {
	const uuid = uuidOf(raw);
	if (uuid === null) throw invalid("invalid_value", "Invalid UUID format", "response_uuid");
	return uuid;
}

export const noSurvey = (id: string) => notFound(`there is no survey with the id ${id}`);

// ---------------------------------------------------------------------------
// Each hour: PostHog's survey tasks (`posthog/tasks/`).

export interface SurveyTickReport {
	/** Stopped at their responses limit. */
	stopped: string[];
	/** Stopped as their last iteration ended. */
	ended: string[];
	/** On to a new iteration. */
	iterated: string[];
	/** Their sampling flag narrowed or widened, or their schedule begun again. */
	sampled: string[];
}

/** How many times each survey was sent since `since`: submissions, or events. */
async function sentCounts(
	surveys: readonly string[],
	since: number,
	submissions: boolean,
	answering: Answering,
): Promise<Map<string, number>> {
	const now = new Date(answering.now());
	const query = { surveys, since: new Date(since), submissions, now };
	const [outcome] = await answerAll(
		[{ build: (given) => surveySentQuery(query, given), window: { from: query.since, to: now } }],
		{ refresh: true },
		settingOf({}, answering),
		answering,
	);
	if (!outcome || outcome.dry) throw new Error("a survey's count answered nothing");
	return new Map(
		outcome.answered.result.rows.map((row) => [String(row.survey_id), Number(row.sent)]),
	);
}

const DAY = 86_400_000;
const utcDay = (ms: number) => Math.floor(ms / DAY);

/** `_get_current_iteration`: the first iteration today falls in, its start day to its end day; 0 for none. */
function currentIteration(survey: StoredSurvey, today: number): number {
	const every = survey.iteration_frequency_days;
	if (!survey.iteration_start_dates || every === null || survey.end_date !== null) return 0;
	for (const [i, start] of survey.iteration_start_dates.entries()) {
		const delta = today - utcDay(start);
		if (delta >= 0 && delta <= every) return i + 1;
	}
	return 0;
}

/**
 * PostHog's three survey tasks, as one hourly pass (each is idempotent, as
 * PostHog runs them):
 * - `stop_surveys_reached_target`: a survey whose submissions since the
 *   earliest of their makings reach its responses limit is stopped, the
 *   limit cleared;
 * - `update_survey_iteration`: a recurring survey past its last iteration's
 *   end is stopped; one in another iteration moves to it, and its internal
 *   flag with it;
 * - `update_survey_adaptive_sampling`: on a day of its sampling schedule, a
 *   survey sent fewer times in all than the day's limit has its sampling
 *   flag rolled out to the day's share; the schedule's last day begins it
 *   again from the next.
 */
/** Who the hourly survey tasks' changes are recorded as: the system, with no limit held. */
const SURVEY_TASKS: ActivityNote = {
	principal: { id: "system", label: "Plovent survey schedule" },
	template: "system",
	limited: false,
	via: "api",
	reason:
		"the survey's schedule: its end, its response limit, its next iteration or its day's sample",
};

export async function surveyTick(
	store: FlagStore,
	asking: () => Answering,
	now: number,
): Promise<SurveyTickReport> {
	const report: SurveyTickReport = { stopped: [], ended: [], iterated: [], sampled: [] };
	let surveys = await store.listSurveys();
	let answering: Answering | undefined;
	const ask = () => {
		answering ??= asking();
		return answering;
	};
	// The schedule's own changes, recorded as the system's (API.md §5.45).
	const change = async (id: string, fields: SurveyFields) => {
		const written = await store.updateSurvey(id, fields, "system", now, { note: SURVEY_TASKS });
		return written !== null && !("refused" in written);
	};

	const limited = surveys.filter(
		(survey) => survey.responses_limit !== null && survey.end_date === null,
	);
	if (limited.length > 0) {
		const since = Math.min(...limited.map((survey) => survey.created_at));
		const counts = await sentCounts(
			limited.map((survey) => survey.id),
			since,
			true,
			ask(),
		);
		for (const survey of limited) {
			const sent = counts.get(survey.id);
			if (sent === undefined || sent < (survey.responses_limit as number)) continue;
			if (await change(survey.id, { end_date: now, responses_limit: null }))
				report.stopped.push(survey.id);
		}
		surveys = await store.listSurveys();
	}

	const today = utcDay(now);
	for (const survey of surveys) {
		if (survey.start_date === null || survey.end_date !== null) continue;
		if (survey.iteration_count === null || survey.schedule !== "recurring") continue;
		const starts = survey.iteration_start_dates;
		if (!starts || starts.length === 0) continue;
		const last = starts[starts.length - 1] as number;
		const every = survey.iteration_frequency_days;
		if (every && today > utcDay(last) + every) {
			if (await change(survey.id, { end_date: now })) report.ended.push(survey.id);
			continue;
		}
		const current = currentIteration(survey, today);
		if (current > 0 && current !== survey.current_iteration) {
			const changed = await change(survey.id, {
				current_iteration: current,
				current_iteration_start_date: starts[current - 1] as number,
			});
			if (changed) report.iterated.push(survey.id);
		}
	}

	const sampling = (await store.listSurveys()).filter(
		(survey) =>
			survey.start_date !== null &&
			survey.end_date === null &&
			survey.response_sampling_daily_limits !== null,
	);
	for (const survey of sampling) {
		const entry = survey.response_sampling_daily_limits?.find(
			(day) => utcDay(Date.parse(day.date)) === today,
		);
		if (!entry) continue;
		const sent =
			(await sentCounts([survey.id], survey.created_at - DAY, false, ask())).get(survey.id) ?? 0;
		const flagId = survey.internal_response_sampling_flag_id;
		if (sent < entry.daily_response_limit && flagId !== null) {
			const flag = (await store.list()).flags.find((one) => one.id === flagId);
			const [first, ...rest] = flag?.filters.rules ?? [];
			if (flag && first) {
				const rules = [{ ...first, rollout_percentage: entry.rollout_percentage }, ...rest];
				await store.update(flag.key, { filters: { ...flag.filters, rules } }, now);
				report.sampled.push(survey.id);
			}
		}
		// Its last day: the schedule begins again tomorrow.
		if (entry.rollout_percentage === 100) {
			await change(survey.id, { response_sampling_start_date: (today + 1) * DAY });
			if (!report.sampled.includes(survey.id)) report.sampled.push(survey.id);
		}
	}
	return report;
}
