/**
 * The project's experiments (API.md §5.39): each one's status, its flag,
 * its split, and when it started, or those archived (`?archived=true`); and
 * a new one, estimated first and made a draft, where the person may
 * (`?new=true`, on a flag with `flag`).
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";
import * as v from "valibot";

import { Breaks, OnPhone } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { Find, holds } from "../../components/list-tools.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { type Experiment, mayChange } from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { archivedExperiments, experiments } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { SHARED_PAGE } from "./links.tsx";
import { NewExperiment } from "./new-experiment.tsx";
import { STATUS_WORDS, StatusBadge } from "./status.tsx";

/**
 * What the Experiments screen's URL holds: whether a new one's form is
 * open, and on which flag; and whether it lists those archived, which it
 * leaves out unless asked, as PostHog's does, or one status alone.
 */
export const ExperimentsSearch = v.object({
	new: v.fallback(v.optional(v.boolean()), undefined),
	flag: v.fallback(v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,400}$/))), undefined),
	archived: v.fallback(v.optional(v.boolean()), undefined),
	stage: v.fallback(v.optional(v.picklist(["draft", "running", "paused", "stopped"])), undefined),
});

const route = getRouteApi("/experiments/");

const SHOWN = [
	{ value: "current", label: "Current" },
	{ value: "archived", label: "Archived" },
];

export function Experiments() {
	const { new: making, flag, archived, stage } = route.useSearch();
	const navigate = route.useNavigate();
	const [typed, setTyped] = useState("");
	const close = () => {
		void navigate({ search: (previous) => ({ ...previous, new: undefined, flag: undefined }) });
	};
	const may = mayChange("experiment:write");
	return (
		<>
			<PageHeader
				title="Experiments"
				description="Variants of a flag measured against each other on the numbers you name, with when to stop."
			>
				<Segmented
					label="Which"
					value={archived ? "archived" : "current"}
					options={SHOWN}
					onChange={(next) => {
						void navigate({
							search: (previous) => ({
								...previous,
								archived: next === "archived" ? true : undefined,
							}),
						});
					}}
				/>
				<Link href={SHARED_PAGE}>Shared metrics & holdouts</Link>
				{may && !making && (
					<Button
						size="sm"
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
				<Card
					title={archived ? "Archived" : "Experiments"}
					wide
					aside={
						<Row gap="s" alignItems="center" flexWrap>
							<Find
								label="Search experiments by name or flag"
								placeholder="Name or flag"
								value={typed}
								onChange={setTyped}
							/>
							<Choice
								quiet
								label="Status"
								value={stage ?? "any"}
								choices={{ any: "Any status", ...STATUS_WORDS }}
								onChange={(next) => {
									void navigate({
										search: (previous) => ({
											...previous,
											stage: next === "any" ? undefined : (next as Experiment["status"]),
										}),
									});
								}}
							/>
						</Row>
					}
				>
					<Asked fallback={<Placeholder height="list" />}>
						<ExperimentTable archived={archived === true} typed={typed} stage={stage} />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

function ExperimentTable({
	archived,
	typed,
	stage,
}: {
	archived: boolean;
	typed: string;
	stage: Experiment["status"] | undefined;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(
		archived ? archivedExperiments(project.id) : experiments(project.id),
	);
	const listed = data.filter(
		(experiment) => experiment.archived === archived && !experiment.deleted,
	);
	if (!listed.length && archived) {
		return (
			<Nothing
				title="None archived"
				description="An experiment ended is archived from its page, out of this list, and brought back from here."
			/>
		);
	}
	if (!listed.length) {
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
	const shown = listed.filter(
		(experiment) =>
			(stage === undefined || experiment.status === stage) &&
			holds(typed, experiment.name, experiment.feature_flag_key),
	);
	if (!shown.length)
		return (
			<Nothing
				title="No experiment matches"
				description="None has that in its name or its flag's key and that status."
			/>
		);
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Experiment</Table.Head>
					<Table.Head className="max-sm:hidden">Status</Table.Head>
					<Table.Head className="max-md:hidden">Split</Table.Head>
					<Table.Head className="whitespace-nowrap text-end">Started</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{shown.map((experiment) => (
					<Table.Row key={experiment.id}>
						<Table.Cell className="max-w-0 w-1/2 max-sm:w-full">
							<Stack gap="2xs" minWidth="0">
								<Text weight="medium">
									<Link href={`/experiments/${experiment.id}`}>
										<Breaks>{experiment.name}</Breaks>
									</Link>
								</Text>
								<Text variant="small" tone="muted">
									<code>
										<Breaks>{experiment.feature_flag_key}</Breaks>
									</code>
								</Text>
								<OnPhone>
									<StatusBadge status={experiment.status} />
								</OnPhone>
							</Stack>
						</Table.Cell>
						<Table.Cell className="max-sm:hidden">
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
								<Text tone="muted">–</Text>
							)}
						</Table.Cell>
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}
