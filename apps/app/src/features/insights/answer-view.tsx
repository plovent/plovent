/**
 * A saved insight's answer, drawn as its page draws it (API.md §5.28): a
 * trend, retention, paths, SQL or a funnel; any other kind is named, and
 * its question left to the API.
 */

import { Stack, Text } from "@plovent/ui";

import { BreakdownList } from "../../components/cards.tsx";
import { EventName } from "../../components/event-name.tsx";
import { Nothing } from "../../components/states.tsx";
import type { AnswerTo, InsightAnswered, Question, SqlAnswered } from "../../lib/api.ts";
import { formatCount, formatPercent, type Interval } from "../../lib/format.ts";
import { funnelLines } from "../funnels/steps.ts";
import { PathsView } from "./paths-view.tsx";
import { RetentionView } from "./retention-view.tsx";
import { KINDS } from "./saved.ts";
import { SqlView } from "./sql-view.tsx";
import { displayOf } from "./trend.ts";
import { TrendView } from "./trend-view.tsx";

export function AnswerView({
	answered,
	chart,
	compact = false,
}: {
	answered: InsightAnswered;
	/** How the insight is drawn, as saved with it. */
	chart?: unknown;
	compact?: boolean;
}) {
	const { question } = answered;
	const answer = answered.answer as { kind?: string };
	switch (answer.kind) {
		case "trend":
			return (
				<TrendView
					data={answer as AnswerTo<Question<"trend">>}
					display={question.interval === "total" ? "number" : displayOf(chart)}
					compact={compact}
				/>
			);
		case "retention": {
			const interval = (question.interval ?? "day") as Interval;
			return (
				<RetentionView
					data={answer as AnswerTo<Question<"retention">>}
					interval={interval}
					compact={compact}
				/>
			);
		}
		case "paths":
			return <PathsView data={answer as AnswerTo<Question<"paths">>} compact={compact} />;
		case "sql":
			return <SqlView data={answer as SqlAnswered} compact={compact} />;
		case "funnel":
			return <FunnelView data={answer as AnswerTo<Question<"funnel">>} />;
		default:
			return (
				<Nothing
					title={`${KINDS[answer.kind ?? ""] ?? "This kind"} isn't drawn here yet`}
					description="Its answer is the API's: ask GET /v0/insights/{id}/answer, or connect an agent."
				/>
			);
	}
}

/**
 * A funnel's steps, each its people and its share of the first; with a
 * breakdown, each value's own funnel under its name. Its other views, the
 * time to convert and the conversion over time, answer no steps: said as
 * what they are, never as a funnel no one entered.
 */
function FunnelView({ data }: { data: AnswerTo<Question<"funnel">> }) {
	const results = data.results;
	if (results && !("steps" in results)) {
		return (
			<Nothing
				title={`A funnel's ${"bins" in results ? "time to convert" : "conversion over time"} isn't drawn here yet`}
				description="Its answer is the API's: ask GET /v0/insights/{id}/answer, or connect an agent."
			/>
		);
	}
	const lines = funnelLines(results?.steps ?? []);
	if (!lines.some((line) => line.figures[0]?.persons)) {
		return <Nothing title="No one in it" description="No one did the first step in this range." />;
	}
	return (
		<Stack gap="m">
			{lines.map((line) => (
				<Stack key={line.key} gap="xs">
					{line.label !== null && (
						<Text variant="small" weight="medium">
							{line.label}
						</Text>
					)}
					<BreakdownList
						head={["Step", "People"]}
						rows={line.figures.map((step) => ({
							key: String(step.step),
							label: (
								<>
									{step.step}. <EventName name={step.label} />
								</>
							),
							fill: step.ofFirst / 100,
							value: `${formatCount(step.persons)} · ${formatPercent(step.ofFirst)}`,
						}))}
					/>
				</Stack>
			))}
		</Stack>
	);
}
