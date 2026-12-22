/**
 * One saved insight (API.md §5.28): its answer, drawn as it was saved; the
 * dashboards it is on, and one more to put it on; and, where its page can
 * say its question, a way back into that page to change it.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { PencilSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import { Box, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Card, Facts, Mono } from "../../components/cards.tsx";
import { Confirm } from "../../components/confirm.tsx";
import { ExportMenu } from "../../components/export-menu.tsx";
import { Principal } from "../../components/principal.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import {
	addInsightTile,
	changeInsight,
	isApprovalAsked,
	mayChange,
	type SavedInsight,
} from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { dashboards, insight as insightQuery, insightAnswered } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { AnswerView } from "./answer-view.tsx";
import { tableOf } from "./tables.ts";
import { editorOf, kindOf, nameOf } from "./saved.ts";

const route = getRouteApi("/insights/$id");

const UP = { href: "/insights", label: "Insights" };

export function Insight() {
	const id = Number(route.useParams().id);
	return (
		<Asked fallback={<PageHeader title="Insight" up={UP} />}>
			<InsightShown id={id} />
		</Asked>
	);
}

function InsightShown({ id }: { id: number }) {
	const project = useProject();
	const navigate = useNavigate();
	const { data: insight } = useSuspenseQuery(insightQuery(project.id, id));
	const editor = editorOf(insight);
	return (
		<>
			<PageHeader
				title={nameOf(insight)}
				up={UP}
				description={
					insight.description || `${kindOf(insight)}, saved ${formatAgo(insight.created_at)}`
				}
			>
				{editor && (
					<Button
						size="sm"
						variant="secondary"
						icon={<PencilSimpleIcon />}
						onClick={() =>
							void navigate({
								to: editor.to,
								search: (previous) => ({ ...previous, ...editor.search }),
							})
						}
					>
						Change
					</Button>
				)}
				{mayChange("insight:write") && <Delete insight={insight} />}
			</PageHeader>
			<PageBody>
				<Card title={kindOf(insight)} wide aside={<TakeAway insight={insight} />}>
					<Asked fallback={<Placeholder height="chart" />}>
						<Answered id={insight.id} chart={insight.display?.chart} />
					</Asked>
				</Card>
				<Card title="Dashboards">
					<OnDashboards insight={insight} />
				</Card>
				<Card title="About">
					<Facts
						facts={[
							{ label: "Kind", value: kindOf(insight) },
							{ label: "Short id", value: <Mono>{insight.short_id}</Mono> },
							{ label: "Saved", value: <When at={insight.created_at} /> },
							{ label: "Changed", value: <When at={insight.last_modified_at} /> },
							{
								label: "Saved by",
								value: <Principal project={project.id} id={insight.created_by} />,
							},
							...(editor
								? []
								: [
										{
											label: "Changed with",
											value: "The API, or an agent: no page here says all of its question",
										},
									]),
						]}
					/>
				</Card>
			</PageBody>
		</>
	);
}

function Answered({ id, chart }: { id: number; chart: unknown }) {
	const project = useProject();
	const { data } = useSuspenseQuery(insightAnswered(project.id, id));
	return <AnswerView answered={data} chart={chart} />;
}

/** The answer to take away, once it's drawn: this asks nothing of its own. */
function TakeAway({ insight }: { insight: SavedInsight }) {
	const project = useProject();
	const { data } = useQuery({ ...insightAnswered(project.id, insight.id), enabled: false });
	return (
		<ExportMenu
			title={nameOf(insight)}
			table={data ? tableOf(data.answer as { kind?: string }) : null}
		/>
	);
}

/** A moment as how long ago, in full on hover. */
function When({ at }: { at: string }) {
	return (
		<time dateTime={at} title={formatMoment(at)}>
			{formatAgo(at)}
		</time>
	);
}

