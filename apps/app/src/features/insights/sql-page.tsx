/**
 * SQL (API.md §6): a query over the project's events, persons and groups,
 * run on ⌘Enter or Run, over the range; its rows, what it read and cost,
 * and a refusal said plainly where the answer would be. The query last run
 * lives in the URL, so it is a link, and saved it is an insight.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { PlayIcon } from "@phosphor-icons/react";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { Card } from "../../components/cards.tsx";
import { CodeArea } from "../../components/code-area.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { sqlAnswer } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { Saved, SaveInsight, useSavedTitle } from "./save.tsx";
import { EXAMPLE, MOST_CHARACTERS, savedSqlOf, sqlQuestion } from "./sql.ts";
import { SqlView } from "./sql-view.tsx";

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
	const run = () => {
		const query = text.trim();
		if (!query) return;
		setDraft(null);
		void navigate({ search: (previous) => ({ ...previous, query }) });
	};
	const ran = search.query;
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
						<Button
							size="sm"
							icon={<PlayIcon weight="fill" />}
							onClick={run}
							disabled={!text.trim()}
						>
							Run
						</Button>
					}
				>
					<Stack gap="xs">
						<CodeArea
							label="The query, in SQL: ⌘Enter or Ctrl+Enter runs it"
							maxLength={MOST_CHARACTERS}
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
						</Text>
					</Stack>
				</Card>
				<Card title="Rows" wide stale={stale}>
					{ran ? (
						<Asked fallback={<Placeholder height="list" />}>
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
