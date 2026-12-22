/**
 * The Search page's Crawlers tab (API.md §5.49): what search engines'
 * crawlers were answered by the site's own Worker over the range
 * (`crawls`), by crawler and by path, with each path's latest status,
 * errors, redirects, noindex and canonical, and whether the site's
 * sitemaps list it where the daily site audit has run; then the pages not
 * found people navigated to and where the links to them were. Findings
 * first: a crawler answered an error, noindex served on a page in the
 * sitemap, a broken link on the site's own pages, those one change mends
 * together under it. The paths scanners try on every host are set apart
 * from them all, as nothing there is the site's to mend. Counted by the site's
 * Worker alone, from the release that counts them. Of pages and crawlers,
 * never visitors.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { Box, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";

import { Breaks } from "../../components/bits.tsx";
import { Capped } from "../../components/list-tools.tsx";
import { Nothing } from "../../components/states.tsx";
import { ScrollX } from "../../components/table-parts.tsx";
import type { AnswerTo, Question } from "../../lib/api.ts";
import { formatCount, formatPlural } from "../../lib/format.ts";
import { answer } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { DOCS, scannerProbe, shortPage } from "./search.ts";

export type CrawlsResults = NonNullable<AnswerTo<{ kind: "crawls" }>["results"]>;
export type CrawlFinding = CrawlsResults["findings"][number];

/** Where what crawlers got is explained. */
export const CRAWLERS_DOCS = `${DOCS}#crawlers`;

/** The `crawls` question over the range. */
export const crawlsQuestion = (from: string): Question<"crawls"> => ({
	kind: "crawls",
	window: { from },
});

const SEVERITY = {
	error: { badge: "error", word: "Error" },
	warning: { badge: "warning", word: "Warning" },
	info: { badge: "secondary", word: "Note" },
} as const;

/** How a crawler is known: Cloudflare's word, or only its user agent's. */
export const knownBy = (identity: CrawlsResults["crawlers"][number]["identity"]): string =>
	identity === "verified" || identity === "signed" ? "Verified by Cloudflare" : "User agent only";

/** A canonical as the table says it: the page's own, none, or where it points. */
export function canonicalSaid(canonical: string | null): string {
	if (canonical === null) return "–";
	if (canonical === "self") return "Itself";
	if (canonical === "none") return "None";
	return `→ ${canonical}`;
}

/** The tab's first line: the range's crawls and how many were answered an error. */
export function crawlsSaid(results: CrawlsResults): string {
	const errors = results.days.reduce((all, day) => all + day.errors, 0);
	return `${formatCount(results.requests)} ${results.requests === 1 ? "request" : "requests"} by search crawlers in the range, ${formatCount(errors)} answered an error (4xx or 5xx).`;
}

export function Crawlers() {
	const project = useProject();
	const { from } = useRange();
	const { data } = useSuspenseQuery(answer(project.id, crawlsQuestion(from)));
	const results = data.results;
	if (!results) return null;
	if (results.status === "not_configured" || results.status === "unavailable") {
		return (
			<Nothing
				title={
					results.status === "not_configured"
						? "Crawls aren't counted here"
						: "Crawls couldn't be read"
				}
				description={results.detail ?? "What crawlers got couldn't be read."}
				action={
					<Link href={CRAWLERS_DOCS} target="_blank" rel="noreferrer">
						How crawls are counted
					</Link>
				}
			/>
		);
	}
	if (results.requests === 0 && results.missing.paths.length === 0) {
		return (
			<Nothing
				title="No crawls counted"
				description="Your site's Worker counts what search crawlers get, and the pages people find missing, from @plovent/worker's release that does. None were counted in the range."
				action={
					<Link href={CRAWLERS_DOCS} target="_blank" rel="noreferrer">
						How crawls are counted
					</Link>
				}
			/>
		);
	}
	const own = (row: { path: string }) => !scannerProbe(row.path);
	const findings = byFix(results.findings.filter(own));
	const paths = results.paths.filter(own);
	const probes = [
		...new Set(
			[...results.findings, ...results.paths, ...results.missing.paths]
				.map((row) => row.path)
				.filter(scannerProbe),
		),
	].sort();
	return (
		<Stack gap="l">
			<Text variant="small" tone="muted" wrap="pretty">
				{`${crawlsSaid(results)} `}
				{results.sitemap
					? `Paths are matched to the ${formatCount(results.sitemap.urls)} sitemap URLs the site audit fetched these seven days. `
					: ""}
				<Link href={CRAWLERS_DOCS} target="_blank" rel="noreferrer">
					What is counted
				</Link>
			</Text>
			{findings.length > 0 && (
				<Stack as="ul" gap="m">
					{findings.map((group) => (
						<Box as="li" key={`${group.severity}:${group.fix}`}>
							<FindingGroup group={group} />
						</Box>
					))}
				</Stack>
			)}
			{results.crawlers.length > 0 && <CrawlerTable rows={results.crawlers} />}
			{paths.length > 0 && <PathTable rows={paths} />}
			<Missing pages={results.missing.paths.filter(own)} />
			{probes.length > 0 && <Probes paths={probes} />}
		</Stack>
	);
}

