/**
 * Surveys (API.md §5.19), held to PostHog's own tests of them at `6e7cc9f`:
 * `products/surveys/backend/api/test/test_survey.py`, but for what only
 * PostHog's Django has (activity log, access control, approvals, LLM
 * features, duplication across projects, white labelling as a paid feature).
 * Each test names the test it ports. A survey's targeting is a Rules v2
 * document here, where PostHog's is Rules v1, so each flag PostHog's test
 * reads is read as the rules it is; the rest is PostHog's to the word.
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import type { Answering } from "./question.ts";
import { choiceMap, surveyTick } from "./surveys.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };

type Json = Record<string, unknown>;

interface Answer {
	status: number;
	body: Json & { detail?: string; attr?: string };
}

/**
 * A project, asked through the API at `now`, which a test may move; with
 * the events `events` gives it, once its surveys are made, read by DuckDB.
 */
function project(now = "2026-01-01T00:00:00Z") {
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: Date.parse(now) };
	let engine: ReturnType<typeof madeEngine>["engine"] | undefined;
	const events = (made: Made[]) => {
		const built = madeEngine(made);
		cleanups.push(built.done);
		engine = built.engine;
	};
	const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{
				tokens,
				flags,
				now: () => clock.now,
				...(engine
					? { engine, build: { catalog: LOCAL_CATALOG, dialect: "duckdb" as const } }
					: {}),
			},
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: text ? JSON.parse(text) : {} };
	};
	const create = async (survey: Json) => {
		const made = await call("POST", "/v0/surveys", survey);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body as Json & { id: string };
	};
	const flag = async (id: number | undefined | null) => {
		if (id === undefined || id === null) return null;
		return (await flags.list()).flags.find((one) => one.id === id) ?? null;
	};
	/** PostHog's survey tasks, run at the clock's now, over the events given. */
	const tick = () =>
		surveyTick(
			flags,
			(): Answering => {
				if (!engine) throw new Error("no events given");
				return {
					engine,
					project: "test",
					now: () => clock.now,
					weekStart: "sunday",
					zone: "UTC",
					maxBytes: 1e15,
					build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				};
			},
			clock.now,
		);
	return { call, create, flags, flag, clock, events, tick };
}

const OPEN = [{ type: "open", question: "What do you think of the new notebooks feature?" }];

/** A survey's internal flag as PostHog writes it: Rules v2, a rule a group. */
function internalRules(key: string, waitDays?: number) {
	const base = [
		{
			key: `$survey_dismissed/${key}`,
			type: "person",
			value: "is_not_set",
			operator: "is_not_set",
		},
		{
			key: `$survey_responded/${key}`,
			type: "person",
			value: "is_not_set",
			operator: "is_not_set",
		},
	];
	const groups =
		waitDays === undefined
			? [base]
			: [
					[
						...base,
						{
							key: "$last_seen_survey_date",
							type: "person",
							value: "is_not_set",
							operator: "is_not_set",
						},
					],
					[
						...base,
						{
							key: "$last_seen_survey_date",
							type: "person",
							value: `${waitDays}d`,
							operator: "is_date_before",
						},
					],
				];
	return groups.map((properties) => ({
		rule_type: "targeted_release",
		targeting: { properties },
		value: true,
	}));
}

/** A flag's rules without the ids the server gives them. */
const rulesOf = (filters: unknown) =>
	((filters as { rules: Json[] }).rules ?? []).map(({ id: _id, seed: _seed, ...rule }) => rule);

/** Targeting for some people: Rules v2. */
const someone = (value = "a@b.com") => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "targeted_release",
			value: true,
			targeting: { properties: [{ key: "email", type: "person", value, operator: "exact" }] },
		},
	],
});

