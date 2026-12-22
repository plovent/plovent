/**
 * SQL (API.md §6): a query over the project's events, persons and groups,
 * run on ⌘Enter or Run, over the range; its rows, what it read and cost,
 * and a refusal said plainly where the answer would be. Examples and the
 * queries last run here to start from, and what the tables hold to put in.
 * The query last run lives in the URL, so it is a link, and saved it is an
 * insight.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import {
	ClockCounterClockwiseIcon,
	LightbulbIcon,
	PlayIcon,
	TrashIcon,
} from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useIsFetching, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { FieldWidth, OneLine } from "../../components/bits.tsx";
import { Card, Mono } from "../../components/cards.tsx";
import { CodeArea } from "../../components/code-area.tsx";
import { ExportMenu } from "../../components/export-menu.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { sqlAnswer } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { forgetQueries, keepQuery, recentQueries } from "./recent.ts";
import { Saved, SaveInsight, useSavedTitle } from "./save.tsx";
import { EXAMPLE, EXAMPLES, inserted, MOST_CHARACTERS, savedSqlOf, sqlQuestion } from "./sql.ts";
import { SqlReference } from "./sql-reference.tsx";
import { SqlView } from "./sql-view.tsx";
import { sqlTable } from "./tables.ts";

const route = getRouteApi("/sql");

const UP = { href: "/insights", label: "Insights" };

export function Sql() {
	const search = route.useSearch();
	const navigate = route.useNavigate();
	const { from, long, stale } = useRange();
	const title = useSavedTitle(search.insight, "SQL");
	// What is being written; the query run otherwise, else an example to start from.
	const [draft, setDraft] = useState<string | null>(null);
	const text = draft ?? search.query ?? EXAMPLE;
	const project = useProject();
	const queryClient = useQueryClient();
	const running = useIsFetching({ queryKey: ["sql", project.id] }) > 0;
	const [recent, setRecent] = useState(() => recentQueries(project.id));
	// Counts the runs, so that a query refused and run again unchanged is asked again.
	const [runs, setRuns] = useState(0);
	const field = useRef<HTMLTextAreaElement>(null);
	const run = () => {
		const query = text.trim();
		if (!query) return;
		setDraft(null);
		setRecent(keepQuery(project.id, query));
		if (query === search.query) {
			const asked = { queryKey: ["sql", project.id] };
			queryClient.removeQueries({ ...asked, predicate: (one) => one.state.status === "error" });
			void queryClient.invalidateQueries(asked);
			setRuns(runs + 1);
			return;
		}
		void navigate({ search: (previous) => ({ ...previous, query }) });
	};
	const ran = search.query;
	/** Another query to write from: one being written, and not yet run, is kept among the recent. */
	const startFrom = (query: string) => {
		const writing = draft?.trim();
		if (writing && writing !== ran && !EXAMPLES.some((one) => one.query === writing)) {
			setRecent(keepQuery(project.id, writing));
		}
		setDraft(query);
	};
	const insert = (name: string) => {
		const at = field.current;
		const put = inserted(
			text,
			name,
			at?.selectionStart ?? text.length,
			at?.selectionEnd ?? text.length,
		);
		if (put.text.length > MOST_CHARACTERS) return;
		// Written before the cursor is placed after it.
		flushSync(() => setDraft(put.text));
		at?.focus();
		at?.setSelectionRange(put.at, put.at);
	};
	return (
		<>
			<PageHeader
				title={title}
				up={UP}
				description={
					<>
						Any question in SQL over <code>events</code>, <code>persons</code> and{" "}
						<code>groups</code>: <code>properties.$browser</code> reads a property.
					</>
				}
			>
				<RangeChoice />
				{ran && (
					<SaveInsight
						insight={search.insight}
						question={savedSqlOf(ran, from, search.timezone)}
						chart="ActionsTable"
						derivedName={ran.replace(/\s+/g, " ").slice(0, 80)}
						disabled={draft !== null && draft.trim() !== ran}
						onSaved={(insight) =>
							void navigate({ search: (previous) => ({ ...previous, insight }) })
						}
					/>
				)}
			</PageHeader>
			<PageBody>
				<Saved />
				<Card
					title="Query"
					wide
					aside={
						<Row gap="xs" alignItems="center" flexWrap>
							<DropdownMenu>
								<DropdownMenu.Trigger>
									<Button size="sm" variant="ghost" icon={<LightbulbIcon />}>
										Examples
									</Button>
								</DropdownMenu.Trigger>
								<DropdownMenu.Content>
									{EXAMPLES.map((example) => (
										<DropdownMenu.Item key={example.label} onClick={() => startFrom(example.query)}>
											{example.label}
										</DropdownMenu.Item>
									))}
								</DropdownMenu.Content>
							</DropdownMenu>
							{recent.length > 0 && (
								<Recent
									queries={recent}
									onPick={startFrom}
									onForget={() => setRecent(forgetQueries(project.id))}
								/>
							)}
							<Button
								size="sm"
								variant="primary"
								icon={<PlayIcon weight="fill" />}
								onClick={run}
								loading={running}
								disabled={!text.trim() || running}
							>
								Run
							</Button>
						</Row>
					}
				>
					<Stack gap="xs">
						<CodeArea
							label="The query, in SQL: ⌘Enter or Ctrl+Enter runs it"
							maxLength={MOST_CHARACTERS}
							fieldRef={field}
							value={text}
							onChange={setDraft}
							onKeyDown={(event) => {
								if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
									event.preventDefault();
									run();
								}
							}}
						/>
						<Text variant="small" tone="muted">
							<code>events</code> holds the last {long}. ⌘Enter runs it.
							{draft !== null && ran && draft.trim() !== ran
								? " The rows below are of the query last run."
								: ""}
						</Text>
						<SqlReference onInsert={insert} />
					</Stack>
				</Card>
				<Card
					title="Rows"
					wide
					stale={stale}
					aside={
						ran && <TakeAway query={ran} from={from} timezone={search.timezone} title={title} />
					}
				>
					{ran ? (
						<Asked key={runs} fallback={<Placeholder height="list" />}>
							<Answered query={ran} from={from} timezone={search.timezone} />
						</Asked>
					) : (
						<Nothing title="Nothing run yet" description="Write a query above and run it." />
					)}
				</Card>
			</PageBody>
		</>
	);
}