export interface FixGroup {
	severity: CrawlFinding["severity"];
	fix: string;
	findings: CrawlFinding[];
}

/** Findings by what mends them, in the order they came, errors first, so a change to make is said once. */
export function byFix(findings: readonly CrawlFinding[]): FixGroup[] {
	const groups = new Map<string, FixGroup>();
	for (const finding of findings) {
		const key = `${finding.severity}:${finding.fix}`;
		const group = groups.get(key);
		if (group) group.findings.push(finding);
		else groups.set(key, { severity: finding.severity, fix: finding.fix, findings: [finding] });
	}
	return [...groups.values()];
}

/** What to change, then what it was found on, the first few. */
function FindingGroup({ group }: { group: FixGroup }) {
	const { badge, word } = SEVERITY[group.severity];
	const count = group.findings.length;
	return (
		<Stack gap="xs">
			<Text variant="small" wrap="pretty">
				<Badge variant={badge}>
					{count === 1 ? word : `${formatCount(count)} ${word.toLowerCase()}s`}
				</Badge>{" "}
				{/* It names a path, which may have nowhere to break. */}
				<Breaks>{group.fix}</Breaks>
			</Text>
			<Capped rows={group.findings} first={3}>
				{(shown) => (
					<Stack as="ul" gap="2xs">
						{shown.map((finding) => (
							<Box as="li" key={`${finding.kind}:${finding.host}:${finding.path}:${finding.agent}`}>
								<Text variant="small" tone="muted" wrap="pretty">
									<Breaks>{finding.title}</Breaks>
								</Text>
							</Box>
						))}
					</Stack>
				)}
			</Capped>
		</Stack>
	);
}

/** The paths only scanners ask for, closed: known about, and nothing to do. */
function Probes({ paths }: { paths: readonly string[] }) {
	return (
		<Collapsible.Root>
			<Collapsible.DefaultTrigger>
				{`${formatPlural(paths.length, "path")} only scanners ask for`}
			</Collapsible.DefaultTrigger>
			<Collapsible.DefaultPanel>
				<Stack gap="xs">
					<Text variant="small" tone="muted" wrap="pretty">
						Programs looking for something left exposed try these on every host. Not found is the
						right answer, and no page of yours is missing.
					</Text>
					<Text variant="small" wrap="pretty">
						<Breaks>{paths.join(", ")}</Breaks>
					</Text>
				</Stack>
			</Collapsible.DefaultPanel>
		</Collapsible.Root>
	);
}

const end = "text-end tabular-nums";

function CrawlerTable({ rows }: { rows: CrawlsResults["crawlers"] }) {
	return (
		<Stack gap="xs">
			<Text weight="medium">By crawler</Text>
			<Capped rows={rows}>
				{(shown) => (
					<ScrollX>
						<Table>
							<Table.Header>
								<Table.Row>
									<Table.Head>Crawler</Table.Head>
									<Table.Head className="max-sm:hidden">Known by</Table.Head>
									<Table.Head className="text-end">Requests</Table.Head>
									<Table.Head className="text-end" title="Answered 4xx or 5xx">
										Errors
									</Table.Head>
									<Table.Head className="text-end max-md:hidden">Redirects</Table.Head>
									<Table.Head className="text-end max-md:hidden">Noindex</Table.Head>
								</Table.Row>
							</Table.Header>
							<Table.Body>
								{shown.map((row) => (
									<Table.Row key={`${row.agent}:${row.category}:${row.identity}`}>
										<Table.Cell>{row.agent ?? row.category ?? "Unnamed"}</Table.Cell>
										<Table.Cell className="max-sm:hidden">{knownBy(row.identity)}</Table.Cell>
										<Table.Cell className={end}>{formatCount(row.requests)}</Table.Cell>
										<Table.Cell className={end}>{formatCount(row.errors)}</Table.Cell>
										<Table.Cell className={`${end} max-md:hidden`}>
											{formatCount(row.redirects)}
										</Table.Cell>
										<Table.Cell className={`${end} max-md:hidden`}>
											{formatCount(row.noindex)}
										</Table.Cell>
									</Table.Row>
								))}
							</Table.Body>
						</Table>
					</ScrollX>
				)}
			</Capped>
		</Stack>
	);
}

