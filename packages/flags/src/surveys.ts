/**
 * PostHog's surveys (`products/surveys/backend` at `6e7cc9f`; API.md §5.19),
 * kept with the project's flags: who a survey is for, and who has already
 * answered or dismissed it, are flags of the survey's own, written with it.
 *
 * - **Checked** as PostHog's write serializer checks a survey
 *   (`SurveySerializerCreateUpdateOnly`, `api/survey.py:993-1729`), in its
 *   words. The HTML in it is cleaned before it gets here (`@plovent/api`'s
 *   `html.ts`), as PostHog's checks clean it.
 * - **Derived** as PostHog's model derives on every save (`pre_save_survey`,
 *   `models.py:372-437`): the iterations' start dates, the response sampling
 *   schedule, and an id for each question without one.
 * - **Its flags**: the targeting flag its `targeting_flag_filters` are, and
 *   the internal one that leaves out whoever answered or dismissed it
 *   (`_add_user_survey_interacted_filters`), as Rules v2 documents: on while
 *   it runs, off otherwise.
 * - **What posthog-js reads**: `/api/surveys`, as `get_surveys_response`
 *   builds it (`api/survey.py:3536-3663`).
 *
 * Departures, each written down in API.md §5.19: targeting is a Rules v2
 * document, as every flag here is; PostHog's `launch` and `stop`, and a
 * create, leave the survey's flags as they were where every other write
 * turns them on or off with it, and here every write does; a change that
 * leaves out `conditions` keeps the actions it names; the sampling flag goes
 * with its survey.
 */

import { parseSelector, pythonRound, selectorRegex } from "@plovent/query";
import type { ActionStepFields, StoredAction } from "./actions.ts";
import type { ConfigProblem } from "./config.ts";
import type { FlagFields, StoredFlag } from "./store.ts";

export const SURVEY_TYPES = ["popover", "widget", "external_survey", "api"] as const;
export type SurveyType = (typeof SURVEY_TYPES)[number];

export const SURVEY_SCHEDULES = ["once", "recurring", "always"] as const;
export type SurveySchedule = (typeof SURVEY_SCHEDULES)[number];

export const SAMPLING_INTERVAL_TYPES = ["day", "week", "month"] as const;
export type SamplingIntervalType = (typeof SAMPLING_INTERVAL_TYPES)[number];

/** The most iterations a recurring survey has: PostHog's `MAX_ITERATION_COUNT`. */
export const MAX_ITERATION_COUNT = 500;

/**
 * The most days a response sampling schedule runs: it is worked out a day at
 * a time, in the object, before the survey is weighed against its row, so an
 * interval of millions would take the object's CPU first. PostHog bounds
 * `response_sampling_interval` only as a positive integer
 * (`PositiveIntegerField`, `products/surveys/backend/models.py` at
 * `019dfc5109`, `update_response_sampling_limits` working the days out as
 * here). 10,000 days — 27 years — is about 1 MB of schedule, half of what
 * the survey's row holds; a longer one is refused before it is worked out.
 */
export const MAX_SAMPLING_DAYS = 10_000;

/** The prefix of every flag a survey owns, which `only_evaluate_survey_feature_flags` keeps. */
export const SURVEY_FLAG_PREFIX = "survey-targeting-";

/** PostHog's `SurveyEventProperties`: the person properties the internal flag reads. */
export const SURVEY_DISMISSED = "$survey_dismissed";
export const SURVEY_RESPONDED = "$survey_responded";
/**
 * The person property the internal flag's wait period reads, as PostHog
 * writes it (`SURVEY_LAST_SEEN_DATE`, `util.py:27`). posthog-js and PostHog's
 * ingestion set `$survey_last_seen_date` instead, so in PostHog the period
 * is the SDK's own; it is kept as PostHog has it.
 */
export const LAST_SEEN_SURVEY_DATE = "$last_seen_survey_date";

type Json = Record<string, unknown>;

/** A day of a response sampling schedule: how many responses, and to what share. */
export interface SamplingDay {
	date: string;
	daily_response_limit: number;
	rollout_percentage: number;
}

export interface StoredSurvey {
	/** A time-ordered UUID, as PostHog's `UUIDTModel`. */
	id: string;
	name: string;
	description: string;
	type: SurveyType;
	schedule: SurveySchedule | null;
	/** A flag of the project's own that gates it: PostHog's `linked_flag`. */
	linked_flag_id: number | null;
	targeting_flag_id: number | null;
	internal_targeting_flag_id: number | null;
	internal_response_sampling_flag_id: number | null;
	questions: Json[] | null;
	conditions: Json | null;
	appearance: Json | null;
	start_date: number | null;
	end_date: number | null;
	archived: boolean;
	responses_limit: number | null;
	iteration_count: number | null;
	iteration_frequency_days: number | null;
	/** Derived: null for a recurring survey not started, empty for one that does not recur. */
	iteration_start_dates: number[] | null;
	current_iteration: number | null;
	current_iteration_start_date: number | null;
	response_sampling_start_date: number | null;
	response_sampling_interval_type: SamplingIntervalType | null;
	response_sampling_interval: number | null;
	response_sampling_limit: number | null;
	/** Derived: the schedule, one day a row. PostHog keeps it as its JSON text. */
	response_sampling_daily_limits: SamplingDay[] | null;
	enable_partial_responses: boolean | null;
	enable_iframe_embedding: boolean;
	base_language: string;
	translations: Record<string, Json> | null;
	form_content: Json | null;
	/** The actions its `conditions.actions` names that are the project's: PostHog's many-to-many. */
	actions: number[];
	created_at: number;
	updated_at: number;
	/** Who made it: a token id, or `admin`. */
	created_by: string;
}

/**
 * What a survey is made from, or changed by: the fields a request sent, each
 * of the type the API read it as, and the documents as sent, with their HTML
 * cleaned. Absent leaves a field as it is; null clears one that can be.
 */
export interface SurveyFields {
	name?: string;
	description?: string;
	type?: SurveyType;
	schedule?: string | null;
	linked_flag_id?: number | null;
	linked_insight_id?: number | null;
	targeting_flag_id?: number;
	targeting_flag_filters?: unknown;
	remove_targeting_flag?: boolean | null;
	questions?: unknown;
	conditions?: unknown;
	appearance?: unknown;
	start_date?: number | null;
	end_date?: number | null;
	archived?: boolean;
	responses_limit?: number | null;
	iteration_count?: number | null;
	iteration_frequency_days?: number | null;
	current_iteration?: number | null;
	current_iteration_start_date?: number | null;
	response_sampling_start_date?: number | null;
	response_sampling_interval_type?: SamplingIntervalType | null;
	response_sampling_interval?: number | null;
	response_sampling_limit?: number | null;
	enable_partial_responses?: boolean | null;
	enable_iframe_embedding?: boolean | null;
	base_language?: unknown;
	translations?: unknown;
	form_content?: unknown;
}

/** What owns a flag, where something does: PostHog's `flag_owner_kind`. */
export type FlagOwner = "survey" | "product_tour" | "early_access_feature" | "experiment";

const OWNER_LABELS: Record<FlagOwner, string> = {
	experiment: "an experiment",
	survey: "a survey",
	product_tour: "a product tour",
	early_access_feature: "an early access feature",
};