/** The queries last run in this browser, each by its first words, and a way to forget them. */
function Recent({
	queries,
	onPick,
	onForget,
}: {
	queries: readonly string[];
	onPick: (query: string) => void;
	onForget: () => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenu.Trigger>
				<Button size="sm" variant="ghost" icon={<ClockCounterClockwiseIcon />}>
					Recent
				</Button>
			</DropdownMenu.Trigger>
			<DropdownMenu.Content>
				{queries.map((query) => (
					<DropdownMenu.Item key={query} onClick={() => onPick(query)}>
						<FieldWidth>
							<OneLine title={query}>
								<Mono>{query.replace(/\s+/g, " ")}</Mono>
							</OneLine>
						</FieldWidth>
					</DropdownMenu.Item>
				))}
				<DropdownMenu.Separator />
				<DropdownMenu.Item icon={TrashIcon} onClick={onForget}>
					Forget these
				</DropdownMenu.Item>
			</DropdownMenu.Content>
		</DropdownMenu>
	);
}

/** The rows to take away, once the table has them: this asks nothing of its own. */
function TakeAway({
	query,
	from,
	timezone,
	title,
}: {
	query: string;
	from: string;
	timezone: string | undefined;
	title: string;
}) {
	const project = useProject();
	const { data } = useQuery({
		...sqlAnswer(project.id, sqlQuestion(query, from, timezone)),
		enabled: false,
	});
	return <ExportMenu title={title} table={sqlTable(data?.results)} />;
}

function Answered({
	query,
	from,
	timezone,
}: {
	query: string;
	from: string;
	/** A saved query's own, which its dates are cut in. */
	timezone: string | undefined;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(sqlAnswer(project.id, sqlQuestion(query, from, timezone)));
	return <SqlView data={data} />;
}
