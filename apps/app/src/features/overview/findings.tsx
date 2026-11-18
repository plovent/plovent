/**
 * The overview's findings card (API.md §5.58): the latest weekly digest,
 * what changed in the last week against the same weekdays of the weeks
 * before, tested, five findings at most, each in Plovent's sentence; its
 * prose above them, a model's only where it wrote no number. Nothing kept
 * yet, or a deployment that keeps none, is no card.
 */

import { ArrowDownRightIcon, ArrowUpRightIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";

import { Card } from "../../components/cards.tsx";
import { Asked } from "../../components/states.tsx";
import { findings } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";

const day = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" });

const STATES = {
	nothing_notable: "Nothing notable this week.",
	not_enough_history:
		"Too little history yet: four weeks before this one are needed to compare it with.",
	not_read: "This week's digest was not read: its question was over budget.",
} as const;

export function FindingsCard() {
	return (
		<Asked fallback={null}>
			<Findings />
		</Asked>
	);
}

function Findings() {
	const project = useProject();
	const { data: digest } = useSuspenseQuery(findings(project.id));
	if (!digest) return null;
	const to = new Date(Date.parse(digest.window.to) - 1);
	return (
		<Card
			title="This week's findings"
			wide
			aside={
				<Text variant="small" tone="muted">
					{day.format(new Date(digest.window.from))} to {day.format(to)}, UTC
				</Text>
			}
		>
			{digest.status === "notable" ? (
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
			)}
		</Card>
	);
}
