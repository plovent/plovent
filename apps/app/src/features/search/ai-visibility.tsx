/**
 * The Search page's AI visibility tab (API.md §5.72): whether answer
 * engines cite the site when asked the project's prompts, from the daily
 * checks (`ai_visibility`). The citation and brand rates over the range,
 * each engine's rate with its days, each prompt's rate and its latest
 * answer per engine, the other domains cited most, and the site's own
 * pages cited beside the visits assistants sent them and what search
 * crawlers asked of them. Prompts are added or archived here, within the
 * project's cap; keys are given on the Connections page. Of pages and
 * answers, never visitors.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Breaks, SubmitOnEnter } from "../../components/bits.tsx";
import { Figures } from "../../components/cards.tsx";
import { Sparkline } from "../../components/sparkline.tsx";
import { Nothing } from "../../components/states.tsx";
import { Capped } from "../../components/list-tools.tsx";
import { ScrollX } from "../../components/table-parts.tsx";
import {
	addAiPrompt,
	type AnswerTo,
	archiveAiPrompt,
	mayChange,
	type Question,
} from "../../lib/api.ts";
import { formatCount, formatPercent } from "../../lib/format.ts";
import { aiPrompts, aiVisibility, answer } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { DOCS, daysSaid, shortPage } from "./search.ts";

export type AiVisibilityResults = NonNullable<AnswerTo<{ kind: "ai_visibility" }>["results"]>;

/** Where AI visibility is explained. */
export const AI_VISIBILITY_DOCS = `${DOCS}#ai-visibility`;

/** An `ai_visibility` question over the range. */
export const aiVisibilityQuestion = (from: string): Question<"ai_visibility"> => ({
	kind: "ai_visibility",
	window: { from },
});

/** A rate, 0 to 1, as a percent; a dash where nothing was answered. */
export const formatRate = (rate: number | null) =>
	rate === null ? "–" : formatPercent(rate * 100);

const usd = (n: number) =>
	new Intl.NumberFormat("en", {
		style: "currency",
		currency: "USD",
		maximumFractionDigits: 2,
	}).format(n);

export function AiVisibility() {
	const project = useProject();
	const { from } = useRange();
	const { data } = useSuspenseQuery(answer(project.id, aiVisibilityQuestion(from)));
	const results = data.results;
	if (!results) return null;
	return (
		<Stack gap="l">
			{results.status === "ok" ? (
				<Checked results={results} />
			) : (
				<Nothing
					title={
						results.status === "not_configured" ? "AI visibility isn't run here" : "No checks yet"
					}
					description={results.detail ?? "No answer engine was asked in these days."}
					action={
						results.status === "no_checks" ? (
							<Link href="/connections">Give an AI engine's key</Link>
						) : undefined
					}
				/>
			)}
			{results.status !== "not_configured" && <Prompts />}
			<Text variant="small" tone="muted" wrap="pretty">
				Each day, each active prompt is asked of each engine whose key is given, within the day's
				cap, billed to your own accounts. An answer counts as citing the site when one of its
				sources is on your own hosts.{" "}
				<Link href={AI_VISIBILITY_DOCS} target="_blank" rel="noreferrer">
					How it's checked
				</Link>
			</Text>
		</Stack>
	);
}

function Checked({ results }: { results: AiVisibilityResults }) {
	const totals = results.totals;
	return (
		<Stack gap="l">
			{totals && (
				<Figures
					figures={[
						{ key: "rate", label: "Citation rate", value: formatRate(totals.citation_rate) },
						{ key: "brand", label: "Brand named", value: formatRate(totals.brand_rate) },
						{ key: "checks", label: "Answers", value: formatCount(totals.answered) },
						{ key: "cost", label: "Cost", value: usd(totals.cost_usd) },
					]}
					against={`AI engines, ${daysSaid(results.days)}`}
				/>
			)}
			<EngineTable results={results} />
			<PromptRates results={results} />
			<Pages pages={results.pages} />
			<Domains domains={results.domains} />
		</Stack>
	);
}

