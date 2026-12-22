/**
 * One change request with its evidence (API.md §5.45): who asked and with
 * which credential, what they say and cite,
 * what it would change against the object as it was, the checks run on it,
 * screenshots and preview links of its variants, the call itself, and its
 * comments. An approver (`change_request:write`) or someone with full access
 * approves or denies it here with a note, where the API says they may
 * (`may_decide`): never who asked. Every part of the evidence may be
 * missing, as a request made before requests carried any has none.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { Card, Facts, Mono } from "../../components/cards.tsx";
import { Screenshots } from "../../components/screenshots.tsx";
import { DetailPlaceholder } from "../../components/list-tools.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing } from "../../components/states.tsx";
import {
	ApiError,
	approveChange,
	type ChangeRequestObject,
	commentChange,
	type Decided,
	denyChange,
} from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import {
	changeRequestOne,
	experiment as experimentQuery,
	flag as flagQuery,
} from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { askedOf, operationWords } from "../changes/operations.ts";
import { DecisionOutcome } from "../changes/requests.tsx";
import { previewable } from "../flags/flag.tsx";
import { PreviewLink } from "../flags/preview.tsx";
import type { Rule } from "../flags/rules.ts";
import { StatusBadge } from "./approvals.tsx";

const route = getRouteApi("/approvals/$id");

const UP = { href: "/approvals", label: "Approvals" };

type Evidence = NonNullable<ChangeRequestObject["evidence"]>;

export function Approval() {
	const { id } = route.useParams();
	const request = Number(id);
	if (!Number.isSafeInteger(request) || request < 1)
		return (
			<>
				<PageHeader title="Change request" up={UP} />
				<Nothing title="No such request" description="That's not a change request's id." />
			</>
		);
	return (
		<Asked above={<PageHeader title="Change request" up={UP} />} fallback={<DetailPlaceholder />}>
			<ApprovalShown id={request} />
		</Asked>
	);
}

function ApprovalShown({ id }: { id: number }) {
	const project = useProject();
	const { data: request } = useSuspenseQuery({
		...changeRequestOne(project.id, id),
		retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
	});
	const evidence = request.evidence;
	const asked = askedOf(request);
	return (
		<>
			<PageHeader
				title={`Change request ${request.id}`}
				up={UP}
				description={
					<>
						{request.principal.label} asked to {operationWords(request.operation)}{" "}
						<Text weight="medium">{request.item_key}</Text>
						{asked ? ` ${asked}` : ""}
					</>
				}
			>
				<StatusBadge status={request.status} />
			</PageHeader>
			<PageBody>
				<Card title="Decision" wide>
					<Decide request={request} />
				</Card>
				<Card title="Why">
					<Why request={request} evidence={evidence} />
				</Card>
				<Card title="Who asked">
					<WhoAsked request={request} evidence={evidence} />
				</Card>
				<Card title="What it changes" wide>
					<Diff request={request} diff={evidence?.diff ?? null} />
				</Card>
				<Card title="Checks">
					<Checks checks={evidence?.checks ?? []} />
				</Card>
				<Card title="Preview">
					<Previews request={request} previews={evidence?.previews ?? []} />
				</Card>
				{(evidence?.screenshots.length ?? 0) > 0 && (
					<Card title="Screenshots" wide>
						<Screenshots shots={evidence?.screenshots ?? []} />
					</Card>
				)}
				<Card title="Comments" wide>
					<Comments request={request} />
				</Card>
			</PageBody>
		</>
	);
}

/** Approve or deny it with a note where the person may; else why not, and what came of it. */
function Decide({ request }: { request: ChangeRequestObject }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [note, setNote] = useState("");
	const [decided, setDecided] = useState<{ approved: boolean; answer: Decided } | null>(null);
	const decide = useMutation({
		mutationFn: (approve: boolean) =>
			(approve ? approveChange : denyChange)(project.id, request.id, note.trim() || undefined),
		onSuccess: async (answer, approved) => {
			setDecided({ approved, answer });
			await queryClient.invalidateQueries({ queryKey: ["approvals", project.id] });
		},
	});
	return (
		<Stack gap="m">
			{decided && <DecisionOutcome {...decided} />}
			{request.status === "pending" && request.may_decide ? (
				<Stack gap="xs">
					<Input
						label="Note"
						size="sm"
						placeholder="Checked the preview on mobile: fine"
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
						<Text variant="small" tone="muted">
							Waits until{" "}
							<time dateTime={request.expires_at}>{formatMoment(request.expires_at)}</time>
						</Text>
					</Row>
				</Stack>
			) : request.status === "pending" ? (
				<Text variant="small" tone="muted" wrap="pretty">
					{request.may_decide_detail ?? "Someone with full access, or an approver, decides it."}
				</Text>
			) : (
				!decided && <Decided request={request} />
			)}
			{decide.error && (
				<Banner variant="error" title="Not decided" description={decide.error.message} />
			)}
		</Stack>
	);
}

