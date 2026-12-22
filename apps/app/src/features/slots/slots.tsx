/**
 * The site's slots (API.md §5.67): the pages the slot catalogue maps, each
 * opened in the props editor on one of the project's own hosts, or, where
 * the project names none (its `site_hosts` setting, §5.16), on the site a
 * person types; each slot's
 * draft, its variants' checks and who made them, and the change requests
 * waiting on it; and the requests people made of the developer's agent,
 * which wait until an agent session claims them.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Card, Mono } from "../../components/cards.tsx";
import { SearchLink } from "../../components/form-parts.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import type { SlotDraftVariant, SlotRequestRow } from "../../lib/api.ts";
import { formatAgo } from "../../lib/format.ts";
import { slotDrafts, slotRequests } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { siteOriginOf } from "./frame.ts";

export function Slots() {
	return (
		<>
			<PageHeader
				title="Slots"
				description="Change a slot's copy, images and choices on the site's own pages. Each change is a draft that a person approves before any visitor sees it."
			/>
			<PageBody>
				<Asked
					fallback={
						<Card title="Slots" wide>
							<Placeholder height="list" />
						</Card>
					}
				>
					<SlotsShown />
				</Asked>
			</PageBody>
		</>
	);
}

/** Where a variant's checks stand, as a badge says it. */
export function ChecksBadge({ variant }: { variant: SlotDraftVariant }) {
	const checks = variant.checks;
	if (variant.control) return <Badge variant="secondary">control</Badge>;
	if (!checks) return <Badge variant="secondary">unchecked</Badge>;
	if (!checks.current) return <Badge variant="secondary">changed since checked</Badge>;
	switch (checks.status) {
		case "pass":
			return <Badge variant="success">checks passed</Badge>;
		case "warn":
			return <Badge variant="warning">checks passed, with warnings</Badge>;
		case "pending":
			return <Badge variant="secondary">checks running</Badge>;
		case "fail":
			return <Badge variant="error">checks failed</Badge>;
		default:
			return <Badge variant="secondary">checks unknown</Badge>;
	}
}

const REQUEST_STATUS: Record<SlotRequestRow["status"], string> = {
	open: "waiting for an agent",
	claimed: "an agent is on it",
	done: "done",
	declined: "declined",
};

function SlotsShown() {
	const project = useProject();
	const { data } = useSuspenseQuery(slotDrafts(project.id));
	const { data: asked } = useSuspenseQuery(slotRequests(project.id));
	const [host, setHost] = useState(data.hosts[0] ?? "");
	// The project names no host (`site_hosts`): the site is typed, as the Pages editor's preview takes one.
	const [typed, setTyped] = useState("");
	const named = data.hosts.length > 0;
	const origin = named ? (host ? `https://${host}` : null) : siteOriginOf(typed);
	const routes = Object.entries(data.routes);
	if (routes.length === 0 && data.results.length === 0)
		return (
			<Card title="Slots" wide>
				<Nothing
					title="No slots yet"
					description="A slot is a part of a page, such as a headline or a button, that your code lets others change within limits it sets. The site declares its slots with defineSlot and its build uploads them; its pages are then here to edit."
					action={
						<Link href="https://plovent.com/docs/agents" target="_blank" rel="noreferrer">
							Connect an agent to set one up
						</Link>
					}
				/>
			</Card>
		);
	return (
		<>
			<Card title="Pages" wide>
				<Stack gap="m">
					{data.hosts.length > 1 && (
						<Select
							label="Site"
							size="sm"
							value={host}
							onValueChange={(next) => typeof next === "string" && setHost(next)}
							items={data.hosts.map((one) => ({ value: one, label: one }))}
						>
							{data.hosts.map((one) => (
								<Select.Option key={one} value={one}>
									{one}
								</Select.Option>
							))}
						</Select>
					)}
					{!named && (
						<Stack gap="xs">
							<Input
								label="Site"
								size="sm"
								type="url"
								placeholder="https://www.example.com"
								value={typed}
								error={
									typed.trim() !== "" && origin === null
										? "A whole https:// address (http:// on localhost)"
										: undefined
								}
								onChange={(event) => setTyped(event.target.value)}
							/>
							<Text variant="small" tone="muted" wrap="pretty">
								This project knows no host for its site yet, so type the site these pages are on. It
								learns one once the site's Worker serves a page; or the project setting{" "}
								<Mono>site_hosts</Mono> names the site's hosts, the main one first: someone with
								full access sets it (<Mono>PATCH /v0/project/settings</Mono>), and pages then open
								on them.
							</Text>
						</Stack>
					)}
					<Stack gap="s">
						{routes.map(([route, slots]) => (
							<Row key={route} gap="s" flexWrap alignItems="center">
								<Mono>{route}</Mono>
								<Text variant="small" tone="muted">
									{slots.join(", ")}
								</Text>
								<SearchLink
									to="/slots/edit"
									search={{
										...(origin && !/[*:$[\]{}()]/u.test(route)
											? { page: `${origin}${route}` }
											: {}),
										...(slots[0] ? { slot: slots[0] } : {}),
									}}
								>
									Edit
								</SearchLink>
							</Row>
						))}
					</Stack>
				</Stack>
			</Card>
			<Card title="Drafts" wide>
				{data.results.length === 0 ? (
					<Text tone="muted">No drafts: open a page and change a slot.</Text>
				) : (
					<Stack gap="m">
						{data.results.map(({ slot, experiment }) => (
							<Stack key={slot} gap="xs">
								<Row gap="s" flexWrap alignItems="center">
									<Text weight="semibold">{slot}</Text>
									<Badge variant="secondary">{experiment.status}</Badge>
									{experiment.requests.map((request) => (
										<Link key={request.id} href={`/approvals/${request.id}`}>
											Waiting for approval (#{request.id})
										</Link>
									))}
								</Row>
								{experiment.variants
									.filter((variant) => !variant.control)
									.map((variant) => (
										<Row key={variant.key} gap="s" flexWrap alignItems="center">
											<Mono>{variant.key}</Mono>
											<ChecksBadge variant={variant} />
											{variant.checks?.by && (
												<Text variant="small" tone="muted">
													by {variant.checks.by}
													{variant.checks.at ? ` ${formatAgo(variant.checks.at)}` : ""}
												</Text>
											)}
										</Row>
									))}
							</Stack>
						))}
					</Stack>
				)}
			</Card>
			<Card title="Asked of the agent" wide>
				{asked.results.length === 0 ? (
					<Text tone="muted">
						Nothing asked. What a slot's props cannot say, a new layout or a prop it lacks, is asked
						of the developer's agent from the editor.
					</Text>
				) : (
					<Stack gap="m">
						<Text variant="small" tone="muted" wrap="pretty">
							A request waits until an agent session reads the queue and claims it: the developer's,
							next time one runs. It ends in a pull request.
						</Text>
						{asked.results.map((row) => (
							<Stack key={row.id} gap="xs">
								<Row gap="s" flexWrap alignItems="center">
									<Text weight="semibold">{row.slot}</Text>
									<Badge variant={row.status === "done" ? "success" : "secondary"}>
										{REQUEST_STATUS[row.status]}
									</Badge>
									<Text variant="small" tone="muted">
										{row.asked_by.label} · {formatAgo(row.asked_at)}
									</Text>
									{row.link && <Link href={row.link}>Pull request</Link>}
								</Row>
								<Text wrap="pretty">{row.note}</Text>
								{row.answer && (
									<Text variant="small" tone="muted" wrap="pretty">
										{row.answer}
									</Text>
								)}
							</Stack>
						))}
					</Stack>
				)}
			</Card>
		</>
	);
}
