/**
 * A launched experiment's variants as their visitors saw them (API.md
 * §5.18, the internal plan's C3): pick a variant, then
 *
 * - its recordings, newest first, each said converted or not by the
 *   experiment's first primary metric, and whether it held an error or a
 *   rage click; filtered by any one, each opening in the auth Worker's
 *   player at its person's first exposure;
 * - its heatmap of a page beside the control's, each drawn over its own
 *   page as one of its visitors saw it, counted per 1,000 of its exposed
 *   sessions on one scale for both, so variants of any weights compare.
 *
 * The page under a heatmap is a still of one of the variant's recordings,
 * rebuilt from its full snapshot by the auth Worker's player
 * (`/recordings/{id}?still=1`), never by this app: framed here, it says its
 * width and height, and the points are laid over it at its own scale. Where
 * the variant has no recording of the page, its points are placed on a
 * plain page of the width asked.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Table } from "@cloudflare/kumo/components/table";
import { Row, Stack, Text } from "@plovent/ui";
import { useQueries, useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { OneLine } from "../../components/bits.tsx";
import { Card, CardTabs, Mono, Pair } from "../../components/cards.tsx";
import { HeatmapScroll, PageHeatmap } from "../../components/page-heatmap.tsx";
import { Failed, Nothing, Placeholder } from "../../components/states.tsx";
import {
	ApiError,
	type Experiment,
	type HeatmapType,
	type VariantHeatmap,
	type VariantReplays,
	variantHeatmap,
	variantReplays,
} from "../../lib/api.ts";
import { formatAgo, formatCount, formatDuration, formatMoment } from "../../lib/format.ts";
import { useProject } from "../../lib/search.ts";
import { DistinctIdLink } from "../people/person-link.tsx";
import {
	controlOf,
	OUTCOMES,
	type Outcome,
	playerUrl,
	plainHeight,
	type Point,
	pointsOf,
	sharedScale,
	TYPES,
	WIDTHS,
	type Width,
} from "./variant-views.ts";

/** What the still tells this page, as its `postMessage`'s `data.type` (the auth Worker's `player/still-moment.ts`). */
const STILL_MESSAGE = "plovent:still";
/** A still's size before it says its own: a laptop's screen, as the player assumes. */
const STILL_SIZE = { width: 1280, height: 800 };
/** Recordings a page, and at most. */
const REPLAYS_PAGE = 25;
const MOST_REPLAYS = 100;
/** Answers are asked of the events: kept as an experiment's results are. */
const STALE_MS = 5 * 60_000;

type View = "replays" | "heatmap";
const VIEWS = [
	{ value: "replays", label: "Recordings" },
	{ value: "heatmap", label: "Heatmap" },
] as const;

export function VariantViews({ experiment }: { experiment: Experiment }) {
	const keys = experiment.variants.map((variant) => variant.key);
	const control = controlOf(keys);
	const [variant, setVariant] = useState(keys.find((key) => key !== control) ?? control);
	const [view, setView] = useState<View>("replays");
	if (keys.length === 0) return null;
	return (
		<Card
			title="As its visitors saw it"
			wide
			aside={<CardTabs tabs={VIEWS} value={view} onChange={setView} />}
		>
			<Stack gap="m">
				{view === "replays" ? (
					<Replays
						experiment={experiment.id}
						variant={variant}
						picker={
							<Choice label="Variant" value={variant} choices={byKey(keys)} onChange={setVariant} />
						}
					/>
				) : (
					<Heatmaps
						experiment={experiment.id}
						variant={variant}
						control={control}
						picker={
							<Choice label="Variant" value={variant} choices={byKey(keys)} onChange={setVariant} />
						}
					/>
				)}
			</Stack>
		</Card>
	);
}

const byKey = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, key]));