/** What came of a decided request: who decided it, when, what they said, and what it came to. */
function Decided({ request }: { request: ChangeRequestObject }) {
	return (
		<Stack gap="xs">
			<Text variant="small" wrap="pretty">
				{request.decided_by ? (
					<>
						{request.status === "denied" ? "Denied" : "Approved"} by{" "}
						<Text weight="medium">{request.decided_by.label}</Text>
						{request.decided_at && (
							<>
								{" "}
								<time dateTime={request.decided_at} title={formatMoment(request.decided_at)}>
									{formatAgo(request.decided_at)}
								</time>
							</>
						)}
					</>
				) : (
					"No one decided it."
				)}
			</Text>
			{request.note && (
				<Text variant="small" tone="muted" wrap="pretty">
					“{request.note}”
				</Text>
			)}
			{request.outcome && (
				<Text variant="small" tone="muted" wrap="pretty">
					{request.outcome}
				</Text>
			)}
		</Stack>
	);
}

/** Why the policy held it, and why they say they want it: their words, never checked. */
function Why({ request, evidence }: { request: ChangeRequestObject; evidence: Evidence | null }) {
	const rationale = evidence?.rationale ?? request.reason;
	const cites = evidence?.cites ?? [];
	return (
		<Stack gap="s">
			<Text variant="small" wrap="pretty">
				<Badge variant="secondary">Held</Badge> {request.refused.detail}
			</Text>
			{rationale ? (
				<Stack gap="2xs">
					<Text variant="small" wrap="pretty">
						“{rationale}”
					</Text>
					<Text variant="small" tone="muted">
						What {request.principal.label} says: their claim, not checked.
					</Text>
				</Stack>
			) : (
				<Text variant="small" tone="muted">
					They gave no reason.
				</Text>
			)}
			{cites.length > 0 && (
				<Stack gap="2xs">
					<Text variant="small" weight="medium">
						They cite
					</Text>
					<Stack as="ul" gap="2xs">
						{cites.map((cite) => (
							<Stack as="li" key={cite} gap="2xs">
								{cite.startsWith("https://") ? (
									<Link href={cite} target="_blank" rel="noopener noreferrer">
										{cite}
										<Link.ExternalIcon />
									</Link>
								) : (
									<Mono>{cite}</Mono>
								)}
							</Stack>
						))}
					</Stack>
				</Stack>
			)}
		</Stack>
	);
}

/** The credential that asked, and the request's own times. */
function WhoAsked({
	request,
	evidence,
}: {
	request: ChangeRequestObject;
	evidence: Evidence | null;
}) {
	const by = evidence?.requested_by;
	const client = by?.client ?? request.client;
	const via = by?.via ?? request.via;
	return (
		<Facts
			facts={[
				{ label: "Credential", value: by?.label ?? request.principal.label },
				...(by
					? [
							{ label: "Template", value: <Mono>{by.template}</Mono> },
							{ label: "Limits", value: by.limited ? "Held to the project's" : "Full access" },
						]
					: []),
				{
					label: "Through",
					value: via === "mcp" ? (client ? `MCP, ${client}` : "MCP") : "The API",
				},
				{
					label: "Asked",
					value: (
						<time dateTime={request.at} title={formatMoment(request.at)}>
							{formatAgo(request.at)}
						</time>
					),
				},
				{ label: "Waits until", value: formatMoment(request.expires_at) },
				{ label: "Id", value: <Mono>{by?.id ?? request.principal.id}</Mono> },
				...(evidence?.generated ? [{ label: "Variants", value: "Generated by an agent" }] : []),
			]}
		/>
	);
}

