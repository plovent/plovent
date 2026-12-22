/**
 * The project's change requests (API.md §5.45): what the agent policy held
 * for a person, waiting ones first. Each opens on its own page with its
 * evidence, where an approver (`change_request:write`) or someone with full
 * access decides it. Anyone who reads the record sees them.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";
import * as v from "valibot";

import { OnPhone } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { Find, holds } from "../../components/list-tools.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import type { ChangeRequestObject, RequestStatus } from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { changeRequests } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { askedOf, checksSummary, operationWords, STATUSES } from "../changes/operations.ts";

type Shown = "pending" | "all";

/** What the Approvals screen's URL holds: every request, where not only those waiting. */
export const ApprovalsSearch = v.object({
	show: v.fallback(v.optional(v.picklist(["all"])), undefined),
});

const route = getRouteApi("/approvals/");

/** Waiting, or every request, each with its status. */
const CHOICES: ReadonlyArray<{ value: Shown; label: string }> = [
	{ value: "pending", label: "Waiting" },
	{ value: "all", label: "All" },
];

export function Approvals() {
	const shown = route.useSearch().show ?? "pending";
	const navigate = route.useNavigate();
	const [typed, setTyped] = useState("");
	return (
		<>
			<PageHeader
				title="Approvals"
				description="Changes the project's agent policy held for a person to decide: who asked, why, and what they'd change."
			>
				<Segmented
					label="Show"
					value={shown}
					options={CHOICES}
					onChange={(next) => {
						void navigate({
							search: (previous) => ({ ...previous, show: next === "all" ? "all" : undefined }),
						});
					}}
				/>
			</PageHeader>
			<PageBody>
				<Card
					title="Change requests"
					wide
					aside={
						<Find
							label="Search requests by who asked, or what they'd change"
							placeholder="Who or what"
							value={typed}
							onChange={setTyped}
						/>
					}
				>
					<Asked fallback={<Placeholder height="list" />}>
						<RequestTable shown={shown} typed={typed} />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

/** Waiting first, then newest first: what a person has to do comes before what's done. */
const ordered = (requests: readonly ChangeRequestObject[]) =>
	[...requests].sort(
		(a, b) => Number(b.status === "pending") - Number(a.status === "pending") || b.id - a.id,
	);

function RequestTable({ shown, typed }: { shown: Shown; typed: string }) {
	const project = useProject();
	const { data } = useSuspenseQuery(changeRequests(project.id, shown));
	if (!data.length)
		return (
			<Nothing
				title={shown === "pending" ? "Nothing waits" : "No requests"}
				description="When an agent's change goes past what the project lets it do alone, it waits here for a person."
				action={
					<Link href="https://plovent.com/docs/agents" target="_blank" rel="noreferrer">
						What agents may do alone
					</Link>
				}
			/>
		);
	const found = ordered(data).filter((request) =>
		holds(
			typed,
			request.principal.label,
			operationWords(request.operation),
			request.item_key,
			askedOf(request),
			request.refused.detail,
		),
	);
	if (!found.length)
		return (
			<Nothing
				title="No request matches"
				description="No one asked for anything that holds that."
			/>
		);
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Request</Table.Head>
					<Table.Head className="max-sm:hidden">Status</Table.Head>
					<Table.Head className="whitespace-nowrap text-end">Asked</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{found.map((request) => {
					const asked = askedOf(request);
					const checks = checksSummary(request);
					return (
						<Table.Row key={request.id}>
							<Table.Cell className="max-w-0 w-full">
								<Stack gap="2xs" minWidth="0">
									<Text weight="medium" wrap="pretty">
										<Link href={`/approvals/${request.id}`}>
											{request.principal.label} asked to {operationWords(request.operation)}{" "}
											{request.item_key}
											{asked ? ` ${asked}` : ""}
										</Link>
									</Text>
									<Text variant="small" tone="muted" wrap="pretty">
										{request.refused.detail}
									</Text>
									{checks && (
										<Text variant="small" tone="muted">
											Checks: {checks}
										</Text>
									)}
									<OnPhone>
										<StatusBadge status={request.status} />
									</OnPhone>
								</Stack>
							</Table.Cell>
							<Table.Cell className="max-sm:hidden">
								<StatusBadge status={request.status} />
							</Table.Cell>
							<Table.Cell className="whitespace-nowrap text-end">
								<time dateTime={request.at} title={formatMoment(request.at)}>
									{formatAgo(request.at)}
								</time>
							</Table.Cell>
						</Table.Row>
					);
				})}
			</Table.Body>
		</Table>
	);
}

/** A request's status, its colour by what's left to do. */
export function StatusBadge({ status }: { status: RequestStatus }) {
	const variant =
		status === "pending"
			? "warning"
			: status === "applied"
				? "success"
				: status === "failed"
					? "error"
					: "secondary";
	return <Badge variant={variant}>{STATUSES[status]}</Badge>;
}
