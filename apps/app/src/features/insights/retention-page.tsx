/**
 * Retention (API.md §5.5): of the people who did one event in a period,
 * how many came back to do another in each period after: the curve, and
 * the cohorts' triangle. Every setting lives in the URL, so it is a link,
 * and saved it is an insight.
 */

import { Select } from "@cloudflare/kumo/components/select";
import { Row, Text } from "@plovent/ui";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { Card } from "../../components/cards.tsx";
import { ExportMenu } from "../../components/export-menu.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Slot } from "../../components/slot.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import { eventLabel } from "../../lib/events.ts";
import { answer, eventNames } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import {
	COUNTS,
	type Period,
	PERIODS,
	type RetentionQuestion,
	type RetentionSearch,
	type RetentionType,
	retentionName,
	retentionQuestion,
	settingsOf,
	TYPES,
} from "./retention.ts";
import { RetentionView } from "./retention-view.tsx";
import { retentionTable } from "./tables.ts";
import { Saved, SaveInsight, useSavedTitle } from "./save.tsx";

const route = getRouteApi("/retention");

const UP = { href: "/insights", label: "Insights" };

/** The returning picker's choice for any event: returning of null. */
const ANY_EVENT = "Any event";

export function Retention() {
	const search = route.useSearch();
	const navigate = route.useNavigate();
	const set = (change: Partial<RetentionSearch>) => {
		void navigate({ search: (previous) => ({ ...previous, ...change }) });
	};
	const settings = settingsOf(search);
	const question = retentionQuestion(search);
	const title = useSavedTitle(search.insight, "Retention");
	return (
		<>
			<PageHeader title={title} up={UP} description="Who comes back, period after period.">
				<SaveInsight
					insight={search.insight}
					question={question}
					chart="ActionsTable"
					derivedName={retentionName(search)}
					onSaved={(insight) => set({ insight })}
				/>
			</PageHeader>
			<PageBody>
				<Saved />
				<Card
					title="People"
					wide
					aside={
						<Row gap="xs" alignItems="center" flexWrap>
							<Select
								aria-label="Period"
								size="sm"
								value={settings.period}
								onValueChange={(next) => {
									if (typeof next === "string" && next in PERIODS) set({ period: next as Period });
								}}
								items={Object.entries(PERIODS).map(([value, one]) => ({
									value,
									label: `By ${one.one.toLowerCase()}`,
								}))}
							>
								{Object.entries(PERIODS).map(([value, one]) => (
									<Select.Option key={value} value={value}>
										By {one.one.toLowerCase()}
									</Select.Option>
								))}
							</Select>
							<Select
								aria-label="How many periods"
								size="sm"
								value={String(settings.periods)}
								onValueChange={(next) => {
									const periods = Number(next) as (typeof COUNTS)[number];
									if (COUNTS.includes(periods)) set({ periods });
								}}
								items={COUNTS.map((count) => ({
									value: String(count),
									label: `${count} ${PERIODS[settings.period].many}`,
								}))}
							>
								{COUNTS.map((count) => (
									<Select.Option key={count} value={String(count)}>
										{count} {PERIODS[settings.period].many}
									</Select.Option>
								))}
							</Select>
						</Row>
					}
				>
					<Asked fallback={<Placeholder height="kpi" />}>
						<Choice search={search} onChange={set} />
					</Asked>
				</Card>
				<Card
					title={retentionName(search, eventLabel)}
					wide
					aside={<TakeAway question={question} title={retentionName(search)} />}
				>
					<Asked fallback={<Placeholder height="chart" />}>
						<Answered question={question} period={settings.period} />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

/** Who is in a cohort, and what brings them back, said as a sentence of pickers. */
function Choice({
	search,
	onChange,
}: {
	search: RetentionSearch;
	onChange: (change: Partial<RetentionSearch>) => void;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(eventNames(project.id));
	const events = data.map((event) => event.name);
	const settings = settingsOf(search);
	return (
		<Row gap="xs" alignItems="center" flexWrap>
			<Text variant="small" tone="muted">
				People who did
			</Text>
			<Slot>
				<EventPicker
					events={events}
					value={settings.target}
					label="The event that starts a cohort"
					onChange={(target) => onChange({ target })}
				/>
			</Slot>
			<Select
				aria-label="Which time"
				size="sm"
				value={settings.type}
				onValueChange={(next) => {
					if (typeof next === "string" && next in TYPES) onChange({ type: next as RetentionType });
				}}
				items={[
					{ value: "first_time", label: "for the first time" },
					{ value: "recurring", label: "in any period" },
				]}
			>
				<Select.Option value="first_time">for the first time</Select.Option>
				<Select.Option value="recurring">in any period</Select.Option>
			</Select>
			<Text variant="small" tone="muted">
				and came back to do
			</Text>
			<Slot>
				<EventPicker
					events={[ANY_EVENT, ...events]}
					value={settings.returning ?? ANY_EVENT}
					label="The event that counts as coming back"
					onChange={(returning) =>
						onChange({ returning: returning === ANY_EVENT ? null : returning })
					}
				/>
			</Slot>
		</Row>
	);
}

/** The answer to take away, once the table has it: this asks nothing of its own. */
function TakeAway({ question, title }: { question: RetentionQuestion; title: string }) {
	const project = useProject();
	const { data } = useQuery({ ...answer(project.id, question), enabled: false });
	return <ExportMenu title={title} table={retentionTable(data?.results)} />;
}

function Answered({ question, period }: { question: RetentionQuestion; period: Period }) {
	const project = useProject();
	const { data } = useSuspenseQuery(answer(project.id, question));
	return <RetentionView data={data} interval={period} />;
}
