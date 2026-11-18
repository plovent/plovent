/**
 * The overview's AI bots card (API.md §5.49): by company, what its bots
 * read of the site, as Cloudflare counts their requests, and the visits its
 * assistants sent back, as the site's own sessions count them. Crawlers run
 * no JavaScript, so the first is Cloudflare's alone; where Cloudflare's side
 * can't be read, the card is the visits sent back, and says why. Beside
 * them (G2): how the visits sent back converted against every other visit,
 * on the project's goal, and what agents asked of the site's own Worker
 * (pages' Markdown, llms.txt), where it counted any.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { InfoIcon } from "@phosphor-icons/react";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";

import { Card } from "../../components/cards.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import type { AnswerTo } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";
import { answer, discovery } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";

type Results = NonNullable<AnswerTo<{ kind: "web_ai_bots" }>["results"]>;
type Figures = Results["total"];

const DOCS = "https://plovent.com/docs/ai-bots";

export function AiBotsCard() {
	const { stale } = useRange();
	const { data } = useSuspenseQuery(discovery());
	// A deployment from before the report has none to ask: no card, rather than its refusal.
	if (!data.features.ai_bots) return null;
	return (
		<Card title="AI bots" wide stale={stale}>
			<Asked fallback={<Placeholder height="list" />}>
				<AiBots />
			</Asked>
		</Card>
	);
}

/** A count, or a dash where its side wasn't read. */
const countOf = (n: number | null | undefined) => (n == null ? "–" : formatCount(n));

/** Pages read for each visit sent back: a dash where there's no ratio. */
const ratioOf = (n: number | null) =>
	n === null ? "–" : n < 100 ? n.toFixed(1) : formatCount(Math.round(n));

function AiBots() {
	const project = useProject();
	const { from, long } = useRange();
	const { data } = useSuspenseQuery(answer(project.id, { kind: "web_ai_bots", window: { from } }));
	const results = data.results;
	if (!results) return null;
	const { cloudflare } = results;
	const read = cloudflare.status === "ok" || cloudflare.status === "partial";
	const share =
		results.sessions > 0 ? Math.round((results.total.visits / results.sessions) * 1000) / 10 : 0;
	return (
		<Stack gap="s">
			{!read || cloudflare.status === "partial" ? (
				<Banner
					variant={cloudflare.status === "unavailable" ? "alert" : "default"}
					icon={<InfoIcon weight="fill" />}
					title={
						cloudflare.status === "partial"
							? "Cloudflare's count covers part of this range"
							: cloudflare.status === "not_configured"
								? "Showing the visits AI assistants sent; the bots' reads need Cloudflare"
								: "Cloudflare's count couldn't be read; showing the visits AI assistants sent"
					}
					description={
						<>
							{cloudflare.detail}{" "}
							<Link href={DOCS} target="_blank" rel="noreferrer">
								How it's set up
							</Link>
						</>
					}
				/>
			) : null}
			{results.rows.length === 0 ? (
				<Nothing
					title="No AI bots or visits from AI assistants yet"
					description={
						read
							? `Nothing in the last ${long} from an AI company's bots, or from its assistants.`
							: `No visits from AI assistants in the last ${long}.`
					}
				/>
			) : (
				<>
					<Text variant="small" tone="muted">
						{`AI assistants sent ${formatCount(results.total.visits)} visits in the last ${long}, ${share}% of all.`}
						{read &&
							" Crawlers run no JavaScript, so their reads are Cloudflare's count, not your site's."}
					</Text>
					<AiBotsTable rows={results.rows} total={results.total} read={read} />
				</>
			)}
			<Conversions conversions={results.conversions ?? null} />
			<Agents agents={results.agents} long={long} />
		</Stack>
	);
}

/** A rate as a percentage to one place, or a dash where there is none. */
const percentOf = (rate: number | null) =>
	rate === null ? "–" : `${Math.round(rate * 1000) / 10}%`;

