/**
 * How long an experiment needs, and what to run (API.md §5.39): the people
 * each variant needs to see the change it's sized for, the days that takes
 * on the site's traffic, and the recommendation — an experiment where one
 * can conclude in time, else a guarded rollout, which catches a change that
 * breaks things but can't say whether it helps. The estimate's warning is
 * shown as it says it.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Stack, Text } from "@plovent/ui";

import { Facts } from "../../components/cards.tsx";
import type { Estimate } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";

/** Days said as a person reads them: a few, a number, or more than a lifetime. */
export function daysOf(days: number | null): string {
	if (days === null) return "–";
	if (days < 1) return "under a day";
	const whole = Math.ceil(days);
	if (whole > 3650) return "over ten years";
	return `${formatCount(whole)} ${whole === 1 ? "day" : "days"}`;
}

const SOURCES: Record<string, string> = {
	proxy: "views of the pages named",
	exposure: "its exposure event",
	flag: "its flag's calls",
	pageviews: "every page viewed, the most it could be",
	experiment: "its own exposures so far",
	given: "as given",
};

export function EstimateShown({ estimate }: { estimate: Estimate }) {
	const traffic = estimate.traffic as { source?: string; per_day?: number } | null;
	const guardrails = estimate.guardrails as {
		min_exposures?: number;
		days?: number | null;
		detectable_exceptions?: number | null;
		rollout?: Array<{ rollout_percentage: number; days: number | null }>;
	};
	const guarded = estimate.recommendation === "guarded_rollout";
	return (
		<Stack gap="m">
			<Stack gap="xs">
				<Text weight="semibold">
					{estimate.recommendation === "experiment" ? (
						<Badge variant="success">Run an experiment</Badge>
					) : guarded ? (
						<Badge variant="warning">A guarded rollout instead</Badge>
					) : (
						<Badge variant="secondary">Nothing to size it by yet</Badge>
					)}
				</Text>
				{guarded && (
					<Text variant="small" wrap="pretty">
						On this traffic an experiment can't conclude in time. Ship the change behind a plain
						flag, widened a rung at a time and watched by its guardrails: that catches a change that
						breaks things, eventually, but can't measure whether it helps.
					</Text>
				)}
			</Stack>
			{estimate.warning && (
				<Banner variant="alert" title="What the estimate says" description={estimate.warning} />
			)}
			<Facts
				facts={[
					{
						label: "People each variant needs",
						value:
							estimate.sample_size_per_variant === null
								? "–"
								: formatCount(Math.ceil(estimate.sample_size_per_variant)),
					},
					{ label: `At ${estimate.rollout_percentage}% of traffic`, value: daysOf(estimate.days) },
					{ label: "At everyone", value: daysOf(estimate.days_at_full_rollout) },
					{
						label: "Sized to see",
						value: `a ${estimate.minimum_detectable_effect}% change`,
					},
					{
						label: "Traffic",
						value:
							traffic?.per_day === undefined
								? "–"
								: `${formatCount(Math.round(traffic.per_day))} a day, ${SOURCES[traffic.source ?? ""] ?? traffic.source}`,
					},
					{
						label: "Baseline",
						value:
							estimate.baseline_value === null
								? "–"
								: estimate.metric_type === "funnel"
									? `${(estimate.baseline_value * 100).toFixed(1)}% convert`
									: estimate.baseline_value.toPrecision(3),
					},
				]}
			/>
			{guardrails.min_exposures !== undefined && (
				<Text variant="small" tone="muted" wrap="pretty">
					Its guardrails judge nothing until each side has {guardrails.min_exposures} people:{" "}
					{daysOf(guardrails.days ?? null)} at this rollout.
					{guardrails.detectable_exceptions != null &&
						` Then they'd catch a rise of ${guardrails.detectable_exceptions} or more exceptions per person.`}
				</Text>
			)}
			{guarded && guardrails.rollout && guardrails.rollout.length > 0 && (
				<Stack gap="2xs">
					<Text variant="small" weight="medium">
						A guarded rollout, rung by rung: days until each rung can be judged
					</Text>
					<Text variant="small" tone="muted" wrap="pretty">
						{guardrails.rollout
							.map((rung) => `${rung.rollout_percentage}%: ${daysOf(rung.days)}`)
							.join(" · ")}
					</Text>
				</Stack>
			)}
		</Stack>
	);
}
