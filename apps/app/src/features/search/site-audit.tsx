/**
 * The Search page's Site audit tab (API.md §5.72): what the deployment's
 * daily fetch of the project's own pages found that Google would trip on,
 * from each page's latest fetch in the last seven days and the sitemaps
 * read last (`site_audit`). Each finding says how many URLs, what to change,
 * and opens its URLs with what was found of each. It needs no Search
 * Console property: the audit fetches the site itself, as `PloventAudit`.
 * A project naming no host of its own is told what to set. Where a
 * connected Search Console property covers the site, Google's own index
 * status of its pages (URL Inspection) is among the findings, and the tab
 * says how many URLs Google was asked about. Of pages, never visitors.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Link } from "@cloudflare/kumo/components/link";
import { Box, Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";

import { Mono } from "../../components/cards.tsx";
import { Capped } from "../../components/list-tools.tsx";
import { Nothing } from "../../components/states.tsx";
import type { AnswerTo } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";
import { answer } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { DOCS, formatSearchDay } from "./search.ts";

export type SiteAuditResults = NonNullable<AnswerTo<{ kind: "site_audit" }>["results"]>;
export type SiteAuditFinding = SiteAuditResults["findings"][number];

/** Where the audit is explained, its user agent's link. */
export const AUDIT_DOCS = `${DOCS}#audit`;

const SEVERITY = {
	error: { badge: "error", word: "Error" },
	warning: { badge: "warning", word: "Warning" },
	info: { badge: "secondary", word: "Note" },
} as const;

const day = new Intl.DateTimeFormat("en", {
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
	timeZone: "UTC",
	timeZoneName: "short",
});

/** The last run, said: when, how many pages it fetched of how many its sitemaps listed. */
export function lastRunSaid(results: SiteAuditResults): string | null {
	const run = results.last_run;
	if (!run) return null;
	const listed = run.read.reduce((sum, host) => sum + host.listed, 0);
	const sitemaps = run.read.reduce((sum, host) => sum + host.sitemaps, 0);
	const when = day.format(new Date(run.finished_at ?? run.started_at));
	const state =
		run.status === "running" ? "running since" : run.status === "failed" ? "failed" : "ran";
	return `Last audit ${state} ${when}: ${formatCount(run.fetched)} ${run.fetched === 1 ? "page" : "pages"} fetched of ${formatCount(listed)} listed in ${formatCount(sitemaps)} ${sitemaps === 1 ? "sitemap" : "sitemaps"}, up to ${formatCount(run.pages_per_day)} a day.`;
}

/**
 * What the tab says of Google's own index status: how many URLs the last
 * run asked of URL Inspection and any property it stopped asking, or that
 * connecting Search Console adds it; null where the project asks none.
 */
export function inspectionSaid(results: SiteAuditResults): {
	said: string;
	problems: string[];
	connect: boolean;
} | null {
	if (results.inspect_per_day === 0) return null;
	const inspection = results.last_run?.inspection ?? null;
	if (inspection) {
		return {
			said: `Google's index status: ${formatCount(inspection.inspected)} of ${formatCount(inspection.planned)} ${inspection.planned === 1 ? "URL" : "URLs"} asked of Search Console's URL Inspection last run, up to ${formatCount(results.inspect_per_day ?? inspection.planned)} a day; ${formatCount(results.inspected)} read in the last 14 days.`,
			problems: inspection.problems.map(
				(one) => `${one.property}: ${one.problem.message}. ${one.problem.fix}`,
			),
			connect: false,
		};
	}
	if (results.inspected > 0)
		return {
			said: `Google's index status of ${formatCount(results.inspected)} ${results.inspected === 1 ? "URL" : "URLs"}, as Search Console's URL Inspection said in the last 14 days.`,
			problems: [],
			connect: false,
		};
	return {
		said: "Connect a Search Console property that covers the site, and Google's own index status of its pages is asked each day too.",
		problems: [],
		connect: true,
	};
}

/** The findings by severity, errors first, each kind once, its URLs counted. */
export function auditTally(findings: readonly SiteAuditFinding[]) {
	const tally = { error: 0, warning: 0, info: 0 };
	for (const finding of findings) tally[finding.severity] += finding.count;
	return tally;
}