/** The flags a survey owns, by id: its targeting, internal and sampling flags, not its linked one. */
export function surveyFlagIds(survey: StoredSurvey): number[] {
	return [
		survey.targeting_flag_id,
		survey.internal_targeting_flag_id,
		survey.internal_response_sampling_flag_id,
	].filter((id): id is number => id !== null);
}

/** Each flag a survey owns, and its owner. */
export function flagOwners(surveys: readonly StoredSurvey[]): Map<number, FlagOwner> {
	const owners = new Map<number, FlagOwner>();
	for (const survey of surveys) for (const id of surveyFlagIds(survey)) owners.set(id, "survey");
	return owners;
}

// ---------------------------------------------------------------------------
// Python's readings, which PostHog's checks are written in.

/** Python's truthiness of a JSON value. */
export function truthy(value: unknown): boolean {
	if (value === null || value === undefined || value === false || value === 0 || value === "") {
		return false;
	}
	if (Array.isArray(value)) return value.length > 0;
	if (typeof value === "object") return Object.keys(value).length > 0;
	return true;
}

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** PostHog's `_normalize_language_code`: lower case, `_` read as `-`. */
export function normalizeLanguage(raw: string): string {
	return raw.trim().toLowerCase().replaceAll("_", "-");
}

const BCP47 = /^[a-z]{2,3}(-[a-z0-9]{2,8}){0,3}$/;
const REJECTED_LANGUAGES = new Set(["default", "original", "base"]);
export const DEFAULT_BASE_LANGUAGE = "en";

/** What Python's `str.strip()` and `str.isspace()` take for space, in short. */
const blank = (text: string) => text.trim() === "";

/**
 * The scheme and network location of a URL, as Python's `urlparse` reads
 * them: leading and trailing control characters and spaces stripped, and
 * tabs and line breaks anywhere; a scheme of a letter then letters, digits,
 * `+`, `-` and `.`, before the first `:`; and after `//`, up to the first
 * `/`, `?` or `#`.
 */
