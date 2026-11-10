/**
 * The project's experiments (API.md §5.39): each one's status, its flag,
 * its split, and when it started; and a new one, estimated first and made a
 * draft, where the person may (`?new=true`, on a flag with `flag`).
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import * as v from "valibot";

import { Card } from "../../components/cards.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { mayChange } from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { experiments } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { NewExperiment } from "./new-experiment.tsx";
import { StatusBadge } from "./status.tsx";

/** What the Experiments screen's URL holds: whether a new one's form is open, and on which flag. */
export const ExperimentsSearch = v.object({
	new: v.fallback(v.optional(v.boolean()), undefined),
	flag: v.fallback(v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,400}$/))), undefined),
});

const route = getRouteApi("/experiments/");

export function Experiments() {
	const { new: making, flag } = route.useSearch();
	const navigate = route.useNavigate();
	const close = () => {
		void navigate({ search: (previous) => ({ ...previous, new: undefined, flag: undefined }) });
	};
	const may = mayChange("experiment:write");
	return (
		<>
			<PageHeader title="Experiments">
				{may && !making && (
					<Button
						variant="primary"
						icon={<PlusIcon />}
						onClick={() => void navigate({ search: (previous) => ({ ...previous, new: true }) })}
					>
						New experiment
					</Button>
				)}
			</PageHeader>
			<PageBody>
				{may && making && (
					<Card title="New experiment" wide>
						<NewExperiment flag={flag} onClose={close} />
					</Card>
				)}
				<Card title="Experiments" wide>
					<Asked fallback={<Placeholder height="list" />}>
						<ExperimentTable />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

function ExperimentTable() {
	const project = useProject();
	const { data } = useSuspenseQuery(experiments(project.id));
	const shown = data.filter((experiment) => !experiment.archived && !experiment.deleted);
	if (!shown.length) {
		return (
			<Nothing
				title="No experiments yet"
				description={
					mayChange("experiment:write")
						? "Make one here, estimated first, or a connected agent runs them within your project's limits."
						: "A connected agent runs them, within your project's limits."
				}
				action={
					<Link href="https://plovent.com/docs/agents" target="_blank" rel="noreferrer">
						Connect an agent
					</Link>
				}
			/>
		);
	}
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Experiment</Table.Head>
					<Table.Head>Status</Table.Head>
					<Table.Head className="max-md:hidden">Split</Table.Head>
					<Table.Head className="whitespace-nowrap text-end">Started</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{shown.map((experiment) => (
					<Table.Row key={experiment.id}>
						<Table.Cell className="max-w-0 w-1/2">
							<Stack gap="2xs" minWidth="0">
								<Text weight="medium">
									<Link href={`/experiments/${experiment.id}`}>{experiment.name}</Link>
								</Text>
								<Text variant="small" tone="muted">
									<code>{experiment.feature_flag_key}</code>
								</Text>
							</Stack>
						</Table.Cell>
						<Table.Cell>
							<StatusBadge status={experiment.status} />
						</Table.Cell>
						<Table.Cell className="max-md:hidden">
							<Text variant="small">
								{experiment.variants.map((v) => `${v.key} ${v.rollout_percentage}%`).join(", ")}
							</Text>
						</Table.Cell>
						<Table.Cell className="whitespace-nowrap text-end">
							{experiment.start_date ? (
								<time dateTime={experiment.start_date} title={formatMoment(experiment.start_date)}>
									{formatAgo(experiment.start_date)}
								</time>
							) : (
								<Badge variant="secondary">Not started</Badge>
							)}
						</Table.Cell>
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}
