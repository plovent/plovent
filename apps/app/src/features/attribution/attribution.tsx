/**
 * Attribution: a goal's conversions over the range, each credited to the
 * visits the same person made in the days before it, under five models side
 * by side (API.md §5.70). The goal, the breakdown, the lookback and the
 * model the rows are ordered by live in the URL, so a view of it is a link.
 * What the URL leaves unsaid the project's own settings decide, and the
 * answer says which they were.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Table } from "@cloudflare/kumo/components/table";
import { WarningIcon } from "@phosphor-icons/react";
import { cx, Row, Stack, Text } from "@plovent/ui";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { Card, Mono } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { EventName } from "../../components/event-name.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { ExportMenu } from "../../components/export-menu.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { ScrollX, SortButton } from "../../components/table-parts.tsx";
import { eventLabel } from "../../lib/events.ts";
import { formatCount } from "../../lib/format.ts";
import { answer, eventNames } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import {
	attributionQuestion,
	type AttributionSearch,
	type Breakdown,
	BREAKDOWNS,
	DEFAULT_BREAKDOWN,
	creditTable,
	formatCredit,
	likelyGoals,
	formatValue,
	LOOKBACKS,
	type Model,
	MODEL_ORDER,
	MODELS,
	type Results,
	ROWS,
	totalsSentence,
} from "./question.ts";

const route = getRouteApi("/attribution");

const DOCS = "https://plovent.com/docs/attribution";

/** The lookback's choice that leaves it to the project. */
const PROJECTS_OWN = "default";

const LOOKBACK_CHOICES: Record<string, string> = {
	[PROJECTS_OWN]: "The project's lookback",
	...Object.fromEntries(
		LOOKBACKS.map((days) => [String(days), days === 1 ? "1 day before" : `${days} days before`]),
	),
};

const BY = Object.fromEntries(
	Object.entries(BREAKDOWNS).map(([key, label]) => [
		key,
		// An abbreviation keeps its capitals mid-sentence, and so does a name.
		`By ${/^(UTM|Google)/.test(label) ? label : label.toLowerCase()}`,
	]),
);

export function Attribution() {
	const search = route.useSearch();
	const navigate = route.useNavigate();
	const set = (change: Partial<AttributionSearch>) => {
		void navigate({ search: (previous) => ({ ...previous, ...change }) });
	};
	const { goal, by = DEFAULT_BREAKDOWN, lookback, first, direct } = search;
	return (
		<>
			<PageHeader
				title="Attribution"
				description="Which visits your conversions came by, counting the ones before the visit that converted."
			>
				<RangeChoice />
			</PageHeader>
			<PageBody>
				<Card title="Goal" wide>
					<Row gap="m" alignItems="center" flexWrap>
						<Row gap="xs" alignItems="center">
							<Text variant="small" tone="muted" wrap="nowrap">
								Conversions of
							</Text>
							<Asked fallback={<Placeholder height="kpi" />}>
								<GoalPicker
									goal={goal ?? null}
									onGoal={(next) => set({ goal: next ?? undefined })}
								/>
							</Asked>
						</Row>
						<Choice
							quiet
							label="Broken down by"
							value={by}
							choices={BY}
							onChange={(next) =>
								set({ by: next === DEFAULT_BREAKDOWN ? undefined : (next as Breakdown) })
							}
						/>
						<Choice
							quiet
							label="Lookback"
							value={lookback === undefined ? PROJECTS_OWN : String(lookback)}
							choices={LOOKBACK_CHOICES}
							onChange={(next) =>
								set({ lookback: next === PROJECTS_OWN ? undefined : Number(next) })
							}
						/>
						<Switch
							label="Each person's first conversion only"
							checked={first === true}
							onCheckedChange={(on) => set({ first: on ? true : undefined })}
						/>
						<Switch
							label="Count direct visits"
							checked={direct !== false}
							onCheckedChange={(on) => set({ direct: on ? undefined : false })}
						/>
					</Row>
				</Card>
				{goal ? (
					<Asked fallback={<Placeholder height="list" />}>
						<Credit goal={goal} search={search} onModel={(model) => set({ model })} />
					</Asked>
				) : (
					<Card title="Credit" wide>
						<Nothing
							title="Pick a goal"
							description="Pick the event that counts as a conversion: a sign-up, a purchase. Each one is credited to the visits its person made beforehand."
							action={<LikelyGoals onGoal={(next) => set({ goal: next })} />}
						/>
					</Card>
				)}
			</PageBody>
		</>
	);
}

/** The project's likeliest goals, each a button that picks it. */
function LikelyGoals({ onGoal }: { onGoal: (goal: string) => void }) {
	const project = useProject();
	const { data = [] } = useQuery(eventNames(project.id));
	const goals = likelyGoals(data.map((event) => event.name));
	if (!goals.length) return null;
	return (
		<Row gap="xs" justifyContent="center" flexWrap>
			{goals.map((goal) => (
				<Button key={goal} size="sm" variant="secondary" onClick={() => onGoal(goal)}>
					{eventLabel(goal)}
				</Button>
			))}
		</Row>
	);
}