export function urlParts(url: string): { scheme: string; netloc: string } {
	// oxlint-disable-next-line no-control-regex -- the characters Python strips
	let rest = url.replace(/^[\u0000- ]+|[\u0000- ]+$/g, "").replace(/[\t\r\n]/g, "");
	let scheme = "";
	const colon = rest.indexOf(":");
	if (colon > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(rest.slice(0, colon))) {
		scheme = rest.slice(0, colon).toLowerCase();
		rest = rest.slice(colon + 1);
	}
	let netloc = "";
	if (rest.startsWith("//")) {
		const after = rest.slice(2);
		const end = after.search(/[/?#]/);
		netloc = end === -1 ? after : after.slice(0, end);
	}
	return { scheme, netloc };
}

/** PostHog's `EMAIL_REGEX`, read by `re.match`, whose `$` also takes a final line break. */
const MAILTO = /^mailto:[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\n?$/;

/** Why a link cannot be a question's, or null: `_validate_and_sanitize_link`. */
function linkProblem(link: string): string | null {
	const { scheme, netloc } = urlParts(link);
	if (scheme !== "https" && scheme !== "mailto") {
		return "Link must be a URL with one of these schemes: [https, mailto]";
	}
	if (scheme === "mailto") {
		if (!MAILTO.test(link)) {
			return "Invalid mailto link. Please enter a valid mailto link (e.g., mailto:example@domain.com).";
		}
	} else if (!netloc) {
		return "Invalid HTTPS URL. Please enter a valid HTTPS link.";
	}
	return null;
}

/** Whether a stored link is served: `_sanitize_survey_link`, which drops any other. */
export function servedLink(link: unknown): link is string {
	if (typeof link !== "string") return false;
	const { scheme, netloc } = urlParts(link);
	return (scheme === "https" && netloc !== "") || (scheme === "mailto" && MAILTO.test(link));
}

/**
 * An instant as Python's `datetime.isoformat()` writes an aware UTC one,
 * microseconds only when there are any: the sampling schedule's dates.
 */
export function pythonIso(ms: number): string {
	const at = new Date(ms).toISOString();
	const millis = ms % 1000 === 0 ? "" : `.${at.slice(20, 23)}000`;
	return `${at.slice(0, 19)}${millis}+00:00`;
}

/** An instant as Python's `str()` writes an aware UTC datetime, in PostHog's messages. */
function pythonStr(ms: number): string {
	return pythonIso(ms).replace("T", " ");
}

/**
 * An instant as PostHog's API writes one (DRF's `DateTimeField`):
 * microseconds only when there are any, and `Z` for UTC.
 */
export function drfIso(ms: number): string {
	const at = new Date(ms).toISOString();
	const millis = ms % 1000 === 0 ? "" : `.${at.slice(20, 23)}000`;
	return `${at.slice(0, 19)}${millis}Z`;
}

// ---------------------------------------------------------------------------
// Checked: each field as PostHog's serializer checks it, then the whole.

type Problem = ConfigProblem;

const problem = (attr: string, detail: string, code: Problem["code"] = "invalid"): Problem => ({
	code,
	attr,
	detail,
});

/** What PostHog's field checks leave: each field cleaned, or the problems with them. */
interface Checked {
	questions?: Json[] | null;
	appearance?: Json | null;
	conditions?: Json | null;
	translations?: Record<string, Json> | null;
	base_language?: string;
	targeting_flag_filters?: Json | null;
	form_content?: Json | null;
	schedule?: SurveySchedule | null;
}

/** The base language a write's translations are checked against: `_resolve_base_language`. */
function baseLanguageOf(fields: SurveyFields, current: StoredSurvey | null): string {
	const sent = fields.base_language;
	if (typeof sent === "string" && !blank(sent)) return normalizeLanguage(sent);
	if (current && !blank(current.base_language)) return normalizeLanguage(current.base_language);
	return DEFAULT_BASE_LANGUAGE;
}

/** A translation's language, checked and normalized: `_validate_translation_language_key`. */
function languageKey(raw: string, base: string, context: string): string {
	if (blank(raw)) throw new Error(`${context}: translation language code cannot be empty.`);
	const normalized = normalizeLanguage(raw);
	if (REJECTED_LANGUAGES.has(normalized)) {
		throw new Error(
			`${context}: '${raw}' is not a valid translation language. The untranslated text is the original — set the survey's base language instead of adding it as a translation.`,
		);
	}
	if (!BCP47.test(normalized)) {
		throw new Error(
			`${context}: '${raw}' is not a valid language code. Use BCP-47 codes like 'en', 'es', or 'es-MX' (not language names like 'english').`,
		);
	}
	if (normalized === base) {
		throw new Error(
			`${context}: '${raw}' matches the survey's base language ('${base}'). The original text already covers this language — translate to a different language.`,
		);
	}
	return normalized;
}

/** `validate_base_language`: blank is English; otherwise a language, normalized. */
function checkBaseLanguage(value: unknown): string {
	if (value === null || value === undefined || (typeof value === "string" && blank(value))) {
		return DEFAULT_BASE_LANGUAGE;
	}
	if (typeof value !== "string") throw new Error("base_language must be a string.");
	const normalized = normalizeLanguage(value);
	if (REJECTED_LANGUAGES.has(normalized)) {
		throw new Error(
			`'${value}' is not a valid language code. Use a BCP-47 code like 'en' or 'es'.`,
		);
	}
	if (!BCP47.test(normalized)) {
		throw new Error(
			`'${value}' is not a valid language code. Use BCP-47 codes like 'en', 'es', or 'es-MX'.`,
		);
	}
	return normalized;
}

const SURVEY_TRANSLATION_FIELDS = [
	"name",
	"description",
	"thankYouMessageHeader",
	"thankYouMessageDescription",
	"thankYouMessageCloseButtonText",
] as const;

/**
 * `validate_translations`: each language's five fields, strings; a language
 * with none left out; a language it already had kept as it was written, so
 * an old key still saves; any other checked and normalized.
 */
function checkTranslations(
	value: unknown,
	base: string,
	current: StoredSurvey | null,
): Record<string, Json> | null {
	if (value === null) return null;
	if (!isObject(value)) throw new Error("Translations must be an object");
	const existing = current?.translations ?? {};
	const cleaned: Record<string, Json> = {};
	for (const [raw, translation] of Object.entries(value)) {
		if (!isObject(translation)) throw new Error(`Translation for '${raw}' must be an object`);
		const kept: Json = {};
		for (const field of SURVEY_TRANSLATION_FIELDS) {
			if (!Object.hasOwn(translation, field)) continue;
			if (typeof translation[field] !== "string") {
				throw new Error(`Translation for '${raw}': '${field}' must be a string`);
			}
			kept[field] = translation[field];
		}
		if (Object.keys(kept).length === 0) continue;
		if (Object.hasOwn(existing, raw)) {
			cleaned[raw] = kept;
			continue;
		}
		const key = languageKey(raw, base, "Survey translation");
		if (Object.keys(cleaned).some((other) => normalizeLanguage(other) === key)) {
			throw new Error(
				`Survey translation: '${raw}' collides with another translation for '${key}'.`,
			);
		}
		cleaned[key] = kept;
	}
	return cleaned;
}

/** `_validate_and_sanitize_choices`: each a string with something in it. */
function checkChoices(choices: unknown[]): string[] {
	return choices.map((choice) => {
		if (typeof choice !== "string") throw new Error("Question choices must be strings");
		if (blank(choice)) throw new Error("Question choices cannot be empty");
		return choice;
	});
}

const QUESTION_TRANSLATION_FIELDS = [
	"question",
	"description",
	"buttonText",
	"lowerBoundLabel",
	"upperBoundLabel",
] as const;

/** `_validate_question_translations`, for the question at `index`. */
function checkQuestionTranslations(
	value: unknown,
	index: number,
	base: string,
	existing: Json,
): Record<string, Json> {
	const n = index + 1;
	if (!isObject(value)) throw new Error(`Question ${n}: translations must be an object`);
	const cleaned: Record<string, Json> = {};
	for (const [raw, translation] of Object.entries(value)) {
		if (!isObject(translation)) {
			throw new Error(`Question ${n}: Translation for '${raw}' must be an object`);
		}
		const kept: Json = {};
		for (const field of QUESTION_TRANSLATION_FIELDS) {
			if (!Object.hasOwn(translation, field)) continue;
			if (typeof translation[field] !== "string") {
				throw new Error(`Question ${n}: Translation '${raw}' field '${field}' must be a string`);
			}
			kept[field] = translation[field];
		}
		// An empty link is no link, as on the question itself.
		const link = translation.link;
		if (truthy(link)) {
			if (typeof link !== "string") {
				throw new Error(`Question ${n}: Translation '${raw}' field 'link' must be a string`);
			}
			const wrong = linkProblem(link);
			if (wrong) throw new Error(wrong);
			kept.link = link;
		}
		if (Object.hasOwn(translation, "choices")) {
			if (!Array.isArray(translation.choices)) {
				throw new Error(
					`Question ${n}: Translation '${raw}' field 'choices' must be a list of strings`,
				);
			}
			kept.choices = checkChoices(translation.choices);
		}
		if (Object.keys(kept).length === 0) continue;
		if (Object.hasOwn(existing, raw)) {
			cleaned[raw] = kept;
			continue;
		}
		const key = languageKey(raw, base, `Question ${n} translation`);
		if (Object.keys(cleaned).some((other) => normalizeLanguage(other) === key)) {
			throw new Error(
				`Question ${n} translation: '${raw}' collides with another translation for '${key}'.`,
			);
		}
		cleaned[key] = kept;
	}
	return cleaned;
}

const VALIDATION_TYPES = ["min_length", "max_length", "email"];

/** `validate_questions`: each question kept as sent, with what PostHog checks of it checked. */
function checkQuestions(value: unknown, base: string, current: StoredSurvey | null): Json[] | null {
	if (value === null) return null;
	if (!Array.isArray(value)) throw new Error("Questions must be a list of objects");
	const existing = (current?.questions ?? []).filter(isObject);
	return value.map((raw, index) => {
		if (!isObject(raw)) throw new Error("Questions must be a list of objects");
		const question: Json = { ...raw };
		if (!truthy(raw.question)) throw new Error("Question text is required");
		if (typeof raw.question !== "string") throw new Error("Question text must be a string");
		if (truthy(raw.description) && typeof raw.description !== "string") {
			throw new Error("Question description must be a string");
		}
		for (const field of ["buttonText", "lowerBoundLabel", "upperBoundLabel"]) {
			if (truthy(raw[field]) && typeof raw[field] !== "string") {
				throw new Error(`Question ${field} must be a string`);
			}
		}
		if (truthy(raw.choices)) {
			if (!Array.isArray(raw.choices))
				throw new Error("Question choices must be a list of strings");
			question.choices = checkChoices(raw.choices);
		}
		const contentType = raw.descriptionContentType;
		if (truthy(contentType) && contentType !== "text" && contentType !== "html") {
			throw new Error("Question descriptionContentType must be one of ['text', 'html']");
		}
		if (Object.hasOwn(raw, "translations")) {
			const before = existing[index]?.translations;
			const translations = checkQuestionTranslations(
				raw.translations,
				index,
				base,
				isObject(before) ? before : {},
			);
			const choices = question.choices;
			for (const [language, translation] of Object.entries(translations)) {
				if (!Object.hasOwn(translation, "choices")) continue;
				// A question without choices has none to translate.
				if (!Object.hasOwn(question, "choices") || !Array.isArray(choices)) {
					delete translation.choices;
					continue;
				}
				const translated = translation.choices as unknown[];
				if (translated.length !== choices.length) {
					throw new Error(
						`Question ${index + 1}: Translation '${language}' has ${translated.length} choices but question has ${choices.length} choices. Array lengths must match to avoid partial translations.`,
					);
				}
			}
			question.translations = translations;
		}
		if (truthy(raw.link)) {
			if (typeof raw.link !== "string")
				throw new Error(`Question ${index + 1}: link must be a string`);
			const wrong = linkProblem(raw.link);
			if (wrong) throw new Error(wrong);
		}
		const rules = raw.validation;
		if (rules !== null && rules !== undefined) {
			if (!Array.isArray(rules)) {
				throw new Error("Question validation must be a list of validation rules");
			}
			for (const rule of rules) {
				if (!isObject(rule)) throw new Error("Each validation rule must be an object");
				if (!VALIDATION_TYPES.includes(rule.type as string)) {
					throw new Error(`Validation rule type must be one of: ${VALIDATION_TYPES.join(", ")}`);
				}
				if (rule.type === "min_length" || rule.type === "max_length") {
					const length = rule.value;
					if (
						length !== null &&
						length !== undefined &&
						(typeof length !== "number" || !Number.isInteger(length) || length <= 0)
					) {
						throw new Error(`Validation rule value for ${rule.type} must be a positive integer`);
					}
				}
			}
			const min = rules.find((rule) => isObject(rule) && rule.type === "min_length") as Json;
			const max = rules.find((rule) => isObject(rule) && rule.type === "max_length") as Json;
			if (
				min &&
				max &&
				typeof min.value === "number" &&
				typeof max.value === "number" &&
				min.value > max.value
			) {
				throw new Error("Minimum length cannot be greater than maximum length");
			}
		}
		return question;
	});
}

/**
 * `validate_appearance`, but for white labelling, which PostHog sells and
 * this server does not: any survey may hide the logo.
 */
function checkAppearance(value: unknown): Json | null {
	if (value === null) return null;
	if (!isObject(value)) throw new Error("Appearance must be an object");
	const contentType = value.thankYouMessageDescriptionContentType;
	if (truthy(contentType) && contentType !== "text" && contentType !== "html") {
		throw new Error("thankYouMessageDescriptionContentType must be one of ['text', 'html']");
	}
	const delay = value.surveyPopupDelaySeconds;
	if (typeof delay === "number" && delay < 0) {
		throw new Error("Survey popup delay seconds must be a positive integer");
	}
	if (value.whiteLabel !== null && value.whiteLabel !== undefined) {
		if (typeof value.whiteLabel !== "boolean") throw new Error("whiteLabel must be a boolean");
	}
	return value;
}

/** An object, or null; anything else is refused with `message`. */
function objectOrNull(value: unknown, message: string): Json | null {
	if (value === null) return null;
	if (!isObject(value)) throw new Error(message);
	return value;
}

/**
 * Each field a write sent, checked on its own, in PostHog's order: every
 * field's first problem, so a form can mark each one.
 */
function checkFields(
	fields: SurveyFields,
	current: StoredSurvey | null,
): { checked: Checked } | { problems: Problem[] } {
	const checked: Checked = {};
	const problems: Problem[] = [];
	const base = baseLanguageOf(fields, current);
	const run = (attr: string, check: () => void) => {
		try {
			check();
		} catch (error) {
			problems.push(problem(attr, (error as Error).message));
		}
	};
	if (Object.hasOwn(fields, "schedule")) {
		run("schedule", () => {
			const schedule = fields.schedule ?? null;
			if (schedule !== null && !SURVEY_SCHEDULES.includes(schedule as SurveySchedule)) {
				throw new Error("Schedule must be one of: once, recurring, always");
			}
			checked.schedule = schedule as SurveySchedule | null;
		});
	}
	if (Object.hasOwn(fields, "targeting_flag_filters")) {
		run("targeting_flag_filters", () => {
			checked.targeting_flag_filters = objectOrNull(
				fields.targeting_flag_filters ?? null,
				"targeting_flag_filters must be an object",
			);
		});
	}
	if (Object.hasOwn(fields, "questions")) {
		run("questions", () => {
			checked.questions = checkQuestions(fields.questions ?? null, base, current);
		});
	}
	if (Object.hasOwn(fields, "conditions")) {
		run("conditions", () => {
			checked.conditions = objectOrNull(fields.conditions ?? null, "Conditions must be an object");
		});
	}
	if (Object.hasOwn(fields, "appearance")) {
		run("appearance", () => {
			checked.appearance = checkAppearance(fields.appearance ?? null);
		});
	}
	if (Object.hasOwn(fields, "base_language")) {
		run("base_language", () => {
			checked.base_language = checkBaseLanguage(fields.base_language);
		});
	}
	if (Object.hasOwn(fields, "translations")) {
		run("translations", () => {
			checked.translations = checkTranslations(fields.translations ?? null, base, current);
		});
	}
	if (Object.hasOwn(fields, "form_content")) {
		run("form_content", () => {
			checked.form_content = objectOrNull(
				fields.form_content ?? null,
				"form_content must be an object",
			);
		});
	}
	return problems.length > 0 ? { problems } : { checked };
}

/** The string values a flag can give, its variants as the SDK sees them, in order. */
export function flagVariants(flag: StoredFlag): string[] {
	const values: string[] = [];
	const add = (value: unknown) => {
		if (typeof value === "string" && !values.includes(value)) values.push(value);
	};
	for (const rule of flag.filters.rules) {
		if (rule.rule_type === "experiment") for (const variant of rule.variants) add(variant.value);
		else add(rule.value);
	}
	add(flag.filters.default_value);
	return values;
}

/**
 * Whether targeting gives everyone its value: a rule with no properties that
 * takes all of them. PostHog refuses that, since a survey for everyone needs
 * no targeting flag.
 */
function targetsEveryone(filters: Json): boolean {
	const rules = Array.isArray(filters.rules) ? filters.rules : [];
	return rules.some((rule) => {
		if (!isObject(rule)) return false;
		const targeting = isObject(rule.targeting) ? rule.targeting : {};
		const properties = Array.isArray(targeting.properties) ? targeting.properties : [];
		if (properties.length > 0) return false;
		if (rule.rule_type === "targeted_release") return rule.value !== false;
		if (rule.rule_type === "percentage_rollout") {
			return rule.value !== false && rule.rollout_percentage === 100;
		}
		return rule.rule_type === "experiment" && rule.rollout_percentage === 100;
	});
}

const startOfUtcDay = (ms: number) => ms - (((ms % 86_400_000) + 86_400_000) % 86_400_000);

/** The condition fields an external survey, a page of its own, has no use for. */
const NOT_FOR_EXTERNAL = [
	"url",
	"urlMatchType",
	"selector",
	"seenSurveyWaitPeriodInDays",
	"linkedFlagVariant",
	"deviceTypes",
	"deviceTypesMatchType",
];

interface SurveyState {
	current: StoredSurvey | null;
	/** The project's surveys, the current one among them. */
	surveys: readonly StoredSurvey[];
	/** The project's flags, not deleted. */
	flags: readonly StoredFlag[];
	owners: ReadonlyMap<number, FlagOwner>;
	now: number;
}

/** PostHog's `validate`: what the fields say together, and against the project. The first problem. */
function checkWhole(fields: SurveyFields, checked: Checked, state: SurveyState): Problem | null {
	const { current, flags } = state;
	const flagById = (id: number) => flags.find((flag) => flag.id === id) ?? null;

	let linked: StoredFlag | null = null;
	if (truthy(fields.linked_flag_id)) {
		linked = flagById(fields.linked_flag_id as number);
		if (!linked) return problem("linked_flag_id", "Feature Flag with this ID does not exist");
	}
	if (truthy(fields.targeting_flag_id)) {
		const targeting = flagById(fields.targeting_flag_id as number);
		if (!targeting) {
			return problem("targeting_flag_id", "Targeting Feature Flag with this ID does not exist");
		}
		// Saving a survey with the flag it already has is not taking it.
		if (current?.targeting_flag_id !== targeting.id) {
			const owner = state.owners.get(targeting.id);
			if (owner && owner !== "survey") {
				return problem(
					"targeting_flag_id",
					`The feature flag ${targeting.key} already belongs to ${OWNER_LABELS[owner]}. Pick a different flag, or edit this one where it is already used.`,
				);
			}
		}
	}
	// No insight is kept here yet, so none can be linked.
	if (truthy(fields.linked_insight_id)) {
		return problem("linked_insight_id", "Insight with this ID does not exist");
	}

	const conditions = checked.conditions ?? {};
	const variant = isObject(conditions) ? conditions.linkedFlagVariant : undefined;
	if (truthy(variant) && linked && variant !== "any") {
		const variants = flagVariants(linked);
		if (!variants.includes(variant as string)) {
			return problem(
				"conditions",
				variants.length > 0
					? `Feature flag variant '${variant}' does not exist. Available variants: ${variants.join(", ")}`
					: `Feature flag variant '${variant}' specified but the linked feature flag has no variants`,
			);
		}
	} else if (truthy(variant) && !truthy(fields.linked_flag_id)) {
		return problem(
			"conditions",
			"linkedFlagVariant can only be used when a linked_flag_id is specified",
		);
	}

	const named = (name: string | undefined) =>
		state.surveys.some((survey) => survey.name === name && survey.id !== current?.id);
	if (!current && named(fields.name)) {
		return problem("name", "There is already a survey with this name.", "not_unique");
	}
	if (current && fields.name !== undefined && current.name !== fields.name && named(fields.name)) {
		return problem("name", "There is already another survey with this name.", "not_unique");
	}

	const filters = checked.targeting_flag_filters;
	if (filters && truthy(filters) && targetsEveryone(filters)) {
		return problem(
			"targeting_flag_filters",
			"Invalid operation: User targeting rolls out to everyone. If you want to roll out to everyone, delete this targeting",
		);
	}

	const samplingStart = fields.response_sampling_start_date;
	if (samplingStart !== null && samplingStart !== undefined) {
		const today = startOfUtcDay(state.now);
		if (samplingStart < today) {
			return problem(
				"response_sampling_start_date",
				`Response sampling start date must be today or a future date in UTC. Got ${pythonStr(samplingStart)} when current time is ${pythonStr(today)}`,
			);
		}
	}
	const interval = fields.response_sampling_interval;
	if (interval !== null && interval !== undefined && interval <= 0) {
		return problem(
			"response_sampling_interval",
			"Response sampling interval must be greater than 0.",
		);
	}
	const limit = fields.response_sampling_limit ?? 0;
	if (limit > 0 && (interval ?? 0) > 0 && (samplingStart === null || samplingStart === undefined)) {
		return problem(
			"response_sampling_start_date",
			"Response sampling start date should be set if response_sampling_start_date is not zero.",
		);
	}

	const appearance = { ...current?.appearance, ...checked.appearance };
	const questions = checked.questions ?? (current ? current.questions : []) ?? [];
	if (truthy(appearance.shuffleQuestions) && questions.length > 0) {
		if (
			questions.some((question) => question.branching !== null && question.branching !== undefined)
		) {
			return problem(
				"appearance",
				"Question shuffling and question branching cannot be used together. Please disable one of these features.",
			);
		}
	}

	if (fields.type === "external_survey") {
		if (fields.linked_flag_id !== null && fields.linked_flag_id !== undefined) {
			return problem("linked_flag_id", "linked_flag_id is not allowed for external surveys");
		}
		if (fields.targeting_flag_filters !== null && fields.targeting_flag_filters !== undefined) {
			return problem(
				"targeting_flag_filters",
				"targeting_flag_filters is not allowed for external surveys",
			);
		}
		if (truthy(checked.conditions)) {
			const sent = checked.conditions as Json;
			const named = NOT_FOR_EXTERNAL.filter(
				(field) => Object.hasOwn(sent, field) && sent[field] !== null,
			);
			for (const field of ["actions", "events"]) {
				const values = isObject(sent[field]) ? (sent[field] as Json).values : undefined;
				if (truthy(values)) named.push(field);
			}
			if (named.length > 0) {
				return problem(
					"conditions",
					`The following condition fields are not allowed for external surveys: ${named.join(", ")}`,
				);
			}
		}
		const delay = checked.appearance?.surveyPopupDelaySeconds;
		if (delay !== null && delay !== undefined) {
			return problem("appearance", "surveyPopupDelaySeconds is not allowed for external surveys");
		}
	}

	// A base language that is already a translation would hide it from the SDK.
	if (
		typeof fields.base_language === "string" &&
		truthy(fields.base_language) &&
		!Object.hasOwn(fields, "translations") &&
		current
	) {
		const base = normalizeLanguage(fields.base_language);
		if (Object.keys(current.translations ?? {}).some((key) => normalizeLanguage(key) === base)) {
			return problem(
				"base_language",
				`'${fields.base_language}' already exists as a translation key on this survey. Remove the translation first, or pick a different base language.`,
			);
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// Derived, as PostHog's model is on every save.

const DAY_MS = 86_400_000;

/** `update_survey_iterations`. */
function deriveIterations(survey: StoredSurvey): void {
	const count = survey.iteration_count;
	const every = survey.iteration_frequency_days;
	if (count === null || every === null || count === 0 || every === 0) {
		survey.iteration_start_dates = [];
		survey.current_iteration = null;
		survey.current_iteration_start_date = null;
		return;
	}
	if (survey.start_date === null) {
		survey.iteration_start_dates = null;
		return;
	}
	const start = survey.start_date;
	survey.iteration_start_dates = Array.from(
		{ length: Math.min(count, MAX_ITERATION_COUNT) },
		(_, k) => start + k * every * DAY_MS,
	);
	if (count > 0 && (survey.current_iteration === null || survey.current_iteration === 0)) {
		survey.current_iteration = 1;
		survey.current_iteration_start_date = start;
	}
}

/** How many days a survey's response sampling schedule runs; null where it has none. */
function samplingDaysOf(survey: StoredSurvey): number | null {
	const type = survey.response_sampling_interval_type;
	const limit = survey.response_sampling_limit;
	if (
		type === null ||
		limit === 0 ||
		survey.response_sampling_start_date === null ||
		limit === null
	)
		return null;
	const interval = survey.response_sampling_interval ?? 0;
	const days = type === "day" ? interval : type === "week" ? interval * 7 : interval * 30;
	return days > 0 ? days : null;
}

/** `update_response_sampling_limits`: how many responses by each day, and to what share of people. */
function deriveSampling(survey: StoredSurvey): void {
	const days = samplingDaysOf(survey);
	const limit = survey.response_sampling_limit;
	const start = survey.response_sampling_start_date;
	if (days === null || limit === null || start === null) {
		survey.response_sampling_daily_limits = null;
		return;
	}
	const perDay = Math.floor(limit / days);
	const remaining = limit % days;
	const increment = 100 / days;
	const schedule: SamplingDay[] = [];
	let rollout = increment;
	let cumulative = 0;
	for (let day = 0; day < days; day++) {
		cumulative += perDay + (day < remaining ? 1 : 0);
		schedule.push({
			date: pythonIso(start + day * DAY_MS),
			daily_response_limit: cumulative,
			rollout_percentage: pythonRound(rollout, 2),
		});
		rollout += increment;
	}
	(schedule[schedule.length - 1] as SamplingDay).rollout_percentage = 100;
	survey.response_sampling_daily_limits = schedule;
}

/** `ensure_question_ids`: an id for each question without one. */
function deriveQuestionIds(survey: StoredSurvey, newId: () => string): void {
	for (const question of survey.questions ?? []) {
		if (!truthy(question.id)) question.id = newId();
	}
}

// ---------------------------------------------------------------------------
// Its flags.

/** Whether its flags are on: started, not stopped, not archived (`_should_survey_flags_be_active`). */
export function surveyRunning(survey: StoredSurvey): boolean {
	return survey.start_date !== null && survey.end_date === null && !survey.archived;
}

/** Whose answers a person property records: the survey, or its iteration. */
function surveyKey(survey: StoredSurvey): string {
	return survey.iteration_count !== null && survey.iteration_count > 0
		? `${survey.id}/${survey.current_iteration || 1}`
		: survey.id;
}

const notSet = (key: string) => ({
	key,
	type: "person",
	value: "is_not_set",
	operator: "is_not_set",
});

/**
 * The internal flag, as `_add_user_survey_interacted_filters` writes it: on
 * for whoever has neither dismissed nor answered it, and with a wait period,
 * whoever has not seen a survey within it — a rule each for never and for
 * long ago.
 */
export function internalFlagFilters(survey: StoredSurvey): Json {
	const key = surveyKey(survey);
	const base = [notSet(`${SURVEY_DISMISSED}/${key}`), notSet(`${SURVEY_RESPONDED}/${key}`)];
	const wait = isObject(survey.conditions) ? survey.conditions.seenSurveyWaitPeriodInDays : null;
	const groups =
		typeof wait === "number" && wait > 0
			? [
					[...base, notSet(LAST_SEEN_SURVEY_DATE)],
					[
						...base,
						{
							key: LAST_SEEN_SURVEY_DATE,
							type: "person",
							value: `${Math.trunc(wait)}d`,
							operator: "is_date_before",
						},
					],
				]
			: [base];
	return {
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules: groups.map((properties) => ({
			rule_type: "targeted_release",
			targeting: { properties },
			value: true,
		})),
	};
}

/** The sampling flag as PostHog makes it: everyone, until the daily task narrows it. */
export function samplingFlagFilters(): Json {
	return {
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules: [
			{
				rule_type: "percentage_rollout",
				targeting: { properties: [] },
				value: true,
				rollout_percentage: 100,
				on_rollout_miss: "continue",
				assignment_algorithm: "sha1_60_v1",
			},
		],
	};
}

/** A value with its objects' keys in order, so that two that say the same compare the same. */
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (!isObject(value)) return value;
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, canonical(value[key])]),
	);
}

/** A flag's rules as written, without the ids and seeds the server gives them. */
function rulesShape(filters: unknown): unknown {
	if (!isObject(filters)) return filters;
	const rules = Array.isArray(filters.rules) ? filters.rules : [];
	return canonical({
		...filters,
		rules: rules.map((rule) => {
			if (!isObject(rule)) return rule;
			const { id: _id, seed: _seed, ...rest } = rule;
			return rest;
		}),
	});
}

/** Whether two configs say the same, ids and seeds aside. */
function sameRules(a: unknown, b: unknown): boolean {
	return JSON.stringify(rulesShape(a)) === JSON.stringify(rulesShape(b));
}

/** A flag the survey writes: made, changed or deleted with it. */
export type FlagWrite =
	| { op: "create"; role: SurveyFlagRole; key: string; fields: FlagFields }
	| { op: "update"; id: number; fields: FlagFields }
	| { op: "delete"; id: number };

export type SurveyFlagRole = "targeting" | "internal" | "sampling";

/** The survey's field a flag of each role is kept in. */
export const ROLE_FIELDS = {
	targeting: "targeting_flag_id",
	internal: "internal_targeting_flag_id",
	sampling: "internal_response_sampling_flag_id",
} as const satisfies Record<SurveyFlagRole, keyof StoredSurvey>;

/** A write, planned: the survey as it will be kept, and its flags' writes. */
export interface SurveyPlan {
	survey: StoredSurvey;
	flags: FlagWrite[];
}

export interface SurveyIds {
	/** The id of a survey being made. */
	survey: string;
	/** A question's id. */
	question: () => string;
	/** A new flag's key: `survey-targeting-` and ten hex digits. */
	flagKey: () => string;
}

/** Ten hex digits, as PostHog's `generate("1234567890abcdef", 10)`. */
export function randomHex(length = 10): string {
	const bytes = crypto.getRandomValues(new Uint8Array(length));
	return Array.from(bytes, (byte) => "0123456789abcdef"[byte % 16]).join("");
}

/** A time-ordered UUID (version 7): milliseconds first, then random bits. */
export function uuidV7(now = Date.now()): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	let ms = now;
	for (let i = 5; i >= 0; i--) {
		bytes[i] = ms % 256;
		ms = Math.floor(ms / 256);
	}
	bytes[6] = ((bytes[6] as number) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const surveyFlagKey = () => `${SURVEY_FLAG_PREFIX}${randomHex()}`;

/** A new survey's fields, as PostHog's model fills them. */
function newSurvey(id: string, by: string, now: number): StoredSurvey {
	return {
		id,
		name: "",
		description: "",
		type: "popover",
		schedule: "once",
		linked_flag_id: null,
		targeting_flag_id: null,
		internal_targeting_flag_id: null,
		internal_response_sampling_flag_id: null,
		questions: null,
		conditions: null,
		appearance: null,
		start_date: null,
		end_date: null,
		archived: false,
		responses_limit: null,
		iteration_count: null,
		iteration_frequency_days: null,
		iteration_start_dates: null,
		current_iteration: null,
		current_iteration_start_date: null,
		response_sampling_start_date: null,
		response_sampling_interval_type: "week",
		response_sampling_interval: null,
		response_sampling_limit: null,
		response_sampling_daily_limits: null,
		enable_partial_responses: false,
		enable_iframe_embedding: false,
		base_language: DEFAULT_BASE_LANGUAGE,
		translations: null,
		form_content: null,
		actions: [],
		created_at: now,
		updated_at: now,
		created_by: by,
	};
}

/** The actions `conditions.actions.values` names that the project has, by id. */
function actionsNamed(conditions: Json | null, actions: readonly StoredAction[]): number[] {
	const named =
		isObject(conditions) && isObject(conditions.actions) ? conditions.actions.values : [];
	if (!Array.isArray(named) || named.length === 0) return [];
	const ids = new Set(named.map((value) => (isObject(value) ? value.id : undefined)));
	return actions.filter((action) => ids.has(action.id)).map((action) => action.id);
}

export type SurveyRefusal = { status: 400; problems: Problem[] } | { status: 409; detail: string };

export interface PlanContext extends SurveyState {
	actions: readonly StoredAction[];
	/** Who is writing: a token id, or `admin`. */
	by: string;
	ids: SurveyIds;
}

/**
 * A create or a change, planned: checked as PostHog checks it, merged into
 * the survey, derived as PostHog's model derives, and its flags' writes.
 */
export function planSurvey(
	fields: SurveyFields,
	ctx: PlanContext,
): { plan: SurveyPlan } | { refused: SurveyRefusal } {
	const { current, now } = ctx;
	const refused = (problems: Problem[]) => ({ refused: { status: 400 as const, problems } });
	const fieldCheck = checkFields(fields, current);
	if ("problems" in fieldCheck) return refused(fieldCheck.problems);
	const { checked } = fieldCheck;
	const whole = checkWhole(fields, checked, ctx);
	if (whole) return refused([whole]);

	// `_reconcile_schedule_with_iterations`: iterations alone make it recur, and a
	// schedule that does not recur has none.
	const sent = { ...fields };
	let schedule = Object.hasOwn(checked, "schedule") ? checked.schedule : undefined;
	if (
		(schedule === null || schedule === undefined) &&
		truthy(sent.iteration_count) &&
		truthy(sent.iteration_frequency_days)
	) {
		schedule = "recurring";
	} else if (Object.hasOwn(checked, "schedule") && schedule !== "recurring") {
		sent.iteration_count = null;
		sent.iteration_frequency_days = null;
	}

	if (current) {
		const count = sent.iteration_count;
		if (
			current.current_iteration !== null &&
			count !== null &&
			count !== undefined &&
			current.current_iteration > count &&
			count > 0
		) {
			return refused([
				problem(
					"iteration_count",
					`Cannot change survey recurrence to ${count}, should be at least ${current.current_iteration}`,
				),
			]);
		}
	}

	const survey: StoredSurvey = current
		? structuredClone(current)
		: newSurvey(ctx.ids.survey, ctx.by, now);
	survey.updated_at = now;
	const set = <K extends keyof StoredSurvey>(key: K, value: StoredSurvey[K] | undefined) => {
		if (value !== undefined) survey[key] = value;
	};
	set("name", sent.name);
	set("description", sent.description);
	set("type", sent.type);
	if (schedule !== undefined) survey.schedule = schedule;
	set("linked_flag_id", sent.linked_flag_id);
	set("questions", checked.questions);
	set("conditions", checked.conditions);
	set("appearance", checked.appearance);
	set("start_date", sent.start_date);
	set("end_date", sent.end_date);
	set("archived", sent.archived);
	set("responses_limit", sent.responses_limit);
	set("current_iteration", sent.current_iteration);
	set("current_iteration_start_date", sent.current_iteration_start_date);
	set("response_sampling_start_date", sent.response_sampling_start_date);
	set("response_sampling_interval_type", sent.response_sampling_interval_type);
	set("response_sampling_interval", sent.response_sampling_interval);
	set("response_sampling_limit", sent.response_sampling_limit);
	set("enable_partial_responses", sent.enable_partial_responses);
	if (sent.enable_iframe_embedding !== undefined) {
		survey.enable_iframe_embedding = sent.enable_iframe_embedding === true;
	}
	set("base_language", checked.base_language);
	set("translations", checked.translations);
	set("form_content", checked.form_content);
	if (current) {
		// A change that names a count sets the frequency with it, unset where it names none.
		if (sent.iteration_count !== null && sent.iteration_count !== undefined) {
			survey.iteration_count = sent.iteration_count;
			survey.iteration_frequency_days = sent.iteration_frequency_days ?? null;
		} else {
			set("iteration_count", sent.iteration_count);
			set("iteration_frequency_days", sent.iteration_frequency_days);
		}
	} else {
		set("iteration_count", sent.iteration_count);
		set("iteration_frequency_days", sent.iteration_frequency_days);
	}

	deriveIterations(survey);
	// Bounded before it is worked out, a day at a time (`MAX_SAMPLING_DAYS`).
	const samplingDays = samplingDaysOf(survey);
	if (samplingDays !== null && samplingDays > MAX_SAMPLING_DAYS) {
		return refused([
			problem(
				"response_sampling_interval",
				`Response sampling must run at most ${MAX_SAMPLING_DAYS} days: this interval makes ${samplingDays}.`,
				"limit_exceeded",
			),
		]);
	}
	deriveSampling(survey);
	deriveQuestionIds(survey, ctx.ids.question);
	if (checked.conditions !== undefined)
		survey.actions = actionsNamed(survey.conditions, ctx.actions);

	const flags = flagWrites(survey, current, sent, checked, ctx);
	return { plan: { survey, flags } };
}

/**
 * The writes a survey's flags take: the targeting flag made, changed,
 * replaced or removed as its filters say; every flag it owns on while it
 * runs, off otherwise; the internal flag kept for its current iteration and
 * wait period; and a sampling flag once it samples.
 */
function flagWrites(
	survey: StoredSurvey,
	current: StoredSurvey | null,
	sent: SurveyFields,
	checked: Checked,
	ctx: PlanContext,
): FlagWrite[] {
	const writes: FlagWrite[] = [];
	const flagById = (id: number | null) =>
		id === null ? null : (ctx.flags.find((flag) => flag.id === id) ?? null);
	const running = surveyRunning(survey);
	const name = `Targeting flag for survey ${survey.name}`;

	if (sent.targeting_flag_id !== undefined && truthy(sent.targeting_flag_id)) {
		survey.targeting_flag_id = sent.targeting_flag_id;
	}
	if (current && sent.remove_targeting_flag === true && current.targeting_flag_id !== null) {
		if (flagById(current.targeting_flag_id)) {
			writes.push({ op: "delete", id: current.targeting_flag_id });
		}
		survey.targeting_flag_id = null;
	}
	const filters = checked.targeting_flag_filters;
	let targeting = flagById(survey.targeting_flag_id);
	if (filters && truthy(filters)) {
		if (targeting) {
			writes.push({
				op: "update",
				id: targeting.id,
				fields: { filters: { ...targeting.filters, ...filters }, active: running },
			});
		} else {
			writes.push({
				op: "create",
				role: "targeting",
				key: ctx.ids.flagKey(),
				fields: { name, filters, active: running },
			});
			survey.targeting_flag_id = null;
		}
		targeting = null;
	}
	if (targeting && targeting.active !== running) {
		writes.push({ op: "update", id: targeting.id, fields: { active: running } });
	}

	const internal = flagById(survey.internal_targeting_flag_id);
	const wanted = internalFlagFilters(survey);
	if (!internal) {
		writes.push({
			op: "create",
			role: "internal",
			key: `${ctx.ids.flagKey()}-custom`,
			fields: { name, filters: wanted, active: running },
		});
	} else if (!sameRules(internal.filters, wanted) || internal.active !== running) {
		writes.push({
			op: "update",
			id: internal.id,
			fields: {
				...(sameRules(internal.filters, wanted) ? {} : { filters: wanted }),
				active: running,
			},
		});
	}

	if (
		survey.response_sampling_daily_limits !== null &&
		!flagById(survey.internal_response_sampling_flag_id)
	) {
		writes.push({
			op: "create",
			role: "sampling",
			key: `${ctx.ids.flagKey()}-sampling`,
			fields: { name, filters: samplingFlagFilters(), active: survey.start_date !== null },
		});
	}
	return writes;
}

/**
 * `launch` and `stop` (`api/survey.py:2371-2467`): from now, refused for an
 * archived survey, and for a launch, one already over; nothing to do for
 * one already started or stopped. Its flags follow it, as every other
 * write's do.
 */
export function planLifecycle(
	current: StoredSurvey,
	change: "launch" | "stop",
	ctx: PlanContext,
): { plan: SurveyPlan } | { refused: SurveyRefusal } {
	const { now } = ctx;
	const refused = (detail: string, attr = "archived") => ({
		refused: { status: 400 as const, problems: [problem(attr, detail)] },
	});
	const survey = structuredClone(current);
	if (change === "launch") {
		if (current.archived) return refused("Cannot launch an archived survey. Unarchive it first.");
		if (current.end_date !== null && current.end_date <= now) {
			return refused(
				"Cannot launch a survey with end_date in the past. Extend the end_date first.",
				"end_date",
			);
		}
		if (current.start_date === null || current.start_date > now) {
			survey.start_date = now;
			survey.updated_at = now;
			deriveIterations(survey);
		}
	} else {
		if (current.archived) {
			return refused("Cannot stop an archived survey. Unarchive it first if needed.");
		}
		if (current.end_date === null || current.end_date > now) {
			survey.end_date = now;
			survey.updated_at = now;
		}
	}
	return { plan: { survey, flags: lifecycleWrites(survey, ctx.flags) } };
}

/** Each flag a survey owns turned on or off with it, the sampling flag aside, as PostHog's are. */
export function lifecycleWrites(survey: StoredSurvey, flags: readonly StoredFlag[]): FlagWrite[] {
	const running = surveyRunning(survey);
	const writes: FlagWrite[] = [];
	for (const id of [survey.targeting_flag_id, survey.internal_targeting_flag_id]) {
		const flag = id === null ? undefined : flags.find((one) => one.id === id);
		if (flag && flag.active !== running)
			writes.push({ op: "update", id: flag.id, fields: { active: running } });
	}
	return writes;
}

// ---------------------------------------------------------------------------
// What posthog-js reads: `/api/surveys`.

/** Whether posthog-js is sent it: running, in the app (`get_surveys_response`). */
export function servedToSdk(survey: StoredSurvey): boolean {
	return (
		!survey.archived &&
		survey.start_date !== null &&
		survey.end_date === null &&
		survey.type !== "external_survey"
	);
}

/** An action step as posthog-js matches one: PostHog's `ActionStepJSONSerializer`. */
export function actionStepJson(step: ActionStepFields) {
	return {
		event: step.event ?? null,
		properties: step.properties ?? null,
		selector: step.selector ?? null,
		selector_regex: selectorRegexOf(step.selector),
		tag_name: step.tag_name ?? null,
		text: step.text ?? null,
		text_matching: step.text_matching ?? null,
		href: step.href ?? null,
		href_matching: step.href_matching ?? null,
		url: step.url ?? null,
		url_matching: step.url_matching ?? null,
	};
}

/** PostHog's `get_selector_regex`: null for none, or one it cannot read. */
export function selectorRegexOf(selector: string | null | undefined): string | null {
	if (!selector) return null;
	try {
		return selectorRegex(parseSelector(selector, false)) || null;
	} catch {
		return null;
	}
}

/**
 * A survey's conditions as its readers see them: its actions in place of
 * what was written of them, in the form `action` gives each one.
 */
export function conditionsWithActions<T>(
	survey: StoredSurvey,
	actions: ReadonlyMap<number, StoredAction>,
	action: (one: StoredAction) => T,
): Json | null {
	if (!isObject(survey.conditions)) return survey.conditions;
	const linked = survey.actions
		.map((id) => actions.get(id))
		.filter((one): one is StoredAction => one !== undefined && !one.deleted);
	if (linked.length === 0) return survey.conditions;
	return { ...survey.conditions, actions: { values: linked.map(action) } };
}

/**
 * Translations as the SDK reads them (`get_survey_api_translations`): keys
 * that are languages, and not the base, normalized; at the survey's level,
 * only what posthog-js shows.
 */
function servedTranslations(
	translations: unknown,
	base: string,
	fields: readonly string[] | null,
): Record<string, Json> | null {
	if (!isObject(translations)) return null;
	const normalizedBase = normalizeLanguage(base || DEFAULT_BASE_LANGUAGE);
	const out: Record<string, Json> = {};
	for (const [raw, translation] of Object.entries(translations)) {
		if (!isObject(translation)) continue;
		const key = normalizeLanguage(raw);
		if (REJECTED_LANGUAGES.has(key) || !BCP47.test(key) || key === normalizedBase) continue;
		const kept = fields
			? Object.fromEntries(
					Object.entries(translation).filter(
						([field, value]) => fields.includes(field) && typeof value === "string",
					),
				)
			: translation;
		if (Object.keys(kept).length > 0) out[key] = kept;
	}
	return Object.keys(out).length > 0 ? out : null;
}

const SERVED_SURVEY_TRANSLATION_FIELDS = [
	"name",
	"thankYouMessageHeader",
	"thankYouMessageDescription",
	"thankYouMessageCloseButtonText",
];

/** A question as posthog-js reads it: no `isNpsQuestion`, its translations and link as served. */
function servedQuestion(question: Json, base: string): Json {
	const out: Json = { ...question };
	delete out.isNpsQuestion;
	if (isObject(question.translations)) {
		const translations = servedTranslations(question.translations, base, null);
		if (translations) {
			out.translations = Object.fromEntries(
				Object.entries(translations).map(([key, translation]) => {
					const kept = { ...translation };
					if (Object.hasOwn(kept, "link") && !servedLink(kept.link)) delete kept.link;
					return [key, kept];
				}),
			);
		} else delete out.translations;
	}
	if (Object.hasOwn(out, "link") && !servedLink(out.link)) delete out.link;
	return out;
}

/**
 * The surveys posthog-js reads from `/api/surveys`, as `SurveyAPISerializer`
 * gives each: running ones in the app, in the order they were launched.
 */
export function sdkSurveys(
	surveys: readonly StoredSurvey[],
	flags: readonly StoredFlag[],
	actions: readonly StoredAction[],
): Json[] {
	const keyOf = new Map(flags.map((flag) => [flag.id, flag.key]));
	const actionById = new Map(actions.map((action) => [action.id, action]));
	return surveys
		.filter(servedToSdk)
		.sort(
			(a, b) =>
				(a.start_date as number) - (b.start_date as number) ||
				a.created_at - b.created_at ||
				(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
		)
		.map((survey) => {
			const key = (id: number | null) => (id === null ? undefined : keyOf.get(id));
			const linked = key(survey.linked_flag_id);
			const targeting = key(survey.targeting_flag_id);
			const internal = key(survey.internal_targeting_flag_id);
			const translations = servedTranslations(
				survey.translations,
				survey.base_language,
				SERVED_SURVEY_TRANSLATION_FIELDS,
			);
			return {
				id: survey.id,
				name: survey.name,
				type: survey.type,
				...(linked === undefined ? {} : { linked_flag_key: linked }),
				...(targeting === undefined ? {} : { targeting_flag_key: targeting }),
				...(internal === undefined ? {} : { internal_targeting_flag_key: internal }),
				questions: Array.isArray(survey.questions)
					? survey.questions.map((question) => servedQuestion(question, survey.base_language))
					: survey.questions,
				conditions: conditionsWithActions(survey, actionById, (action) => ({
					id: action.id,
					name: action.name,
					steps: action.steps.map(actionStepJson),
				})),
				appearance: survey.appearance,
				start_date: drfIso(survey.start_date as number),
				end_date: null,
				current_iteration: survey.current_iteration,
				current_iteration_start_date:
					survey.current_iteration_start_date === null
						? null
						: drfIso(survey.current_iteration_start_date),
				schedule: survey.schedule,
				enable_partial_responses: survey.enable_partial_responses,
				...(translations ? { translations } : {}),
			};
		});
}
