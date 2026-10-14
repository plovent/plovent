/**
 * What posthog-js reads from `/api/surveys`, held to PostHog's tests of its
 * payload at `6e7cc9f` (`test_survey.py`'s `test_sdk_payload_*`): which
 * surveys, in what order, and what of each. PostHog makes its fixtures in
 * the database, past its checks; so do these, by hand.
 */

import { describe, expect, it } from "vitest";
import type { StoredAction } from "./actions.ts";
import type { StoredFlag } from "./store.ts";
import { pythonIso, type StoredSurvey, sdkSurveys, urlParts } from "./surveys.ts";

const at = (iso: string) => Date.parse(iso);

function survey(fields: Partial<StoredSurvey>): StoredSurvey {
	return {
		id: "0190e0ad-0000-7000-8000-000000000001",
		name: "Lifecycle survey",
		description: "notes",
		type: "popover",
		schedule: "once",
		linked_flag_id: null,
		targeting_flag_id: null,
		internal_targeting_flag_id: null,
		internal_response_sampling_flag_id: null,
		questions: [{ type: "open", id: "q1", question: "How are you?" }],
		conditions: null,
		appearance: null,
		start_date: null,
		end_date: null,
		archived: false,
		responses_limit: null,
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
		enable_partial_responses: false,
		enable_iframe_embedding: false,
		base_language: "en",
		translations: null,
		form_content: null,
		actions: [],
		created_at: at("2026-01-01T00:00:00Z"),
		updated_at: at("2026-01-01T00:00:00Z"),
		created_by: "admin",
		...fields,
	};
}

const flag = (id: number, key: string) => ({ id, key }) as StoredFlag;

