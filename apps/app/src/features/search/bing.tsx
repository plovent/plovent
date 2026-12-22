/**
 * The Search page's Bing tab (API.md §5.72): how the site did on Bing,
 * from Bing Webmaster Tools' weekly read (`bing_performance`). Clicks,
 * impressions, CTR and Bing's own average position over the range, then
 * the top queries or pages, kept to a term. Bing updates its figures once a
 * week and lists its top queries and pages alone, so the days shown end on
 * the latest Bing has, and the sums are of its top rows. Shown whether or
 * not a Search Console property is connected. Of pages and queries, never
 * visitors.
 */

import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Table } from "@cloudflare/kumo/components/table";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Breaks, SubmitOnEnter } from "../../components/bits.tsx";
import { Figures } from "../../components/cards.tsx";
import { Segmented } from "../../components/shell.tsx";
import { Sparkline } from "../../components/sparkline.tsx";
import { Nothing } from "../../components/states.tsx";
import { Capped } from "../../components/list-tools.tsx";
import { ScrollX } from "../../components/table-parts.tsx";
import type { AnswerTo, Question } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";
import { answer } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { DOCS, daysSaid, formatCtr, formatPosition, formatSearchDay, shortPage } from "./search.ts";

export type BingResults = NonNullable<AnswerTo<{ kind: "bing_performance" }>["results"]>;

/** Where Bing's figures are explained. */
export const BING_DOCS = `${DOCS}#bing`;

/** The note under Bing's rows: what Bing gives, and when. */
export const BING_NOTE =
	"Bing Webmaster Tools updates these figures once a week and lists its top queries and pages alone, so they add up to less than the site's whole. Position is Bing's own average, weighted by impressions over the days.";

/** A `bing_performance` question over the range, its other fields as given. */
export const bingQuestion = (
	from: string,
	fields: Omit<Question<"bing_performance">, "kind" | "window"> = {},
): Question<"bing_performance"> => ({ kind: "bing_performance", window: { from }, ...fields });

/** The headline figures: no move against the days before, as Bing's weeks are its own. */
export function bingHeadline(totals: NonNullable<BingResults["totals"]>) {
	return [
		{ key: "clicks", label: "Clicks", value: formatCount(totals.clicks) },
		{ key: "impressions", label: "Impressions", value: formatCount(totals.impressions) },
		{ key: "ctr", label: "CTR", value: formatCtr(totals.ctr) },
		{ key: "position", label: "Avg. position", value: formatPosition(totals.position) },
	];
}