describe("making one: TestSurvey", () => {
	it("test_can_create_basic_survey, test_create_adds_user_interactivity_filters", async () => {
		const { create, flag, call } = project();
		const made = await create({
			name: "Notebooks beta release survey",
			description: "Get feedback on the new notebooks feature",
			type: "popover",
			questions: OPEN,
			targeting_flag_filters: null,
		});
		expect(made.name).toBe("Notebooks beta release survey");
		expect(made.description).toBe("Get feedback on the new notebooks feature");
		expect([made.type, made.schedule, made.enable_partial_responses]).toEqual([
			"popover",
			"once",
			false,
		]);
		const questions = made.questions as Json[];
		expect(questions).toEqual([{ id: questions[0]?.id, ...OPEN[0] }]);
		expect(typeof questions[0]?.id).toBe("string");
		expect(made.created_by).toBe("admin");
		const internal = made.internal_targeting_flag as Json;
		expect(internal.key).toMatch(/^survey-targeting-[0-9a-f]{10}-custom$/);
		expect(internal.name).toBe("Targeting flag for survey Notebooks beta release survey");
		expect(rulesOf(internal.filters)).toEqual(internalRules(made.id));
		expect(internal.active).toBe(false);
		// Launched, it goes on.
		const launched = await call("PATCH", `/v0/surveys/${made.id}`, {
			start_date: "2025-12-31T00:00:00Z",
		});
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		expect((await flag((internal as { id: number }).id))?.active).toBe(true);
	});

	it("test_can_list_surveys: a fresh survey, field for field", async () => {
		const { create, call } = project();
		await create({
			name: "Notebooks power users survey",
			type: "popover",
			description: "Make notebooks better",
			questions: [{ type: "open", question: "What would you want to improve from notebooks?" }],
		});
		const listed = await call("GET", "/v0/surveys");
		expect(listed.status).toBe(200);
		const [survey] = listed.body.surveys as Json[];
		expect(survey).toEqual({
			id: expect.any(String),
			name: "Notebooks power users survey",
			description: "Make notebooks better",
			type: "popover",
			schedule: "once",
			enable_iframe_embedding: false,
			enable_partial_responses: false,
			questions: [
				{
					id: expect.any(String),
					type: "open",
					question: "What would you want to improve from notebooks?",
				},
			],
			appearance: null,
			created_at: "2026-01-01T00:00:00Z",
			created_by: "admin",
			targeting_flag: null,
			base_language: "en",
			translations: null,
			internal_targeting_flag: expect.objectContaining({
				name: "Targeting flag for survey Notebooks power users survey",
				active: false,
			}),
			linked_flag: null,
			linked_flag_id: null,
			linked_insight_id: null,
			conditions: null,
			archived: false,
			start_date: null,
			end_date: null,
			responses_limit: null,
			feature_flag_keys: [
				{ key: "linked_flag_key", value: null },
				{ key: "targeting_flag_key", value: null },
				{
					key: "internal_targeting_flag_key",
					value: ((survey as Json).internal_targeting_flag as Json).key,
				},
				{ key: "internal_response_sampling_flag_key", value: null },
			],
			iteration_count: null,
			iteration_frequency_days: null,
			iteration_start_dates: [],
			current_iteration: null,
			current_iteration_start_date: null,
			response_sampling_start_date: null,
			response_sampling_interval_type: "week",
			response_sampling_interval: null,
			response_sampling_limit: null,
			response_sampling_daily_limits: null,
			form_content: null,
		});
	});

	it("test_questions_get_ids_when_creating_survey, test_custom_question_ids_accepted_when_creating_survey", async () => {
		const { create } = project();
		const made = await create({
			name: "Ids",
			type: "popover",
			questions: [
				{ type: "open", question: "One?" },
				{ type: "open", question: "Two?", id: "custom-id-2" },
			],
		});
		const questions = made.questions as Json[];
		expect(questions[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(questions[1]?.id).toBe("custom-id-2");
	});

	it("test_question_ids_preserved_when_updating_survey", async () => {
		const { create, call } = project();
		const made = await create({ name: "Ids", type: "popover", questions: OPEN });
		const kept = (made.questions as Json[])[0]?.id;
		const changed = await call("PATCH", `/v0/surveys/${made.id}`, {
			questions: [
				{ type: "open", question: "Kept?", id: kept },
				{ type: "open", question: "New?" },
			],
		});
		const questions = changed.body.questions as Json[];
		expect(questions[0]?.id).toBe(kept);
		expect(questions[1]?.id).not.toBe(kept);
		expect(questions[1]?.id).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("TestMultipleChoiceQuestions: test_create_survey_has_open_choice, test_create_survey_with_shuffle_options", async () => {
		const { create } = project();
		const made = await create({
			name: "Choices",
			type: "popover",
			questions: [
				{
					type: "multiple_choice",
					question: "What do you use?",
					choices: ["A", "B", "Other"],
					hasOpenChoice: true,
					shuffleOptions: true,
				},
			],
		});
		const [question] = made.questions as Json[];
		expect([question?.hasOpenChoice, question?.shuffleOptions]).toEqual([true, true]);
	});

	it("names: required, trimmed, at most 400 characters, and unique (test_updating_survey_name_validates)", async () => {
		const { create, call } = project();
		expect((await call("POST", "/v0/surveys", { type: "popover" })).status).toBe(400);
		expect((await call("POST", "/v0/surveys", { name: "   ", type: "popover" })).status).toBe(400);
		const first = await create({ name: "  First  ", type: "popover" });
		expect(first.name).toBe("First");
		const again = await call("POST", "/v0/surveys", { name: "First", type: "popover" });
		expect([again.status, again.body.detail, again.body.code]).toEqual([
			400,
			"There is already a survey with this name.",
			"not_unique",
		]);
		const second = await create({ name: "Second", type: "popover" });
		const renamed = await call("PATCH", `/v0/surveys/${second.id}`, { name: "First" });
		expect([renamed.status, renamed.body.detail]).toEqual([
			400,
			"There is already another survey with this name.",
		]);
		// Saving it with its own name is no clash.
		expect((await call("PATCH", `/v0/surveys/${first.id}`, { name: "First" })).status).toBe(200);
	});

	it("a type, one of PostHog's four", async () => {
		const { call } = project();
		expect((await call("POST", "/v0/surveys", { name: "x" })).status).toBe(400);
		expect((await call("POST", "/v0/surveys", { name: "x", type: "banner" })).status).toBe(400);
	});
});

describe("base language and translations: TestSurvey", () => {
	it("test_survey_defaults_to_english_base_language, test_can_set_non_english_base_language", async () => {
		const { create } = project();
		expect((await create({ name: "Survey", type: "popover", questions: OPEN })).base_language).toBe(
			"en",
		);
		const spanish = await create({
			name: "Encuesta",
			type: "popover",
			base_language: "es-MX",
			questions: [{ type: "open", question: "¿Cómo estás?" }],
			translations: { en: { name: "Survey" } },
		});
		expect(spanish.base_language).toBe("es-mx");
		expect(Object.keys(spanish.translations as Json)).toEqual(["en"]);
	});

	it("test_base_language_rejects_invalid_value", async () => {
		const { call } = project();
		const refused = await call("POST", "/v0/surveys", {
			name: "Survey",
			type: "popover",
			base_language: "english",
			questions: OPEN,
		});
		expect([refused.status, refused.body.attr, refused.body.detail]).toEqual([
			400,
			"base_language",
			"'english' is not a valid language code. Use BCP-47 codes like 'en', 'es', or 'es-MX'.",
		]);
		const sentinel = await call("POST", "/v0/surveys", {
			name: "Survey",
			type: "popover",
			base_language: "default",
		});
		expect(sentinel.body.detail).toBe(
			"'default' is not a valid language code. Use a BCP-47 code like 'en' or 'es'.",
		);
	});

	it("test_can_create_survey_with_translations", async () => {
		const { create } = project();
		const made = await create({
			name: "Customer feedback survey",
			description: "Help us improve",
			type: "popover",
			questions: [
				{
					type: "rating",
					question: "How satisfied are you?",
					description: "Please rate your experience",
					buttonText: "Submit",
					lowerBoundLabel: "Not satisfied",
					upperBoundLabel: "Very satisfied",
					translations: {
						es: {
							question: "¿Qué tan satisfecho estás?",
							description: "Por favor califica tu experiencia",
							buttonText: "Enviar",
							lowerBoundLabel: "No satisfecho",
							upperBoundLabel: "Muy satisfecho",
						},
						fr: { question: "Êtes-vous satisfait?", buttonText: "Soumettre" },
					},
				},
				{
					type: "multiple_choice",
					question: "What features do you use?",
					choices: ["Analytics", "Feature Flags"],
					translations: {
						es: { question: "¿Qué funciones usas?", choices: ["Analítica", "Feature Flags"] },
					},
				},
			],
			translations: {
				es: { name: "Encuesta de comentarios", description: "Ayúdanos a mejorar" },
				fr: { name: "Enquête de satisfaction" },
			},
		});
		const translations = made.translations as Record<string, Json>;
		expect(translations.es?.name).toBe("Encuesta de comentarios");
		expect(translations.fr?.name).toBe("Enquête de satisfaction");
		const questions = made.questions as Array<{ translations: Record<string, Json> }>;
		expect(questions[0]?.translations.es?.question).toBe("¿Qué tan satisfecho estás?");
		expect(questions[0]?.translations.fr?.question).toBe("Êtes-vous satisfait?");
		expect(questions[1]?.translations.es?.choices).toEqual(["Analítica", "Feature Flags"]);
	});

	it.each([
		["empty_string", "", false],
		["absent", undefined, false],
		["valid_url", "https://posthog.com/docs", true],
	])("test_link_question_translation_allows_empty_link: %s", async (_name, link, kept) => {
		const { create } = project();
		const translation: Json = { question: "Mira nuestra documentación" };
		if (link !== undefined) translation.link = link;
		const made = await create({
			name: "Link survey with translations",
			type: "popover",
			questions: [
				{
					type: "link",
					question: "Check out our docs",
					link: "https://posthog.com",
					translations: { es: translation },
				},
			],
		});
		const es = (made.questions as Array<{ translations: Record<string, Json> }>)[0]?.translations
			.es as Json;
		expect(es.question).toBe("Mira nuestra documentación");
		expect(Object.hasOwn(es, "link")).toBe(kept);
		if (kept) expect(es.link).toBe(link);
	});

	it("test_translation_language_codes_are_normalized", async () => {
		const { create } = project();
		const made = await create({
			name: "Customer feedback survey",
			type: "popover",
			questions: [
				{
					type: "single_choice",
					question: "How satisfied are you?",
					choices: ["Happy", "Unhappy"],
					translations: {
						"RO-ro": { question: "Cat de multumit esti?", choices: ["Multumit", "Nemultumit"] },
					},
				},
			],
			translations: { Ro_RO: { name: "Sondaj de feedback", thankYouMessageHeader: "Multumim!" } },
		});
		expect((made.translations as Record<string, Json>)["ro-ro"]?.name).toBe("Sondaj de feedback");
		const [question] = made.questions as Array<{ translations: Record<string, Json> }>;
		expect(question?.translations["ro-ro"]?.question).toBe("Cat de multumit esti?");
	});

	it.each([
		["default_sentinel", "default"],
		["language_name_alias", "english"],
		["empty_subtag", ""],
		["includes_invalid_chars", "en US"],
		["non_bcp47_word", "custom-customer-locale"],
	])("test_translation_rejects_invalid_language_codes: %s", async (_name, language) => {
		const { call } = project();
		const refused = await call("POST", "/v0/surveys", {
			name: "Survey",
			type: "popover",
			questions: [{ type: "open", question: "Question?" }],
			translations: { [language]: { name: "Translated" } },
		});
		expect(refused.status).toBe(400);
		expect(refused.body.detail?.toLowerCase()).toContain("translation");
	});

	it("test_translation_rejects_base_language_collision, test_translation_rejects_base_language_collision_in_question", async () => {
		const { call } = project();
		const survey = await call("POST", "/v0/surveys", {
			name: "Survey",
			type: "popover",
			base_language: "en",
			questions: [{ type: "open", question: "Question?" }],
			translations: { en: { name: "Translated" } },
		});
		expect(survey.status).toBe(400);
		expect(survey.body.detail?.toLowerCase()).toContain("base language");
		const question = await call("POST", "/v0/surveys", {
			name: "Survey",
			type: "popover",
			base_language: "es",
			questions: [
				{ type: "open", question: "¿Cómo estás?", translations: { ES: { question: "Hola" } } },
			],
		});
		expect(question.status).toBe(400);
		expect(question.body.detail).toBe(
			"Question 1 translation: 'ES' matches the survey's base language ('es'). The original text already covers this language — translate to a different language.",
		);
	});

	it("test_base_language_change_rejects_collision_with_existing_translation", async () => {
		const { create, call } = project();
		const made = await create({
			name: "Multi-language survey",
			type: "popover",
			questions: [{ type: "open", question: "Question?" }],
			translations: { fr: { name: "French" } },
		});
		const refused = await call("PATCH", `/v0/surveys/${made.id}`, { base_language: "fr" });
		expect([refused.status, refused.body.attr, refused.body.detail]).toEqual([
			400,
			"base_language",
			"'fr' already exists as a translation key on this survey. Remove the translation first, or pick a different base language.",
		]);
	});

	it("a translation it already has is kept as it was written, as PostHog keeps its legacy keys", async () => {
		const { create, call } = project();
		const made = await create({
			name: "Kept",
			type: "popover",
			translations: { es: { name: "Español" } },
		});
		// The base becomes Spanish while the Spanish translation is sent again: it is the survey's own.
		const changed = await call("PATCH", `/v0/surveys/${made.id}`, {
			base_language: "es",
			translations: { es: { name: "Otro" } },
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body.translations).toEqual({ es: { name: "Otro" } });
	});

	it("test_can_create_survey_without_translations, test_can_remove_survey_translations", async () => {
		const { create, call } = project();
		const made = await create({
			name: "Plain",
			type: "popover",
			questions: OPEN,
			translations: { es: { name: "Sencilla" } },
		});
		expect(Object.hasOwn((made.questions as Json[])[0] as Json, "translations")).toBe(false);
		const cleared = await call("PATCH", `/v0/surveys/${made.id}`, { translations: null });
		expect([cleared.status, cleared.body.translations]).toEqual([200, null]);
	});

	it("test_choices_array_length_mismatch_rejected", async () => {
		const { call } = project();
		const refused = await call("POST", "/v0/surveys", {
			name: "Mismatch",
			type: "popover",
			questions: [
				{
					type: "single_choice",
					question: "Pick one",
					choices: ["A", "B", "C"],
					translations: { es: { choices: ["Uno", "Dos"] } },
				},
			],
		});
		expect(refused.status).toBe(400);
		expect(refused.body.detail).toBe(
			"Question 1: Translation 'es' has 2 choices but question has 3 choices. Array lengths must match to avoid partial translations.",
		);
	});

	it("test_survey_level_translations_sanitize_html, test_inline_question_translations_sanitize_all_fields, test_question_fields_sanitize_all_top_level_translatable_fields", async () => {
		const { create } = project();
		const unsafe = (word: string) =>
			`<b>${word}</b><i>i</i><em>e</em><strong>s</strong><script>alert(1)</script>`;
		const clean = (word: string) => `<b>${word}</b><i>i</i><em>e</em><strong>s</strong>`;
		const made = await create({
			name: "Sanitized",
			type: "popover",
			questions: [
				{
					type: "single_choice",
					question: unsafe("q"),
					description: unsafe("d"),
					buttonText: unsafe("b"),
					lowerBoundLabel: unsafe("l"),
					upperBoundLabel: unsafe("u"),
					choices: [unsafe("c1"), "plain"],
					translations: {
						es: {
							question: unsafe("tq"),
							description: unsafe("td"),
							buttonText: unsafe("tb"),
							lowerBoundLabel: unsafe("tl"),
							upperBoundLabel: unsafe("tu"),
							choices: [unsafe("tc1"), "llano"],
						},
					},
				},
			],
			translations: {
				fr: {
					name: unsafe("n"),
					description: unsafe("d"),
					thankYouMessageHeader: unsafe("h"),
					thankYouMessageDescription: unsafe("td"),
					thankYouMessageCloseButtonText: unsafe("c"),
				},
			},
		});
		const [question] = made.questions as Json[];
		expect(question?.question).toBe(clean("q"));
		expect(question?.description).toBe(clean("d"));
		expect([question?.buttonText, question?.lowerBoundLabel, question?.upperBoundLabel]).toEqual([
			clean("b"),
			clean("l"),
			clean("u"),
		]);
		expect(question?.choices).toEqual([clean("c1"), "plain"]);
		const es = ((question as Json).translations as Record<string, Json>).es as Json;
		expect([
			es.question,
			es.description,
			es.buttonText,
			es.lowerBoundLabel,
			es.upperBoundLabel,
		]).toEqual([clean("tq"), clean("td"), clean("tb"), clean("tl"), clean("tu")]);
		expect(es.choices).toEqual([clean("tc1"), "llano"]);
		expect((made.translations as Record<string, Json>).fr).toEqual({
			name: clean("n"),
			description: clean("d"),
			thankYouMessageHeader: clean("h"),
			thankYouMessageDescription: clean("td"),
			thankYouMessageCloseButtonText: clean("c"),
		});
	});

	it("test_translated_link_validation", async () => {
		const { call } = project();
		const ask = (link: string) =>
			call("POST", "/v0/surveys", {
				name: "Links",
				type: "popover",
				questions: [
					{
						type: "link",
						question: "Docs",
						link: "https://posthog.com",
						translations: { es: { link } },
					},
				],
			});
		const ftp = await ask("ftp://example.com");
		expect([ftp.status, ftp.body.detail]).toEqual([
			400,
			"Link must be a URL with one of these schemes: [https, mailto]",
		]);
		const mailto = await ask("mailto:invalid");
		expect(mailto.body.detail).toBe(
			"Invalid mailto link. Please enter a valid mailto link (e.g., mailto:example@domain.com).",
		);
	});

	it("test_choices_translation_on_non_choice_question_silently_removed", async () => {
		const { create } = project();
		const made = await create({
			name: "Open",
			type: "popover",
			questions: [
				{
					type: "open",
					question: "Why?",
					translations: { es: { question: "¿Por qué?", choices: ["a", "b"] } },
				},
			],
		});
		const [question] = made.questions as Array<{ translations: Record<string, Json> }>;
		expect(question?.translations.es).toEqual({ question: "¿Por qué?" });
	});
});

describe("questions and appearance: TestSurveyQuestionValidation", () => {
	const ask = async (survey: Json) => {
		const { call } = project();
		return call("POST", "/v0/surveys", { name: "Checked", type: "popover", ...survey });
	};

	it("test_create_basic_survey_question_validation", async () => {
		const { create } = project();
		const made = await create({
			name: "Notebooks beta release survey",
			type: "popover",
			questions: [
				{
					type: "open",
					question: "What do you think of the new notebooks feature?",
					description: "<script>alert(0)</script>check?",
				},
				{
					type: "link",
					question: "<b>What do you think of the new notebooks feature?</b>",
					link: "https://posthog.com",
				},
			],
			appearance: {
				thankYouMessageHeader: "Thanks for your feedback!",
				thankYouMessageDescription:
					"<b>We'll use it to make notebooks better.<script>alert(0)</script>",
				backgroundColor: "#ffffff",
			},
		});
		const questions = made.questions as Json[];
		expect(questions[0]?.description).toBe("check?");
		expect(questions[1]?.question).toBe("<b>What do you think of the new notebooks feature?</b>");
		expect(made.appearance).toEqual({
			thankYouMessageHeader: "Thanks for your feedback!",
			thankYouMessageDescription: "<b>We'll use it to make notebooks better.</b>",
			backgroundColor: "#ffffff",
		});
	});

	it("test_create_survey_sanitizes_html_in_appearance_text", async () => {
		const { create } = project();
		const html = '<strong>Hi</strong><img src="invalid" onerror="void 0">';
		const fields = [
			"thankYouMessageHeader",
			"thankYouMessageDescription",
			"thankYouMessageCloseButtonText",
			"introScreenHeader",
			"introScreenDescription",
			"introScreenButtonText",
		];
		const made = await create({
			name: "Appearance",
			type: "popover",
			appearance: Object.fromEntries(fields.map((field) => [field, html])),
		});
		for (const field of fields) {
			expect((made.appearance as Json)[field]).toBe('<strong>Hi</strong><img src="invalid">');
		}
	});

	it.each([
		[
			"test_create_validate_link_url_scheme",
			"ftp://example.com",
			"Link must be a URL with one of these schemes: [https, mailto]",
		],
		[
			"test_create_validate_link_mailto",
			"mailto:@invalid",
			"Invalid mailto link. Please enter a valid mailto link (e.g., mailto:example@domain.com).",
		],
		[
			"test_update_validate_link_https_url",
			"https://#.com",
			"Invalid HTTPS URL. Please enter a valid HTTPS link.",
		],
	])("%s", async (_name, link, detail) => {
		const refused = await ask({ questions: [{ type: "link", question: "Go", link }] });
		expect([refused.status, refused.body.attr, refused.body.detail]).toEqual([
			400,
			"questions",
			detail,
		]);
	});

	it("test_cleaning_empty_questions", async () => {
		const { create } = project();
		const made = await create({
			name: "Empty",
			type: "popover",
			questions: [],
			appearance: { thankYouMessageHeader: " ", thankYouMessageDescription: "" },
		});
		expect(made.questions).toEqual([]);
		expect(made.appearance).toEqual({ thankYouMessageHeader: " ", thankYouMessageDescription: "" });
	});

	it.each([
		[
			"test_validate_thank_you_with_invalid_type",
			{ appearance: "invalid" },
			"appearance",
			"Appearance must be an object",
		],
		[
			"test_validate_question_with_missing_text",
			{ questions: [{ type: "open" }] },
			"questions",
			"Question text is required",
		],
		[
			"test_validate_malformed_questions",
			{ questions: "invalid" },
			"questions",
			"Questions must be a list of objects",
		],
		[
			"test_validate_malformed_questions_as_array_of_strings",
			{ questions: ["invalid"] },
			"questions",
			"Questions must be a list of objects",
		],
		[
			"test_validate_malformed_question_choices_as_string",
			{ questions: [{ type: "multiple_choice", question: "x", choices: "invalid" }] },
			"questions",
			"Question choices must be a list of strings",
		],
		[
			"test_validate_malformed_question_choices_as_array_of_empty_strings",
			{ questions: [{ type: "multiple_choice", question: "x", choices: ["", " "] }] },
			"questions",
			"Question choices cannot be empty",
		],
		[
			"question text must be a string",
			{ questions: [{ type: "open", question: 12 }] },
			"questions",
			"Question text must be a string",
		],
		[
			"test_validate_question_description_content_type",
			{ questions: [{ type: "open", question: "x", descriptionContentType: "text/html" }] },
			"questions",
			"Question descriptionContentType must be one of ['text', 'html']",
		],
		[
			"test_validate_validation_rules_invalid_type",
			{ questions: [{ type: "open", question: "x", validation: [{ type: "phone" }] }] },
			"questions",
			"Validation rule type must be one of: min_length, max_length, email",
		],
		[
			"test_validate_validation_rules_negative_value",
			{
				questions: [
					{ type: "open", question: "x", validation: [{ type: "min_length", value: -1 }] },
				],
			},
			"questions",
			"Validation rule value for min_length must be a positive integer",
		],
		[
			"test_validate_validation_rules_not_a_list",
			{ questions: [{ type: "open", question: "x", validation: "x" }] },
			"questions",
			"Question validation must be a list of validation rules",
		],
		[
			"test_validate_validation_rules_rule_not_object",
			{ questions: [{ type: "open", question: "x", validation: ["x"] }] },
			"questions",
			"Each validation rule must be an object",
		],
		[
			"test_validate_validation_rules_min_greater_than_max",
			{
				questions: [
					{
						type: "open",
						question: "x",
						validation: [
							{ type: "min_length", value: 10 },
							{ type: "max_length", value: 5 },
						],
					},
				],
			},
			"questions",
			"Minimum length cannot be greater than maximum length",
		],
		[
			"test_validate_thank_you_description_content_type",
			{ appearance: { thankYouMessageDescriptionContentType: "text/html" } },
			"appearance",
			"thankYouMessageDescriptionContentType must be one of ['text', 'html']",
		],
		[
			"test_validate_survey_popup_delay",
			{ appearance: { surveyPopupDelaySeconds: -100 } },
			"appearance",
			"Survey popup delay seconds must be a positive integer",
		],
		[
			"whiteLabel must be a boolean",
			{ appearance: { whiteLabel: "yes" } },
			"appearance",
			"whiteLabel must be a boolean",
		],
		[
			"conditions must be an object",
			{ conditions: [] },
			"conditions",
			"Conditions must be an object",
		],
		[
			"form_content must be an object",
			{ form_content: "x" },
			"form_content",
			"form_content must be an object",
		],
		[
			"test_structured_param_as_json_string_returns_400_not_500: targeting_flag_filters",
			{ targeting_flag_filters: '{"groups": []}' },
			"targeting_flag_filters",
			"targeting_flag_filters must be an object",
		],
		[
			"test_validate_schedule_on_create",
			{ schedule: "invalid_value" },
			"schedule",
			"Schedule must be one of: once, recurring, always",
		],
	])("%s", async (_name, survey, attr, detail) => {
		const refused = await ask(survey);
		expect([refused.status, refused.body.attr, refused.body.detail]).toEqual([400, attr, detail]);
	});

	it("test_create_survey_with_valid_validation_rules, test_create_survey_with_survey_popup_delay, test_create_survey_with_responses_limit, white labelling for anyone", async () => {
		const { create } = project();
		const rules = [
			{ type: "min_length", value: 5 },
			{ type: "max_length", value: 100 },
			{ type: "email", errorMessage: "An email, please" },
		];
		const made = await create({
			name: "Valid",
			type: "popover",
			questions: [
				{ type: "open", question: "x", validation: rules, descriptionContentType: "html" },
			],
			appearance: {
				surveyPopupDelaySeconds: 6000,
				thankYouMessageDescriptionContentType: "html",
				whiteLabel: true,
			},
			responses_limit: 228,
		});
		expect((made.questions as Json[])[0]?.validation).toEqual(rules);
		expect((made.appearance as Json).surveyPopupDelaySeconds).toBe(6000);
		expect(made.responses_limit).toBe(228);
	});

	it("test_validate_shuffling_with_branching_on_create, on_update, test_shuffling_without_branching_is_allowed, test_branching_without_shuffling_is_allowed", async () => {
		const { call, create } = project();
		const branching = [
			{ type: "open", question: "One", branching: { type: "end" } },
			{ type: "open", question: "Two" },
		];
		const detail =
			"Question shuffling and question branching cannot be used together. Please disable one of these features.";
		const refused = await call("POST", "/v0/surveys", {
			name: "Both",
			type: "popover",
			questions: branching,
			appearance: { shuffleQuestions: true },
		});
		expect([refused.status, refused.body.detail]).toEqual([400, detail]);
		const branched = await create({ name: "Branched", type: "popover", questions: branching });
		const shuffled = await call("PATCH", `/v0/surveys/${branched.id}`, {
			appearance: { shuffleQuestions: true },
		});
		expect([shuffled.status, shuffled.body.detail]).toEqual([400, detail]);
		const plain = await create({
			name: "Shuffled",
			type: "popover",
			questions: [{ type: "open", question: "One" }],
			appearance: { shuffleQuestions: true },
		});
		const branchedLater = await call("PATCH", `/v0/surveys/${plain.id}`, { questions: branching });
		expect([branchedLater.status, branchedLater.body.detail]).toEqual([400, detail]);
	});
});

describe("its flags: TestSurvey", () => {
	it("test_can_create_survey_with_linked_flag_and_targeting", async () => {
		const { create, call } = project();
		const notebooks = await call("POST", "/v0/flags", { key: "notebooks" });
		const made = await create({
			name: "Notebooks power users survey",
			type: "popover",
			questions: OPEN,
			linked_flag_id: (notebooks.body as { id: number }).id,
			targeting_flag_filters: someone("max@posthog.com"),
			conditions: { url: "https://app.posthog.com/notebooks" },
		});
		expect((made.linked_flag as Json).key).toBe("notebooks");
		expect(made.linked_flag_id).toBe((notebooks.body as { id: number }).id);
		const targeting = made.targeting_flag as Json;
		expect(targeting.key).toMatch(/^survey-targeting-[0-9a-f]{10}$/);
		expect(targeting.name).toBe("Targeting flag for survey Notebooks power users survey");
		expect(rulesOf(targeting.filters)).toEqual(rulesOf(someone("max@posthog.com")));
		expect(made.conditions).toEqual({ url: "https://app.posthog.com/notebooks" });
		// Not launched: off, as every flag it owns is until it runs.
		expect(targeting.active).toBe(false);
	});

	it("test_can_create_survey_with_targeting_with_remove_parameter: a removal on a new survey is nothing", async () => {
		const { create } = project();
		const made = await create({
			name: "Removed?",
			type: "popover",
			targeting_flag_filters: someone(),
			remove_targeting_flag: false,
		});
		expect(made.targeting_flag).not.toBeNull();
	});

	it("test_updating_survey_with_targeting_creates_or_updates_targeting_flag", async () => {
		const { create, call } = project();
		const made = await create({ name: "Targeted later", type: "popover" });
		const first = await call("PATCH", `/v0/surveys/${made.id}`, {
			targeting_flag_filters: someone("one@x.com"),
		});
		const targeting = first.body.targeting_flag as Json & { id: number };
		expect(rulesOf(targeting.filters)).toEqual(rulesOf(someone("one@x.com")));
		const second = await call("PATCH", `/v0/surveys/${made.id}`, {
			targeting_flag_filters: someone("two@x.com"),
		});
		const changed = second.body.targeting_flag as Json & { id: number };
		// The same flag, its rules replaced.
		expect(changed.id).toBe(targeting.id);
		expect(rulesOf(changed.filters)).toEqual(rulesOf(someone("two@x.com")));
	});

	it("test_updating_survey_to_send_none_targeting_doesnt_delete_targeting_flag, test_updating_survey_other_props_doesnt_delete_targeting_flag", async () => {
		const { create, call } = project();
		const made = await create({ name: "Kept", type: "popover", targeting_flag_filters: someone() });
		const id = (made.targeting_flag as { id: number }).id;
		await call("PATCH", `/v0/surveys/${made.id}`, {
			name: "Renamed",
			targeting_flag_filters: null,
		});
		const after = await call("PATCH", `/v0/surveys/${made.id}`, {
			start_date: "2025-12-01T00:00:00Z",
		});
		expect((after.body.targeting_flag as { id: number }).id).toBe(id);
	});

	it("test_updating_survey_to_remove_targeting_deletes_targeting_flag", async () => {
		const { create, call, flags } = project();
		const made = await create({
			name: "Removed",
			type: "popover",
			targeting_flag_filters: someone(),
		});
		const key = (made.targeting_flag as { key: string }).key;
		const removed = await call("PATCH", `/v0/surveys/${made.id}`, { remove_targeting_flag: true });
		expect(removed.body.targeting_flag).toBeNull();
		expect(await flags.get(key)).toBeNull();
	});

	it("a removal and new filters in one change replace the flag", async () => {
		const { create, call } = project();
		const made = await create({
			name: "Replaced",
			type: "popover",
			targeting_flag_filters: someone(),
		});
		const before = made.targeting_flag as { id: number };
		const replaced = await call("PATCH", `/v0/surveys/${made.id}`, {
			remove_targeting_flag: true,
			targeting_flag_filters: someone("new@x.com"),
		});
		const after = replaced.body.targeting_flag as Json & { id: number };
		expect(after.id).not.toBe(before.id);
		expect(rulesOf(after.filters)).toEqual(rulesOf(someone("new@x.com")));
	});

	it("test_survey_targeting_flag_validation: targeting everyone is no targeting", async () => {
		const { call } = project();
		const everyone = (rules: Json[]) =>
			call("POST", "/v0/surveys", {
				name: `Everyone ${rules.length}`,
				type: "popover",
				targeting_flag_filters: { version: 2, return_type: "boolean", default_value: false, rules },
			});
		const anyone = { rule_type: "targeted_release", value: true, targeting: { properties: [] } };
		const all = {
			rule_type: "percentage_rollout",
			value: true,
			rollout_percentage: 100,
			on_rollout_miss: "continue",
			targeting: { properties: [] },
		};
		const detail =
			"Invalid operation: User targeting rolls out to everyone. If you want to roll out to everyone, delete this targeting";
		for (const rules of [
			[anyone],
			[someone().rules[0] as Json, anyone],
			[someone().rules[0] as Json, all],
		]) {
			const refused = await everyone(rules);
			expect([refused.status, refused.body.attr, refused.body.detail]).toEqual([
				400,
				"targeting_flag_filters",
				detail,
			]);
		}
		const some = await everyone([someone().rules[0] as Json, { ...all, rollout_percentage: 30 }]);
		expect(some.status, JSON.stringify(some.body)).toBe(201);
	});

	it.each(["regex", "not_regex"])(
		"test_survey_targeting_flag_rejects_invalid_regex: %s",
		async (operator) => {
			const { call } = project();
			const refused = await call("POST", "/v0/surveys", {
				name: "Regex",
				type: "popover",
				targeting_flag_filters: {
					...someone(),
					rules: [
						{
							rule_type: "targeted_release",
							value: true,
							targeting: {
								properties: [{ key: "email", type: "person", value: "[unclosed", operator }],
							},
						},
					],
				},
			});
			expect(refused.status).toBe(400);
			expect(refused.body.attr).toMatch(/^targeting_flag_filters\.rules\[0\]/);
		},
	);

	it("test_survey_targeting_flag_numeric_validation", async () => {
		const { create } = project();
		await create({
			name: "Numbers",
			type: "popover",
			targeting_flag_filters: {
				...someone(),
				rules: [
					{
						rule_type: "targeted_release",
						value: true,
						targeting: {
							properties: [{ key: "age", type: "person", value: "10", operator: "gt" }],
						},
					},
				],
			},
		});
	});

	it("test_deleting_survey_deletes_targeting_flag, test_deleting_survey_does_not_delete_linked_flag", async () => {
		const { create, call, flags } = project();
		const linked = await call("POST", "/v0/flags", { key: "linked" });
		const made = await create({
			name: "Deleted",
			type: "popover",
			linked_flag_id: (linked.body as { id: number }).id,
			targeting_flag_filters: someone(),
		});
		const targeting = (made.targeting_flag as { key: string }).key;
		const internal = (made.internal_targeting_flag as { key: string }).key;
		const deleted = await call("DELETE", `/v0/surveys/${made.id}`);
		expect(deleted.status).toBe(204);
		expect(await flags.get(targeting)).toBeNull();
		expect(await flags.get(internal)).toBeNull();
		expect(await flags.get("linked")).not.toBeNull();
		expect((await call("GET", `/v0/surveys/${made.id}`)).status).toBe(404);
	});

	it("test_inactive_surveys_disables_targeting_flag, test_inactive_surveys_disables_internal_targeting_flag, test_resuming_stopped_survey_reactivates_both_flags", async () => {
		const { create, call, flag } = project();
		const made = await create({
			name: "Lifecycle",
			type: "popover",
			targeting_flag_filters: someone(),
		});
		const ids = [
			(made.targeting_flag as { id: number }).id,
			(made.internal_targeting_flag as { id: number }).id,
		];
		const active = async () => Promise.all(ids.map(async (id) => (await flag(id))?.active));
		expect(await active()).toEqual([false, false]);
		await call("PATCH", `/v0/surveys/${made.id}`, { start_date: "2025-12-01T00:00:00Z" });
		expect(await active()).toEqual([true, true]);
		// Any end, even one still to come, turns them off.
		await call("PATCH", `/v0/surveys/${made.id}`, { end_date: "2027-01-01T00:00:00Z" });
		expect(await active()).toEqual([false, false]);
		await call("PATCH", `/v0/surveys/${made.id}`, { end_date: null });
		expect(await active()).toEqual([true, true]);
	});

	it("test_archiving_stopped_survey_disables_targeting_flag, test_unrelated_patch_to_stopped_survey_keeps_flags_inactive, test_archiving_running_survey_disables_targeting_flag, test_unarchiving_stopped_survey_keeps_flags_inactive", async () => {
		const { create, call, flag } = project();
		const made = await create({
			name: "Archived",
			type: "popover",
			targeting_flag_filters: someone(),
			start_date: "2025-12-01T00:00:00Z",
		});
		const ids = [
			(made.targeting_flag as { id: number }).id,
			(made.internal_targeting_flag as { id: number }).id,
		];
		const active = async () => Promise.all(ids.map(async (id) => (await flag(id))?.active));
		// Made running, its flags are on from the start, where PostHog's targeting flag waits.
		expect(await active()).toEqual([true, true]);
		await call("PATCH", `/v0/surveys/${made.id}`, { end_date: "2025-12-20T00:00:00Z" });
		await call("PATCH", `/v0/surveys/${made.id}`, { archived: true });
		expect(await active()).toEqual([false, false]);
		await call("PATCH", `/v0/surveys/${made.id}`, { name: "Archived, renamed" });
		expect(await active()).toEqual([false, false]);
		await call("PATCH", `/v0/surveys/${made.id}`, { archived: false });
		expect(await active()).toEqual([false, false]);
		const running = await create({
			name: "Running",
			type: "popover",
			targeting_flag_filters: someone(),
			start_date: "2025-12-01T00:00:00Z",
		});
		await call("PATCH", `/v0/surveys/${running.id}`, {
			archived: true,
			end_date: "2025-12-31T00:00:00Z",
		});
		expect(
			await Promise.all(
				[running.targeting_flag, running.internal_targeting_flag].map(
					async (one) => (await flag((one as { id: number }).id))?.active,
				),
			),
		).toEqual([false, false]);
	});

	it("test_survey_with_wait_period_creates_targeting_flag_with_last_seen_date_check, test_survey_without_wait_period_has_single_group_targeting_flag, test_updating_survey_wait_period_updates_targeting_flag", async () => {
		const { create, call } = project();
		const waits = await create({
			name: "Waits",
			type: "popover",
			conditions: { seenSurveyWaitPeriodInDays: 7 },
		});
		expect(rulesOf((waits.internal_targeting_flag as Json).filters)).toEqual(
			internalRules(waits.id, 7),
		);
		const plain = await create({
			name: "Plain",
			type: "popover",
			conditions: { url: "https://example.com" },
		});
		expect(rulesOf((plain.internal_targeting_flag as Json).filters)).toEqual(
			internalRules(plain.id),
		);
		const changed = await call("PATCH", `/v0/surveys/${plain.id}`, {
			conditions: { seenSurveyWaitPeriodInDays: 14 },
		});
		expect(rulesOf((changed.body.internal_targeting_flag as Json).filters)).toEqual(
			internalRules(plain.id, 14),
		);
	});

	it("test_adding_iterations_to_existing_survey_updates_internal_targeting_flag", async () => {
		const { create, call } = project();
		const made = await create({ name: "Iterations later", type: "popover", questions: OPEN });
		expect(rulesOf((made.internal_targeting_flag as Json).filters)).toEqual(internalRules(made.id));
		const changed = await call("PATCH", `/v0/surveys/${made.id}`, {
			start_date: "2025-12-31T00:00:00Z",
			iteration_count: 3,
			iteration_frequency_days: 30,
		});
		expect(changed.body.current_iteration).toBe(1);
		expect(rulesOf((changed.body.internal_targeting_flag as Json).filters)).toEqual(
			internalRules(`${made.id}/1`),
		);
	});

	it("test_used_in_survey_is_populated_correctly_for_feature_flag_list: a survey's own flags are not listed", async () => {
		const { create, call } = project();
		const linked = await call("POST", "/v0/flags", { key: "linked" });
		await create({
			name: "One",
			type: "popover",
			linked_flag_id: (linked.body as { id: number }).id,
			targeting_flag_filters: someone(),
		});
		await create({
			name: "Two",
			type: "popover",
			linked_flag_id: (linked.body as { id: number }).id,
		});
		const listed = await call("GET", "/v0/flags");
		expect((listed.body.flags as Json[]).map((flag) => flag.key)).toEqual(["linked"]);
	});

	it("test_creating_survey_with_nonexistent_linked_flag_returns_400, targeting flag, insight", async () => {
		const { call } = project();
		const linked = await call("POST", "/v0/surveys", {
			name: "x",
			type: "popover",
			linked_flag_id: 9999,
		});
		expect([linked.status, linked.body.detail]).toEqual([
			400,
			"Feature Flag with this ID does not exist",
		]);
		const targeting = await call("POST", "/v0/surveys", {
			name: "x",
			type: "popover",
			targeting_flag_id: 9999,
		});
		expect(targeting.body.detail).toBe("Targeting Feature Flag with this ID does not exist");
		const insight = await call("POST", "/v0/surveys", {
			name: "x",
			type: "popover",
			linked_insight_id: 1,
		});
		expect(insight.body.detail).toBe("Insight with this ID does not exist");
	});

	it("test_updating_survey_to_send_none_linked_flag_removes_linking", async () => {
		const { create, call, flags } = project();
		const linked = await call("POST", "/v0/flags", { key: "linked" });
		const made = await create({
			name: "Linked",
			type: "popover",
			linked_flag_id: (linked.body as { id: number }).id,
		});
		const unlinked = await call("PATCH", `/v0/surveys/${made.id}`, { linked_flag_id: null });
		expect([unlinked.body.linked_flag, unlinked.body.linked_flag_id]).toEqual([null, null]);
		expect(await flags.get("linked")).not.toBeNull();
	});

	it("a targeting flag another survey's, or nobody's, may be taken; one taken stays the survey's", async () => {
		const { create, call } = project();
		const own = await call("POST", "/v0/flags", { key: "audience", filters: someone() });
		const made = await create({
			name: "Adopts",
			type: "popover",
			targeting_flag_id: (own.body as { id: number }).id,
			start_date: "2025-12-01T00:00:00Z",
		});
		expect((made.targeting_flag as Json).key).toBe("audience");
		// It is the survey's now: on while it runs, and out of the list.
		expect((made.targeting_flag as Json).active).toBe(true);
		expect((await call("GET", "/v0/flags")).body.flags).toEqual([]);
	});

	it("test_updating_survey_with_invalid_iteration_count_is_rejected", async () => {
		const { create, call } = project();
		const made = await create({ name: "Iterations", type: "popover" });
		const refused = await call("PATCH", `/v0/surveys/${made.id}`, { iteration_count: 501 });
		expect([refused.status, refused.body.attr]).toEqual([400, "iteration_count"]);
	});
});

describe("linked flag variants: TestSurveyStats", () => {
	const variants = {
		version: 2,
		return_type: "string",
		default_value: null,
		rules: [
			{
				rule_type: "experiment",
				experiment_id: 1,
				paused: false,
				rollout_percentage: 100,
				on_rollout_miss: "continue",
				variants: [
					{ key: "control", weight: 50, value: "control" },
					{ key: "treatment", weight: 50, value: "treatment" },
				],
				targeting: { properties: [] },
			},
		],
	};

	it("test_create_survey_with_valid_linked_flag_variant, _any, test_update_survey_with_valid_linked_flag_variant", async () => {
		const { create, call } = project();
		const flag = await call("POST", "/v0/flags", { key: "split", filters: variants });
		expect(flag.status, JSON.stringify(flag.body)).toBe(201);
		const id = (flag.body as { id: number }).id;
		const made = await create({
			name: "Variant",
			type: "popover",
			linked_flag_id: id,
			conditions: { linkedFlagVariant: "control" },
		});
		expect((made.conditions as Json).linkedFlagVariant).toBe("control");
		await create({
			name: "Any",
			type: "popover",
			linked_flag_id: id,
			conditions: { linkedFlagVariant: "any" },
		});
		const changed = await call("PATCH", `/v0/surveys/${made.id}`, {
			linked_flag_id: id,
			conditions: { linkedFlagVariant: "treatment" },
		});
		expect(changed.status).toBe(200);
	});

	it("test_create_survey_with_invalid_linked_flag_variant, _no_variants, _without_flag_id", async () => {
		const { call } = project();
		const split = await call("POST", "/v0/flags", { key: "split", filters: variants });
		const plain = await call("POST", "/v0/flags", { key: "plain" });
		const unknown = await call("POST", "/v0/surveys", {
			name: "Unknown",
			type: "popover",
			linked_flag_id: (split.body as { id: number }).id,
			conditions: { linkedFlagVariant: "non_existent_variant" },
		});
		expect(unknown.body.detail).toBe(
			"Feature flag variant 'non_existent_variant' does not exist. Available variants: control, treatment",
		);
		const none = await call("POST", "/v0/surveys", {
			name: "None",
			type: "popover",
			linked_flag_id: (plain.body as { id: number }).id,
			conditions: { linkedFlagVariant: "control" },
		});
		expect(none.body.detail).toBe(
			"Feature flag variant 'control' specified but the linked feature flag has no variants",
		);
		const flagless = await call("POST", "/v0/surveys", {
			name: "Flagless",
			type: "popover",
			conditions: { linkedFlagVariant: "control" },
		});
		expect(flagless.body.detail).toBe(
			"linkedFlagVariant can only be used when a linked_flag_id is specified",
		);
	});
});

describe("actions: TestSurveyWithActions", () => {
	const action = async (call: ReturnType<typeof project>["call"], name: string) =>
		(
			await call("POST", "/v0/actions", {
				name,
				steps: [
					{
						event: "$pageview",
						properties: [{ key: "plan", value: "pro", operator: "exact", type: "event" }],
					},
				],
			})
		).body as { id: number };

	it("test_can_use_actions_with_properties, test_can_set_associated_actions, test_can_remove_associated_actions, test_can_clear_associated_actions", async () => {
		const { create, call } = project();
		const one = await action(call, "One");
		const two = await action(call, "Two");
		const made = await create({
			name: "Actions",
			type: "popover",
			conditions: {
				actions: {
					values: [
						{ id: one.id, name: "One" },
						{ id: two.id, name: "Two" },
					],
				},
			},
		});
		const values = ((made.conditions as Json).actions as { values: Json[] }).values;
		expect(values.map((value) => value.name)).toEqual(["One", "Two"]);
		expect(((values[0] as Json).steps as Json[])[0]?.properties).toEqual([
			{ key: "plan", value: "pro", operator: "exact", type: "event" },
		]);
		const fewer = await call("PATCH", `/v0/surveys/${made.id}`, {
			conditions: { actions: { values: [{ id: one.id, name: "One" }] } },
		});
		expect(((fewer.body.conditions as Json).actions as { values: Json[] }).values).toHaveLength(1);
		// A change that leaves conditions out keeps them, where PostHog's drops the actions.
		const renamed = await call("PATCH", `/v0/surveys/${made.id}`, { name: "Actions, renamed" });
		expect(((renamed.body.conditions as Json).actions as { values: Json[] }).values).toHaveLength(
			1,
		);
		const cleared = await call("PATCH", `/v0/surveys/${made.id}`, {
			conditions: { actions: { values: [] } },
		});
		expect((cleared.body.conditions as Json).actions).toEqual({ values: [] });
	});
});

describe("schedules and iterations: TestSurveysRecurringIterations", () => {
	const recurring = async () => {
		const { create, call, clock } = project("2024-05-22T14:40:09Z");
		const made = await create({
			name: "Recurring NPS Survey",
			type: "popover",
			questions: [{ type: "open", question: "What's a survey?" }],
			iteration_count: 2,
			iteration_frequency_days: 30,
		});
		expect([made.iteration_start_dates, made.current_iteration, made.schedule]).toEqual([
			null,
			null,
			"recurring",
		]);
		return { made, call, clock };
	};

	it("test_can_create_recurring_survey, test_iterations_always_start_from_start_date", async () => {
		const { made, call } = await recurring();
		const launched = await call("PATCH", `/v0/surveys/${made.id}`, {
			start_date: "2024-05-22T14:40:09Z",
			iteration_count: 2,
			iteration_frequency_days: 30,
		});
		expect(launched.body.iteration_start_dates).toEqual([
			"2024-05-22T14:40:09Z",
			"2024-06-21T14:40:09Z",
		]);
		expect(launched.body.current_iteration).toBe(1);
		const longer = await call("PATCH", `/v0/surveys/${made.id}`, {
			iteration_count: 4,
			iteration_frequency_days: 30,
		});
		expect((longer.body.iteration_start_dates as string[])[0]).toBe("2024-05-22T14:40:09Z");
		expect(longer.body.iteration_start_dates).toHaveLength(4);
	});

	it("test_can_create_and_launch_recurring_survey, test_can_set_internal_targeting_flag", async () => {
		const { made, call } = await recurring();
		const launched = await call("PATCH", `/v0/surveys/${made.id}`, {
			start_date: "2024-05-22T14:40:09Z",
		});
		expect(launched.body.iteration_start_dates).toHaveLength(2);
		expect(launched.body.current_iteration).toBe(1);
		expect(rulesOf((launched.body.internal_targeting_flag as Json).filters)).toEqual(
			internalRules(`${made.id}/1`),
		);
	});

	it("test_cannot_reduce_iterations_lt_current_iteration", async () => {
		const { made, call } = await recurring();
		await call("PATCH", `/v0/surveys/${made.id}`, { start_date: "2024-05-22T14:40:09Z" });
		await call("PATCH", `/v0/surveys/${made.id}`, { current_iteration: 2 });
		const refused = await call("PATCH", `/v0/surveys/${made.id}`, {
			iteration_count: 1,
			iteration_frequency_days: 30,
		});
		expect([refused.status, refused.body.detail]).toEqual([
			400,
			"Cannot change survey recurrence to 1, should be at least 2",
		]);
	});

	it.each([
		["once", "once"],
		["null", null],
	])(
		"test_switching_schedule_to_non_recurring_clears_iteration_fields: %s",
		async (_name, schedule) => {
			const { made, call } = await recurring();
			await call("PATCH", `/v0/surveys/${made.id}`, { start_date: "2024-05-22T14:40:09Z" });
			const changed = await call("PATCH", `/v0/surveys/${made.id}`, { schedule });
			expect([
				changed.body.schedule,
				changed.body.iteration_count,
				changed.body.iteration_frequency_days,
				changed.body.iteration_start_dates,
				changed.body.current_iteration,
			]).toEqual([schedule, null, null, [], null]);
		},
	);

	it.each([
		["omitted", {}],
		["null", { schedule: null }],
	])(
		"test_setting_iterations_without_a_schedule_marks_the_survey_recurring: %s",
		async (_name, sent) => {
			const { create } = project();
			const made = await create({
				name: "Recurs",
				type: "popover",
				iteration_count: 3,
				iteration_frequency_days: 7,
				...sent,
			});
			expect(made.schedule).toBe("recurring");
		},
	);

	it("test_can_turn_off_recurring_schedule, test_can_stop_and_resume_survey", async () => {
		const { made, call } = await recurring();
		await call("PATCH", `/v0/surveys/${made.id}`, { start_date: "2024-05-22T14:40:09Z" });
		const stopped = await call("PATCH", `/v0/surveys/${made.id}`, {
			end_date: "2024-07-01T00:00:00Z",
		});
		expect([stopped.body.iteration_start_dates, stopped.body.current_iteration]).toEqual([
			["2024-05-22T14:40:09Z", "2024-06-21T14:40:09Z"],
			1,
		]);
		const off = await call("PATCH", `/v0/surveys/${made.id}`, { iteration_count: 0 });
		expect([off.body.iteration_start_dates, off.body.current_iteration]).toEqual([[], null]);
	});
});

describe("response sampling: TestSurveyResponseSampling", () => {
	const sampled = async () => {
		const { create, call, flags } = project("2024-12-12T00:00:00Z");
		const made = await create({
			name: "Survey with adaptive response collection",
			type: "popover",
			questions: [{ type: "open", question: "What's a survey?" }],
			response_sampling_interval_type: "day",
			response_sampling_interval: 10,
			response_sampling_limit: 500,
			response_sampling_start_date: "2024-12-12T00:00:00Z",
		});
		return { made, call, flags };
	};

	it("test_can_create_survey_with_adaptive_responses", async () => {
		const { made } = await sampled();
		const schedule = made.response_sampling_daily_limits as Array<{
			date: string;
			daily_response_limit: number;
			rollout_percentage: number;
		}>;
		expect(schedule).toHaveLength(10);
		schedule.forEach((day, i) => {
			expect(day.daily_response_limit).toBe(50 * (i + 1));
			expect(day.rollout_percentage).toBe(10 * (i + 1));
		});
		expect(schedule[0]?.date).toBe("2024-12-12T00:00:00+00:00");
	});

	it("test_can_remove_adaptive_response_sampling", async () => {
		const { made, call } = await sampled();
		const removed = await call("PATCH", `/v0/surveys/${made.id}`, {
			start_date: "2024-12-11T00:00:00Z",
			response_sampling_interval_type: null,
			response_sampling_interval: null,
			response_sampling_limit: null,
			response_sampling_start_date: null,
		});
		expect(removed.body.response_sampling_daily_limits).toBeNull();
	});

	it("test_can_create_targeting_flag_if_does_not_exist", async () => {
		const { made, flags } = await sampled();
		const key = (made.feature_flag_keys as Array<{ key: string; value: string | null }>).find(
			(one) => one.key === "internal_response_sampling_flag_key",
		)?.value as string;
		expect(key).toMatch(/^survey-targeting-[0-9a-f]{10}-sampling$/);
		// Everyone, as PostHog's one group at 100%.
		const sampling = await flags.get(key);
		expect(rulesOf(sampling?.filters)).toEqual([
			{
				rule_type: "percentage_rollout",
				targeting: { properties: [] },
				value: true,
				rollout_percentage: 100,
				on_rollout_miss: "continue",
				assignment_algorithm: "sha1_60_v1",
			},
		]);
		expect(sampling?.active).toBe(false);
	});

	it("start dates before today are refused, and a limit needs a start", async () => {
		const { call } = project("2024-12-12T10:00:00Z");
		const past = await call("POST", "/v0/surveys", {
			name: "Past",
			type: "popover",
			response_sampling_start_date: "2024-12-11T00:00:00Z",
		});
		expect([past.status, past.body.attr, past.body.detail]).toEqual([
			400,
			"response_sampling_start_date",
			"Response sampling start date must be today or a future date in UTC. Got 2024-12-11 00:00:00+00:00 when current time is 2024-12-12 00:00:00+00:00",
		]);
		const unstarted = await call("POST", "/v0/surveys", {
			name: "Unstarted",
			type: "popover",
			response_sampling_interval: 5,
			response_sampling_limit: 10,
		});
		expect(unstarted.body.detail).toBe(
			"Response sampling start date should be set if response_sampling_start_date is not zero.",
		);
		const zero = await call("POST", "/v0/surveys", {
			name: "Zero",
			type: "popover",
			response_sampling_interval: 0,
		});
		expect(zero.body.detail).toBe("Response sampling interval must be greater than 0.");
	});

	it("refuses a schedule past 10,000 days before working it out, and takes one of 10,000", async () => {
		const { call } = project("2024-12-12T10:00:00Z");
		const sampling = (type: string, interval: number) => ({
			name: `Sampled ${type} ${interval}`,
			type: "popover",
			response_sampling_interval_type: type,
			response_sampling_interval: interval,
			response_sampling_limit: 1_000_000,
			response_sampling_start_date: "2024-12-12T00:00:00Z",
		});
		const longest = await call("POST", "/v0/surveys", sampling("day", 10_000));
		expect(longest.status).toBe(201);
		expect(longest.body.response_sampling_daily_limits).toHaveLength(10_000);
		// A day more, or months that make more: refused, nothing worked out.
		for (const [type, interval, days] of [
			["day", 10_001, 10_001],
			["month", 334, 10_020],
			["week", 2_000_000_000, 14_000_000_000],
		] as const) {
			const refused = await call("POST", "/v0/surveys", sampling(type, interval));
			expect([refused.status, refused.body.code, refused.body.attr, refused.body.detail]).toEqual([
				400,
				"limit_exceeded",
				"response_sampling_interval",
				`Response sampling must run at most 10000 days: this interval makes ${days}.`,
			]);
		}
		// Past PostHog's positive integer, refused as its field refuses it, schedule or none.
		const unsampled = (interval: number) => ({
			...sampling("day", interval),
			name: `Unsampled ${interval}`,
			response_sampling_limit: 0,
		});
		expect((await call("POST", "/v0/surveys", unsampled(2_147_483_647))).status).toBe(201);
		const past = await call("POST", "/v0/surveys", unsampled(2_147_483_648));
		expect([past.status, past.body.attr]).toEqual([400, "response_sampling_interval"]);
	});
});

describe("external surveys: TestExternalSurveyValidation", () => {
	it("test_create_external_survey_with_prohibited_fields_returns_validation_error, test_external_survey_rejects_populated_conditions", async () => {
		const { call } = project();
		const flagged = await call("POST", "/v0/surveys", {
			name: "External",
			type: "external_survey",
			targeting_flag_filters: someone(),
		});
		expect([flagged.status, flagged.body.detail]).toEqual([
			400,
			"targeting_flag_filters is not allowed for external surveys",
		]);
		const conditioned = await call("POST", "/v0/surveys", {
			name: "External",
			type: "external_survey",
			conditions: { url: "https://x.com", actions: { values: [{ id: 1, name: "x" }] } },
		});
		expect(conditioned.body.detail).toBe(
			"The following condition fields are not allowed for external surveys: url, actions",
		);
		const delayed = await call("POST", "/v0/surveys", {
			name: "External",
			type: "external_survey",
			appearance: { surveyPopupDelaySeconds: 5 },
		});
		expect(delayed.body.detail).toBe("surveyPopupDelaySeconds is not allowed for external surveys");
	});

	it("test_create_external_survey_without_prohibited_fields_succeeds, test_external_survey_allows_empty_conditions, test_non_external_survey_preserves_fields", async () => {
		const { create } = project();
		await create({ name: "External", type: "external_survey", questions: OPEN });
		await create({
			name: "Empty",
			type: "external_survey",
			conditions: { url: null, actions: { values: [] }, events: { values: [] } },
		});
		const popover = await create({
			name: "Popover",
			type: "popover",
			conditions: { url: "https://x.com" },
			appearance: { surveyPopupDelaySeconds: 5 },
		});
		expect((popover.conditions as Json).url).toBe("https://x.com");
	});
});

describe("lists: TestSurvey, TestSurveyListTypeFilter", () => {
	it("test_search_survey_by_name, _by_description, _with_no_results, test_list_filter_by_search_relevance", async () => {
		const { create, call } = project();
		await create({ name: "Customer feedback survey", type: "popover" });
		await create({ name: "Marketing NPS", type: "popover", description: "quarterly" });
		await create({ name: "Unrelated thing", type: "popover" });
		const names = async (search: string) =>
			(
				(await call("GET", `/v0/surveys?search=${encodeURIComponent(search)}`)).body
					.surveys as Json[]
			).map((survey) => [survey.name, survey.search_match_type]);
		expect(await names("feedback")).toEqual([["Customer feedback survey", "exact"]]);
		expect(await names("feeback")).toEqual([["Customer feedback survey", "similar"]]);
		expect(await names("Marke")).toEqual([["Marketing NPS", "exact"]]);
		expect(await names("QUARTERLY")).toEqual([["Marketing NPS", "exact"]]);
		expect(await names("zzzzzz")).toEqual([]);
	});

	it.each(["", "   "])("test_list_filter_by_search_blank_returns_all: %j", async (search) => {
		const { create, call } = project();
		await create({ name: "One", type: "popover" });
		await create({ name: "Two", type: "popover" });
		const listed = await call("GET", `/v0/surveys?search=${encodeURIComponent(search)}`);
		expect((listed.body.surveys as Json[]).map((survey) => survey.search_match_type)).toEqual([
			undefined,
			undefined,
		]);
	});

	it("test_list_filter_by_search_enforces_length_cap", async () => {
		const { call } = project();
		expect((await call("GET", `/v0/surveys?search=${"a".repeat(200)}`)).status).toBe(200);
		const long = await call("GET", `/v0/surveys?search=${"a".repeat(201)}`);
		expect([long.status, long.body.attr, long.body.detail]).toEqual([
			400,
			"search",
			"Search query must be 200 characters or fewer.",
		]);
	});

	it("test_list_filter_by_search_matches_literal_substring_below_trigram_threshold", async () => {
		const { create, call } = project();
		await create({ name: "Survey for max@posthog.com", type: "popover" });
		const listed = await call("GET", "/v0/surveys?search=max%40posthog.com");
		expect((listed.body.surveys as Json[]).map((survey) => survey.search_match_type)).toEqual([
			"exact",
		]);
	});

	it("test_filter_by_type, test_filter_by_status, test_filter_by_ids, archived", async () => {
		const { create, call, clock } = project();
		const draft = await create({ name: "Draft", type: "popover" });
		clock.now += 1000;
		const running = await create({
			name: "Running",
			type: "widget",
			start_date: "2025-12-01T00:00:00Z",
		});
		clock.now += 1000;
		const complete = await create({
			name: "Complete",
			type: "api",
			start_date: "2025-12-01T00:00:00Z",
			end_date: "2025-12-10T00:00:00Z",
			archived: true,
		});
		const names = async (query: string) =>
			((await call("GET", `/v0/surveys?${query}`)).body.surveys as Json[]).map(
				(survey) => survey.name,
			);
		expect(await names("type=widget")).toEqual(["Running"]);
		expect(await names("status=draft")).toEqual(["Draft"]);
		expect(await names("status=running")).toEqual(["Running"]);
		expect(await names("status=complete")).toEqual(["Complete"]);
		expect(await names("archived=true")).toEqual(["Complete"]);
		expect(
			await names(`ids=${draft.id},${complete.id},00000000-0000-0000-0000-000000000000`),
		).toEqual(["Complete", "Draft"]);
		expect(await names("created_by=admin")).toEqual(["Complete", "Running", "Draft"]);
		void running;
	});
});

describe("launching and stopping: TestSurveyLifecycleActions", () => {
	it("test_launch_sets_start_date, test_launch_is_idempotent_when_already_launched, test_stop_sets_end_date, test_stop_is_idempotent_when_already_stopped", async () => {
		const { create, call, clock, flag } = project();
		const made = await create({
			name: "Lifecycle",
			type: "popover",
			targeting_flag_filters: someone(),
		});
		const launched = await call("POST", `/v0/surveys/${made.id}/launch`);
		expect([launched.status, launched.body.start_date]).toEqual([200, "2026-01-01T00:00:00Z"]);
		// Its flags go on with it, where PostHog's launch leaves them off.
		for (const owned of ["targeting_flag", "internal_targeting_flag"]) {
			expect((await flag((launched.body[owned] as { id: number }).id))?.active).toBe(true);
		}
		clock.now += 60_000;
		const again = await call("POST", `/v0/surveys/${made.id}/launch`);
		expect(again.body.start_date).toBe("2026-01-01T00:00:00Z");
		const stopped = await call("POST", `/v0/surveys/${made.id}/stop`);
		expect([stopped.status, stopped.body.end_date]).toEqual([200, "2026-01-01T00:01:00Z"]);
		expect((await flag((stopped.body.internal_targeting_flag as { id: number }).id))?.active).toBe(
			false,
		);
		clock.now += 60_000;
		expect((await call("POST", `/v0/surveys/${made.id}/stop`)).body.end_date).toBe(
			"2026-01-01T00:01:00Z",
		);
	});

	it("test_launch_rejects_archived_survey, test_launch_rejects_ended_survey, test_stop_rejects_archived_survey", async () => {
		const { create, call } = project();
		const archived = await create({ name: "Archived", type: "popover", archived: true });
		const launch = await call("POST", `/v0/surveys/${archived.id}/launch`);
		expect([launch.status, launch.body.detail]).toEqual([
			400,
			"Cannot launch an archived survey. Unarchive it first.",
		]);
		const stop = await call("POST", `/v0/surveys/${archived.id}/stop`);
		expect(stop.body.detail).toBe("Cannot stop an archived survey. Unarchive it first if needed.");
		const ended = await create({
			name: "Ended",
			type: "popover",
			start_date: "2025-12-01T00:00:00Z",
			end_date: "2025-12-02T00:00:00Z",
		});
		const relaunch = await call("POST", `/v0/surveys/${ended.id}/launch`);
		expect(relaunch.body.detail).toBe(
			"Cannot launch a survey with end_date in the past. Extend the end_date first.",
		);
	});
});

describe("question labels: TestSurveyQuestionLabels", () => {
	it("test_returns_question_labels_for_team_surveys, test_skips_questions_without_ids, test_returns_empty_for_team_without_surveys", async () => {
		const { create, call } = project();
		expect((await call("GET", "/v0/surveys/question_labels")).body).toEqual({ labels: [] });
		const made = await create({
			name: "NPS",
			type: "popover",
			questions: [
				{ type: "rating", question: "How likely to recommend?", id: "q-nps-score" },
				{ type: "open", question: "Why?", id: "q-why" },
			],
		});
		expect((await call("GET", "/v0/surveys/question_labels")).body).toEqual({
			labels: [
				{
					question_id: "q-nps-score",
					question_text: "How likely to recommend?",
					question_index: 0,
					survey_id: made.id,
					survey_name: "NPS",
				},
				{
					question_id: "q-why",
					question_text: "Why?",
					question_index: 1,
					survey_id: made.id,
					survey_name: "NPS",
				},
			],
		});
	});
});

describe("archived responses: TestSurveyResponseArchive", () => {
	it("test_archive_response, test_archive_response_idempotent, test_unarchive_response, test_unarchive_nonexistent_response, test_get_archived_response_uuids", async () => {
		const { create, call } = project();
		const made = await create({ name: "Archive", type: "popover" });
		const other = await create({ name: "Other", type: "popover" });
		const uuid = "0190e0ad-0000-7000-8000-000000000001";
		const path = `/v0/surveys/${made.id}/archived_responses`;
		expect((await call("GET", path)).body).toEqual({ response_uuids: [] });
		const archived = await call("POST", path, { response_uuid: uuid });
		expect([archived.status, archived.body]).toEqual([200, { response_uuids: [uuid] }]);
		expect((await call("POST", path, { response_uuid: uuid.toUpperCase() })).body).toEqual({
			response_uuids: [uuid],
		});
		await call("POST", `/v0/surveys/${other.id}/archived_responses`, {
			response_uuid: "0190e0ad-0000-7000-8000-000000000002",
		});
		expect((await call("GET", path)).body).toEqual({ response_uuids: [uuid] });
		const removed = await call("POST", `${path}/remove`, { response_uuid: uuid });
		expect([removed.status, removed.body]).toEqual([200, { response_uuids: [] }]);
		expect((await call("POST", `${path}/remove`, { response_uuid: uuid })).status).toBe(200);
	});

	it("test_archive_invalid_uuid_format, test_unarchive_invalid_uuid_format, an unknown survey", async () => {
		const { create, call } = project();
		const made = await create({ name: "Archive", type: "popover" });
		const bad = await call("POST", `/v0/surveys/${made.id}/archived_responses`, {
			response_uuid: "not-a-uuid",
		});
		expect([bad.status, bad.body.detail]).toEqual([400, "Invalid UUID format"]);
		const badRemove = await call("POST", `/v0/surveys/${made.id}/archived_responses/remove`, {
			response_uuid: "not-a-uuid",
		});
		expect(badRemove.body.detail).toBe("Invalid UUID format");
		const missing = await call(
			"POST",
			"/v0/surveys/00000000-0000-0000-0000-000000000000/archived_responses",
			{ response_uuid: "0190e0ad-0000-7000-8000-000000000001" },
		);
		expect(missing.status).toBe(404);
	});
});

// ---------------------------------------------------------------------------
// Results, from the events: DuckDB answers.

/** A survey event, as PostHog's tests make one with `_create_event`. */
const said = (
	person: string,
	event: string,
	at: string,
	properties: Json,
	extra: Partial<Made> = {},
): Made => ({ person, event, at, properties, ...extra });

describe.skipIf(!hasDuckDb())("responses count: TestResponsesCount", () => {
	it("test_responses_count, test_responses_count_only_after_first_survey_started", async () => {
		const counts = {
			"d63bb580-01af-4819-aae5-edcf7ef2044f": 3,
			"fe7c4b62-8fc9-401e-b483-e4ff98fd13d5": 6,
			"daed7689-d498-49fe-936f-e85554351b6c": 100,
		};
		const now = Date.parse("2024-05-01T14:40:09Z");
		const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();
		const made = Object.entries(counts).flatMap(([survey, count]) =>
			Array.from({ length: count }, () =>
				said("user", "survey sent", daysAgo(count), { $survey_id: survey }),
			),
		);
		const early = project("2024-05-01T14:40:09Z");
		await early.create({ name: "Earliest", type: "popover", start_date: daysAgo(101) });
		early.events(made);
		const all = await early.call("GET", "/v0/surveys/responses_count");
		expect([all.status, all.body]).toEqual([200, counts]);
		const late = project("2024-05-01T14:40:09Z");
		await late.create({ name: "Earliest", type: "popover", start_date: daysAgo(6) });
		late.events(made);
		expect((await late.call("GET", "/v0/surveys/responses_count")).body).toEqual({
			"d63bb580-01af-4819-aae5-edcf7ef2044f": 3,
			"fe7c4b62-8fc9-401e-b483-e4ff98fd13d5": 6,
		});
	});

	it("test_responses_count_zero_responses", async () => {
		const { call } = project();
		expect((await call("GET", "/v0/surveys/responses_count")).body).toEqual({});
	});

	it("test_responses_count_with_partial_responses", async () => {
		const p = project("2024-06-11T11:00:00Z");
		const one = await p.create({
			name: "One",
			type: "popover",
			start_date: "2024-06-10T11:00:00Z",
		});
		const two = "1d9f1b2e-0000-4000-8000-000000000002";
		p.events([
			said("u1", "survey sent", "2024-06-11 10:00:00", { $survey_id: one.id, $response: "legacy" }),
			said("u1", "survey sent", "2024-06-11 10:05:00", {
				$survey_id: one.id,
				$survey_submission_id: "s1",
				$response: "partial1",
			}),
			said("u1", "survey sent", "2024-06-11 10:06:00", {
				$survey_id: one.id,
				$survey_submission_id: "s1",
				$response: "partial2",
			}),
			said("u2", "survey sent", "2024-06-11 10:10:00", {
				$survey_id: one.id,
				$survey_submission_id: "s2",
			}),
			said("u1", "survey sent", "2024-06-11 10:15:00", {
				$survey_id: two,
				$survey_submission_id: "s3",
			}),
			said("u2", "survey sent", "2024-06-11 10:20:00", { $survey_id: two }),
			said("u1", "survey sent", "2024-06-09 10:00:00", {
				$survey_id: one.id,
				$response: "too_old",
			}),
		]);
		expect((await p.call("GET", "/v0/surveys/responses_count")).body).toEqual({
			[one.id]: 3,
			[two]: 2,
		});
	});

	it("test_responses_count_excludes_archived_responses, test_responses_count_filters_by_survey_ids", async () => {
		const p = project("2024-05-01T14:40:09Z");
		const survey = await p.create({
			name: "Archive",
			type: "popover",
			start_date: "2024-04-26T14:40:09Z",
		});
		const others = ["5e2c2b33-0000-4000-8000-000000000002", "5e2c2b33-0000-4000-8000-000000000003"];
		const archivedUuid = "0190e0ad-0000-7000-8000-0000000000aa";
		p.events([
			said(
				"u",
				"survey sent",
				"2024-04-28 14:40:09",
				{ $survey_id: survey.id },
				{ id: archivedUuid },
			),
			...Array.from({ length: 3 }, () =>
				said("u", "survey sent", "2024-04-30 14:40:09", { $survey_id: others[0] }),
			),
			...Array.from({ length: 7 }, () =>
				said("u", "survey sent", "2024-04-30 14:40:09", { $survey_id: others[1] }),
			),
		]);
		await p.call("POST", `/v0/surveys/${survey.id}/archived_responses`, {
			response_uuid: archivedUuid,
		});
		const counted = await p.call("GET", "/v0/surveys/responses_count");
		expect(counted.body).toEqual({
			[survey.id]: 1,
			[others[0] as string]: 3,
			[others[1] as string]: 7,
		});
		const excluded = await p.call("GET", "/v0/surveys/responses_count?exclude_archived=true");
		expect(excluded.body[survey.id]).toBeUndefined();
		expect(
			(await p.call("GET", `/v0/surveys/responses_count?survey_ids=${others[0]}`)).body,
		).toEqual({
			[others[0] as string]: 3,
		});
		expect(
			(await p.call("GET", `/v0/surveys/responses_count?survey_ids=${others[0]},${others[1]}`))
				.body,
		).toEqual({ [others[0] as string]: 3, [others[1] as string]: 7 });
		expect(
			(await p.call("GET", `/v0/surveys/responses_count?survey_ids=%20${others[1]}%20`)).body,
		).toEqual({
			[others[1] as string]: 7,
		});
		expect(
			Object.keys((await p.call("GET", "/v0/surveys/responses_count?survey_ids=")).body),
		).toHaveLength(3);
	});
});

describe.skipIf(!hasDuckDb())("stats: TestSurveyStats", () => {
	it.each(["survey dismissed", "survey abandoned"])(
		"test_partially_completed_closures_count_as_responses: %s",
		async (closing) => {
			const p = project("2024-06-11T00:00:00Z");
			const survey = await p.create({
				name: "Partial responses",
				type: "popover",
				questions: [{ type: "open", question: "What could we improve?" }],
				start_date: "2024-06-01T00:00:00Z",
			});
			p.events(
				[true, false].map((partly, i) =>
					said("respondent", closing, `2024-06-10 10:0${i}:00`, {
						$survey_id: survey.id,
						$survey_submission_id: `submission-${i}`,
						$survey_partially_completed: partly,
						...(partly ? { $survey_response: "More examples" } : {}),
					}),
				),
			);
			const stats = (await p.call("GET", `/v0/surveys/${survey.id}/stats`)).body.stats as Record<
				string,
				Json
			>;
			expect(stats["survey sent"]?.total_count).toBe(1);
			expect(stats["survey dismissed"]?.total_count).toBe(closing === "survey dismissed" ? 1 : 0);
			expect((await p.call("GET", "/v0/surveys/responses_count")).body).toEqual({ [survey.id]: 1 });
		},
	);

	it("test_survey_stats_nonexistent_survey, test_survey_stats_zero_responses", async () => {
		const p = project();
		expect((await p.call("GET", "/v0/surveys/12345/stats")).status).toBe(404);
		const survey = await p.create({ name: "My Survey", type: "popover", questions: OPEN });
		p.events([]);
		const answer = await p.call("GET", `/v0/surveys/${survey.id}/stats`);
		expect(answer.status).toBe(200);
		for (const kind of ["survey shown", "survey dismissed", "survey sent"]) {
			expect((answer.body.stats as Record<string, Json>)[kind]).toEqual({
				total_count: 0,
				unique_persons: 0,
				first_seen: null,
				last_seen: null,
				unique_persons_only_seen: 0,
				total_count_only_seen: 0,
			});
		}
		expect(answer.body.rates).toEqual({
			response_rate: 0,
			dismissal_rate: 0,
			unique_users_response_rate: 0,
			unique_users_dismissal_rate: 0,
		});
		expect([answer.body.survey_id, answer.body.start_date, answer.body.end_date]).toEqual([
			survey.id,
			null,
			null,
		]);
		expect(Object.hasOwn(answer.body, "per_question_stats")).toBe(false);
	});

	it("test_global_stats_no_surveys, test_global_stats_archived_surveys", async () => {
		const empty = project();
		expect((await empty.call("GET", "/v0/surveys/stats")).body).toEqual({
			stats: {},
			rates: {
				response_rate: 0,
				dismissal_rate: 0,
				unique_users_response_rate: 0,
				unique_users_dismissal_rate: 0,
			},
		});
		const p = project();
		const active = await p.create({ name: "Active Survey", type: "popover" });
		const archived = await p.create({ name: "Archived Survey", type: "popover", archived: true });
		p.events([
			said("u1", "survey shown", "2024-05-01 12:00:00", { $survey_id: active.id }),
			said("u1", "survey sent", "2024-05-01 12:01:00", { $survey_id: active.id }),
			said("u1", "survey shown", "2024-05-01 12:00:00", { $survey_id: active.id }),
			said("u1", "survey sent", "2024-05-01 12:01:00", { $survey_id: active.id }),
			said("u2", "survey shown", "2024-05-01 13:00:00", { $survey_id: archived.id }),
			said("u2", "survey sent", "2024-05-01 13:01:00", { $survey_id: archived.id }),
		]);
		const answer = await p.call("GET", "/v0/surveys/stats");
		const stats = answer.body.stats as Record<string, Json>;
		expect([stats["survey shown"]?.total_count, stats["survey sent"]?.total_count]).toEqual([2, 2]);
		expect([stats["survey shown"]?.unique_persons, stats["survey sent"]?.unique_persons]).toEqual([
			1, 1,
		]);
		expect((answer.body.rates as Json).response_rate).toBe(100);
		expect((answer.body.rates as Json).dismissal_rate).toBe(0);
	});

	it("test_survey_stats_partial_responses: the worked example", async () => {
		const p = project("2024-06-10T10:00:00Z");
		const survey = await p.create({
			name: "Partial Response Survey",
			type: "popover",
			questions: [{ type: "open", question: "How are you?" }],
			start_date: "2024-06-10T08:00:00Z",
			enable_partial_responses: true,
		});
		const id = survey.id;
		p.events([
			said("u1", "survey shown", "2024-06-10 09:00:00", { $survey_id: id }),
			said("u2", "survey shown", "2024-06-10 09:01:00", { $survey_id: id }),
			said("u3", "survey shown", "2024-06-10 09:01:00", { $survey_id: id }),
			said("u3", "survey dismissed", "2024-06-10 09:02:00", { $survey_id: id }),
			said("u1", "survey sent", "2024-06-10 09:05:00", {
				$survey_id: id,
				$survey_response_question_id: "ok",
			}),
			said("u1", "survey sent", "2024-06-10 09:10:00", {
				$survey_id: id,
				$survey_submission_id: "sub-1",
				$survey_response_question_id: "good",
			}),
			said("u1", "survey sent", "2024-06-10 09:11:00", {
				$survey_id: id,
				$survey_submission_id: "sub-1",
				$survey_response_question_id: "great",
			}),
			said("u2", "survey sent", "2024-06-10 09:15:00", {
				$survey_id: id,
				$survey_submission_id: "sub-2",
				$survey_response_question_id: "fine",
			}),
		]);
		const answer = await p.call("GET", `/v0/surveys/${id}/stats`);
		const stats = answer.body.stats as Record<string, Json>;
		expect(stats["survey shown"]).toEqual({
			total_count: 3,
			unique_persons: 3,
			first_seen: "2024-06-10T09:00:00Z",
			last_seen: "2024-06-10T09:01:00Z",
			unique_persons_only_seen: 0,
			total_count_only_seen: 0,
		});
		expect([
			stats["survey dismissed"]?.total_count,
			stats["survey dismissed"]?.unique_persons,
		]).toEqual([1, 1]);
		expect([stats["survey sent"]?.total_count, stats["survey sent"]?.unique_persons]).toEqual([
			3, 2,
		]);
		expect([stats["survey sent"]?.first_seen, stats["survey sent"]?.last_seen]).toEqual([
			"2024-06-10T09:05:00Z",
			"2024-06-10T09:15:00Z",
		]);
		expect(answer.body.rates).toEqual({
			response_rate: 100,
			dismissal_rate: 33.33,
			unique_users_response_rate: 66.67,
			unique_users_dismissal_rate: 33.33,
		});
		expect(answer.body.start_date).toBe("2024-06-10T08:00:00Z");
	});

	it("dismissals' people leave out those who also answered", async () => {
		const p = project("2024-06-10T10:00:00Z");
		const survey = await p.create({
			name: "Both",
			type: "popover",
			start_date: "2024-06-10T08:00:00Z",
		});
		p.events([
			said("u1", "survey shown", "2024-06-10 09:00:00", { $survey_id: survey.id }),
			said("u1", "survey dismissed", "2024-06-10 09:01:00", { $survey_id: survey.id }),
			said("u1", "survey sent", "2024-06-10 09:02:00", { $survey_id: survey.id }),
			said("u2", "survey shown", "2024-06-10 09:00:00", { $survey_id: survey.id }),
		]);
		const stats = (await p.call("GET", `/v0/surveys/${survey.id}/stats`)).body.stats as Record<
			string,
			Json
		>;
		expect([
			stats["survey dismissed"]?.total_count,
			stats["survey dismissed"]?.unique_persons,
		]).toEqual([1, 0]);
		expect([
			stats["survey shown"]?.unique_persons_only_seen,
			stats["survey shown"]?.total_count_only_seen,
		]).toEqual([1, 0]);
	});

	it("test_survey_stats_uses_created_at_when_start_date_is_missing", async () => {
		const p = project("2024-06-10T10:00:00Z");
		const survey = await p.create({ name: "Created At Fallback Survey", type: "popover" });
		p.events([
			said("u", "survey sent", "2024-06-09 23:59:00", { $survey_id: survey.id }),
			said("u", "survey sent", "2024-06-10 10:01:00", { $survey_id: survey.id }),
		]);
		const stats = (await p.call("GET", `/v0/surveys/${survey.id}/stats`)).body.stats as Record<
			string,
			Json
		>;
		expect([stats["survey sent"]?.total_count, stats["survey sent"]?.unique_persons]).toEqual([
			1, 1,
		]);
	});

	it("test_survey_stats_excludes_archived_responses", async () => {
		const p = project("2024-05-01T12:00:00Z");
		const survey = await p.create({
			name: "Archive Test Survey",
			type: "popover",
			start_date: "2024-05-01T09:00:00Z",
		});
		const archivedUuid = "0190e0ad-0000-7000-8000-0000000000bb";
		p.events([
			said(
				"u",
				"survey sent",
				"2024-05-01 10:00:00",
				{ $survey_id: survey.id },
				{ id: archivedUuid },
			),
		]);
		const sent = async (query = "") =>
			(
				(await p.call("GET", `/v0/surveys/${survey.id}/stats${query}`)).body.stats as Record<
					string,
					Json
				>
			)["survey sent"]?.total_count;
		expect(await sent()).toBe(1);
		await p.call("POST", `/v0/surveys/${survey.id}/archived_responses`, {
			response_uuid: archivedUuid,
		});
		expect(await sent()).toBe(1);
		expect(await sent("?exclude_archived=true")).toBe(0);
	});

	it("dates: ISO 8601, in order", async () => {
		const p = project();
		const survey = await p.create({ name: "Dates", type: "popover" });
		p.events([]);
		const bad = await p.call("GET", `/v0/surveys/${survey.id}/stats?date_from=yesterday`);
		expect([bad.status, bad.body.detail]).toEqual([
			400,
			"Invalid date format. Please use ISO 8601 format with timezone info (e.g. 2024-01-01T00:00:00Z or 2024-01-01T00:00:00+00:00)",
		]);
		const backwards = await p.call(
			"GET",
			`/v0/surveys/${survey.id}/stats?date_from=2024-02-01T00:00:00Z&date_to=2024-01-01T00:00:00Z`,
		);
		expect([backwards.status, backwards.body.detail]).toEqual([
			400,
			"date_from must be before date_to",
		]);
	});
});

describe.skipIf(!hasDuckDb())("each question's stats: TestSurveyStatsPerQuestion", () => {
	const RATING = "q-rating";
	const CHOICE = "q-choice";
	const FREE = "q-open";
	const perQuestion = async (now = "2024-06-11T00:00:00Z") => {
		const p = project(now);
		const survey = await p.create({
			name: "Per Q",
			type: "popover",
			questions: [
				{ id: RATING, type: "rating", question: "1-10 rating?" },
				{
					id: CHOICE,
					type: "single_choice",
					question: "Pick one",
					choices: ["yes", "no"],
					hasOpenChoice: true,
				},
				{ id: FREE, type: "open", question: "Free text" },
			],
			start_date: "2024-05-01T00:00:00Z",
		});
		const read = async () => {
			const answer = await p.call(
				"GET",
				`/v0/surveys/${survey.id}/stats?include_per_question_stats=true`,
			);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return Object.fromEntries(
				(answer.body.per_question_stats as Json[]).map((one) => [one.question_id, one]),
			) as Record<string, Json>;
		};
		return { p, survey, read };
	};

	it("test_per_question_stats_excluded_by_default, test_per_question_stats_when_requested", async () => {
		const { p, survey, read } = await perQuestion();
		p.events(
			[
				["u-1", "9", "yes", "Loved it"],
				["u-2", "7", "yes", "Good"],
				["u-3", "3", "no", ""],
				["u-4", "5", "my own private reason", "Meh"],
			].map(([person, rating, choice, text]) =>
				said(person as string, "survey sent", "2024-06-10 09:00:00", {
					$survey_id: survey.id,
					[`$survey_response_${RATING}`]: rating,
					[`$survey_response_${CHOICE}`]: choice,
					[`$survey_response_${FREE}`]: text,
				}),
			),
		);
		expect(
			Object.hasOwn(
				(await p.call("GET", `/v0/surveys/${survey.id}/stats`)).body,
				"per_question_stats",
			),
		).toBe(false);
		const per = await read();
		expect(per[RATING]).toEqual({
			question_id: RATING,
			question_index: 0,
			question_text: "1-10 rating?",
			question_type: "rating",
			response_count: 4,
			distribution: { "9": 1, "7": 1, "3": 1, "5": 1 },
			average: 6,
		});
		expect(per[CHOICE]?.response_count).toBe(4);
		expect(per[CHOICE]?.distribution).toEqual({ yes: 2, no: 1, "<other>": 1 });
		expect(per[CHOICE]?.average).toBeNull();
		expect([per[FREE]?.response_count, per[FREE]?.distribution]).toEqual([3, {}]);
	});

	it.each([
		[
			"test_per_question_stats_aggregates_translated_choices",
			{ "zh-cn": { choices: ["是", "否"] } },
			["yes", "是", "否"],
			{ yes: 2, no: 1 },
		],
		[
			"test_per_question_stats_translation_does_not_remap_base_choice",
			{ fr: { choices: ["oui", "yes"] } },
			["yes", "yes", "oui"],
			{ yes: 3 },
		],
		[
			"test_per_question_stats_translation_needed_placeholder_is_not_folded_into_base_choice",
			{ fr: { choices: ["oui", "[Translation needed]"] } },
			["yes", "oui", "[Translation needed]"],
			{ yes: 2, "<other>": 1 },
		],
	])("%s", async (_name, translations, answers, distribution) => {
		const p = project("2024-06-11T00:00:00Z");
		const survey = await p.create({
			name: "Translated",
			type: "popover",
			questions: [
				{
					id: "c",
					type: "single_choice",
					question: "Pick one",
					choices: ["yes", "no"],
					translations,
				},
			],
			start_date: "2024-05-01T00:00:00Z",
		});
		p.events(
			(answers as string[]).map((choice, i) =>
				said(`u-${i}`, "survey sent", "2024-06-10 09:00:00", {
					$survey_id: survey.id,
					$survey_response_c: choice,
				}),
			),
		);
		const answer = await p.call(
			"GET",
			`/v0/surveys/${survey.id}/stats?include_per_question_stats=true`,
		);
		const [stats] = answer.body.per_question_stats as Json[];
		expect(stats?.distribution).toEqual(distribution);
		expect(stats?.response_count).toBe((answers as string[]).length);
	});

	it("test_per_question_stats_ignores_translations_with_mismatched_length: lists out of step map nothing", () => {
		// Only a survey written before its translations were checked can hold one: here, none can.
		const map = choiceMap({
			choices: ["yes", "no", "maybe"],
			translations: { fr: { choices: ["oui", "non"] } },
		});
		expect([...map]).toEqual([
			["yes", "yes"],
			["no", "no"],
			["maybe", "maybe"],
		]);
	});

	it.each(["survey sent", "survey dismissed", "survey abandoned"])(
		"test_per_question_stats_merges_answers_across_submission_events: %s",
		async (last) => {
			const { p, survey, read } = await perQuestion();
			p.events([
				said("split-user", "survey sent", "2024-06-10 09:00:00", {
					$survey_id: survey.id,
					$survey_submission_id: "sub",
					[`$survey_response_${RATING}`]: "9",
					[`$survey_response_${CHOICE}`]: "yes",
					$survey_completed: "false",
				}),
				said("split-user", last, "2024-06-10 09:01:00", {
					$survey_id: survey.id,
					$survey_submission_id: "sub",
					[`$survey_response_${FREE}`]: "Nice",
					$survey_completed: last === "survey sent",
					$survey_partially_completed: last !== "survey sent",
				}),
			]);
			const per = await read();
			expect([per[RATING]?.response_count, per[RATING]?.distribution]).toEqual([1, { "9": 1 }]);
			expect([per[CHOICE]?.response_count, per[CHOICE]?.distribution]).toEqual([1, { yes: 1 }]);
			expect(per[FREE]?.response_count).toBe(1);
		},
	);

	it("a multiple choice answer counts each of its choices", async () => {
		const p = project("2024-06-11T00:00:00Z");
		const survey = await p.create({
			name: "Many",
			type: "popover",
			questions: [
				{
					id: "m",
					type: "multiple_choice",
					question: "Which?",
					choices: ["A", "B", "C"],
					hasOpenChoice: true,
				},
			],
			start_date: "2024-05-01T00:00:00Z",
		});
		p.events([
			said("u1", "survey sent", "2024-06-10 09:00:00", {
				$survey_id: survey.id,
				$survey_response_m: ["A", "B"],
			}),
			said("u2", "survey sent", "2024-06-10 09:00:00", {
				$survey_id: survey.id,
				$survey_response_m: ["B", "my words"],
			}),
		]);
		const answer = await p.call(
			"GET",
			`/v0/surveys/${survey.id}/stats?include_per_question_stats=true`,
		);
		const [stats] = answer.body.per_question_stats as Json[];
		expect([stats?.response_count, stats?.distribution]).toEqual([2, { A: 1, B: 2, "<other>": 1 }]);
	});
});

describe.skipIf(!hasDuckDb())("responses: TestSurveyResponsesList", () => {
	const RATING = "q-rating";
	const FREE = "q-text";
	const listed = async (now = "2024-06-20T00:00:00Z") => {
		const p = project(now);
		const survey = await p.create({
			name: "NPS",
			type: "popover",
			questions: [
				{ id: RATING, type: "rating", question: "How likely are you to recommend us?" },
				{ id: FREE, type: "open", question: "Why?" },
			],
			start_date: "2024-05-01T00:00:00Z",
		});
		const response = (
			person: string,
			at: string,
			rating: string,
			text: string,
			extra: Partial<Made> = {},
			more: Json = {},
		) =>
			said(
				person,
				"survey sent",
				at,
				{
					$survey_id: survey.id,
					[`$survey_response_${RATING}`]: rating,
					[`$survey_response_${FREE}`]: text,
					$device_type: "Mobile",
					$geoip_country_code: "US",
					...more,
				},
				{ session: "sess-1", ...extra },
			);
		const get = async (query = "") => p.call("GET", `/v0/surveys/${survey.id}/responses${query}`);
		return { p, survey, response, get };
	};

	it("test_nonexistent_survey_returns_404, test_empty_results_when_no_events", async () => {
		const { p, get } = await listed();
		p.events([]);
		expect(
			(await p.call("GET", "/v0/surveys/00000000-0000-4000-8000-000000000000/responses")).status,
		).toBe(404);
		expect((await get()).body).toEqual({ results: [], has_more: false, limit: 100, offset: 0 });
	});

	it("test_returns_rows_with_resolved_question_text", async () => {
		const { p, response, get } = await listed();
		p.events([response("user-1", "2024-06-10 09:05:00", "9", "Loved the UX")]);
		const answer = await get();
		expect(answer.body.results).toEqual([
			{
				uuid: "e000000",
				distinct_id: "d-user-1",
				session_id: "sess-1",
				submitted_at: "2024-06-10T09:05:00Z",
				answers: [
					{
						question_id: RATING,
						question_index: 0,
						question_text: "How likely are you to recommend us?",
						question_type: "rating",
						answer: "9",
					},
					{
						question_id: FREE,
						question_index: 1,
						question_text: "Why?",
						question_type: "open",
						answer: "Loved the UX",
					},
				],
				extra: {
					device_type: "Mobile",
					browser: null,
					os: null,
					geoip_country_code: "US",
					geoip_country_name: null,
					geoip_city_name: null,
					current_url: null,
					iteration: null,
				},
			},
		]);
	});

	it("test_score_lte_filters_detractors, test_score_filter_without_question_id_returns_400", async () => {
		const { p, response, get } = await listed();
		p.events([
			response("detractor", "2024-06-10 09:05:00", "3", "Frustrating"),
			response("promoter", "2024-06-10 09:06:00", "10", "Amazing"),
		]);
		const answer = await get(`?question_id=${RATING}&score_lte=6`);
		const rows = answer.body.results as Json[];
		expect(rows.map((row) => row.distinct_id)).toEqual(["d-detractor"]);
		expect(((rows[0] as Json).answers as Json[]).map((one) => one.question_id)).toEqual([RATING]);
		const refused = await get("?score_lte=6");
		expect([refused.status, refused.body.detail]).toEqual([
			400,
			"score_lte and score_gte require question_id to be specified",
		]);
	});

	it("test_pagination_has_more, test_since_filter", async () => {
		const { p, response, get } = await listed();
		p.events([
			response("u-1", "2024-06-10 09:01:00", "8", "a"),
			response("u-2", "2024-06-10 09:02:00", "8", "b"),
			response("u-3", "2024-06-10 09:03:00", "8", "c"),
			response("old", "2024-06-01 09:00:00", "8", "old"),
		]);
		const first = await get("?limit=2");
		expect([
			(first.body.results as Json[]).map((row) => row.distinct_id),
			first.body.has_more,
		]).toEqual([["d-u-3", "d-u-2"], true]);
		const second = await get("?limit=2&offset=2");
		expect([
			(second.body.results as Json[]).map((row) => row.distinct_id),
			second.body.has_more,
		]).toEqual([["d-u-1", "d-old"], false]);
		const since = await get("?since=2024-06-10T09:02:00Z");
		expect((since.body.results as Json[]).map((row) => row.distinct_id)).toEqual([
			"d-u-3",
			"d-u-2",
		]);
	});

	it.each(["survey sent", "survey dismissed", "survey abandoned"])(
		"test_merges_answers_split_across_submission_events: %s",
		async (last) => {
			const { p, survey, get } = await listed();
			p.events([
				said("split", "survey sent", "2024-06-10 09:05:00", {
					$survey_id: survey.id,
					$survey_submission_id: "sub",
					[`$survey_response_${RATING}`]: "3",
					$survey_completed: "false",
				}),
				said("split", last, "2024-06-10 09:05:30", {
					$survey_id: survey.id,
					$survey_submission_id: "sub",
					[`$survey_response_${FREE}`]: "Because reasons",
					$survey_completed: last === "survey sent",
					$survey_partially_completed: last !== "survey sent",
				}),
			]);
			const rows = (await get()).body.results as Json[];
			expect(rows).toHaveLength(1);
			expect(
				Object.fromEntries(
					((rows[0] as Json).answers as Json[]).map((one) => [one.question_id, one.answer]),
				),
			).toEqual({
				[RATING]: "3",
				[FREE]: "Because reasons",
			});
		},
	);

	it("test_score_filter_uses_merged_rating, test_exclude_archived", async () => {
		const { p, survey, response, get } = await listed();
		const archivedUuid = "0190e0ad-0000-7000-8000-0000000000cc";
		p.events([
			said("split", "survey sent", "2024-06-10 09:05:00", {
				$survey_id: survey.id,
				$survey_submission_id: "sub",
				[`$survey_response_${RATING}`]: "2",
				$survey_completed: "false",
			}),
			said("split", "survey sent", "2024-06-10 09:05:30", {
				$survey_id: survey.id,
				$survey_submission_id: "sub",
				[`$survey_response_${FREE}`]: "Frustrating",
				$survey_completed: "true",
			}),
			response("archived", "2024-06-10 09:06:00", "3", "archived", { id: archivedUuid }),
		]);
		const scored = (await get(`?question_id=${RATING}&score_lte=6`)).body.results as Json[];
		expect(scored.map((row) => [(row.answers as Json[])[0]?.answer, row.distinct_id])).toEqual([
			["3", "d-archived"],
			["2", "d-split"],
		]);
		await p.call("POST", `/v0/surveys/${survey.id}/archived_responses`, {
			response_uuid: archivedUuid,
		});
		const kept = (await get("?exclude_archived=true")).body.results as Json[];
		expect(kept.map((row) => row.distinct_id)).toEqual(["d-split"]);
	});

	it("a multiple choice answer is its list of choices", async () => {
		const p = project("2024-06-20T00:00:00Z");
		const survey = await p.create({
			name: "Many",
			type: "popover",
			questions: [{ id: "m", type: "multiple_choice", question: "Which?", choices: ["A", "B"] }],
			start_date: "2024-05-01T00:00:00Z",
		});
		p.events([
			said("u", "survey sent", "2024-06-10 09:00:00", {
				$survey_id: survey.id,
				$survey_response_m: ["A", "B"],
			}),
		]);
		const [row] = (await p.call("GET", `/v0/surveys/${survey.id}/responses`)).body
			.results as Json[];
		expect(((row as Json).answers as Json[])[0]?.answer).toEqual(["A", "B"]);
	});
});

// ---------------------------------------------------------------------------
// Each hour: PostHog's task tests.

describe.skipIf(!hasDuckDb())("stopped at its limit: TestStopSurveysReachedTarget", () => {
	const limited = async (
		limit: number,
		sent: Array<Partial<Made> & { at?: string; submission?: string }>,
		other: Made[] = [],
	) => {
		const p = project("2024-05-01T00:00:00Z");
		const survey = await p.create({
			name: "Limited",
			type: "popover",
			start_date: "2024-05-01T00:00:00Z",
			responses_limit: limit,
		});
		p.events([
			...sent.map((one, i) =>
				said(`u${i}`, one.event ?? "survey sent", one.at ?? "2024-05-01 11:00:00", {
					$survey_id: survey.id,
					...(one.submission ? { $survey_submission_id: one.submission } : {}),
				}),
			),
			...other,
		]);
		p.clock.now = Date.parse("2024-05-01T13:00:00Z");
		return { ...p, survey };
	};
	const read = async (p: { call: ReturnType<typeof project>["call"] }, id: string) =>
		(await p.call("GET", `/v0/surveys/${id}`)).body;

	it("test_stop_surveys_with_enough_responses", async () => {
		const p = await limited(1, [{}]);
		expect((await p.tick()).stopped).toEqual([p.survey.id]);
		const after = await read(p, p.survey.id);
		expect([after.end_date, after.responses_limit]).toEqual(["2024-05-01T13:00:00Z", null]);
	});

	it("test_do_not_stop_survey_with_not_enough_responses, test_do_not_stop_survey_with_other_events", async () => {
		const few = await limited(3, [{}]);
		expect((await few.tick()).stopped).toEqual([]);
		const others = await limited(1, [{ event: "survey shown" }, { event: "survey dismissed" }]);
		expect((await others.tick()).stopped).toEqual([]);
		expect((await read(others, others.survey.id)).end_date).toBeNull();
	});

	it("test_do_not_stop_survey_with_events_before_creation_date", async () => {
		const p = await limited(1, [{ at: "2024-04-30 12:00:00" }]);
		expect((await p.tick()).stopped).toEqual([]);
	});

	it("test_do_not_stop_survey_without_limit, test_do_not_stop_already_stopped_survey_with_responses_limit", async () => {
		const p = project("2024-05-01T12:00:00Z");
		const free = await p.create({
			name: "Free",
			type: "popover",
			start_date: "2024-05-01T00:00:00Z",
		});
		const stopped = await p.create({
			name: "Stopped",
			type: "popover",
			start_date: "2024-05-01T00:00:00Z",
			end_date: "2024-05-01T10:00:00Z",
			responses_limit: 1,
		});
		p.events([
			said("u", "survey sent", "2024-05-01 11:00:00", { $survey_id: free.id }),
			said("u", "survey sent", "2024-05-01 11:00:00", { $survey_id: stopped.id }),
		]);
		expect((await p.tick()).stopped).toEqual([]);
		expect((await read(p, stopped.id)).responses_limit).toBe(1);
	});

	it("test_partial_responses_count_as_single_response, test_stop_survey_when_unique_submissions_reach_limit", async () => {
		const one = await limited(3, [
			{ submission: "a" },
			{ submission: "a" },
			{ submission: "a" },
			{},
		]);
		expect((await one.tick()).stopped).toEqual([]);
		const two = await limited(2, [
			{ submission: "a" },
			{ submission: "a" },
			{ submission: "b" },
			{ submission: "b" },
			{ submission: "b" },
		]);
		expect((await two.tick()).stopped).toEqual([two.survey.id]);
	});
});

describe.skipIf(!hasDuckDb())("iterations: TestUpdateSurveyIteration", () => {
	const recurring = async (daysAgo: number, schedule = "recurring", frequency = 60) => {
		const now = Date.parse("2026-06-01T12:00:00Z");
		const p = project(new Date(now).toISOString());
		const survey = await p.create({
			name: "Recurring",
			type: "popover",
			schedule,
			iteration_count: 3,
			iteration_frequency_days: frequency,
			start_date: new Date(now - daysAgo * 86_400_000).toISOString(),
		});
		p.events([]);
		return { ...p, survey };
	};

	it("test_can_update_survey_iteration, test_can_update_internal_targeting_flag, test_iteration_change_updates_flag_with_new_iteration_suffix", async () => {
		const p = await recurring(180);
		expect(rulesOf((p.survey.internal_targeting_flag as Json).filters)).toEqual(
			internalRules(`${p.survey.id}/1`),
		);
		expect((await p.tick()).iterated).toEqual([p.survey.id]);
		const after = (await p.call("GET", `/v0/surveys/${p.survey.id}`)).body;
		expect(after.current_iteration).toBe(3);
		expect(after.current_iteration_start_date).toBe((after.iteration_start_dates as string[])[2]);
		expect(rulesOf((after.internal_targeting_flag as Json).filters)).toEqual(
			internalRules(`${p.survey.id}/3`),
		);
	});

	it("test_survey_ends_after_final_iteration, test_survey_with_once_schedule_is_not_ended_by_stale_iteration_fields", async () => {
		const over = await recurring(181);
		expect((await over.tick()).ended).toEqual([over.survey.id]);
		const after = (await over.call("GET", `/v0/surveys/${over.survey.id}`)).body;
		expect([after.end_date, after.current_iteration]).toEqual(["2026-06-01T12:00:00Z", 1]);
		const once = await recurring(181, "once");
		expect(await once.tick()).toEqual({ stopped: [], ended: [], iterated: [], sampled: [] });
	});

	it("test_can_guard_for_current_survey_iteration_overflow: no frequency, no iteration", async () => {
		const p = await recurring(180);
		const off = await p.call("PATCH", `/v0/surveys/${p.survey.id}`, {
			iteration_frequency_days: 0,
		});
		expect(off.body.current_iteration).toBeNull();
		expect((await p.tick()).iterated).toEqual([]);
	});

	it("test_huge_iteration_frequency_does_not_crash_task: refused when written, beyond PostHog's 365 days", async () => {
		const p = project();
		const refused = await p.call("POST", "/v0/surveys", {
			name: "Huge",
			type: "popover",
			iteration_count: 3,
			iteration_frequency_days: 2 ** 31 - 1,
		});
		expect([refused.status, refused.body.attr]).toEqual([400, "iteration_frequency_days"]);
	});
});

describe.skipIf(!hasDuckDb())("sampling: TestUpdateSurveyAdaptiveSampling", () => {
	const sampled = async (at: string, sent: number, fields: Json = {}) => {
		const p = project("2024-12-12T00:00:00Z");
		const survey = await p.create({
			name: "Sampled",
			type: "popover",
			start_date: "2024-12-12T00:00:00Z",
			response_sampling_interval_type: "day",
			response_sampling_interval: 10,
			response_sampling_limit: 500,
			response_sampling_start_date: "2024-12-12T00:00:00Z",
			...fields,
		});
		p.events(
			Array.from({ length: sent }, (_, i) =>
				said(`u${i}`, "survey sent", "2024-12-12 10:00:00", { $survey_id: survey.id }),
			),
		);
		p.clock.now = Date.parse(at);
		const samplingKey = (
			survey.feature_flag_keys as Array<{ key: string; value: string | null }>
		).find((one) => one.key === "internal_response_sampling_flag_key")?.value;
		const rollout = async () =>
			rulesOf((await p.flags.get(samplingKey as string))?.filters)[0]?.rollout_percentage;
		return { ...p, survey, rollout };
	};

	it("test_updates_rollout", async () => {
		const p = await sampled("2024-12-13T08:00:00Z", 50);
		expect((await p.tick()).sampled).toEqual([p.survey.id]);
		expect(await p.rollout()).toBe(20);
	});

	it("test_updates_rollout_after_interval_is_over: the schedule begins again", async () => {
		const p = await sampled("2024-12-21T08:00:00Z", 50);
		await p.tick();
		expect(await p.rollout()).toBe(100);
		const after = (await p.call("GET", `/v0/surveys/${p.survey.id}`)).body;
		const schedule = after.response_sampling_daily_limits as Array<{ date: string }>;
		expect(schedule[0]?.date).toBe("2024-12-22T00:00:00+00:00");
	});

	it("test_no_update_when_limit_reached, test_ignores_ended_surveys", async () => {
		const reached = await sampled("2024-12-13T08:00:00Z", 100);
		await reached.tick();
		expect(await reached.rollout()).toBe(100);
		const ended = await sampled("2024-12-13T08:00:00Z", 50, { end_date: "2024-12-12T12:00:00Z" });
		expect((await ended.tick()).sampled).toEqual([]);
		expect(await ended.rollout()).toBe(100);
	});

	it("test_ignores_surveys_without_limits", async () => {
		const p = await sampled("2024-12-13T08:00:00Z", 50, { response_sampling_limit: 0 });
		expect(p.survey.response_sampling_daily_limits).toBeNull();
		expect((await p.tick()).sampled).toEqual([]);
	});
});