function EngineTable({ results }: { results: AiVisibilityResults }) {
	return (
		<ScrollX>
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head>Engine</Table.Head>
						<Table.Head className="text-end">Citation rate</Table.Head>
						<Table.Head>
							<Text visuallyHidden>Each day</Text>
						</Table.Head>
						<Table.Head className="text-end max-sm:hidden">Brand named</Table.Head>
						<Table.Head
							className="text-end"
							title="The site's best place among an answer's sources, where cited"
						>
							Avg. place
						</Table.Head>
						<Table.Head className="text-end max-sm:hidden">Answers</Table.Head>
						<Table.Head className="text-end max-sm:hidden">Cost</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{results.engines.map((engine) => {
						const days = results.daily.filter((day) => day.engine === engine.engine);
						return (
							<Table.Row key={engine.engine}>
								<Table.Cell className="min-w-40">
									<Text weight="medium">{engine.label}</Text>
									{engine.failed > 0 && (
										<Text variant="small" tone="muted">
											{` ${formatCount(engine.failed)} failed`}
										</Text>
									)}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{formatRate(engine.citation_rate)}
								</Table.Cell>
								<Table.Cell>
									<Sparkline
										counts={days.map((day) => Math.round((day.citation_rate ?? 0) * 100))}
										label={`${engine.label}'s citation rate each day`}
									/>
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums max-sm:hidden">
									{formatRate(engine.brand_rate)}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{engine.mean_position === null ? "–" : engine.mean_position.toFixed(1)}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums max-sm:hidden">
									{formatCount(engine.answered)}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums max-sm:hidden">
									{usd(engine.cost_usd)}
								</Table.Cell>
							</Table.Row>
						);
					})}
				</Table.Body>
			</Table>
		</ScrollX>
	);
}