/** One of a few, by its label. */
function Choice({
	label,
	value,
	choices,
	onChange,
}: {
	label: string;
	value: string;
	choices: Record<string, string>;
	onChange: (value: string) => void;
}) {
	const items = Object.entries(choices).map(([key, text]) => ({ value: key, label: text }));
	return (
		<Select
			label={label}
			size="sm"
			value={value}
			onValueChange={(next) => {
				if (typeof next === "string" && next in choices) onChange(next);
			}}
			items={items}
		>
			{items.map((item) => (
				<Select.Option key={item.value} value={item.value}>
					{item.label}
				</Select.Option>
			))}
		</Select>
	);
}

/**
 * Why an answer can't be shown, where the API refused it for a reason a
 * person can act on: the deployment records nothing, their access lacks
 * the scope, or the experiment can't be read this way (no primary metric, a
 * group experiment). Null for a failure worth asking again.
 */
function refusalOf(error: Error, what: "recordings" | "heatmaps"): ReactNode {
	if (!(error instanceof ApiError)) return null;
	if (error.status === 404 && error.body?.code === "not_configured") {
		return (
			<Nothing
				title="Not recording"
				description="This deployment doesn't record sessions: turn recording on in the SDK and the deployment to see a variant's recordings."
			/>
		);
	}
	if (error.status === 403) {
		return (
			<Nothing
				title="No access"
				description={`Your access doesn't include ${what === "recordings" ? "session recordings" : "heatmaps"}.`}
			/>
		);
	}
	if (error.status === 400 || error.status === 409) {
		return <Nothing title="Can't show it" description={error.message} />;
	}
	return null;
}

// ---------------------------------------------------------------------------
// Recordings.

function Replays({
	experiment,
	variant,
	picker,
}: {
	experiment: number;
	variant: string;
	picker: ReactNode;
}) {
	const project = useProject();
	const [outcome, setOutcome] = useState<Outcome>("all");
	const [limit, setLimit] = useState(REPLAYS_PAGE);
	const filter = OUTCOMES[outcome].filter;
	const asked = { variant, ...(filter ? { filter } : {}), limit };
	const replays = useQuery({
		queryKey: ["experiments", project.id, experiment, "replays", asked],
		queryFn: ({ signal }) => variantReplays(project.id, experiment, asked, signal),
		staleTime: STALE_MS,
		retry: false,
		// Shown on while more of the same are asked; another variant or outcome waits in a placeholder.
		placeholderData: (previous, query) => {
			const was = query?.queryKey[4] as typeof asked | undefined;
			return was?.variant === variant && was.filter === asked.filter ? previous : undefined;
		},
	});
	const choices = Object.fromEntries(
		Object.entries(OUTCOMES).map(([key, one]) => [key, one.label]),
	);
	return (
		<>
			<Row gap="s" alignItems="end" flexWrap>
				{picker}
				<Choice
					label="Outcome"
					value={outcome}
					choices={choices}
					onChange={(next) => {
						setOutcome(next as Outcome);
						setLimit(REPLAYS_PAGE);
					}}
				/>
			</Row>
			{replays.isPending ? (
				<Placeholder height="list" />
			) : replays.isError ? (
				(refusalOf(replays.error, "recordings") ?? (
					<Failed error={replays.error} retry={() => void replays.refetch()} />
				))
			) : (
				<ReplayList
					answer={replays.data.answer}
					outcome={outcome}
					more={
						replays.data.answer.results?.has_more && limit < MOST_REPLAYS
							? () => setLimit(Math.min(MOST_REPLAYS, limit + REPLAYS_PAGE))
							: undefined
					}
					loadingMore={replays.isFetching}
				/>
			)}
		</>
	);
}