function GoalPicker({
	goal,
	onGoal,
}: {
	goal: string | null;
	onGoal: (goal: string | null) => void;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(eventNames(project.id));
	return (
		<EventPicker
			// A page view is a visit, not what a visit led to.
			events={data.map((event) => event.name).filter((name) => name !== "$pageview")}
			value={goal}
			label="Conversion event"
			placeholder="Pick an event"
			onChange={onGoal}
			onClear={() => onGoal(null)}
		/>
	);
}

/** The answer: what could be credited, said, and each value's credit under every model. */
function Credit({
	goal,
	search,
	onModel,
}: {
	goal: string;
	search: AttributionSearch;
	onModel: (model: Model) => void;
}) {
	const project = useProject();
	const { from, long, stale } = useRange();
	const { data } = useSuspenseQuery(answer(project.id, attributionQuestion(goal, search, from)));
	const results = data.results;
	if (!results) return null;
	const { totals } = results;
	const valued = (totals.value ?? 0) > 0;
	return (
		<Card
			title="Credit"
			wide
			stale={stale}
			aside={
				<Row gap="s" alignItems="center" flexWrap>
					<Text variant="small" tone="muted">
						<EventName name={goal} /> in the last {long}, visits up to {results.lookback_days}{" "}
						{results.lookback_days === 1 ? "day" : "days"} before
					</Text>
					<ExportMenu title={`Attribution of ${goal}`} table={creditTable(results, valued)} />
				</Row>
			}
		>
			{totals.conversions === 0 ? (
				<Nothing
					title={`No conversions in the last ${long}`}
					description="Pick another event, or a longer range."
				/>
			) : (
				<Stack gap="s">
					<Text wrap="pretty">{totalsSentence(totals, results.lookback_days)}</Text>
					{totals.currencies > 1 ? (
						<Banner
							variant="alert"
							icon={<WarningIcon weight="fill" />}
							title={`Value adds ${totals.currencies} currencies together`}
							description="These conversions carry more than one currency, and nothing is converted: read the value columns as a rough guide."
						/>
					) : null}
					{results.rows.length === 0 ? (
						<Nothing
							title="No visits to credit"
							description="None of these conversions' people visited in the lookback. Try a longer one."
						/>
					) : (
						<CreditTable results={results} valued={valued} onModel={onModel} />
					)}
					<Text variant="small" tone="muted" wrap="pretty">
						{results.has_more ? `The first ${ROWS} rows. ` : ""}
						Each model shares one conversion among the visits before it, so a model's column adds up
						to the conversions credited. Touched counts a conversion once for every value it visited
						by, so it adds up to more.
						{valued
							? ` The smaller figure is the value credited, the conversions' ${results.value_property ?? "value"} as sent.`
							: ""}{" "}
						Credit is not cause.{" "}
						<Link href={DOCS} target="_blank" rel="noreferrer">
							How it's counted
						</Link>
					</Text>
				</Stack>
			)}
		</Card>
	);
}

function CreditTable({
	results,
	valued,
	onModel,
}: {
	results: Results;
	valued: boolean;
	onModel: (model: Model) => void;
}) {
	const ordered = results.order_by.model;
	return (
		<ScrollX>
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head>{BREAKDOWNS[results.breakdown]}</Table.Head>
						<Table.Head
							className="text-end"
							title="People who arrived by it in the range or the lookback before it"
						>
							Visitors
						</Table.Head>
						<Table.Head
							className="text-end"
							title="Conversions with at least one visit by it beforehand"
						>
							Touched
						</Table.Head>
						{MODEL_ORDER.map((model) => (
							<Table.Head
								key={model}
								className="text-end"
								aria-sort={model === ordered ? "descending" : "none"}
							>
								<SortButton
									label={MODELS[model].label}
									title={`${MODELS[model].title}. Order by it.`}
									sorted={model === ordered}
									onSort={() => onModel(model)}
								/>
							</Table.Head>
						))}
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{results.rows.map((row) => (
						<Table.Row key={row.breakdown_value ?? ""}>
							<Table.Cell className="max-w-64 truncate" title={row.breakdown_value ?? "None"}>
								{row.breakdown_value === null ? (
									<Text tone="muted">None</Text>
								) : results.breakdown === "channel_type" ? (
									row.breakdown_value
								) : (
									<Mono>{row.breakdown_value}</Mono>
								)}
							</Table.Cell>
							<Table.Cell className="text-end tabular-nums">{formatCount(row.visitors)}</Table.Cell>
							<Table.Cell className="text-end tabular-nums">
								{formatCredit(row.influenced_conversions)}
							</Table.Cell>
							{MODEL_ORDER.map((model) => (
								<Table.Cell
									key={model}
									className={cx("text-end tabular-nums", model === ordered && "font-medium")}
								>
									{formatCredit(row[model].conversions)}
									{valued ? (
										<Text as="span" variant="small" tone="muted" display="block" tabular>
											{formatValue(row[model].value ?? 0)}
										</Text>
									) : null}
								</Table.Cell>
							))}
						</Table.Row>
					))}
				</Table.Body>
			</Table>
		</ScrollX>
	);
}
