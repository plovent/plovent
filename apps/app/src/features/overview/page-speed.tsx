/**
 * The overview's Page speed card (API.md §5.50): each page's Core Web
 * Vitals as Cloudflare Web Analytics measured them of real visitors, beside
 * its views here and, with a goal picked, the share of its sessions that
 * converted, so a slow page converting worse is one row. Plovent measures
 * no vitals itself; joined by path, never by person. Where Cloudflare's
 * side can't be read, the card is the site's pages alone, and says why.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { InfoIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Card, Mono } from "../../components/cards.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import type { AnswerTo } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";
import { answer, discovery, eventNames } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";

type Results = NonNullable<AnswerTo<{ kind: "web_vitals" }>["results"]>;
type Rating = Results["by_lcp"][number]["rating"];

const DOCS = "https://plovent.com/docs/page-speed";

/** The pages the card lists, Cloudflare's most loaded first. */
const LISTED = 15;

const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });

/** How the LCP groups are said: whether slow pages convert worse. */
const SPEEDS: Record<Rating, string> = {
	good: "Fast",
	needs_improvement: "Middling",
	poor: "Slow",
};

/** web.dev's thresholds for the p75: at or under the first is good, over the second poor. */
const THRESHOLDS = { lcp: [2500, 4000], inp: [200, 500], cls: [0.1, 0.25] } as const;

/** How web.dev rates a p75: good, needs improvement or poor; null where none was measured. */
const ratingOf = (metric: keyof typeof THRESHOLDS, value: number | null): Rating | null => {
	if (value === null) return null;
	const [good, poor] = THRESHOLDS[metric];
	return value <= good ? "good" : value <= poor ? "needs_improvement" : "poor";
};

/** A p75: good in the good tone, poor in weight, unmeasured muted. */
function Measure({
	metric,
	value,
	text,
}: {
	metric: keyof typeof THRESHOLDS;
	value: number | null;
	text: string;
}) {
	const rating = ratingOf(metric, value);
	return (
		<Text
			variant="small"
			tabular
			{...(rating === "good" ? { tone: "good" as const } : {})}
			{...(rating === null ? { tone: "muted" as const } : {})}
			{...(rating === "poor" ? { weight: "semibold" as const } : {})}
		>
			{text}
		</Text>
	);
}

const seconds = (ms: number | null) => (ms === null ? "–" : `${(ms / 1000).toFixed(1)} s`);
const millis = (ms: number | null) => (ms === null ? "–" : `${formatCount(Math.round(ms))} ms`);
const score = (cls: number | null) => (cls === null ? "–" : cls.toFixed(2));

export function PageSpeedCard() {
	const { stale } = useRange();
	const { data } = useSuspenseQuery(discovery());
	const [goal, setGoal] = useState<string | null>(null);
	// A deployment from before the question has none to ask: no card, rather than its refusal.
	if (!data.features.web_vitals) return null;
	return (
		<Card
			title="Page speed"
			wide
			stale={stale}
			aside={
				<Asked fallback={null}>
					<GoalPicker goal={goal} onGoal={setGoal} />
				</Asked>
			}
		>
			<Asked fallback={<Placeholder height="list" />}>
				<PageSpeed goal={goal} />
			</Asked>
		</Card>
	);
}

