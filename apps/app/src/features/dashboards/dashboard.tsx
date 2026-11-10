/**
 * One dashboard (API.md §5.28): its tiles in reading order, each insight's
 * answer with the dashboard's filters laid over its question, loading,
 * failing and retrying on its own; a text tile's words. Where the person
 * holds `dashboard:write`, an insight put on it, a tile taken off, and the
 * dashboard deleted.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { TrashIcon, XIcon } from "@phosphor-icons/react";
import { Text } from "@plovent/ui";
import {
	useMutation,
	useMutationState,
	useQuery,
	useQueryClient,
	useSuspenseQuery,
} from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Card } from "../../components/cards.tsx";
import { Confirm } from "../../components/confirm.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Wide } from "../../components/slot.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import {
	addInsightTile,
	changeDashboard,
	isApprovalAsked,
	mayChange,
	removeTile,
	type SavedDashboard,
} from "../../lib/api.ts";
import { dashboard as dashboardQuery, insightAnswered, insights } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { AnswerView } from "../insights/answer-view.tsx";
import { nameOf } from "../insights/saved.ts";

const route = getRouteApi("/dashboards/$id");

const UP = { href: "/dashboards", label: "Dashboards" };

type Tile = SavedDashboard["tiles"][number];

/** The key tile changes are kept under, so the page's notice reads what the last one answered. */
const tileKey = (project: string, id: number) => ["dashboard-tiles", project, id];

export function Dashboard() {
	const id = Number(route.useParams().id);
	return (
		<Asked fallback={<PageHeader title="Dashboard" up={UP} />}>
			<DashboardShown id={id} />
		</Asked>
	);
}

function DashboardShown({ id }: { id: number }) {
	const project = useProject();
	const { data: dashboard } = useSuspenseQuery(dashboardQuery(project.id, id));
	const changing = mayChange("dashboard:write");
	const tiles = dashboard.tiles.filter((tile) => tile.insight !== null || tile.text !== null);
	return (
		<>
			<PageHeader
				title={dashboard.name || `Dashboard ${dashboard.id}`}
				up={UP}
				description={dashboard.description || undefined}
			>
				{changing && <AddInsight dashboard={dashboard} />}
				{changing && <Delete dashboard={dashboard} />}
			</PageHeader>
			<PageBody>
				<TileChanged dashboard={dashboard.id} />
				{tiles.length === 0 ? (
					<Card title="No tiles yet" wide>
						<Nothing
							title="Nothing on it yet"
							description="Put a saved insight on it, from here or from the insight's page."
							action={<Link href="/insights">Saved insights</Link>}
						/>
					</Card>
				) : (
					tiles.map((tile) => (
						<TileCard key={tile.id} dashboard={dashboard.id} tile={tile} changing={changing} />
					))
				)}
			</PageBody>
		</>
	);
}

/** A tile half the grid wide or less takes one column; any wider, both. */
const wide = (tile: Tile) => {
	const sm = tile.layouts.sm as { w?: unknown } | undefined;
	return typeof sm?.w !== "number" || sm.w > 6;
};

function TileCard({
	dashboard,
	tile,
	changing,
}: {
	dashboard: number;
	tile: Tile;
	changing: boolean;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const remove = useMutation({
		mutationKey: tileKey(project.id, dashboard),
		mutationFn: () => removeTile(project.id, dashboard, tile.id),
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: ["dashboards", project.id] }),
				queryClient.invalidateQueries({ queryKey: ["insights", project.id] }),
			]),
	});
	const { insight, text } = tile;
	const title = insight ? <Link href={`/insights/${insight.id}`}>{nameOf(insight)}</Link> : "Note";
	return (
		<Card
			title={title}
			wide={wide(tile)}
			aside={
				changing && (
					<Button
						size="sm"
						variant="ghost"
						shape="square"
						icon={<XIcon />}
						aria-label="Take it off the dashboard"
						loading={remove.isPending}
						onClick={() => remove.mutate()}
					/>
				)
			}
		>
			{insight ? (
				<Asked fallback={<Placeholder height="chart" />}>
					<TileAnswer dashboard={dashboard} insight={insight.id} chart={insight.display?.chart} />
				</Asked>
			) : (
				<Text as="p" variant="small" wrap="pretty">
					{text?.body}
				</Text>
			)}
		</Card>
	);
}