function ReplayList({
	answer,
	outcome,
	more,
	loadingMore,
}: {
	answer: VariantReplays;
	outcome: Outcome;
	more: (() => void) | undefined;
	loadingMore: boolean;
}) {
	const project = useProject();
	const rows = answer.results?.rows ?? [];
	if (!rows.length) {
		return (
			<Nothing
				title={outcome === "all" ? "No recordings of it yet" : "No recordings match"}
				description={
					outcome === "all"
						? "Recordings of its visitors from their first exposure appear here. Plovent's browser SDK records at least 20 sessions an arm a day while it runs."
						: "None of its recordings so far match: pick another outcome."
				}
			/>
		);
	}
	return (
		<Stack gap="m">
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head>Recording, from the first exposure</Table.Head>
						<Table.Head className="max-md:hidden">Person</Table.Head>
						<Table.Head className="text-end">Length</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{rows.map((row) => {
						const started = formatMoment(row.start_time);
						return (
							<Table.Row key={row.session_id}>
								<Table.Cell className="max-w-0 w-full">
									<Stack gap="2xs" minWidth="0">
										<Row gap="xs" alignItems="baseline" flexWrap>
											<Link
												href={playerUrl(project.id, row.session_id, row.first_exposure_time)}
												target="_blank"
												rel="noopener"
												aria-label={`Watch the recording from ${started}, from the first exposure`}
											>
												{started}
												<Link.ExternalIcon />
											</Link>
											<Text variant="small" tone="muted">
												<time dateTime={row.start_time}>{formatAgo(row.start_time)}</time>
											</Text>
											{row.converted === true && <Badge variant="success">Converted</Badge>}
											{row.converted === false && <Badge variant="secondary">Not converted</Badge>}
											{row.error && <Badge variant="error">Error</Badge>}
											{row.rageclick && <Badge variant="warning">Rage click</Badge>}
										</Row>
										{row.first_url && (
											<Text variant="small" tone="muted">
												<OneLine title={row.first_url}>
													<Mono>{row.first_url}</Mono>
												</OneLine>
											</Text>
										)}
									</Stack>
								</Table.Cell>
								<Table.Cell className="max-md:hidden">
									<DistinctIdLink distinctId={row.distinct_id} />
								</Table.Cell>
								<Table.Cell className="whitespace-nowrap text-end tabular-nums">
									{formatDuration(row.duration)}
								</Table.Cell>
							</Table.Row>
						);
					})}
				</Table.Body>
			</Table>
			{more && (
				<Row>
					<Button size="sm" variant="secondary" loading={loadingMore} onClick={more}>
						Show more
					</Button>
				</Row>
			)}
		</Stack>
	);
}

// ---------------------------------------------------------------------------
// Heatmaps.

/** The question of a side's heatmap, as its query is keyed and asked. */
type HeatmapAsked = Parameters<typeof variantHeatmap>[2];

const heatmapQuery = (project: string, experiment: number, asked: HeatmapAsked) => ({
	queryKey: ["experiments", project, experiment, "heatmap", asked],
	queryFn: ({ signal }: { signal: AbortSignal }) =>
		variantHeatmap(project, experiment, asked, signal),
	staleTime: STALE_MS,
	retry: false,
});

