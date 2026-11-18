/**
 * Landing pages made without a merge (API.md §5.68): the site's landing
 * route, which a developer installs once, and the pages made of its
 * sections, each with where it stands — a draft, asked to go live, live, or
 * taken down — and the change request waiting on it. A new page is started
 * here, by its slug and title, and made in the editor.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link as RouterLink, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Card, Mono } from "../../components/cards.tsx";
import { Problem } from "../../components/form-parts.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import type { PageRow } from "../../lib/api.ts";
import { formatAgo } from "../../lib/format.ts";
import { pages } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";

/** A page's slug: one path segment of lowercase letters, digits and inner hyphens. */
export const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/u;

export function Pages() {
	return (
		<>
			<PageHeader
				title="Pages"
				description="Landing pages made from the site's own sections, without a code change. Each is a draft until a person approves it going live."
			/>
			<PageBody>
				<Asked fallback={<Placeholder height="list" />}>
					<PagesShown />
				</Asked>
			</PageBody>
		</>
	);
}

const STATUS: Record<
	PageRow["status"],
	{ label: string; variant: "secondary" | "success" | "warning" }
> = {
	draft: { label: "draft", variant: "secondary" },
	submitted: { label: "waiting for approval", variant: "warning" },
	live: { label: "live", variant: "success" },
	changed: { label: "live, with a newer draft", variant: "warning" },
	unpublished: { label: "taken down", variant: "secondary" },
};

/** Where a page stands, as a badge says it. */
export function StatusBadge({ status }: { status: PageRow["status"] }) {
	const shown = STATUS[status];
	return <Badge variant={shown.variant}>{shown.label}</Badge>;
}

function PagesShown() {
	const project = useProject();
	const { data } = useSuspenseQuery(pages(project.id));
	const installed = data.landing.prefix !== null;
	return (
		<>
			<Card title="Landing route" wide>
				{installed ? (
					<Stack gap="xs">
						<Row gap="s" flexWrap alignItems="center">
							<Mono>{data.landing.routes.join(", ")}</Mono>
							<Text variant="small" tone="muted">
								Pages are served at {data.landing.prefix}/&lt;slug&gt;
							</Text>
						</Row>
						<Text variant="small" tone="muted" wrap="pretty">
							Sections: {data.landing.sections.join(", ") || "none"}
						</Text>
					</Stack>
				) : (
					<Text wrap="pretty">
						The site has no landing route yet. A developer installs it once, with the
						building-landing-pages skill: a route whose sections are the site's own components. Once
						its build is deployed, pages are made here.
					</Text>
				)}
			</Card>
			{installed && <NewPage taken={data.results.map((one) => one.slug)} />}
			<Card title="Pages" wide>
				{data.results.length === 0 ? (
					<Text tone="muted">No pages yet.</Text>
				) : (
					<Stack gap="m">
						{data.results.map((row) => (
							<Stack key={row.id} gap="xs">
								<Row gap="s" flexWrap alignItems="center">
									<RouterLink to="/pages/edit" search={{ id: row.id }}>
										{row.path ?? row.slug}
									</RouterLink>
									<StatusBadge status={row.status} />
									{row.live !== null && (
										<Text variant="small" tone="muted">
											live at version {row.live}
											{row.live_indexable ? ", indexable" : ", out of search"}
										</Text>
									)}
									{row.request && (
										<Link href={row.request.approve_url ?? `/approvals/${row.request.id}`}>
											Waiting for approval (#{row.request.id}, version {row.request.version})
										</Link>
									)}
								</Row>
								<Text variant="small" tone="muted">
									Version {row.latest} by {row.updated_by.label} {formatAgo(row.updated_at)}
								</Text>
							</Stack>
						))}
					</Stack>
				)}
			</Card>
		</>
	);
}

/** A new page started by its slug and title: its sections are added in the editor. */
function NewPage({ taken }: { taken: readonly string[] }) {
	const navigate = useNavigate();
	const [slug, setSlug] = useState("");
	const [title, setTitle] = useState("");
	const problem =
		slug === ""
			? null
			: !SLUG.test(slug)
				? "Lowercase letters, digits and hyphens"
				: taken.includes(slug)
					? "A page has this slug already"
					: null;
	return (
		<Card title="New page" wide>
			<Row gap="xs" flexWrap alignItems="end">
				<Input
					label="Slug"
					size="sm"
					placeholder="spring-sale"
					value={slug}
					error={problem ?? undefined}
					onChange={(event) => setSlug(event.target.value.trim())}
				/>
				<Input
					label="Title"
					size="sm"
					placeholder="Spring sale"
					value={title}
					maxLength={120}
					onChange={(event) => setTitle(event.target.value)}
				/>
				<Button
					size="sm"
					variant="primary"
					disabled={slug === "" || problem !== null || title.trim() === ""}
					onClick={() =>
						void navigate({ to: "/pages/edit", search: { slug, title: title.trim() } })
					}
				>
					New page
				</Button>
				{problem && <Problem>{problem}</Problem>}
			</Row>
		</Card>
	);
}