function GoalPicker({
	goal,
	onGoal,
}: {
	goal: string | null;
	onGoal: (goal: string | null) => void;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(eventNames(project.id));
	return (
		<Row gap="xs" alignItems="center">
			<Text variant="small" tone="muted" wrap="nowrap">
				Converts by
			</Text>
			<EventPicker
				events={data.map((event) => event.name).filter((name) => name !== "$pageview")}
				value={goal}
				label="Conversion event"
				placeholder="Pick an event"
				onChange={onGoal}
				onClear={() => onGoal(null)}
			/>
		</Row>
	);
}

function PageSpeed({ goal }: { goal: string | null }) {
	const project = useProject();
	const { from, long } = useRange();
	const { data } = useSuspenseQuery(
		answer(project.id, {
			kind: "web_vitals",
			window: { from },
			limit: LISTED,
			...(goal ? { conversion_goal: { event: goal } } : {}),
		}),
	);
	const results = data.results;
	if (!results) return null;
	const { cloudflare } = results;
	const read = cloudflare.status === "ok" || cloudflare.status === "partial";
	return (
		<Stack gap="s">
			{!read || cloudflare.status === "partial" ? (
				<Banner
					variant={cloudflare.status === "unavailable" ? "alert" : "default"}
					icon={<InfoIcon weight="fill" />}
					title={
						cloudflare.status === "partial"
							? "Cloudflare's measure covers part of this range"
							: cloudflare.status === "not_configured"
								? "Showing your pages; their speed comes from Cloudflare Web Analytics"
								: "Cloudflare's measure couldn't be read; showing your pages"
					}
					description={
						<>
							{cloudflare.detail}{" "}
							<Link href={DOCS} target="_blank" rel="noreferrer">
								How it's set up
							</Link>
						</>
					}
				/>
			) : null}
			{results.rows.length === 0 ? (
				<Nothing
					title="No pages yet"
					description={`No page views or page loads in the last ${long}.`}
				/>
			) : (
				<>
					{goal && results.by_lcp.length > 1 ? (
						<Text variant="small" tone="muted" wrap="pretty">
							{results.by_lcp
								.map(
									(group) =>
										`${SPEEDS[group.rating]} pages convert ${group.conversion_rate === null ? "–" : percent.format(group.conversion_rate)}`,
								)
								.join(" · ")}
							{" (sessions that saw them)."}
						</Text>
					) : null}
					<PagesTable rows={results.rows} read={read} goal={goal !== null} />
					<Text variant="small" tone="muted" wrap="pretty">
						Load, interaction and layout shift are the 75th percentile of real visitors' page loads,
						as Cloudflare Web Analytics measures them. Pages are matched by path alone.
					</Text>
				</>
			)}
		</Stack>
	);
}

function PagesTable({ rows, read, goal }: { rows: Results["rows"]; read: boolean; goal: boolean }) {
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Page</Table.Head>
					{read && (
						<>
							<Table.Head className="text-end" title="Largest Contentful Paint, p75">
								Load
							</Table.Head>
							<Table.Head className="text-end max-md:hidden" title="Interaction to Next Paint, p75">
								Interaction
							</Table.Head>
							<Table.Head className="text-end max-md:hidden" title="Cumulative Layout Shift, p75">
								Shift
							</Table.Head>
						</>
					)}
					<Table.Head className="text-end" title="Page views here">
						Views
					</Table.Head>
					{goal && (
						<Table.Head
							className="whitespace-nowrap text-end"
							title="Sessions that saw the page and converted, of those that saw it"
						>
							Converted
						</Table.Head>
					)}
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{rows.map((row) => (
					<Table.Row key={row.path}>
						<Table.Cell className="max-w-0 w-1/2 truncate" title={row.path}>
							<Mono>{row.path}</Mono>
						</Table.Cell>
						{read && (
							<>
								<Table.Cell className="text-end tabular-nums">
									<Measure
										metric="lcp"
										value={row.cloudflare?.lcp_p75_ms ?? null}
										text={seconds(row.cloudflare?.lcp_p75_ms ?? null)}
									/>
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums max-md:hidden">
									<Measure
										metric="inp"
										value={row.cloudflare?.inp_p75_ms ?? null}
										text={millis(row.cloudflare?.inp_p75_ms ?? null)}
									/>
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums max-md:hidden">
									<Measure
										metric="cls"
										value={row.cloudflare?.cls_p75 ?? null}
										text={score(row.cloudflare?.cls_p75 ?? null)}
									/>
								</Table.Cell>
							</>
						)}
						<Table.Cell className="text-end tabular-nums">{formatCount(row.views)}</Table.Cell>
						{goal && (
							<Table.Cell className="text-end tabular-nums">
								{row.conversion_rate === null ? "–" : percent.format(row.conversion_rate)}
							</Table.Cell>
						)}
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}
