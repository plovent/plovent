/**
 * The project's feature flags (FLAGS.md): each on or off, whom it serves
 * what, in a line, and when it last changed; and a new one made, where the
 * person may (`?new=true`).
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

import { Breaks, OnPhone } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { mayChange } from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { flags } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { NewFlag } from "./new-flag.tsx";
import { summaryOf } from "./rules.ts";

/** What the Flags screen's URL holds: whether a new flag's form is open. */
export const FlagsSearch = v.object({
	new: v.fallback(v.optional(v.boolean()), undefined),
});

const route = getRouteApi("/flags/");

export function Flags() {
	const { new: making } = route.useSearch();
	const navigate = route.useNavigate();
	const setMaking = (open: boolean) => {
		void navigate({ search: (previous) => ({ ...previous, new: open || undefined }) });
	};
	const may = mayChange("feature_flag:write");
	return (
		<>
			<PageHeader title="Flags">
				{may && !making && (
					<Button variant="primary" icon={<PlusIcon />} onClick={() => setMaking(true)}>
						New flag
					</Button>
				)}
			</PageHeader>
			<PageBody>
				{may && making && (
					<Card title="New flag" wide>
						<NewFlag onClose={() => setMaking(false)} />
					</Card>
				)}
				<Card title="Feature flags" wide>
					<Asked fallback={<Placeholder height="list" />}>
						<FlagTable />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

function FlagTable() {
	const project = useProject();
	const { data } = useSuspenseQuery(flags(project.id));
	if (!data.length) {
		return (
			<Nothing
				title="No flags yet"
				description={
					mayChange("feature_flag:write")
						? "Make one here, or a connected agent makes them within your project's limits."
						: "A connected agent makes them, within your project's limits."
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
					<Table.Head>Flag</Table.Head>
					<Table.Head className="max-sm:hidden">Status</Table.Head>
					<Table.Head className="max-md:hidden">Serves</Table.Head>
					<Table.Head className="whitespace-nowrap text-end">Changed</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{data.map((flag) => (
					<Table.Row key={flag.id}>
						<Table.Cell className="max-w-0 w-1/3 max-md:w-3/5 max-sm:w-full">
							<Stack gap="2xs" minWidth="0">
								<Text weight="medium">
									<Link href={`/flags/${flag.key}`}>
										<code>
											<Breaks>{flag.key}</Breaks>
										</code>
									</Link>
								</Text>
								{flag.name && (
									<Text variant="small" tone="muted" wrap="pretty">
										{flag.name}
									</Text>
								)}
								<OnPhone>
									<Badge variant={flag.active ? "success" : "secondary"}>
										{flag.active ? "On" : "Off"}
									</Badge>
								</OnPhone>
							</Stack>
						</Table.Cell>
						<Table.Cell className="max-sm:hidden">
							<Badge variant={flag.active ? "success" : "secondary"}>
								{flag.active ? "On" : "Off"}
							</Badge>
						</Table.Cell>
						<Table.Cell className="max-md:hidden">
							<Text variant="small" wrap="pretty">
								{summaryOf(flag)}
							</Text>
						</Table.Cell>
						<Table.Cell className="whitespace-nowrap text-end">
							<time dateTime={flag.updated_at} title={formatMoment(flag.updated_at)}>
								{formatAgo(flag.updated_at)}
							</time>
						</Table.Cell>
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}
