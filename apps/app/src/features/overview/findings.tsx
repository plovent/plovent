/**
 * The overview's findings card (API.md §5.58): the latest weekly digest,
 * what changed in the last week against the same weekdays of the weeks
 * before, tested, five findings at most, each in Plovent's sentence; its
 * prose above them, a model's only where it wrote no number. Then, where
 * Search Console is connected, what in its figures is worth acting on
 * (`search_opportunities`, §5.72): low CTR on the first pages, striking
 * distance and falling pages, five at most, each naming its query and page.
 * And first, any of the project's alerts firing now, each linked to its
 * page (§5.29). None of these, or a deployment that keeps none, is no card.
 */

import { Link } from "@cloudflare/kumo/components/link";
import {
	ArrowDownRightIcon,
	ArrowUpRightIcon,
	BellRingingIcon,
	MagnifyingGlassIcon,
} from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";

import { Card } from "../../components/cards.tsx";
import { Asked } from "../../components/states.tsx";
import type { AlertObject } from "../../lib/api.ts";
import { alerts, answer, discovery, findings } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { formatSearchDay, type SearchFinding } from "../search/search.ts";

const day = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" });

const STATES = {
	nothing_notable: "Nothing notable this week.",
	not_enough_history:
		"Too little history yet: four weeks before this one are needed to compare it with.",
	not_read: "This week's digest was not read: its question was over budget.",
} as const;

/** Search findings the card shows: the busiest. */
const SEARCH_SHOWN = 5;
/** Firing alerts the card names. */
const FIRING_SHOWN = 5;

export function FindingsCard() {
	return (
		<Asked fallback={null}>
			<Findings />
		</Asked>
	);
}

/**
 * The property's search findings, where the deployment reads Search Console
 * and one is connected and read: beside the digest, never in its way.
 */
function useSearchFindings() {
	const project = useProject();
	const { data: found } = useQuery(discovery());
	const { data } = useQuery({
		...answer(project.id, { kind: "search_opportunities" }),
		enabled: found?.features.search_console === true,
		throwOnError: false,
	});
	const results = data?.results;
	return results && results.status === "ok" && results.findings.length > 0 ? results : null;
}

/** The project's alerts firing now, where the deployment keeps alerts: beside the digest, never in its way. */
function useFiring(): AlertObject[] {
	const project = useProject();
	const { data: found } = useQuery(discovery());
	const { data } = useQuery({
		...alerts(project.id),
		enabled: found?.features.library === true,
		throwOnError: false,
	});
	return (data ?? []).filter((alert) => alert.enabled && alert.state === "Firing");
}

function Findings() {
	const project = useProject();
	const { data: digest } = useSuspenseQuery(findings(project.id));
	const search = useSearchFindings();
	const firing = useFiring();
	if (!digest && !search && firing.length === 0) return null;
	const to = digest ? new Date(Date.parse(digest.window.to) - 1) : null;
	return (
		<Card
			title={digest ? "This week's findings" : "Findings"}
			wide
			aside={
				digest && to ? (
					<Text variant="small" tone="muted">
						{day.format(new Date(digest.window.from))} to {day.format(to)}, UTC
					</Text>
				) : undefined
			}
		>
			<Stack gap="l">
				{firing.length > 0 && <Firing alerts={firing} />}
				{digest &&
					(digest.status === "notable" ? (
						<Stack gap="m">
							{digest.prose.by === "model" ? <Text>{digest.prose.text}</Text> : null}
							<Stack as="ul" gap="xs">
								{digest.findings.map((finding) => (
									<Row as="li" key={finding.id} gap="xs" alignItems="start">
										{finding.direction === "up" ? (
											<ArrowUpRightIcon aria-label="up" className="mt-1 shrink-0" />
										) : (
											<ArrowDownRightIcon aria-label="down" className="mt-1 shrink-0" />
										)}
										<Text>{finding.sentence}</Text>
									</Row>
								))}
							</Stack>
							{digest.more > 0 ? (
								<Text variant="small" tone="muted">
									{digest.more} more past these five, through the API or the findings tool.
								</Text>
							) : null}
						</Stack>
					) : (
						<Text tone="muted">{STATES[digest.status]}</Text>
					))}
				{search && (
					<SearchFindings findings={search.findings} more={search.more} lastDay={search.last_day} />
				)}
			</Stack>
		</Card>
	);
}

/** The alerts firing now, each a link to its page. */
function Firing({ alerts: firing }: { alerts: readonly AlertObject[] }) {
	const past = firing.length - FIRING_SHOWN;
	return (
		<Stack gap="s">
			<Text weight="medium">
				{firing.length === 1 ? "An alert is firing" : `${firing.length} alerts are firing`}
			</Text>
			<Stack as="ul" gap="xs">
				{firing.slice(0, FIRING_SHOWN).map((alert) => (
					<Row as="li" key={alert.id} gap="xs" alignItems="start">
						<BellRingingIcon aria-label="firing" className="mt-1 shrink-0 text-bad" />
						<Text wrap="pretty">
							<Link href={`/alerts/${alert.id}`}>{alert.name || "Untitled alert"}</Link>
						</Text>
					</Row>
				))}
			</Stack>
			<Text variant="small" tone="muted">
				{past > 0 ? `${past} more. ` : ""}
				<Link href="/alerts">All alerts</Link>
			</Text>
		</Stack>
	);
}

/** Each search finding in Plovent's sentence: a falling page down, the rest a search to act on. */
function SearchFindings({
	findings: found,
	more,
	lastDay,
}: {
	findings: readonly SearchFinding[];
	more: number;
	lastDay: string | null;
}) {
	const past = found.length - SEARCH_SHOWN + more;
	return (
		<Stack gap="s">
			<Text weight="medium">
				{`On Google Search${lastDay ? `, to ${formatSearchDay(lastDay)}` : ""}`}
			</Text>
			<Stack as="ul" gap="xs">
				{found.slice(0, SEARCH_SHOWN).map((finding) => (
					<Row
						as="li"
						key={`${finding.type}:${finding.query ?? ""}:${finding.page}`}
						gap="xs"
						alignItems="start"
					>
						{finding.type === "falling_page" ? (
							<ArrowDownRightIcon aria-label="down" className="mt-1 shrink-0" />
						) : (
							<MagnifyingGlassIcon aria-label="search" className="mt-1 shrink-0" />
						)}
						<Text wrap="pretty">{finding.sentence}</Text>
					</Row>
				))}
			</Stack>
			<Text variant="small" tone="muted">
				{past > 0 ? `${past} more through the search_opportunities tool. ` : ""}
				<Link href="/search">All search</Link>
			</Text>
		</Stack>
	);
}
