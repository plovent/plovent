import { describe, expect, it } from "vitest";
import { ApiError } from "./errors.ts";
import { readQuestion } from "./question.ts";

const TREND = { kind: "trend", series: [{ event: "$pageview" }] };

function refusal(body: unknown): { code: string; attr?: string; detail: string } {
	try {
		readQuestion(body);
	} catch (error) {
		if (error instanceof ApiError && error.status === 400) return error.body;
		throw error;
	}
	throw new Error("the question was accepted");
}

describe("reading a question", () => {
	it("takes a trend, a funnel and retention in the contract's shapes", () => {
		expect(readQuestion(TREND).kind).toBe("trend");
		expect(readQuestion({ kind: "funnel", steps: [{ event: "a" }, { event: "b" }] }).kind).toBe(
			"funnel",
		);
		expect(
			readQuestion({ kind: "retention", target: { event: "signup" }, returning: { event: null } })
				.kind,
		).toBe("retention");
	});

	it("refuses a field the contract does not name, and says whose field it is not", () => {
		expect(refusal({ ...TREND, evnt: "x" })).toMatchObject({
			code: "unknown_field",
			attr: "evnt",
			detail: "a trend does not take `evnt`",
		});
		expect(refusal({ kind: "trend", series: [{ event: "a", evnt: "b" }] })).toMatchObject({
			code: "unknown_field",
			attr: "series[0].evnt",
			detail: "`series[0]` does not take `evnt`",
		});
	});

	it("takes PostHog's `properties` on a series, step or entity, beside `filters`", () => {
		const browser = { type: "event", key: "$browser", operator: "exact", value: "Chrome" };
		expect(
			readQuestion({ kind: "trend", series: [{ event: "a", properties: [browser] }] }).kind,
		).toBe("trend");
		expect(
			readQuestion({
				kind: "funnel",
				steps: [
					{ event: "a", properties: [browser] },
					{ event: "b", filters: [browser] },
				],
			}).kind,
		).toBe("funnel");
		expect(
			readQuestion({
				kind: "retention",
				target: { event: "signup", properties: [browser] },
				returning: { event: null },
			}).kind,
		).toBe("retention");
	});

	it("names a misspelt field before the missing one it causes", () => {
		expect(refusal({ kind: "trend", serie: [{ event: "a" }] })).toMatchObject({
			code: "unknown_field",
			attr: "serie",
		});
	});

	it("says what is missing", () => {
		expect(refusal({ kind: "trend" })).toMatchObject({
			code: "missing_field",
			attr: "series",
			detail: "`series` is required",
		});
		expect(refusal({ series: [] })).toMatchObject({ code: "missing_field", attr: "kind" });
	});

	it("says what a value must be, by the field's path", () => {
		const math = refusal({ kind: "trend", series: [{ event: "a", math: "daily" }] });
		expect(math).toMatchObject({ code: "invalid_value", attr: "series[0].math" });
		expect(math.detail).toContain("`dau`");
		expect(refusal({ kind: "cohort" })).toMatchObject({
			code: "invalid_value",
			attr: "kind",
			detail:
				"`kind` must be one of `trend`, `funnel`, `funnel_correlation`, `retention`, `stickiness`, `lifecycle`, `paths`, `paths_v1`, `web_overview`, `web_stats`, `web_ai_bots`, `web_vitals`, `web_served`, `crawls`, `search_performance`, `search_opportunities`, `site_audit`, `site_audit_page`, `bing_performance`, `ai_visibility`, `attribution`, `heatmap`, `scroll_depth`, `heatmap_events`, `experiment`, `experiment_exposures`, `experiment_replays`, `experiment_heatmap`, `error_issues`, `error_issue_breakdowns`, `error_issue_releases`, `error_issue_correlation`, `events`, `persons`, `recordings`, `actors`, `ai_traces`, `ai_trace`, `ai_sessions`, `ai_users`, `ai_evaluation_runs` or `ai_evaluation_summary`",
		});
		expect(refusal({ ...TREND, series: [] })).toMatchObject({
			attr: "series",
			detail: "`series` must have at least 1 items",
		});
		expect(refusal({ ...TREND, breakdown_limit: 5000 })).toMatchObject({
			attr: "breakdown_limit",
			detail: "`breakdown_limit` must be at most 1000",
		});
		expect(refusal({ ...TREND, breakdown_limit: 2.5 })).toMatchObject({ attr: "breakdown_limit" });
		expect(refusal({ ...TREND, window: { from: true } })).toMatchObject({
			attr: "window.from",
			detail: "`window.from` must be a string or epoch milliseconds",
		});
		expect(refusal({ kind: "funnel", steps: [{ event: "a" }] })).toMatchObject({ attr: "steps" });
	});

	it("says what a filter must be", () => {
		const bad = refusal({ ...TREND, filters: [{ nonsense: true }] });
		expect(bad.attr).toMatch(/^filters\[0\]/);
	});

	it("refuses a body that is not an object", () => {
		expect(refusal([1, 2]).code).toBe("invalid_value");
		expect(refusal("trend").code).toBe("invalid_value");
	});
});