/** A value as the diff shows it: its JSON, compact, cut short where long. */
function shown(value: unknown): string {
	if (value === undefined) return "—";
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

/** What it would change, field by field; or its call whole, where it has no diff. */
function Diff({ request, diff }: { request: ChangeRequestObject; diff: Evidence["diff"] | null }) {
	return (
		<Stack gap="m">
			{diff && diff.changes.length > 0 ? (
				<Stack gap="xs">
					<Text variant="small" tone="muted">
						{diff.against === "nothing"
							? "Everything it would make:"
							: diff.against === "control"
								? "Its variant against the control:"
								: `Against ${request.item_key} as it was when asked:`}
					</Text>
					<Table>
						<Table.Header>
							<Table.Row>
								<Table.Head>Field</Table.Head>
								<Table.Head>Before</Table.Head>
								<Table.Head>After</Table.Head>
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{diff.changes.map((change) => (
								<Table.Row key={`${change.op}${change.path}`}>
									<Table.Cell>
										<Mono>{change.path || "/"}</Mono>
									</Table.Cell>
									<Table.Cell className="max-w-0 break-words">
										<Mono>{change.op === "add" ? "—" : shown(change.before)}</Mono>
									</Table.Cell>
									<Table.Cell className="max-w-0 break-words">
										<Mono>{change.op === "remove" ? "—" : shown(change.after)}</Mono>
									</Table.Cell>
								</Table.Row>
							))}
						</Table.Body>
					</Table>
					{diff.truncated && (
						<Text variant="small" tone="muted">
							More changed than is shown: the call below says it whole.
						</Text>
					)}
				</Stack>
			) : (
				<Text variant="small" tone="muted">
					{diff ? "It changes nothing it shows." : "Its call says what it would change."}
				</Text>
			)}
			<Collapsible.Root>
				<Collapsible.DefaultTrigger>
					The call: {request.method} {request.path}
				</Collapsible.DefaultTrigger>
				<Collapsible.DefaultPanel>
					<pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-xs">
						{request.body === null ? "No body" : JSON.stringify(request.body, null, 2)}
					</pre>
				</Collapsible.DefaultPanel>
			</Collapsible.Root>
		</Stack>
	);
}

const CHECK_BADGES = { pass: "success", warn: "warning", fail: "error" } as const;
const CHECK_WORDS = { pass: "Passed", warn: "Warned", fail: "Failed" } as const;

/** Each check run on it: Plovent's, and those the requester says it ran. */
function Checks({ checks }: { checks: Evidence["checks"] }) {
	if (!checks.length)
		return (
			<Text variant="small" tone="muted">
				No checks were run on it.
			</Text>
		);
	return (
		<Stack as="ul" gap="s">
			{checks.map((check) => (
				<Stack as="li" key={`${check.source}:${check.id}`} gap="2xs">
					<Row gap="xs" alignItems="center" flexWrap>
						<Badge variant={CHECK_BADGES[check.status]}>{CHECK_WORDS[check.status]}</Badge>
						<Text variant="small" weight="medium">
							{check.name}
						</Text>
						<Text variant="small" tone="muted">
							{check.source === "plovent" ? "Plovent's" : "The requester says"}
						</Text>
					</Row>
					{check.detail && (
						<Text variant="small" tone="muted" wrap="pretty">
							{check.detail}
						</Text>
					)}
				</Stack>
			))}
		</Stack>
	);
}

/** The flag a request is on, and its variants, where a preview link can show them. */
function usePreviewable(request: ChangeRequestObject, previews: Evidence["previews"]) {
	const project = useProject();
	const experimentId = request.scope === "Experiment" ? Number(request.item_id) : 0;
	const experiment = useQuery({
		...experimentQuery(project.id, experimentId),
		enabled: experimentId > 0 && previews.length === 0,
		retry: false,
	});
	const flagKey = request.scope === "FeatureFlag" && request.item_id ? request.item_key : "";
	const flag = useQuery({
		...flagQuery(project.id, flagKey),
		enabled: flagKey !== "" && previews.length === 0,
		retry: false,
	});
	if (previews.length > 0) {
		const first = previews[0];
		return first
			? { flagKey: first.flag, variants: [...new Set(previews.map((one) => one.variant))] }
			: null;
	}
	if (experiment.data && !experiment.data.external && experiment.data.variants.length > 0)
		return {
			flagKey: experiment.data.feature_flag_key,
			variants: experiment.data.variants.map((variant) => variant.key),
		};
	if (flag.data) {
		const variants = previewable(flag.data.filters.rules as Rule[]);
		if (variants.length) return { flagKey: flag.data.key, variants };
	}
	return null;
}

/** The links made with it, each variant on the site's page; and a new one made here. */
function Previews({
	request,
	previews,
}: {
	request: ChangeRequestObject;
	previews: Evidence["previews"];
}) {
	const shownFlag = usePreviewable(request, previews);
	return (
		<Stack gap="m">
			{previews.length > 0 ? (
				<Stack as="ul" gap="xs">
					{previews.map((preview) => (
						<Row
							as="li"
							key={`${preview.flag}:${preview.variant}`}
							gap="xs"
							alignItems="baseline"
							flexWrap
						>
							<Link href={preview.url} target="_blank" rel="noopener noreferrer">
								{preview.variant} on the site
								<Link.ExternalIcon />
							</Link>
							<Text as="span" variant="small" tone="muted">
								until {formatMoment(preview.expires_at)}
							</Text>
						</Row>
					))}
				</Stack>
			) : (
				<Text variant="small" tone="muted">
					No preview link came with it.
				</Text>
			)}
			{shownFlag && <PreviewLink flagKey={shownFlag.flagKey} variants={shownFlag.variants} />}
		</Stack>
	);
}

/** What people and agents said of it, oldest first, and a comment added. */
function Comments({ request }: { request: ChangeRequestObject }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [text, setText] = useState("");
	const add = useMutation({
		mutationFn: () => commentChange(project.id, request.id, text.trim()),
		onSuccess: async (answer) => {
			setText("");
			queryClient.setQueryData(changeRequestOne(project.id, request.id).queryKey, (previous) =>
				previous ? { ...previous, comments: answer.request.comments } : previous,
			);
			await queryClient.invalidateQueries({ queryKey: ["approvals", project.id] });
		},
	});
	return (
		<Stack gap="m">
			{request.comments.length > 0 ? (
				<Stack as="ol" gap="s">
					{request.comments.map((comment) => (
						<Stack as="li" key={comment.id} gap="2xs">
							<Text variant="small">
								<Text weight="medium">{comment.by.label}</Text>{" "}
								<Text as="span" variant="small" tone="muted">
									<time dateTime={comment.at} title={formatMoment(comment.at)}>
										{formatAgo(comment.at)}
									</time>
								</Text>
							</Text>
							<Text variant="small" wrap="pretty">
								{comment.text}
							</Text>
						</Stack>
					))}
				</Stack>
			) : (
				<Text variant="small" tone="muted">
					No comments yet.
				</Text>
			)}
			<Stack gap="xs">
				<InputArea
					label="Comment"
					size="sm"
					rows={2}
					maxLength={4000}
					placeholder="Why 25% and not 10%?"
					value={text}
					onValueChange={setText}
				/>
				<Row gap="xs">
					<Button
						size="sm"
						variant="secondary"
						loading={add.isPending}
						disabled={add.isPending || text.trim() === ""}
						onClick={() => add.mutate()}
					>
						Comment
					</Button>
				</Row>
				{add.error && <Banner variant="error" title="Not added" description={add.error.message} />}
			</Stack>
		</Stack>
	);
}