/** The dashboards the insight is a tile on, and one more to put it on. */
function OnDashboards({ insight }: { insight: SavedInsight }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data: all = [], isPending } = useQuery(dashboards(project.id));
	const on = new Set(insight.dashboard_tiles.map((tile) => tile.dashboard_id));
	const add = useMutation({
		mutationFn: (dashboard: number) => addInsightTile(project.id, dashboard, insight.id),
		onSuccess: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: ["insights", project.id] }),
				queryClient.invalidateQueries({ queryKey: ["dashboards", project.id] }),
			]),
	});
	const others = all.filter((dashboard) => !on.has(dashboard.id));
	const named = (id: number) =>
		all.find((dashboard) => dashboard.id === id)?.name || `Dashboard ${id}`;
	return (
		<Stack gap="m">
			{on.size === 0 ? (
				(isPending || all.length > 0) && (
					<Text variant="small" tone="muted">
						On no dashboard yet.
					</Text>
				)
			) : (
				<Stack as="ul" gap="xs">
					{[...on].map((id) => (
						<Box as="li" key={id}>
							<Link href={`/dashboards/${id}`}>{isPending ? `Dashboard ${id}` : named(id)}</Link>
						</Box>
					))}
				</Stack>
			)}
			{add.isSuccess && isApprovalAsked(add.data) && <Approval asked={add.data} />}
			{add.isError && <Banner variant="error" title="Not added" description={add.error.message} />}
			{mayChange("dashboard:write") && others.length > 0 && (
				<Select
					aria-label="Put it on a dashboard"
					placeholder="Put it on a dashboard…"
					size="sm"
					value={null}
					disabled={add.isPending}
					onValueChange={(next) => {
						const dashboard = Number(next);
						if (Number.isInteger(dashboard) && dashboard > 0) add.mutate(dashboard);
					}}
					items={others.map((dashboard) => ({
						value: String(dashboard.id),
						label: dashboard.name || `Dashboard ${dashboard.id}`,
					}))}
				>
					{others.map((dashboard) => (
						<Select.Option key={dashboard.id} value={String(dashboard.id)}>
							{dashboard.name || `Dashboard ${dashboard.id}`}
						</Select.Option>
					))}
				</Select>
			)}
			{mayChange("dashboard:write") && !isPending && all.length === 0 && (
				<Nothing
					title="No dashboards"
					description="Make one under Dashboards, then put this on it."
					action={<Link href="/dashboards">Dashboards</Link>}
				/>
			)}
		</Stack>
	);
}

/** Deleted, softly, its tiles hidden with it, once confirmed. */
function Delete({ insight }: { insight: SavedInsight }) {
	const project = useProject();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [asking, setAsking] = useState(false);
	const remove = useMutation({
		mutationFn: () => changeInsight(project.id, insight.id, { deleted: true }),
		onSuccess: async (answer) => {
			if (isApprovalAsked(answer)) return;
			setAsking(false);
			queryClient.removeQueries({ queryKey: insightQuery(project.id, insight.id).queryKey });
			await queryClient.invalidateQueries({ queryKey: ["insights", project.id] });
			await queryClient.invalidateQueries({ queryKey: ["dashboards", project.id] });
			void navigate({ to: "/insights", search: (previous) => previous });
		},
	});
	return (
		<>
			<Button size="sm" variant="secondary" icon={<TrashIcon />} onClick={() => setAsking(true)}>
				Delete
			</Button>
			<Confirm
				open={asking}
				onOpenChange={(open) => {
					setAsking(open);
					if (!open) remove.reset();
				}}
				title={`Delete ${nameOf(insight)}?`}
				description="It comes off every dashboard it is on. Its question is kept, and the API can bring it back."
				notice={
					remove.isSuccess && isApprovalAsked(remove.data) ? <Approval asked={remove.data} /> : null
				}
				action="Delete the insight"
				pending={remove.isPending}
				error={remove.error}
				onConfirm={() => remove.mutate()}
			/>
		</>
	);
}
