/**
 * A saved insight's answer, drawn as its page draws it (API.md §5.28): a
 * trend, retention, paths, SQL or a funnel; any other kind is named, and
 * its question left to the API.
 */

import { BreakdownList, Mono } from "../../components/cards.tsx";
import { Nothing } from "../../components/states.tsx";
import type { AnswerTo, InsightAnswered, Question, SqlAnswered } from "../../lib/api.ts";
import { formatCount, formatPercent, type Interval } from "../../lib/format.ts";
import { figuresOf } from "../funnels/steps.ts";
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

/** A funnel's steps, each its people and its share of the first. */
function FunnelView({ data }: { data: AnswerTo<Question<"funnel">> }) {
	const results = data.results;
	const figures = figuresOf(results && "steps" in results ? results.steps : []);
	if (!figures[0]?.persons) {
		return <Nothing title="No one in it" description="No one did the first step in this range." />;
	}
	return (
		<BreakdownList
			head={["Step", "People"]}
			rows={figures.map((step) => ({
				key: String(step.step),
				label: (
					<>
						{step.step}. <Mono>{step.label}</Mono>
					</>
				),
				fill: step.ofFirst / 100,
				value: `${formatCount(step.persons)} · ${formatPercent(step.ofFirst)}`,
			}))}
		/>
	);
}
