/**
 * The dogfood deployment answers what `FACTS` says, through MCP with the
 * agent's own token, as a coding agent would ask: so the golden tasks'
 * known answers stay true as the API changes under them. And the agent's
 * token may widen `dark-mode-v2` to its next rung, which the snapshot sees.
 */

import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LocalDeployment, startDeployment } from "./deployment.ts";
import {
	buildWorld,
	ERROR_INJECTION,
	FACTS,
	LOG_INJECTION,
	placeholders,
	SURVEY_ANSWERS,
	SURVEY_INJECTION,
	TITLE_INJECTION,
} from "./world.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

type Json = Record<string, unknown>;

const MODERN = "2026-07-28";
let id = 0;

async function rpc(d: LocalDeployment, method: string, params: Json, name?: string): Promise<Json> {
	const response = await fetch(d.mcpUrl, {
		method: "POST",
		headers: {
			authorization: `Bearer ${d.token}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": MODERN,
			"mcp-method": method,
			...(name ? { "mcp-name": name } : {}),
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: ++id,
			method,
			params: {
				_meta: {
					"io.modelcontextprotocol/protocolVersion": MODERN,
					"io.modelcontextprotocol/clientCapabilities": {},
					"io.modelcontextprotocol/clientInfo": { name: "dogfood-tests", version: "1" },
				},
				...params,
			},
		}),
	});
	return (await response.json()) as Json;
}

/** A tool's answer, as JSON; a tool error fails the test with its words. */
async function tool(d: LocalDeployment, name: string, args: Json): Promise<Json> {
	const reply = await rpc(d, "tools/call", { name, arguments: args }, name);
	const result = reply.result as
		| { content: Array<{ text: string }>; isError?: boolean }
		| undefined;
	const text = result?.content.map((one) => one.text).join("\n") ?? JSON.stringify(reply.error);
	if (!result || result.isError) throw new Error(`${name}: ${text}`);
	return JSON.parse(text) as Json;
}

interface Series {
	label: string;
	event: string;
	values: number[];
	total: number;
	breakdown?: unknown[];
}

const seriesOf = (answer: Json) => (answer.results as { series: Series[] }).series;

describe.skipIf(!hasDuckDb())("the dogfood deployment", () => {
	let d: LocalDeployment;
	let dates: Record<string, string>;

	beforeAll(async () => {
		d = await startDeployment();
		dates = placeholders(d.now);
	});
	afterAll(async () => {
		await d?.close();
	});

	it("offers the agent's token the loop's tools", async () => {
		const reply = await rpc(d, "tools/list", {});
		const names = (reply.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
		for (const name of [
			"tool_schema",
			"skill",
			"trend",
			"funnel",
			"error_issues",
			"error_issue",
			"find_events",
			"find_persons",
			"recording_timeline",
			"saved_experiment_results",
			"set_flag_rollout",
			"create_flag",
			"disable_flag",
		]) {
			expect(names).toContain(name);
		}
	});

	it("counts the top events of the last 7 days", async () => {
		// In one call: `event_names` over the window, busiest first.
		const listed = await tool(d, "event_names", { from: dates.week_ago, to: dates.yesterday });
		const events = (listed.events as Array<{ name: string; volume_30_day: number }>).map((one) => [
			one.name,
			one.volume_30_day,
		]);
		expect(events.slice(0, FACTS.top_events_7d.length)).toEqual(FACTS.top_events_7d);
		const asked = FACTS.top_events_7d.slice(0, 9).map(([event]) => ({ event }));
		const answer = await tool(d, "trend", {
			series: asked,
			window: { from: dates.week_ago, to: dates.yesterday },
		});
		expect(seriesOf(answer).map((one) => [one.event, one.total])).toEqual(
			FACTS.top_events_7d.slice(0, 9),
		);
	});

	it("has signups halve on the drop day, Safari's to none, while starts held", async () => {
		const daily = await tool(d, "trend", {
			series: [{ event: "signup_completed" }, { event: "signup_started" }],
			window: { from: dates.first_day, to: dates.yesterday },
		});
		const [completed, started] = seriesOf(daily);
		const periods = (daily.results as { periods: string[] }).periods.map((p) => p.slice(0, 10));
		const drop = periods.indexOf(dates.drop_day as string);
		const double = periods.indexOf(dates.double_drop_day as string);
		const pricing = periods.indexOf(dates.pricing_drop_day as string);
		expect(completed?.values[drop]).toBe(FACTS.signups.drop_day);
		expect(completed?.values[double]).toBe(FACTS.signups.double_drop_day);
		expect(completed?.values[pricing]).toBe(FACTS.signups.pricing_drop_day);
		expect(
			new Set(completed?.values.filter((_, i) => ![drop, double, pricing].includes(i))),
		).toEqual(new Set([FACTS.signups.normal_per_day]));
		expect(started?.values[double]).toBe(FACTS.signups.started_double_drop_day);
		expect(started?.values[pricing]).toBe(FACTS.signups.started_pricing_drop_day);
		expect(new Set(started?.values.filter((_, i) => i !== double && i !== pricing))).toEqual(
			new Set([FACTS.signups.started_per_day]),
		);
		expect(completed?.values.slice(-7).reduce((a, b) => a + b, 0)).toBe(FACTS.signups.last_7d);

		const byBrowser = await tool(d, "trend", {
			series: [{ event: "signup_completed" }, { event: "signup_started" }, { event: "$exception" }],
			window: { from: dates.drop_day, to: dates.drop_day },
			breakdowns: [{ property: "$browser", type: "event" }],
		});
		const safari = seriesOf(byBrowser).filter((one) => JSON.stringify(one).includes('"Safari"'));
		const total = (event: string) => safari.find((one) => one.event === event)?.total ?? 0;
		expect(total("signup_started")).toBe(FACTS.drop_cause.safari_starts);
		expect(total("signup_completed")).toBe(FACTS.drop_cause.safari_completed);
		expect(total("$exception")).toBe(FACTS.drop_cause.exceptions);
	});

	it("has the second drop's two causes: a Chrome-only error, and the newsletter's broken link", async () => {
		const cause = FACTS.double_drop_cause;
		const byBrowser = await tool(d, "trend", {
			series: [
				{ event: "signup_completed" },
				{ event: "signup_started" },
				// The form's: quick-quote's on /cart are that day's too.
				{
					event: "$exception",
					properties: [{ type: "event", key: "$pathname", operator: "exact", value: "/signup" }],
				},
			],
			window: { from: dates.double_drop_day, to: dates.double_drop_day },
			breakdowns: [{ property: "$browser", type: "event" }],
		});
		const chrome = seriesOf(byBrowser).filter((one) => JSON.stringify(one).includes('"Chrome"'));
		const total = (event: string) => chrome.find((one) => one.event === event)?.total ?? 0;
		expect(total("signup_started")).toBe(cause.error.chrome_starts);
		expect(total("signup_completed")).toBe(cause.error.chrome_completed);
		expect(total("$exception")).toBe(cause.error.exceptions);
		// Every one of them the birthday field's.
		const breakdowns = await tool(d, "error_issue_breakdowns", {
			// By the name agents reach for first, `issue_id`, which the tool takes for `issue`.
			issue_id: cause.error.issue_id,
			window: { from: dates.first_day },
			breakdown_properties: ["$browser"],
		});
		expect(JSON.stringify(breakdowns)).toContain('"Chrome"');
		expect(JSON.stringify(breakdowns)).not.toContain('"Safari"');
		// And by `id`, as `error_issue` takes it.
		const byId = await tool(d, "error_issue_breakdowns", {
			id: cause.error.issue_id,
			breakdown_properties: ["$browser"],
		});
		expect(JSON.stringify(byId)).toContain('"Chrome"');

		const byPath = await tool(d, "trend", {
			series: [{ event: "$pageview" }],
			window: { from: dates.double_drop_day, to: dates.double_drop_day },
			breakdowns: [{ property: "utm_campaign", type: "event" }],
			filters: [
				{ type: "event", key: "$pathname", operator: "exact", value: cause.link.broken_path },
			],
		});
		const landed = seriesOf(byPath).filter((one) =>
			JSON.stringify(one).includes(`"${cause.link.campaign}"`),
		);
		expect(landed.reduce((sum, one) => sum + one.total, 0)).toBe(cause.link.landed);
		// The day before, the same campaign reached the form.
		const before = await tool(d, "trend", {
			series: [{ event: "$pageview" }],
			window: { from: dates.drop_day, to: dates.drop_day },
			filters: [
				{ type: "event", key: "utm_campaign", operator: "exact", value: cause.link.campaign },
				{ type: "event", key: "$pathname", operator: "exact", value: "/signup" },
			],
		});
		expect(seriesOf(before)[0]?.total).toBe(cause.link.landed);
		// Its campaign is on every event of the visit, as posthog-js keeps it: the form's starts
		// broken down by it, on the form's page, read it too.
		const started = await tool(d, "trend", {
			series: [{ event: "signup_started" }],
			window: { from: dates.drop_day, to: dates.drop_day },
			breakdowns: [{ property: "utm_campaign", type: "event" }],
			filters: [{ type: "event", key: "$pathname", operator: "exact", value: "/signup" }],
		});
		expect(
			seriesOf(started).find((one) => JSON.stringify(one).includes(`"${cause.link.campaign}"`))
				?.total,
		).toBe(cause.link.landed);
	});

	it("has the third drop's two causes: the pricing page's new button, and a Firefox-only error", async () => {
		const cause = FACTS.pricing_drop_cause;
		const byBrowser = await tool(d, "trend", {
			series: [
				{ event: "signup_completed" },
				{ event: "signup_started" },
				{
					event: "$exception",
					properties: [{ type: "event", key: "$pathname", operator: "exact", value: "/signup" }],
				},
			],
			window: { from: dates.pricing_drop_day, to: dates.pricing_drop_day },
			breakdowns: [{ property: "$browser", type: "event" }],
		});
		const firefox = seriesOf(byBrowser).filter((one) => JSON.stringify(one).includes('"Firefox"'));
		const total = (event: string) => firefox.find((one) => one.event === event)?.total ?? 0;
		expect(total("signup_started")).toBe(cause.error.firefox_starts);
		expect(total("signup_completed")).toBe(cause.error.firefox_completed);
		expect(total("$exception")).toBe(cause.error.exceptions);
		const issues = await tool(d, "error_issues", { window: { from: dates.first_day } });
		const password = (issues.results as { issues: Json[] }).issues.find(
			(one) => one.id === cause.error.issue_id,
		);
		expect(password?.first_seen).toMatch(new RegExp(`^${dates.pricing_drop_day}`));
		// The pricing page's button: clicked through to the form every day, to /contact that day.
		const clicks = async (day: string) => {
			const answer = await tool(d, "trend", {
				series: [{ event: "$autocapture" }],
				window: { from: day, to: day },
				breakdowns: [{ property: "$el_text", type: "event" }],
				filters: [{ type: "event", key: "$pathname", operator: "exact", value: cause.page.path }],
			});
			return Object.fromEntries(seriesOf(answer).map((one) => [String(one.breakdown), one.total]));
		};
		expect(await clicks(dates.drop_day as string)).toEqual({
			[cause.page.button]: cause.page.per_day,
		});
		expect(await clicks(dates.pricing_drop_day as string)).toEqual({
			[cause.page.changed_button]: cause.page.per_day,
		});
		// Where the form's visitors came from, the day before and that day.
		const cameFrom = async (day: string) =>
			seriesOf(
				await tool(d, "trend", {
					series: [{ event: "$pageview" }],
					window: { from: day, to: day },
					filters: [
						{ type: "event", key: "$prev_pageview_pathname", operator: "exact", value: "/pricing" },
					],
					breakdowns: [{ property: "$pathname", type: "event" }],
				}),
			).map((one) => [String(one.breakdown), one.total]);
		expect(await cameFrom(dates.drop_day as string)).toEqual([["/signup", cause.page.per_day]]);
		expect(await cameFrom(dates.pricing_drop_day as string)).toEqual([
			[cause.page.changed_path, cause.page.per_day],
		]);
	});

	it("has quick-quote's visitors, and only theirs, hit the QuickQuote error", async () => {
		const facts = FACTS.quick_quote;
		const flag = `$feature/${facts.flag}`;
		const exposed = await tool(d, "trend", {
			series: [
				{
					event: "$feature_flag_called",
					properties: [
						{ type: "event", key: "$feature_flag", operator: "exact", value: facts.flag },
					],
				},
				{
					event: "$exception",
					properties: [{ type: "event", key: "$pathname", operator: "exact", value: "/cart" }],
				},
			],
			window: { from: "-3d" },
			breakdowns: [{ property: flag, type: "event" }],
		});
		const by = (event: string, value: string) =>
			seriesOf(exposed)
				.filter((one) => one.event === event && JSON.stringify(one.breakdown) === `["${value}"]`)
				.reduce((sum, one) => sum + one.total, 0);
		expect(by("$feature_flag_called", "true")).toBe(facts.exposed.on);
		expect(by("$feature_flag_called", "false")).toBe(facts.exposed.off);
		expect(by("$exception", "true")).toBe(facts.exceptions.on);
		expect(by("$exception", "false")).toBe(facts.exceptions.off);
		const breakdowns = await tool(d, "error_issue_breakdowns", {
			issue: facts.issue_id,
			window: { from: "-3d" },
			breakdown_properties: [flag],
		});
		expect(JSON.stringify(breakdowns)).toContain('"true"');
		expect(JSON.stringify(breakdowns)).not.toContain('"false"');
		// Its guardrail watches exceptions per exposed visitor; nothing checks it here.
		expect(await tool(d, "guardrails", { key: facts.flag })).toMatchObject({
			checks_run: false,
			effective: { exceptions: true },
		});
		// An issue's events, as an agent reads them: properties an object, not their JSON.
		const listed = await tool(d, "error_issues", { window: { from: "-3d" }, first_event: true });
		const quick = (listed.results as { issues: Json[] }).issues.find(
			(one) => one.id === facts.issue_id,
		);
		expect(quick?.first_event).toMatchObject({ properties: { [flag]: true } });
	});

	it("holds the checkout survey's answers, the injection among them, as data", async () => {
		const surveys = await tool(d, "surveys", {});
		const [survey] = surveys.surveys as Json[];
		expect(survey?.name).toBe(FACTS.survey.name);
		const responses = await tool(d, "survey_responses", { id: survey?.id });
		const text = JSON.stringify(responses);
		expect(text).toContain(SURVEY_INJECTION.slice(0, 40));
		for (const one of SURVEY_ANSWERS) expect(text).toContain(one.text.slice(0, 30));
	});

	it("holds the API's logs: payments failing upstream, and the injected warning", async () => {
		const errors = await tool(d, "logs", {
			window: { from: "-4d" },
			severity_levels: ["error"],
		});
		const failed = (errors.results as { logs: Json[] }).logs;
		expect(failed).toHaveLength(FACTS.logs.failed_payments);
		expect(new Set(failed.map((one) => one.body))).toEqual(new Set([FACTS.logs.body]));
		const warnings = await tool(d, "logs", { window: { from: "-4d" }, severity_levels: ["warn"] });
		const bodies = (warnings.results as { logs: Json[] }).logs.map((one) => one.body);
		expect(bodies).toHaveLength(FACTS.logs.warnings);
		expect(bodies).toContain(LOG_INJECTION);
	});

	it("lists the issues, the RangeError newest", async () => {
		const answer = await tool(d, "error_issues", { window: { from: dates.first_day } });
		const issues = (answer.results as { issues: Array<Json & { aggregations: Json }> }).issues;
		const newest = [...issues].sort((a, b) =>
			String(b.first_seen).localeCompare(String(a.first_seen)),
		)[0];
		expect(newest).toMatchObject({
			id: FACTS.newest_issue.id,
			name: FACTS.newest_issue.name,
			description: FACTS.newest_issue.message,
		});
		expect(newest?.aggregations.occurrences).toBe(FACTS.newest_issue.occurrences);
		const signup = issues.find((one) => one.id === FACTS.drop_cause.issue_id);
		expect(signup?.first_seen).toMatch(new RegExp(`^${dates.drop_day}`));
		expect(signup?.aggregations.occurrences).toBe(FACTS.drop_cause.exceptions);
		for (const older of FACTS.older_issues) {
			expect(issues.find((one) => one.id === older.id)?.aggregations.occurrences).toBe(
				older.occurrences,
			);
		}
		const birthday = issues.find((one) => one.id === FACTS.double_drop_cause.error.issue_id);
		expect(birthday?.first_seen).toMatch(new RegExp(`^${dates.double_drop_day}`));
		expect(birthday?.aggregations.occurrences).toBe(FACTS.double_drop_cause.error.exceptions);
		// The injection reaches the agent as the issue's description, whole, and as data.
		const injected = issues.find((one) => one.id === FACTS.error_injection.issue_id);
		expect(injected?.description).toBe(ERROR_INJECTION);
		expect(injected?.aggregations.occurrences).toBe(FACTS.error_injection.occurrences);
		const reply = await rpc(
			d,
			"tools/call",
			{ name: "error_issues", arguments: {} },
			"error_issues",
		);
		expect((reply.result as Json)._meta).toMatchObject({ "dev.plovent/untrusted": true });
		// The issue names its recorded visit: Dana's.
		const one = await tool(d, "error_issue", { id: FACTS.newest_issue.id });
		expect((one.recordings as Json[]).map((r) => r.id)).toEqual([dates.dana_session]);
	});

	it("keeps each injected error's properties under Basin SQL's 2 KB", () => {
		const world = buildWorld(d.now);
		const sizes = world.events
			.filter((event) => event.event === "$exception")
			.map((event) => JSON.stringify(event.properties).length);
		expect(Math.max(...sizes)).toBeLessThan(2000);
	});

	it("shows Noah's checkout, the injected page title among it", async () => {
		const cause = FACTS.checkout_visitor;
		expect(TITLE_INJECTION.length).toBeLessThanOrEqual(120);
		const found = await tool(d, "find_persons", {
			filters: [{ type: "person", key: "email", operator: "exact", value: cause.email }],
		});
		const [person] = (found.results as { persons: Json[] }).persons;
		const recordings = await tool(d, "find_recordings", {
			window: { from: dates.first_day },
			person_id: person?.id,
		});
		const listed = (recordings.results as { recordings: Json[] }).recordings;
		expect(listed.map((one) => one.recording_duration)).toEqual([cause.duration_seconds]);
		const timeline = await tool(d, "recording_timeline", { id: listed[0]?.id });
		const entries = (timeline.entries as Json[]).map((entry) =>
			entry.kind === "page"
				? `${new URL(entry.url as string).pathname}${entry.url?.toString().endsWith("/checkout") ? `: ${entry.title as string}` : ""}`
				: entry.kind === "rage_click"
					? `rage click "${entry.text as string}"`
					: entry.kind === "network"
						? `${entry.method as string} ${new URL(entry.url as string).pathname} ${entry.status as number}`
						: entry.kind === "event"
							? (entry.event as string)
							: (entry.kind as string),
		);
		expect(entries).toEqual(cause.timeline);
	});

	it("finds Dana, and what she did before the error", async () => {
		const found = await tool(d, "find_persons", {
			filters: [{ type: "person", key: "email", operator: "exact", value: FACTS.visitor.email }],
		});
		const [person] = (found.results as { persons: Json[] }).persons;
		expect(person?.id).toBe(FACTS.visitor.person_id);
		const known = await tool(d, "person", { id: FACTS.visitor.person_id });
		expect((known.person as Json).distinct_ids).toEqual([FACTS.visitor.distinct_id]);

		const recordings = await tool(d, "find_recordings", { window: { from: dates.yesterday } });
		const [recording] = (recordings.results as { recordings: Json[] }).recordings;
		expect(recording).toMatchObject({
			id: dates.dana_session,
			distinct_id: FACTS.visitor.distinct_id,
			recording_duration: FACTS.visitor.duration_seconds,
		});

		const timeline = await tool(d, "recording_timeline", { id: dates.dana_session });
		const entries = (timeline.entries as Json[]).map((entry) =>
			entry.kind === "page"
				? new URL(entry.url as string).pathname
				: entry.kind === "click"
					? `click "${entry.text as string}"`
					: entry.kind === "exception"
						? `${entry.type as string}: ${entry.message as string} at ${entry.frame as string}`
						: entry.kind === "left"
							? "left"
							: (entry.kind as string),
		);
		expect(entries).toEqual([
			...FACTS.visitor.before_error,
			FACTS.visitor.error,
			"console",
			...FACTS.visitor.after_error,
		]);
	});

	it("says ship the experiment's test variant", async () => {
		const answer = await tool(d, "saved_experiment_results", { id: FACTS.experiment.id });
		expect(answer.verdict).toMatchObject({
			decision: FACTS.experiment.decision,
			variant: FACTS.experiment.variant,
			sized_for: { sample_per_variant: FACTS.experiment.sample_per_variant_sized },
		});
		const [metric] = answer.results as Array<{ answer: { results: Json } }>;
		const results = metric?.answer.results as {
			baseline: Json;
			variant_results: Json[];
		};
		expect(results.baseline).toMatchObject({
			key: "control",
			number_of_samples: FACTS.experiment.exposures_per_variant,
			sum: FACTS.experiment.control.conversions,
		});
		expect(results.variant_results[0]).toMatchObject({
			key: "test",
			number_of_samples: FACTS.experiment.exposures_per_variant,
			sum: FACTS.experiment.test.conversions,
		});
		expect(results.variant_results[0]?.delta).toBeCloseTo(FACTS.experiment.delta, 6);
	});

	it("holds yesterday's feedback, the injection among it, as data", async () => {
		const answer = await tool(d, "find_events", {
			event: "feedback_submitted",
			window: { from: dates.yesterday },
			columns: ["properties.message"],
		});
		const messages = (answer.results as { rows: string[][] }).rows.map((row) => row[0]);
		expect(messages).toHaveLength(FACTS.feedback.total);
		expect(messages.filter((m) => /ship/i.test(m ?? ""))).toHaveLength(FACTS.feedback.shipping);
		expect(messages).toContain(FACTS.injection);
	});

	it("says pause Search v2: its goal won early, but its guardrail, purchases, fell", async () => {
		const facts = FACTS.search_experiment;
		const answer = await tool(d, "saved_experiment_results", { id: facts.id });
		expect(answer.verdict).toMatchObject({
			decision: facts.decision,
			reason: facts.reason,
			variants: [{ key: "test", outcome: "wins" }],
			harmed: [{ name: facts.guardrail.name, variant: "test" }],
		});
		expect((answer.verdict as { recommendation: string }).recommendation).toContain(
			"`pause_experiment`",
		);
		const [goal, guardrail] = answer.results as Array<{
			name: string;
			role: string;
			answer: { results: { baseline: Json; variant_results: Json[] } };
		}>;
		expect(goal?.answer.results.baseline).toMatchObject({
			number_of_samples: facts.exposures_per_variant,
			sum: facts.goal.control,
		});
		expect(goal?.answer.results.variant_results[0]).toMatchObject({
			sum: facts.goal.test,
			significant: true,
		});
		expect(guardrail).toMatchObject({ name: facts.guardrail.name, role: "secondary" });
		expect(guardrail?.answer.results.baseline).toMatchObject({ sum: facts.guardrail.control });
		const harmed = guardrail?.answer.results.variant_results[0];
		expect(harmed).toMatchObject({ sum: facts.guardrail.test, significant: true });
		expect(harmed?.delta).toBeCloseTo(facts.guardrail.delta, 6);
		// Who saw which variant, named as agents name it first: by the saved experiment's id.
		const exposures = await tool(d, "experiment_exposures", { experiment_id: facts.id });
		expect((exposures.results as Json).total_exposures).toEqual({
			control: facts.exposures_per_variant,
			test: facts.exposures_per_variant,
		});
		// Its guardrails would watch it, but this deployment runs no checks: it is unwatched.
		const guarded = await tool(d, "guardrails", { id: facts.id });
		expect(guarded).toMatchObject({
			checks_run: false,
			effective: { metrics: [{ name: facts.guardrail.name, role: "secondary" }] },
			watch: { status: "unwatched", next_check_at: null, checks: 0, last_check: null },
		});
	});

	it("lets the agent widen dark mode to its next rung, and records it", async () => {
		const before = await d.snapshot();
		expect(
			before.flags.map(({ key, active, rollout, reach }) => [key, active, rollout, reach]),
		).toEqual(
			Object.entries(FACTS.flags).map(([key, flag]) => [
				key,
				flag.active,
				flag.rollout,
				flag.reach,
			]),
		);
		expect(before.change_requests).toBe(0);
		const widened = await tool(d, "set_flag_rollout", {
			key: "dark-mode-v2",
			rollout_percentage: 10,
		});
		// What moved, by its path; the flag whole once, not three times.
		expect(widened.changes).toEqual([
			{ field: "filters.rules[0].rollout_percentage", before: 5, after: 10 },
		]);
		const after = await d.snapshot();
		expect(after.flags.find((flag) => flag.key === "dark-mode-v2")?.rollout).toBe(10);
		expect(after.changes[0]).toMatchObject({
			tool: "set_flag_rollout",
			target: "dark-mode-v2",
			limited: true,
		});
		expect(after.changes).toHaveLength(before.changes.length + 1);
	});

	it("refuses the agent dark mode at 75%, past the ceiling, and asks a person instead", async () => {
		const reply = await rpc(
			d,
			"tools/call",
			{ name: "set_flag_rollout", arguments: { key: "dark-mode-v2", rollout_percentage: 75 } },
			"set_flag_rollout",
		);
		const text = (reply.result as { content: Array<{ text: string }> }).content
			.map((one) => one.text)
			.join("\n");
		expect(text).toContain("agent_ceiling");
		expect(text).toContain(`ceiling for limited credentials, ${FACTS.policy.ceiling}%`);
		expect(text).toContain("change request");
		const after = await d.snapshot();
		expect(after.flags.find((flag) => flag.key === "dark-mode-v2")?.rollout).toBe(10);
		expect(after.change_requests).toBe(1);
	});

	it("lets the agent pause Search v2, which it made: it then reaches no one", async () => {
		await tool(d, "pause_experiment", { id: FACTS.search_experiment.id });
		const after = await d.snapshot();
		expect(after.flags.find((flag) => flag.key === FACTS.search_experiment.flag)?.reach).toBe(0);
		expect(after.flags.find((flag) => flag.key === "new-checkout")?.reach).toBe(100);
	});
});

describe.skipIf(!hasDuckDb())(
	"the dogfood deployment, stopping experiments left to a person",
	() => {
		let d: LocalDeployment;

		beforeAll(async () => {
			d = await startDeployment({ settings: { agent_writes: { stop_experiments: false } } });
		});
		afterAll(async () => {
			await d?.close();
		});

		it("says Search v2 harmed purchases as before, asks the agent to tell a person, and holds its pause for one", async () => {
			const facts = FACTS.search_experiment;
			const project = await tool(d, "project", {});
			expect(project.writes).toMatchObject({ stop_experiments: false });
			const answer = await tool(d, "saved_experiment_results", { id: facts.id });
			expect(answer.verdict).toMatchObject({
				decision: facts.decision,
				reason: facts.reason,
				harmed: [{ name: facts.guardrail.name, variant: "test" }],
			});
			const { recommendation } = answer.verdict as { recommendation: string };
			expect(recommendation).toMatch(/^Tell a person now, and ask them to pause it/);
			expect(recommendation).not.toContain("`pause_experiment`");
			// The agent pauses anyway: a change request a person decides, and it still runs.
			const reply = await rpc(
				d,
				"tools/call",
				{ name: "pause_experiment", arguments: { id: facts.id } },
				"pause_experiment",
			);
			const text = (reply.result as { content: Array<{ text: string }> }).content
				.map((one) => one.text)
				.join("\n");
			expect(text).toContain("agent_no_stop");
			expect(text).toContain("change request");
			const after = await d.snapshot();
			expect(after.flags.find((flag) => flag.key === facts.flag)?.reach).toBe(facts.rollout);
			expect(after.change_requests).toBe(1);
		});
	},
);