/** How the visits AI assistants sent converted, against every other visit, on the project's goal. */
function Conversions({ conversions }: { conversions: Results["conversions"] | null }) {
	if (!conversions || conversions.ai.sessions === 0) return null;
	return (
		<Text variant="small" tone="muted">
			{`Visits from AI assistants converted (${conversions.goal.event}) at ${percentOf(conversions.ai.rate)}, against ${percentOf(conversions.rest.rate)} for every other visit${conversions.ratio === null ? "" : `: ${conversions.ratio}×`}.`}
		</Text>
	);
}

/** What agents asked of the site's own Worker: pages' Markdown and llms.txt. */
function Agents({ agents, long }: { agents: Results["agents"] | undefined; long: string }) {
	if (!agents || agents.status !== "ok" || agents.total.total === 0) return null;
	const markdown = agents.total.markdown + agents.total.md;
	const named = agents.rows
		.filter((row) => row.agent !== null)
		.slice(0, 3)
		.map((row) => row.agent)
		.join(", ");
	return (
		<Text variant="small" tone="muted">
			{`Agents asked for ${formatCount(markdown)} pages as Markdown and llms.txt ${formatCount(agents.total.llms_txt)} times in the last ${long}${agents.identities.signed > 0 ? `, ${formatCount(agents.identities.signed)} signed with Web Bot Auth` : ""}${named ? `; most of all ${named}` : ""}.`}
		</Text>
	);
}

function AiBotsTable({
	rows,
	total,
	read,
}: {
	rows: Results["rows"];
	total: Figures;
	read: boolean;
}) {
	const cells = (figures: Figures) => (
		<>
			{read && (
				<>
					<Table.Cell className="text-end tabular-nums max-md:hidden">
						{countOf(figures.requests?.assistant)}
					</Table.Cell>
					<Table.Cell className="text-end tabular-nums max-md:hidden">
						{countOf(figures.requests?.search)}
					</Table.Cell>
					<Table.Cell className="text-end tabular-nums max-md:hidden">
						{countOf(figures.requests?.training)}
					</Table.Cell>
					<Table.Cell className="text-end tabular-nums">
						{countOf(figures.html_pages?.total)}
					</Table.Cell>
				</>
			)}
			<Table.Cell className="text-end tabular-nums">{formatCount(figures.visits)}</Table.Cell>
			{read && (
				<Table.Cell className="text-end tabular-nums">
					{ratioOf(figures.reads_per_visit)}
				</Table.Cell>
			)}
		</>
	);
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Company</Table.Head>
					{read && (
						<>
							<Table.Head
								className="text-end max-md:hidden"
								title="Requests by assistants fetching a page for a person"
							>
								For people
							</Table.Head>
							<Table.Head className="text-end max-md:hidden" title="Requests by AI search indexes">
								Search
							</Table.Head>
							<Table.Head
								className="text-end max-md:hidden"
								title="Requests by crawlers gathering training data"
							>
								Training
							</Table.Head>
							<Table.Head className="text-end" title="HTML pages the company's bots read">
								Pages read
							</Table.Head>
						</>
					)}
					<Table.Head className="text-end" title="Visits its assistants sent to the site">
						Visits sent
					</Table.Head>
					{read && (
						<Table.Head
							className="whitespace-nowrap text-end"
							title="Pages read for each visit sent back"
						>
							Reads a visit
						</Table.Head>
					)}
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{rows.map((row) => (
					<Table.Row key={row.operator}>
						<Table.Cell className="max-w-0 w-1/3">
							<Stack gap="2xs" minWidth="0">
								<Text weight="medium">{row.operator}</Text>
								<Text variant="small" tone="muted" wrap="pretty">
									{[
										...row.bots.map((bot) => bot.name),
										...row.sources.map((source) => source.source),
									].join(", ")}
								</Text>
							</Stack>
						</Table.Cell>
						{cells(row)}
					</Table.Row>
				))}
				<Table.Row>
					<Table.Cell>
						<Text weight="medium">All</Text>
					</Table.Cell>
					{cells(total)}
				</Table.Row>
			</Table.Body>
		</Table>
	);
}
