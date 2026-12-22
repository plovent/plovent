/**
 * What the project spends against its limits, and when it reaches them at
 * its pace: the month's spend against its budget, by what it went on, and
 * today's events, and their rows' bytes, against the daily quota (API.md
 * §3.10). Told, not refused:
 * past the budget the deployment keeps one visitor in some, and past the
 * quota it stores nothing more that day. And what of it bots took, where
 * the deployment keeps the bot filter's audit (§4.9, `bots-card.tsx`).
 */

import { Meter } from "@cloudflare/kumo/components/meter";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";

import { Card, Facts } from "../../components/cards.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { formatBytes, formatCount } from "../../lib/format.ts";
import { usage } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { BotsCard } from "./bots-card.tsx";
import { budgetReached, monthGone, quotaReached } from "./pace.ts";

const usd = new Intl.NumberFormat("en", { style: "currency", currency: "USD" });
const when = new Intl.DateTimeFormat("en", {
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
	timeZone: "UTC",
	timeZoneName: "short",
});

export function Usage() {
	return (
		<>
			<PageHeader
				title="Usage"
				description="What this project spends against its budget and its daily quota, and what of it bots took."
			/>
			<PageBody>
				<Asked
					fallback={
						<Card title="This month" wide>
							<Placeholder height="chart" />
						</Card>
					}
				>
					<Limits />
				</Asked>
			</PageBody>
		</>
	);
}

function Limits() {
	const project = useProject();
	const { data: limits, dataUpdatedAt } = useSuspenseQuery(usage(project.id));
	if (!limits)
		return (
			<Card title="Usage" wide>
				<Nothing
					title="No usage counted"
					description="This deployment keeps no count of its usage, so there's nothing to show."
				/>
			</Card>
		);
	// As of when they were counted: the pace is of what had come in then.
	const now = dataUpdatedAt;
	return (
		<>
			<MonthCard
				budget={limits.monthly_budget ?? null}
				month={limits.month ?? null}
				sample={limits.sample ?? null}
				now={now}
			/>
			<DayCard
				quota={limits.daily_event_quota}
				today={limits.events_today}
				byteQuota={limits.daily_byte_quota ?? null}
				bytesToday={limits.bytes_today ?? null}
				over={limits.over_quota}
				now={now}
			/>
			<BotsCard now={now} />
		</>
	);
}

interface Month {
	month: string;
	events: number;
	spent: number;
	costs: { events: number; recordings: number; evaluations: number };
	projected: number | null;
}

function MonthCard({
	budget,
	month,
	sample,
	now,
}: {
	budget: number | null;
	month: Month | null;
	sample: number | null;
	now: number;
}) {
	if (!month) return <Card title="This month">Nothing has been counted this month yet.</Card>;
	const reached = budget === null ? null : budgetReached(month.spent, budget, now);
	const gone = Math.round(monthGone(now) * 100);
	return (
		<Card
			title="This month"
			aside={
				<Text variant="small" tone="muted">
					{gone}% of it gone
				</Text>
			}
		>
			<Stack gap="m">
				{budget === null ? (
					<Text as="p" variant="small" wrap="pretty">
						{usd.format(month.spent)} spent, and no budget set, so nothing tells you of a flood.
					</Text>
				) : (
					<Meter
						label="Spent of the budget"
						value={Math.min(100, (month.spent / budget) * 100)}
						customValue={`${usd.format(month.spent)} of ${usd.format(budget)}`}
					/>
				)}
				{reached && (
					<Text as="p" variant="small" wrap="pretty">
						{budgetSaid(reached, sample)}
					</Text>
				)}
				<Facts
					facts={[
						{ label: "Events", value: formatCount(month.events) },
						{ label: "On events", value: usd.format(month.costs.events) },
						{ label: "On recordings", value: usd.format(month.costs.recordings) },
						{ label: "On AI evaluations", value: usd.format(month.costs.evaluations) },
						{
							label: "At this pace, the month",
							value: month.projected === null ? "–" : usd.format(month.projected),
						},
					]}
				/>
			</Stack>
		</Card>
	);
}

function budgetSaid(reached: NonNullable<ReturnType<typeof budgetReached>>, sample: number | null) {
	const keeping =
		sample !== null && sample > 1
			? ` It keeps one visitor in ${sample} now, each counted as ${sample}.`
			: "";
	switch (reached.kind) {
		case "reached":
			return `The budget is spent. Past it, the deployment keeps one visitor in two, then fewer as the month goes on.${keeping}`;
		case "on":
			return `At this pace the budget is spent ${when.format(reached.at)}. Past it, the deployment keeps one visitor in two.`;
		case "not-this-month":
			return "At this pace the month stays under its budget.";
	}
}

function DayCard({
	quota,
	today,
	byteQuota,
	bytesToday,
	over,
	now,
}: {
	quota: number | null;
	today: number | null;
	/** The day's rows against their bytes, where the deployment counts them. */
	byteQuota: number | null;
	bytesToday: number | null;
	over: boolean;
	now: number;
}) {
	if (quota === null || today === null)
		return <Card title="Today">This project has no daily quota.</Card>;
	const reached = quotaReached(today, quota, now);
	// Over by its data alone, its events still under: said, or the meter above reads as room left.
	const byData = over && today < quota && byteQuota !== null && (bytesToday ?? 0) >= byteQuota;
	return (
		<Card
			title="Today"
			aside={
				<Text variant="small" tone="muted">
					UTC
				</Text>
			}
		>
			<Stack gap="m">
				<Meter
					label="Events of the daily quota"
					value={Math.min(100, (today / quota) * 100)}
					customValue={`${formatCount(today)} of ${formatCount(quota)}`}
				/>
				{byteQuota !== null && bytesToday !== null && (
					<Meter
						label="Data of the daily quota"
						value={Math.min(100, (bytesToday / byteQuota) * 100)}
						customValue={`${formatBytes(bytesToday)} of ${formatBytes(byteQuota)}`}
					/>
				)}
				{(over || reached) && (
					<Text as="p" variant="small" wrap="pretty">
						{byData
							? "The quota is reached by the data today's events carry: events past it aren't stored until midnight UTC."
							: over || reached?.kind === "reached"
								? "The quota is reached: events past it aren't stored until midnight UTC."
								: reached?.kind === "on"
									? `At today's pace the quota is reached ${when.format(reached.at)}, and events past it aren't stored until midnight UTC.`
									: "At today's pace the day stays under its quota."}
					</Text>
				)}
			</Stack>
		</Card>
	);
}