export function Bing({
	by,
	term,
	site,
	onBy,
	onTerm,
	onSite,
}: {
	by: "query" | "page";
	term: string | undefined;
	site: string | undefined;
	onBy: (by: "query" | "page") => void;
	onTerm: (term: string | undefined) => void;
	onSite: (site: string | undefined) => void;
}) {
	const project = useProject();
	const { from } = useRange();
	const [draft, setDraft] = useState<string | null>(null);
	const { data } = useSuspenseQuery(
		answer(
			project.id,
			bingQuestion(from, {
				dimension: by,
				...(site ? { site } : {}),
				...(term ? { search: term } : {}),
			}),
		),
	);
	const results = data.results;
	if (!results) return null;
	if (results.status !== "ok") {
		return (
			<Nothing
				title={
					results.status === "not_read"
						? "Not read yet"
						: results.status === "not_connected"
							? "No Bing Webmaster Tools key connected"
							: "Bing isn't read here"
				}
				description={results.detail ?? "Bing's figures couldn't be read."}
				action={
					results.status === "not_connected" ? (
						<Link href="/connections">Connect Bing Webmaster Tools</Link>
					) : undefined
				}
			/>
		);
	}
	return (
		<Stack gap="m">
			{results.sites.length > 1 && (
				<Select
					label="Site"
					size="sm"
					value={results.site}
					onValueChange={(next) => {
						if (typeof next === "string") onSite(next);
					}}
					items={results.sites.map((one) => ({ value: one, label: one }))}
				>
					{results.sites.map((one) => (
						<Select.Option key={one} value={one}>
							{one}
						</Select.Option>
					))}
				</Select>
			)}
			{results.totals && (
				<Figures
					figures={bingHeadline(results.totals)}
					against={`Bing, ${daysSaid(results.days)}`}
				/>
			)}
			<Row gap="s" alignItems="center">
				<Sparkline
					counts={results.daily.map((day) => day.clicks)}
					label="Clicks from Bing each day"
				/>
				<Text variant="small" tone="muted">
					{`Clicks from Bing each day, ${daysSaid(results.days)}`}
				</Text>
			</Row>
			<Row gap="m" alignItems="center" flexWrap>
				<SubmitOnEnter search onSubmit={() => onTerm(draft?.trim() || undefined)}>
					<Input
						aria-label={by === "page" ? "Search Bing's pages" : "Search Bing's queries"}
						placeholder={by === "page" ? "Search pages, then Enter" : "Search queries, then Enter"}
						size="sm"
						maxLength={200}
						className="w-72 max-w-full"
						value={draft ?? term ?? ""}
						onChange={(event) => setDraft(event.target.value)}
					/>
				</SubmitOnEnter>
				<Segmented
					label="Bing's rows"
					value={by}
					options={[
						{ value: "query", label: "Queries" },
						{ value: "page", label: "Pages" },
					]}
					onChange={(next) => {
						setDraft(null);
						onBy(next === "page" ? "page" : "query");
					}}
				/>
			</Row>
			{results.rows.length === 0 ? (
				<Nothing
					title="None"
					description={
						term
							? `Nothing matches “${term}” in ${daysSaid(results.days)}.`
							: `Bing showed the site for nothing in ${daysSaid(results.days)}.`
					}
				/>
			) : (
				<BingTable by={by} rows={results.rows} />
			)}
			<Text variant="small" tone="muted" wrap="pretty">
				{`${BING_NOTE}${results.days ? ` Read to ${formatSearchDay(results.days.to)}.` : ""} `}
				<Link href={BING_DOCS} target="_blank" rel="noreferrer">
					What Bing gives
				</Link>
			</Text>
		</Stack>
	);
}

function BingTable({ by, rows }: { by: "query" | "page"; rows: BingResults["rows"] }) {
	return (
		<Capped rows={rows} first={25}>
			{(shown) => (
				<ScrollX>
					<Table>
						<Table.Header>
							<Table.Row>
								<Table.Head>{by === "page" ? "Page" : "Query"}</Table.Head>
								<Table.Head className="text-end">Clicks</Table.Head>
								<Table.Head className="text-end max-sm:hidden">Impressions</Table.Head>
								<Table.Head className="text-end" title="Clicks over impressions">
									CTR
								</Table.Head>
								<Table.Head
									className="whitespace-nowrap text-end"
									title="Bing's average position, weighted by impressions"
								>
									Avg. position
								</Table.Head>
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{shown.map((row) => (
								<Table.Row key={row.key}>
									<Table.Cell className="min-w-48 max-w-0 w-1/2">
										<Breaks>{by === "page" ? shortPage(row.key) : row.key}</Breaks>
									</Table.Cell>
									<Table.Cell className="text-end tabular-nums">
										{formatCount(row.clicks)}
									</Table.Cell>
									<Table.Cell className="text-end tabular-nums max-sm:hidden">
										{formatCount(row.impressions)}
									</Table.Cell>
									<Table.Cell className="text-end tabular-nums">{formatCtr(row.ctr)}</Table.Cell>
									<Table.Cell className="text-end tabular-nums">
										{formatPosition(row.position)}
									</Table.Cell>
								</Table.Row>
							))}
						</Table.Body>
					</Table>
				</ScrollX>
			)}
		</Capped>
	);
}