function TileAnswer({
	dashboard,
	insight,
	chart,
}: {
	dashboard: number;
	insight: number;
	chart: unknown;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(insightAnswered(project.id, insight, dashboard));
	return <AnswerView answered={data} chart={chart} compact />;
}

/** What the last tile change answered, where it changed nothing: waiting for approval, or why not. */
function TileChanged({ dashboard }: { dashboard: number }) {
	const project = useProject();
	const state = useMutationState({
		filters: { mutationKey: tileKey(project.id, dashboard) },
		select: (mutation) => mutation.state,
	}).at(-1);
	if (!state) return null;
	if (state.status === "success" && isApprovalAsked(state.data)) {
		return (
			<Wide>
				<Approval asked={state.data} />
			</Wide>
		);
	}
	if (state.status === "error" && state.error) {
		return (
			<Wide>
				<Banner variant="error" title="Not changed" description={state.error.message} />
			</Wide>
		);
	}
	return null;
}

/** A saved insight put on the dashboard, below its tiles. */
function AddInsight({ dashboard }: { dashboard: SavedDashboard }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data: all = [] } = useQuery(insights(project.id));
	const on = new Set(dashboard.tiles.flatMap((tile) => (tile.insight ? [tile.insight.id] : [])));
	const others = all.filter((insight) => !on.has(insight.id));
	const add = useMutation({
		mutationKey: tileKey(project.id, dashboard.id),
		mutationFn: (insight: number) => addInsightTile(project.id, dashboard.id, insight),
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: ["dashboards", project.id] }),
				queryClient.invalidateQueries({ queryKey: ["insights", project.id] }),
			]),
	});
	if (!others.length) return null;
	return (
		<Select
			aria-label="Add an insight"
			placeholder="Add an insight…"
			size="sm"
			value={null}
			disabled={add.isPending}
			onValueChange={(next) => {
				const insight = Number(next);
				if (Number.isInteger(insight) && insight > 0) add.mutate(insight);
			}}
			items={others.map((insight) => ({ value: String(insight.id), label: nameOf(insight) }))}
		>
			{others.map((insight) => (
				<Select.Option key={insight.id} value={String(insight.id)}>
					{nameOf(insight)}
				</Select.Option>
			))}
		</Select>
	);
}

/** Deleted, softly, once confirmed: its insights are kept. */
function Delete({ dashboard }: { dashboard: SavedDashboard }) {
	const project = useProject();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [asking, setAsking] = useState(false);
	const remove = useMutation({
		mutationFn: () => changeDashboard(project.id, dashboard.id, { deleted: true }),
		onSuccess: async (answer) => {
			if (isApprovalAsked(answer)) return;
			setAsking(false);
			queryClient.removeQueries({ queryKey: dashboardQuery(project.id, dashboard.id).queryKey });
			await queryClient.invalidateQueries({ queryKey: ["dashboards", project.id] });
			await queryClient.invalidateQueries({ queryKey: ["insights", project.id] });
			void navigate({ to: "/dashboards", search: (previous) => previous });
		},
	});
	const name = dashboard.name || `Dashboard ${dashboard.id}`;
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
				title={`Delete ${name}?`}
				description="Its tiles go with it. The insights on it are kept, and the API can bring it back."
				notice={
					remove.isSuccess && isApprovalAsked(remove.data) ? <Approval asked={remove.data} /> : null
				}
				action="Delete the dashboard"
				pending={remove.isPending}
				error={remove.error}
				onConfirm={() => remove.mutate()}
			/>
		</>
	);
}