export function SiteAudit() {
	const project = useProject();
	const { data } = useSuspenseQuery(answer(project.id, { kind: "site_audit" }));
	const results = data.results;
	if (!results) return null;
	if (results.status !== "ok") {
		return (
			<Nothing
				title={
					results.status === "no_site_hosts"
						? "No site hosts set"
						: results.status === "not_run"
							? "Not audited yet"
							: "The site audit isn't set up here"
				}
				description={results.detail ?? "The site audit couldn't be read."}
				action={
					<Link href={AUDIT_DOCS} target="_blank" rel="noreferrer">
						How the site audit works
					</Link>
				}
			/>
		);
	}
	const tally = auditTally(results.findings);
	const google = inspectionSaid(results);
	return (
		<Stack gap="m">
			<Stack gap="xs">
				<Text variant="small" tone="muted" wrap="pretty">
					{lastRunSaid(results)}
				</Text>
				{google && (
					<Text variant="small" tone="muted" wrap="pretty">
						{google.said}
						{google.connect && (
							<>
								{" "}
								<Link href="/connections">Connect Search Console</Link>
							</>
						)}
					</Text>
				)}
				{google?.problems.map((problem) => (
					<Text key={problem} variant="small" wrap="pretty">
						{problem}
					</Text>
				))}
				<Text variant="small" tone="muted" wrap="pretty">
					{`${formatCount(results.pages)} ${results.pages === 1 ? "page" : "pages"} on ${results.hosts.join(", ")} read, each as last fetched in the 7 days to ${results.days ? formatSearchDay(results.days.to) : "today"}. `}
					<Link href={AUDIT_DOCS} target="_blank" rel="noreferrer">
						What is checked
					</Link>
				</Text>
			</Stack>
			{results.findings.length === 0 ? (
				<Nothing
					title="Nothing found"
					description="Every page fetched answered, is indexable and has what Google looks for."
				/>
			) : (
				<>
					<Row gap="s" alignItems="center" flexWrap>
						{(["error", "warning", "info"] as const).map((severity) => (
							<Badge
								key={severity}
								// None of a kind is no alarm: coloured only where there are some.
								variant={tally[severity] === 0 ? "secondary" : SEVERITY[severity].badge}
							>
								{`${formatCount(tally[severity])} ${SEVERITY[severity].word.toLowerCase()}${tally[severity] === 1 ? "" : "s"}`}
							</Badge>
						))}
					</Row>
					<Stack as="ul" gap="s">
						{results.findings.map((finding) => (
							<Box as="li" key={finding.kind}>
								<Finding finding={finding} />
							</Box>
						))}
					</Stack>
				</>
			)}
		</Stack>
	);
}

/** One finding: its severity, what it is, how many URLs, and those URLs on opening. */
function Finding({ finding }: { finding: SiteAuditFinding }) {
	const shown = finding.urls.length;
	return (
		<Collapsible.Root>
			<Collapsible.DefaultTrigger>
				<Row as="span" gap="xs" alignItems="center">
					<Badge variant={SEVERITY[finding.severity].badge}>
						{SEVERITY[finding.severity].word}
					</Badge>
					{`${finding.title} (${formatCount(finding.count)})`}
				</Row>
			</Collapsible.DefaultTrigger>
			<Collapsible.DefaultPanel>
				<Stack gap="xs">
					<Text variant="small" wrap="pretty">
						{finding.fix}
					</Text>
					<Capped rows={finding.urls}>
						{(urls) => (
							<Stack as="ul" gap="xs">
								{urls.map((one) => (
									<Box as="li" key={one.url}>
										<Text variant="small" wrap="pretty">
											<Mono>{one.url}</Mono>
											{one.detail ? `: ${one.detail}` : ""}
										</Text>
									</Box>
								))}
							</Stack>
						)}
					</Capped>
					{finding.count > shown && (
						<Text variant="small" tone="muted">
							{`And ${formatCount(finding.count - shown)} more, through the site_audit tool or POST /v0/query.`}
						</Text>
					)}
				</Stack>
			</Collapsible.DefaultPanel>
		</Collapsible.Root>
	);
}