describe("sdkSurveys: get_surveys_response", () => {
	it.each([
		["running", { start_date: at("2026-01-01T00:00:00Z") }, true],
		["draft", {}, false],
		[
			"stopped",
			{ start_date: at("2026-01-01T00:00:00Z"), end_date: at("2026-02-01T00:00:00Z") },
			false,
		],
		["archived", { start_date: at("2026-01-01T00:00:00Z"), archived: true }, false],
		[
			"external",
			{ start_date: at("2026-01-01T00:00:00Z"), type: "external_survey" as const },
			false,
		],
	])("test_sdk_payload_only_includes_running_in_app_surveys: %s", (_name, fields, served) => {
		expect(sdkSurveys([survey(fields)], [], []).length === 1).toBe(served);
	});

	it("test_sdk_payload_orders_surveys_by_launch_date: launched, then made, then id", () => {
		const made = (name: string, id: string, start: string, created: string) =>
			survey({ name, id, start_date: at(start), created_at: at(created) });
		const surveys = [
			made("Launched last", "a", "2026-01-03T00:00:00Z", "2026-01-01T00:00:00Z"),
			made("Launched first", "b", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"),
			made("Tie created second", "c", "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z"),
			made("Tie created first", "d", "2026-01-02T00:00:00Z", "2026-01-01T00:00:00Z"),
			made("Full tie b", "f", "2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z"),
			made("Full tie a", "e", "2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z"),
		];
		expect(sdkSurveys(surveys, [], []).map((one) => one.name)).toEqual([
			"Launched first",
			"Tie created first",
			"Tie created second",
			"Full tie a",
			"Full tie b",
			"Launched last",
		]);
	});

	it("test_sdk_payload_strips_non_runtime_question_fields, test_sdk_payload_strips_invalid_translation_keys", () => {
		const [served] = sdkSurveys(
			[
				survey({
					start_date: at("2026-01-01T00:00:00Z"),
					questions: [
						{
							id: "q1",
							type: "open",
							question: "How are you?",
							isNpsQuestion: true,
							translations: {
								es: { question: "¿Cómo estás?" },
								default: { question: "Should be dropped" },
								english: { question: "Should be dropped" },
								"EN-us": { question: "Normalized to en-us" },
							},
						},
						{
							id: "q2",
							type: "open",
							question: "Anything else?",
							translations: {
								default: { question: "Should be dropped" },
								en: { question: "Same as base, should be dropped" },
							},
						},
					],
					translations: {
						es: { name: "Hola", description: "private" },
						default: { name: "Should be dropped" },
						en: { name: "Same as base, should be dropped" },
						"EN-us": { name: "Normalized to en-us" },
					},
				}),
			],
			[],
			[],
		);
		expect(Object.hasOwn(served as object, "base_language")).toBe(false);
		expect(Object.hasOwn(served as object, "description")).toBe(false);
		const questions = (served as { questions: Array<Record<string, unknown>> }).questions;
		expect(Object.hasOwn(questions[0] as object, "isNpsQuestion")).toBe(false);
		expect(Object.keys(questions[0]?.translations as object)).toEqual(["es", "en-us"]);
		expect(Object.hasOwn(questions[1] as object, "translations")).toBe(false);
		expect((served as { translations: unknown }).translations).toEqual({
			es: { name: "Hola" },
			"en-us": { name: "Normalized to en-us" },
		});
	});

	it("a link that is not https with a host, nor a mailto, is not served (_sanitize_survey_link)", () => {
		const [served] = sdkSurveys(
			[
				survey({
					start_date: at("2026-01-01T00:00:00Z"),
					questions: [
						{ id: "q1", type: "link", question: "Go", link: "" },
						{ id: "q2", type: "link", question: "Go", link: "https://posthog.com" },
						{ id: "q3", type: "link", question: "Go", link: "mailto:a@b.co" },
					],
				}),
			],
			[],
			[],
		);
		const links = (served as { questions: Array<{ link?: string }> }).questions.map(
			(one) => one.link,
		);
		expect(links).toEqual([undefined, "https://posthog.com", "mailto:a@b.co"]);
	});

	it("the shape: keys PostHog's serializer gives, a flag's key only where there is one", () => {
		const action: StoredAction = {
			id: 7,
			name: "Signed up",
			description: "",
			steps: [
				{ event: "$autocapture", selector: "button.cta", text: "Go", text_matching: "exact" },
			],
			tags: [],
			pinned_at: null,
			deleted: false,
			version: 1,
			created_at: 0,
			updated_at: 0,
			created_by: "admin",
		};
		const [served] = sdkSurveys(
			[
				survey({
					start_date: at("2026-04-09T11:03:49.512Z"),
					internal_targeting_flag_id: 3,
					linked_flag_id: 99,
					conditions: {
						actions: { values: [{ id: 7, name: "Signed up" }] },
						seenSurveyWaitPeriodInDays: 30,
					},
					actions: [7],
					schedule: "always",
					enable_partial_responses: true,
				}),
			],
			[flag(3, "survey-targeting-b98ec7ae12-custom")],
			[action],
		);
		expect(served).toEqual({
			id: "0190e0ad-0000-7000-8000-000000000001",
			name: "Lifecycle survey",
			type: "popover",
			internal_targeting_flag_key: "survey-targeting-b98ec7ae12-custom",
			questions: [{ type: "open", id: "q1", question: "How are you?" }],
			conditions: {
				actions: {
					values: [
						{
							id: 7,
							name: "Signed up",
							steps: [
								{
									event: "$autocapture",
									properties: null,
									selector: "button.cta",
									selector_regex: expect.stringMatching(/button/),
									tag_name: null,
									text: "Go",
									text_matching: "exact",
									href: null,
									href_matching: null,
									url: null,
									url_matching: null,
								},
							],
						},
					],
				},
				seenSurveyWaitPeriodInDays: 30,
			},
			appearance: null,
			start_date: "2026-04-09T11:03:49.512000Z",
			end_date: null,
			current_iteration: null,
			current_iteration_start_date: null,
			schedule: "always",
			enable_partial_responses: true,
		});
	});
});

describe("Python's readings", () => {
	it("urlparse's scheme and network location", () => {
		expect(urlParts("https://posthog.com/docs")).toEqual({
			scheme: "https",
			netloc: "posthog.com",
		});
		expect(urlParts("HTTPS://x.com")).toEqual({ scheme: "https", netloc: "x.com" });
		expect(urlParts("https://#.com")).toEqual({ scheme: "https", netloc: "" });
		expect(urlParts("mailto:a@b.com")).toEqual({ scheme: "mailto", netloc: "" });
		expect(urlParts("example.com")).toEqual({ scheme: "", netloc: "" });
		expect(urlParts(" \thttps://x.com\n")).toEqual({ scheme: "https", netloc: "x.com" });
	});

	it("datetime.isoformat() of an aware UTC instant", () => {
		expect(pythonIso(at("2024-12-12T00:00:00Z"))).toBe("2024-12-12T00:00:00+00:00");
		expect(pythonIso(at("2024-12-12T00:00:00.512Z"))).toBe("2024-12-12T00:00:00.512000+00:00");
	});
});