function Heatmaps({
	experiment,
	variant,
	control,
	picker,
}: {
	experiment: number;
	variant: string;
	control: string;
	picker: ReactNode;
}) {
	const project = useProject();
	const [typed, setTyped] = useState<string | null>(null);
	const [draft, setDraft] = useState<string | null>(null);
	const [type, setType] = useState<HeatmapType>("click");
	const [width, setWidth] = useState<Width>("any");
	// The page, until one is typed: that of the variant's newest recording.
	const found = useQuery({
		...heatmapQuery(project.id, experiment, { variant, type: "click" }),
		enabled: typed === null,
	});
	const page = typed ?? found.data?.answer.results?.snapshot?.first_url ?? null;
	const sides = variant === control ? [control] : [control, variant];
	const range = WIDTHS[width];
	const answers = useQueries({
		queries: sides.map((key) => ({
			...heatmapQuery(project.id, experiment, {
				variant: key,
				...(page ? { url_exact: page } : {}),
				type,
				...(range.min === undefined ? {} : { viewport_width_min: range.min }),
				...(range.max === undefined ? {} : { viewport_width_max: range.max }),
			}),
			enabled: page !== null,
		})),
	});
	const take = () => {
		if (draft === null) return;
		setTyped(draft.trim() || null);
		setDraft(null);
	};
	const failed =
		answers.find((answer) => answer.isError)?.error ?? (typed === null ? found.error : null);
	const results = answers.map((answer) => answer.data?.answer.results ?? null);
	const scale = sharedScale(results);
	let shown: ReactNode;
	if (failed) {
		shown = refusalOf(failed, "heatmaps") ?? (
			<Failed
				error={failed}
				retry={() => {
					void found.refetch();
					for (const answer of answers) void answer.refetch();
				}}
			/>
		);
	} else if (page === null) {
		shown = found.isPending ? (
			<Placeholder height="chart" />
		) : (
			<Nothing
				title="No page to show yet"
				description={`No recording of ${variant} names a page yet: type the page's address above, or wait for its recordings. Plovent's browser SDK records at least 20 sessions an arm a day while it runs.`}
			/>
		);
	} else if (answers.some((answer) => answer.isPending)) {
		shown = <Placeholder height="chart" />;
	} else {
		shown = (
			<Stack gap="s">
				<Text variant="small" tone="muted" wrap="pretty">
					{scale === null
						? "No points on this page yet."
						: `Points per 1,000 exposed sessions, on one scale for every side: the strongest place has ${formatRate(scale)}.`}
				</Text>
				<HeatmapScroll>
					<Pair>
						{sides.map((key, index) => (
							<HeatmapSide
								key={key}
								variant={key}
								control={key === control}
								results={results[index] ?? null}
								page={page}
								scale={scale}
								width={width}
							/>
						))}
					</Pair>
				</HeatmapScroll>
			</Stack>
		);
	}
	return (
		<>
			<Row gap="s" alignItems="end" flexWrap>
				{picker}
				<Input
					label="Page"
					placeholder="https://example.com/pricing"
					size="sm"
					type="search"
					value={draft ?? page ?? ""}
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter") take();
					}}
					onBlur={take}
				/>
				<Choice
					label="Counts"
					value={type}
					choices={TYPES}
					onChange={(next) => setType(next as HeatmapType)}
				/>
				<Choice
					label="Screen width"
					value={width}
					choices={Object.fromEntries(Object.entries(WIDTHS).map(([key, one]) => [key, one.label]))}
					onChange={(next) => setWidth(next as Width)}
				/>
			</Row>
			{shown}
		</>
	);
}

const rate = new Intl.NumberFormat("en", { maximumSignificantDigits: 3 });
const formatRate = (n: number) => `${rate.format(n)} per 1,000`;

function HeatmapSide({
	variant,
	control,
	results,
	page,
	scale,
	width,
}: {
	variant: string;
	control: boolean;
	results: VariantHeatmap["results"];
	page: string;
	scale: number | null;
	width: Width;
}) {
	const project = useProject();
	if (!results) return <Nothing title="Not counted" description="Nothing was counted for it." />;
	const snapshot = results.snapshot;
	return (
		<Stack gap="xs" minWidth="0">
			<Stack gap="2xs">
				<Text weight="medium">
					<Mono>{variant}</Mono>
					{control && " (control)"}
				</Text>
				<Text variant="small" tone="muted">
					{formatCount(results.exposed_sessions)} exposed sessions,{" "}
					{formatCount(results.rows.length)} {results.rows.length === 1 ? "place" : "places"}
					{results.has_more ? ", the busiest shown" : ""}
				</Text>
			</Stack>
			{snapshot ? (
				<Still
					key={`${snapshot.session_id} ${page}`}
					src={playerUrl(project.id, snapshot.session_id, snapshot.first_exposure_time, {
						page,
					})}
					variant={variant}
					rows={results.rows}
					scale={scale}
				/>
			) : (
				<Plain variant={variant} rows={results.rows} scale={scale} width={width} />
			)}
		</Stack>
	);
}

type Rows = NonNullable<VariantHeatmap["results"]>["rows"];

