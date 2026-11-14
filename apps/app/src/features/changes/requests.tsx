/**
 * Change requests waiting on a flag or an experiment (API.md §5.45): what
 * the project's agent policy held for a person to decide, who asked, why
 * it was held and why they say they want it. Someone with full access, or
 * an approver (`change_request:write`), approves or denies one here;
 * approving makes the call again as them, through every check. Anyone else
 * sees what waits, and the approval page. Each opens on the approvals page,
 * with its evidence and comments.
 * Shown only where something waits and the person may read the record.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Card } from "../../components/cards.tsx";
import {
	approveChange,
	type ChangeRequestObject,
	type Decided,
	denyChange,
	mayChange,
} from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { pendingRequests } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { askedOf, operationWords } from "./operations.ts";

export function PendingRequests({
	scope,
	item,
	onDecided,
}: {
	scope: "FeatureFlag" | "Experiment";
	item: string;
	/** Reads again what an approval changed. */
	onDecided: () => Promise<unknown>;
}) {
	const project = useProject();
	const requests = useQuery({ ...pendingRequests(project.id, scope, item), retry: false });
	// What the last decision came to: kept once its request leaves the list.
	const [decided, setDecided] = useState<{ approved: boolean; answer: Decided } | null>(null);
	if (!requests.data?.length && !decided) return null;
	return (
		<Card title="Waiting for approval" wide>
			<Stack gap="l">
				{decided && <DecisionOutcome {...decided} />}
				{requests.data?.length ? (
					<Stack as="ol" gap="l">
						{requests.data.map((request) => (
							<Request
								key={request.id}
								request={request}
								onDecided={async (approved, answer) => {
									setDecided({ approved, answer });
									await onDecided();
								}}
							/>
						))}
					</Stack>
				) : (
					<Text variant="small" tone="muted">
						Nothing else waits.
					</Text>
				)}
			</Stack>
		</Card>
	);
}

/** What a decision came to: made, denied, or approved and not made, in the API's words. */
export function DecisionOutcome({ approved, answer }: { approved: boolean; answer: Decided }) {
	if (!approved) return <Banner title="Denied" description="Nothing changed." />;
	if (answer.applied)
		return <Banner title="Approved and made" description="It's in the record below." />;
	return (
		<Banner
			variant="alert"
			title="Approved, not made"
			description={answer.request?.outcome ?? "Its object changed since it was asked."}
		/>
	);
}

function Request({
	request,
	onDecided,
}: {
	request: ChangeRequestObject;
	onDecided: (approved: boolean, answer: Decided) => Promise<unknown>;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [note, setNote] = useState("");
	const decide = useMutation({
		mutationFn: (approve: boolean) =>
			(approve ? approveChange : denyChange)(project.id, request.id, note.trim() || undefined),
		onSuccess: (answer, approved) =>
			Promise.all([
				onDecided(approved, answer),
				queryClient.invalidateQueries({ queryKey: ["approvals", project.id] }),
			]),
	});
	const asked = askedOf(request);
	return (
		<Stack as="li" gap="xs">
			<Text variant="small">
				<Text weight="medium">{request.principal.label}</Text> asked to{" "}
				{operationWords(request.operation)}
				{asked ? ` ${asked}` : ""}
				{request.via === "mcp" &&
					(request.client ? `, through ${request.client}` : ", through MCP")}
			</Text>
			{request.reason && (
				<Text variant="small" tone="muted" wrap="pretty">
					“{request.reason}”
				</Text>
			)}
			<Text variant="small" wrap="pretty">
				<Badge variant="secondary">Held</Badge> {request.refused.detail}
			</Text>
			<Text variant="small" tone="muted">
				Asked <time dateTime={request.at}>{formatAgo(request.at)}</time> · waits until{" "}
				<time dateTime={request.expires_at}>{formatMoment(request.expires_at)}</time>
			</Text>
			{mayChange("full_access") || mayChange("change_request:write") ? (
				<Stack gap="xs">
					<Input
						label="Note"
						size="sm"
						placeholder="Fine within the release window"
						maxLength={2000}
						value={note}
						onChange={(event) => setNote(event.target.value)}
					/>
					<Row gap="xs" flexWrap alignItems="center">
						<Button
							size="sm"
							variant="primary"
							loading={decide.isPending && decide.variables}
							disabled={decide.isPending}
							onClick={() => decide.mutate(true)}
						>
							Approve
						</Button>
						<Button
							size="sm"
							variant="secondary-destructive"
							loading={decide.isPending && !decide.variables}
							disabled={decide.isPending}
							onClick={() => decide.mutate(false)}
						>
							Deny
						</Button>
						<Link href={`/approvals/${request.id}`}>See it in full</Link>
					</Row>
				</Stack>
			) : (
				<Text variant="small" tone="muted">
					Someone with full access, or an approver, decides it.{" "}
					<Link href={`/approvals/${request.id}`}>Open the request</Link>
				</Text>
			)}
			{decide.error && (
				<Banner variant="error" title="Not decided" description={decide.error.message} />
			)}
		</Stack>
	);
}
