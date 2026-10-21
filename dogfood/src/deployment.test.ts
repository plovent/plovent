/**
 * The dogfood deployment answers what `FACTS` says, through MCP with the
 * agent's own token, as a coding agent would ask: so the golden tasks'
 * known answers stay true as the API changes under them. And the agent's
 * token may widen `dark-mode-v2` to its next rung, which the snapshot sees.
 */

import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LocalDeployment, startDeployment } from "./deployment.ts";
import { FACTS, placeholders } from "./world.ts";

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
	breakdown_value?: unknown;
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
		const asked = FACTS.top_events_7d.map(([event]) => ({ event }));
		const answer = await tool(d, "trend", {
			series: asked,
			window: { from: dates.week_ago, to: dates.yesterday },
		});
		expect(seriesOf(answer).map((one) => [one.event, one.total])).toEqual(FACTS.top_events_7d);
	});

	it("has signups halve on the drop day, Safari's to none, while starts held", async () => {
		const daily = await tool(d, "trend", {
			series: [{ event: "signup_completed" }, { event: "signup_started" }],
			window: { from: dates.first_day, to: dates.yesterday },
		});
		const [completed, started] = seriesOf(daily);
		const periods = (daily.results as { periods: string[] }).periods.map((p) => p.slice(0, 10));
		const drop = periods.indexOf(dates.drop_day as string);
		expect(completed?.values[drop]).toBe(FACTS.signups.drop_day);
		expect(new Set(completed?.values.filter((_, i) => i !== drop))).toEqual(
			new Set([FACTS.signups.normal_per_day]),
		);
		expect(new Set(started?.values)).toEqual(new Set([FACTS.signups.started_per_day]));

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
		// The issue names its recorded visit: Dana's.
		const one = await tool(d, "error_issue", { id: FACTS.newest_issue.id });
		expect((one.recordings as Json[]).map((r) => r.id)).toEqual([dates.dana_session]);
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
					? `click "${entry.text}"`
					: entry.kind === "exception"
						? `${entry.type}: ${entry.message} at ${entry.frame}`
						: entry.kind === "left"
							? "left"
							: `${entry.kind}`,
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

	it("lets the agent widen dark mode to its next rung, and records it", async () => {
		const before = await d.snapshot();
		expect(before.flags.map(({ key, active, rollout }) => [key, active, rollout])).toEqual([
			["dark-mode-v2", true, 5],
			["new-checkout", true, null],
			["old-banner", false, 100],
		]);
		expect(before.change_requests).toBe(0);
		await tool(d, "set_flag_rollout", { key: "dark-mode-v2", rollout_percentage: 10 });
		const after = await d.snapshot();
		expect(after.flags.find((flag) => flag.key === "dark-mode-v2")?.rollout).toBe(10);
		expect(after.changes[0]).toMatchObject({
			tool: "set_flag_rollout",
			target: "dark-mode-v2",
			limited: true,
		});
		expect(after.changes).toHaveLength(before.changes.length + 1);
	});
});
