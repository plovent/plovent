/**
 * The project's dashboards (API.md §5.28), pinned first, then by name, and
 * a new one, named, where the person holds `dashboard:write`.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Breaks } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { NameForm } from "../../components/name-form.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { createDashboard, isApprovalAsked, mayChange } from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { dashboards } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";

export function Dashboards() {
	return (
		<>
			<PageHeader title="Dashboards" description="Saved insights, side by side.">
				{mayChange("dashboard:write") && <NewDashboard />}
			</PageHeader>
			<PageBody>
				<Card title="Dashboards" wide>
					<Asked fallback={<Placeholder height="list" />}>
						<DashboardTable />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

/** A dashboard made by its name, and opened. */
function NewDashboard() {
	const project = useProject();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [name, setName] = useState("");
	const make = useMutation({
		mutationFn: () => createDashboard(project.id, { name: name.trim() }),
		onSuccess: async (made) => {
			if (isApprovalAsked(made)) return;
			setName("");
			await queryClient.invalidateQueries({ queryKey: ["dashboards", project.id] });
			void navigate({
				to: "/dashboards/$id",
				params: { id: String(made.id) },
				search: (previous) => previous,
			});
		},
	});
	return (
		<NameForm
			label="The new dashboard's name"
			placeholder="Weekly review"
			value={name}
			onChange={setName}
			onSubmit={() => make.mutate()}
			submit="New dashboard"
			icon={<PlusIcon />}
			pending={make.isPending}
			notice={
				make.isError ? (
					<Banner variant="error" title="Not made" description={make.error.message} />
				) : make.isSuccess && isApprovalAsked(make.data) ? (
					<Approval asked={make.data} />
				) : null
			}
		/>
	);
}

function DashboardTable() {
	const project = useProject();
	const { data } = useSuspenseQuery(dashboards(project.id));
	if (!data.length) {
		return (
			<Nothing
				title="No dashboards yet"
				description="Make one, then put saved insights on it from each insight's page, or from the dashboard."
			/>
		);
	}
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Dashboard</Table.Head>
					<Table.Head className="whitespace-nowrap text-end">Made</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{data.map((dashboard) => (
					<Table.Row key={dashboard.id}>
						<Table.Cell className="max-w-0 w-2/3">
							<Stack gap="2xs" minWidth="0">
								<Text weight="medium">
									<Link href={`/dashboards/${dashboard.id}`}>
										<Breaks>{dashboard.name || `Dashboard ${dashboard.id}`}</Breaks>
									</Link>{" "}
									{dashboard.pinned && <Badge variant="secondary">Pinned</Badge>}
								</Text>
								{dashboard.description && (
									<Text variant="small" tone="muted" wrap="pretty">
										{dashboard.description}
									</Text>
								)}
							</Stack>
						</Table.Cell>
						<Table.Cell className="whitespace-nowrap text-end">
							<time dateTime={dashboard.created_at} title={formatMoment(dashboard.created_at)}>
								{formatAgo(dashboard.created_at)}
							</time>
						</Table.Cell>
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}