/** What the still said last: its state, and once drawn, its size and whether it showed the page asked. */
interface StillState {
	state: "loading" | "ready" | "empty" | "failed";
	width: number;
	height: number;
	matched: boolean;
}

/**
 * The variant's page as one of its visitors saw it, the still of its
 * recording framed, with its points laid over it. The frame is sized to
 * what the still says it drew, heard from this origin alone and from that
 * frame alone, and scaled down to fit the column, the points with it. A new
 * still is a new element (its caller keys it by its address), so what an
 * older one said is never shown over it.
 */
function Still({
	src,
	variant,
	rows,
	scale,
}: {
	src: string;
	variant: string;
	rows: Rows;
	scale: number | null;
}) {
	const frame = useRef<HTMLIFrameElement>(null);
	const [said, setSaid] = useState<StillState>({
		state: "loading",
		...STILL_SIZE,
		matched: true,
	});
	useEffect(() => {
		const hear = (event: MessageEvent) => {
			if (event.origin !== location.origin || event.source !== frame.current?.contentWindow) return;
			const data = event.data as Record<string, unknown> | null;
			if (data?.type !== STILL_MESSAGE) return;
			const state = data.state;
			if (state === "ready") {
				const width = Number(data.width);
				const height = Number(data.height);
				if (!(width > 0 && height > 0)) return;
				setSaid({ state, width, height, matched: data.matched !== false });
			} else if (state === "empty" || state === "failed") {
				setSaid((was) => ({ ...was, state }));
			}
		};
		window.addEventListener("message", hear);
		return () => window.removeEventListener("message", hear);
	}, []);
	const { points, unplaced } = pointsOf(rows, said.width, scale);
	return (
		<Stack gap="2xs">
			{said.state === "ready" && !said.matched && (
				<Text variant="small" tone="muted" wrap="pretty">
					This recording never reached the page: what its visitor saw first after their exposure is
					shown instead.
				</Text>
			)}
			{said.state === "loading" && (
				<Text variant="small" tone="muted">
					Rebuilding the page as a visitor in <Mono>{variant}</Mono> saw it…
				</Text>
			)}
			{(said.state === "failed" || said.state === "empty") && (
				<Text variant="small" tone="muted">
					The page could not be rebuilt from its recording: the points are where they'd be on it.
				</Text>
			)}
			<PageHeatmap
				width={said.width}
				height={said.height}
				frame={{ src, title: `The page as a visitor in ${variant} saw it` }}
				frameRef={frame}
				points={points}
				label={labelOf(points, variant)}
			/>
			<Unplaced count={unplaced} />
		</Stack>
	);
}

const labelOf = (points: readonly Point[], variant: string) =>
	`${formatCount(points.length)} ${points.length === 1 ? "place" : "places"} where visitors in ${variant} were counted`;

/** The points on a plain page of the width asked, where the variant has no recording of the page yet. */
function Plain({
	variant,
	rows,
	scale,
	width,
}: {
	variant: string;
	rows: Rows;
	scale: number | null;
	width: Width;
}) {
	const page = WIDTHS[width].page;
	const { points, unplaced } = pointsOf(rows, page, scale);
	return (
		<Stack gap="2xs">
			<Text variant="small" tone="muted" wrap="pretty">
				No recording of <Mono>{variant}</Mono> on this page yet, so its points are on a plain page{" "}
				{page} pixels wide. Plovent's browser SDK records at least 20 sessions an arm a day while it
				runs.
			</Text>
			<PageHeatmap
				width={page}
				height={plainHeight(points, WIDTHS[width].screen)}
				points={points}
				label={labelOf(points, variant)}
			/>
			<Unplaced count={unplaced} />
		</Stack>
	);
}

function Unplaced({ count }: { count: number }) {
	if (count === 0) return null;
	return (
		<Text variant="small" tone="muted">
			{formatCount(count)} {count === 1 ? "place has" : "places have"} no position across the page,
			and {count === 1 ? "isn't" : "aren't"} drawn.
		</Text>
	);
}