function PathTable({ rows }: { rows: CrawlsResults["paths"] }) {
	return (
		<Stack gap="xs">
			<Text weight="medium">By path</Text>
			<Capped rows={rows}>
				{(shown) => (
					<ScrollX>
						<Table>
							<Table.Header>
								<Table.Row>
									<Table.Head>Path</Table.Head>
									<Table.Head className="max-sm:hidden">Crawler</Table.Head>
									<Table.Head className="text-end">Requests</Table.Head>
									<Table.Head className="text-end" title="The status of its latest crawl">
										Last status
									</Table.Head>
									<Table.Head className="text-end max-md:hidden" title="Answered 4xx or 5xx">
										Errors
									</Table.Head>
									<Table.Head className="max-md:hidden" title="Its latest crawl's canonical">
										Canonical
									</Table.Head>
									<Table.Head className="text-end max-md:hidden">Noindex</Table.Head>
								</Table.Row>
							</Table.Header>
							<Table.Body>
								{shown.map((row) => (
									<Table.Row key={`${row.host}:${row.path}:${row.agent}:${row.category}`}>
										<Table.Cell className="min-w-40 max-w-0 w-1/2">
											<Breaks>{row.path}</Breaks>
											{row.in_sitemap && (
												<Text variant="small" tone="muted" display="block">
													In the sitemap
												</Text>
											)}
										</Table.Cell>
										<Table.Cell className="max-sm:hidden">
											{row.agent ?? row.category ?? "Unnamed"}
										</Table.Cell>
										<Table.Cell className={end}>{formatCount(row.requests)}</Table.Cell>
										<Table.Cell className={`${end} min-w-32`}>
											{row.last_status ?? "–"}
											{/* Where it redirected to, without its scheme, broken rather than widening the table. */}
											{row.redirect && <Breaks>{` → ${shortPage(row.redirect)}`}</Breaks>}
										</Table.Cell>
										<Table.Cell className={`${end} max-md:hidden`}>
											{formatCount(row.errors)}
										</Table.Cell>
										<Table.Cell className="max-md:hidden">
											<Breaks>{canonicalSaid(row.canonical)}</Breaks>
										</Table.Cell>
										<Table.Cell className={`${end} max-md:hidden`}>
											{formatCount(row.noindex)}
										</Table.Cell>
									</Table.Row>
								))}
							</Table.Body>
						</Table>
					</ScrollX>
				)}
			</Capped>
		</Stack>
	);
}

/** Pages not found people navigated to, and where the links to them were. */
function Missing({ pages }: { pages: CrawlsResults["missing"]["paths"] }) {
	if (pages.length === 0) {
		return (
			<Text variant="small" tone="muted" wrap="pretty">
				No page people navigated to was missing in the range.
			</Text>
		);
	}
	return (
		<Stack gap="xs">
			<Text variant="small" wrap="pretty">
				Pages not found people navigated to, and where the links to them were: a path is a page of
				your own, a broken link to fix.
			</Text>
			<Capped rows={pages}>
				{(shown) => (
					<ScrollX>
						<Table>
							<Table.Header>
								<Table.Row>
									<Table.Head>Path</Table.Head>
									<Table.Head className="text-end">Visits</Table.Head>
									<Table.Head>Linked from</Table.Head>
								</Table.Row>
							</Table.Header>
							<Table.Body>
								{shown.map((page) => (
									<Table.Row key={`${page.host}:${page.path}`}>
										<Table.Cell className="min-w-40 max-w-0 w-1/2">
											<Breaks>{page.path}</Breaks>
										</Table.Cell>
										<Table.Cell className={end}>{formatCount(page.requests)}</Table.Cell>
										<Table.Cell>
											{page.referrers.length === 0 ? (
												"–"
											) : (
												<Breaks>
													{page.referrers
														.slice(0, 3)
														.map((one) => one.referrer ?? "No referrer")
														.join(", ")}
												</Breaks>
											)}
										</Table.Cell>
									</Table.Row>
								))}
							</Table.Body>
						</Table>
					</ScrollX>
				)}
			</Capped>
		</Stack>
	);
}
