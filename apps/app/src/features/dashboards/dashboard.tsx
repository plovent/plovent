/**
 * One dashboard (API.md §5.28): its filters, and its tiles on its 12-column
 * grid where each was saved (`layout.ts`), one column on a narrow screen,
 * each insight's answer with the dashboard's filters laid over its question
 * (and a window a viewer picked, for the view alone), loading, failing and
 * retrying on its own; a text tile's markdown. Where the person holds
 * `dashboard:write`: renamed and described, its filters edited, its tiles
 * arranged and sized, an insight or a note put on it, a note changed, a
 * tile taken off, the dashboard duplicated, and deleted.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import {
	LayoutIcon,
	NotePencilIcon,
	PencilSimpleIcon,
	TrashIcon,
	XIcon,
} from "@phosphor-icons/react";
import { Row, Stack } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Card } from "../../components/cards.tsx";
import { Confirm } from "../../components/confirm.tsx";
import { Markdown } from "../../components/markdown.tsx";
import { PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { GridTile, TileGrid } from "../../components/tile-grid.tsx";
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
import {
	type Arranging,
	ArrangeBar,
	dropTarget,
	MoveButtons,
	SizeChoice,
	useArranging,
} from "./arrange.tsx";
import { Changed, changeKey, useRefresh } from "./changed.tsx";
import { Duplicate, nameOfDashboard, Rename } from "./details.tsx";
import { FiltersBar, useViewOver } from "./filters-bar.tsx";
import { arrangementOf, type Box, below, defaultSize, pack, placed } from "./layout.ts";
import { EditNote, NewNote } from "./text-tile.tsx";

const route = getRouteApi("/dashboards/$id");

const UP = { href: "/dashboards", label: "Dashboards" };

type Tile = SavedDashboard["tiles"][number];

export function Dashboard() {
	const id = Number(route.useParams().id);
	return (
		<Asked fallback={<PageHeader title="Dashboard" up={UP} />}>
			<DashboardShown id={id} />
		</Asked>
	);
}

const tileName = (tile: Tile) => (tile.insight ? nameOf(tile.insight) : "Note");

function DashboardShown({ id }: { id: number }) {
	const project = useProject();
	const { data: dashboard } = useSuspenseQuery(dashboardQuery(project.id, id));
	const changing = mayChange("dashboard:write");
	const [renaming, setRenaming] = useState(false);
	const [noting, setNoting] = useState(false);
	const tiles = dashboard.tiles.filter((tile) => tile.insight !== null || tile.text !== null);
	const saved = placed(tiles);
	const { arranging, said, grid, begin, end } = useArranging(() => arrangementOf(saved));
	const boxes = new Map(
		(arranging ? pack(arranging.tiles) : saved).map((one) => [one.id, one.box]),
	);
	const shown = tiles
		.flatMap((tile) => {
			const box = boxes.get(tile.id);
			return box ? [{ tile, box }] : [];
		})
		.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x || a.tile.id - b.tile.id);
	const busy = arranging !== null || renaming;
	return (
		<>
			<PageHeader
				title={nameOfDashboard(dashboard)}
				up={UP}
				description={dashboard.description || undefined}
			>
				{changing && !busy && (
					<>
						<Button
							size="sm"
							variant="secondary"
							icon={<PencilSimpleIcon />}
							onClick={() => setRenaming(true)}
						>
							Rename
						</Button>
						<AddInsight dashboard={dashboard} />
						<Button
							size="sm"
							variant="secondary"
							icon={<NotePencilIcon />}
							onClick={() => setNoting(true)}
						>
							Add a note
						</Button>
						{tiles.length > 0 && (
							<Button size="sm" variant="secondary" icon={<LayoutIcon />} onClick={begin}>
								Arrange
							</Button>
						)}
						<Duplicate dashboard={dashboard} />
						<Delete dashboard={dashboard} />
					</>
				)}
			</PageHeader>
			<Stack gap="m">
				<Changed dashboard={dashboard.id} />
				{renaming && <Rename dashboard={dashboard} onDone={() => setRenaming(false)} />}
				<FiltersBar dashboard={dashboard} changing={changing && !arranging} />
				{arranging && (
					<ArrangeBar dashboard={dashboard} tiles={arranging.tiles} said={said} onDone={end} />
				)}
				{noting && !arranging && (
					<NewNote
						dashboard={dashboard.id}
						box={below(saved, defaultSize(true))}
						onDone={() => setNoting(false)}
					/>
				)}
				{shown.length === 0 ? (
					<Card title="No tiles yet" wide>
						<Nothing
							title="Nothing on it yet"
							description="Put a saved insight on it, from here or from the insight's page, or write a note."
							action={<Link href="/insights">Saved insights</Link>}
						/>
					</Card>
				) : (
					<TileGrid ref={grid}>
						{shown.map(({ tile, box }) => (
							<TileCard
								key={tile.id}
								dashboard={dashboard.id}
								tile={tile}
								box={box}
								changing={changing}
								arranging={arranging}
							/>
						))}
					</TileGrid>
				)}
			</Stack>
		</>
	);
}

function TileCard({
	dashboard,
	tile,
	box,
	changing,
	arranging,
}: {
	dashboard: number;
	tile: Tile;
	box: Box;
	changing: boolean;
	arranging: Arranging | null;
}) {
	const project = useProject();
	const refresh = useRefresh();
	const [editing, setEditing] = useState(false);
	const remove = useMutation({
		mutationKey: changeKey(project.id, dashboard),
		mutationFn: () => removeTile(project.id, dashboard, tile.id),
		onSettled: refresh,
	});
	const { insight, text } = tile;
	const name = tileName(tile);
	const title = insight ? <Link href={`/insights/${insight.id}`}>{name}</Link> : name;
	return (
		<GridTile
			id={tile.id}
			box={box}
			dimmed={arranging?.dragging === tile.id}
			{...dropTarget(arranging, tile.id, name)}
		>
			<Card
				title={title}
				aside={
					arranging ? (
						<MoveButtons arranging={arranging} id={tile.id} name={name} />
					) : (
						changing && (
							<Row gap="2xs">
								{text && !editing && (
									<Button
										size="sm"
										variant="ghost"
										shape="square"
										icon={<PencilSimpleIcon />}
										aria-label="Edit the note"
										onClick={() => setEditing(true)}
									/>
								)}
								<Button
									size="sm"
									variant="ghost"
									shape="square"
									icon={<XIcon />}
									aria-label="Take it off the dashboard"
									loading={remove.isPending}
									onClick={() => remove.mutate()}
								/>
							</Row>
						)
					)
				}
			>
				<Stack gap="s">
					{arranging && <SizeChoice arranging={arranging} id={tile.id} name={name} />}
					{insight ? (
						<Asked fallback={<Placeholder height="chart" />}>
							<TileAnswer
								dashboard={dashboard}
								insight={insight.id}
								chart={insight.display?.chart}
							/>
						</Asked>
					) : editing && text && !arranging ? (
						<EditNote
							dashboard={dashboard}
							tile={tile.id}
							body={text.body}
							onDone={() => setEditing(false)}
						/>
					) : (
						<Markdown text={text?.body ?? ""} />
					)}
				</Stack>
			</Card>
		</GridTile>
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
	const over = useViewOver();
	const { data } = useSuspenseQuery(insightAnswered(project.id, insight, dashboard, over));
	return <AnswerView answered={data} chart={chart} compact />;
}

/** A saved insight put on the dashboard, below its tiles. */
function AddInsight({ dashboard }: { dashboard: SavedDashboard }) {
	const project = useProject();
	const refresh = useRefresh();
	const { data: all = [] } = useQuery(insights(project.id));
	const on = new Set(dashboard.tiles.flatMap((tile) => (tile.insight ? [tile.insight.id] : [])));
	const others = all.filter((insight) => !on.has(insight.id));
	const add = useMutation({
		mutationKey: changeKey(project.id, dashboard.id),
		mutationFn: (insight: number) => addInsightTile(project.id, dashboard.id, insight),
		onSettled: refresh,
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
			void navigate({ to: "/dashboards", search: ({ project, range }) => ({ project, range }) });
		},
	});
	const name = nameOfDashboard(dashboard);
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