function PromptRates({ results }: { results: AiVisibilityResults }) {
	const labels = new Map(results.engines.map((engine) => [engine.engine, engine.label]));
	if (results.prompts.length === 0) return null;
	return (
		<Capped rows={results.prompts}>
			{(shown) => (
				<ScrollX>
					<Table>
						<Table.Header>
							<Table.Row>
								<Table.Head>Prompt</Table.Head>
								<Table.Head className="text-end">Citation rate</Table.Head>
								<Table.Head>Latest answers</Table.Head>
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{shown.map((prompt) => (
								<Table.Row key={prompt.prompt_id}>
									<Table.Cell className="min-w-48 max-w-0 w-1/2">
										<Breaks>{prompt.prompt}</Breaks>
									</Table.Cell>
									<Table.Cell className="text-end tabular-nums">
										{formatRate(prompt.citation_rate)}
									</Table.Cell>
									<Table.Cell className="min-w-48">
										<Row gap="2xs" flexWrap>
											{Object.entries(prompt.latest).map(([engine, cited]) => (
												<Badge
													key={engine}
													variant={cited === null ? "secondary" : cited ? "success" : "warning"}
												>
													{`${labels.get(engine) ?? engine}: ${cited === null ? "failed" : cited ? "cited" : "not cited"}`}
												</Badge>
											))}
										</Row>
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

function Domains({ domains }: { domains: AiVisibilityResults["domains"] }) {
	return (
		<Stack gap="xs" minWidth="0">
			<Text weight="medium">Other domains cited</Text>
			{domains.length === 0 ? (
				<Text variant="small" tone="muted">
					None yet.
				</Text>
			) : (
				<Capped rows={domains}>
					{(shown) => (
						<Table>
							<Table.Header>
								<Table.Row>
									<Table.Head>Domain</Table.Head>
									<Table.Head className="text-end">Answers</Table.Head>
								</Table.Row>
							</Table.Header>
							<Table.Body>
								{shown.map((domain) => (
									<Table.Row key={domain.host}>
										<Table.Cell>
											<Breaks>{domain.host}</Breaks>
										</Table.Cell>
										<Table.Cell className="text-end tabular-nums">
											{formatCount(domain.answers)}
										</Table.Cell>
									</Table.Row>
								))}
							</Table.Body>
						</Table>
					)}
				</Capped>
			)}
		</Stack>
	);
}

function Pages({ pages }: { pages: AiVisibilityResults["pages"] }) {
	return (
		<Stack gap="xs" minWidth="0">
			<Text weight="medium">Your pages cited</Text>
			{pages.length === 0 ? (
				<Text variant="small" tone="muted">
					None of your pages was cited in these days.
				</Text>
			) : (
				<Capped rows={pages}>
					{(shown) => (
						<ScrollX>
							<Table>
								<Table.Header>
									<Table.Row>
										<Table.Head>Page</Table.Head>
										<Table.Head className="text-end">Answers</Table.Head>
										<Table.Head
											className="text-end"
											title="Sessions an assistant sent whose first view was the page"
										>
											AI visits
										</Table.Head>
										<Table.Head
											className="text-end max-sm:hidden"
											title="Search crawlers' requests of the page, as your site's Worker counted them"
										>
											Crawls
										</Table.Head>
									</Table.Row>
								</Table.Header>
								<Table.Body>
									{shown.map((page) => (
										<Table.Row key={page.url}>
											<Table.Cell className="min-w-48 max-w-0 w-1/2">
												<Breaks>{shortPage(page.url)}</Breaks>
											</Table.Cell>
											<Table.Cell className="text-end tabular-nums">
												{formatCount(page.answers)}
											</Table.Cell>
											<Table.Cell className="text-end tabular-nums">
												{page.ai_sessions === null ? "–" : formatCount(page.ai_sessions)}
											</Table.Cell>
											<Table.Cell className="text-end tabular-nums max-sm:hidden">
												{page.search_crawls === null ? "–" : formatCount(page.search_crawls)}
											</Table.Cell>
										</Table.Row>
									))}
								</Table.Body>
							</Table>
						</ScrollX>
					)}
				</Capped>
			)}
		</Stack>
	);
}

/** The prompts asked: added here within the cap, archived or brought back. */
function Prompts() {
	const project = useProject();
	const queryClient = useQueryClient();
	const writes = mayChange("project:write");
	const [archived, setArchived] = useState(false);
	const [text, setText] = useState("");
	const { data } = useSuspenseQuery(aiPrompts(project.id, archived));
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: aiVisibility(project.id).queryKey });
	const add = useMutation({
		mutationFn: () => addAiPrompt(project.id, text.trim()),
		onSuccess: async () => {
			setText("");
			await refresh();
		},
	});
	const archive = useMutation({
		mutationFn: ({ id, to }: { id: string; to: boolean }) => archiveAiPrompt(project.id, id, to),
		onSuccess: refresh,
	});
	if (data === null) return null;
	const shown = data.results.filter((one) => one.archived === archived);
	const full = data.active >= data.cap;
	return (
		<Stack gap="s">
			<Row gap="s" alignItems="center" justifyContent="between" flexWrap>
				<Text weight="medium">{`Prompts: ${data.active} of ${data.cap} active`}</Text>
				<Button size="sm" variant="ghost" onClick={() => setArchived(!archived)}>
					{archived ? "Show active" : "Show archived"}
				</Button>
			</Row>
			{shown.length === 0 ? (
				<Text variant="small" tone="muted">
					{archived ? "None archived." : "None yet: add a question a buyer might ask an assistant."}
				</Text>
			) : (
				<Stack gap="2xs">
					{shown.map((prompt) => (
						<Row key={prompt.id} gap="s" alignItems="center" justifyContent="between">
							<Text wrap="pretty">
								<Breaks>{prompt.text}</Breaks>
							</Text>
							{writes && (
								<Button
									size="sm"
									variant="ghost"
									disabled={archive.isPending || (archived && full)}
									onClick={() => archive.mutate({ id: prompt.id, to: !archived })}
								>
									{archived ? "Bring back" : "Archive"}
								</Button>
							)}
						</Row>
					))}
				</Stack>
			)}
			{writes && !archived && (
				<SubmitOnEnter
					onSubmit={() => {
						if (text.trim().length >= 3 && !full) add.mutate();
					}}
				>
					<Row gap="xs" alignItems="end" flexWrap>
						<Input
							label="New prompt"
							placeholder="best privacy-friendly analytics for a small shop"
							size="sm"
							maxLength={2000}
							className="w-96 max-w-full"
							value={text}
							disabled={full}
							onChange={(event) => setText(event.target.value)}
						/>
						<Button
							size="sm"
							variant="secondary"
							icon={<PlusIcon />}
							type="submit"
							loading={add.isPending}
							disabled={text.trim().length < 3 || full}
						>
							Add
						</Button>
					</Row>
				</SubmitOnEnter>
			)}
			{(add.error ?? archive.error) && (
				<Banner
					variant="error"
					title="Not done"
					description={(add.error ?? archive.error)?.message}
				/>
			)}
		</Stack>
	);
}
