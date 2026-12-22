/**
 * One person (API.md §7.2), as their object has them now: who they are,
 * their properties and distinct ids; what they did over the range, newest
 * first (§5.6's events, under every id of theirs); their recordings, each
 * opening in the player (§5.8); and the errors they met (§5.22). Erasing
 * them is offered only to a person who may (`person:write`), and only once
 * confirmed (`erase.tsx`).
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { InlineCopyText } from "@cloudflare/kumo/components/inline-copy-text";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { Row, Stack, Text } from "@plovent/ui";
import { useQuery, useSuspenseInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Breaks, FieldWidth, OneLine, Scrolls } from "../../components/bits.tsx";
import { Card, Facts, Mono } from "../../components/cards.tsx";
import { EventName } from "../../components/event-name.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { Capped, CopyButton, DetailPlaceholder } from "../../components/list-tools.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { ApiError, ask, mayChange, type PersonObject, type Question } from "../../lib/api.ts";
import { eventLabel } from "../../lib/events.ts";
import { formatAgo, formatCount, formatMoment, formatPlural } from "../../lib/format.ts";
import { answer, eventNames, person as personQuery } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { RecordingTable } from "../replays/recording-table.tsx";
import { Erase } from "./erase.tsx";
import { When } from "./people.tsx";
import { deviceOf, labelOf, placeOf, valueText } from "./who.ts";

const route = getRouteApi("/people/$id");

const UP = { href: "/people", label: "People" };

export function Person() {
	const { id } = route.useParams();
	return (
		<Asked above={<PageHeader title="Person" up={UP} />} fallback={<DetailPlaceholder />}>
			<PersonShown id={id} />
		</Asked>
	);
}

function PersonShown({ id }: { id: string }) {
	const project = useProject();
	const navigate = useNavigate();
	const { long } = useRange();
	const { data: person } = useSuspenseQuery({
		...personQuery(project.id, id),
		retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
	});
	const name = labelOf(person.properties, person.id, person.is_identified);
	return (
		<>
			<PageHeader
				title={name}
				up={UP}
				description={
					<Row gap="xs" alignItems="center" flexWrap>
						{person.is_identified && <Badge variant="secondary">Identified</Badge>}
						<InlineCopyText value={person.id} labels={{ copyAction: "Copy their id" }}>
							{person.id}
						</InlineCopyText>
					</Row>
				}
			>
				<RangeChoice />
			</PageHeader>
			<PageBody>
				<Card title="About">
					<About person={person} />
				</Card>
				<Card title="Properties">
					<Properties properties={person.properties} />
				</Card>
				<Card title="Recordings" wide>
					<Asked fallback={<Placeholder height="list" />}>
						<TheirRecordings person={person.id} long={long} />
					</Asked>
				</Card>
				<Card title="Errors">
					<Asked fallback={<Placeholder height="list" />}>
						<TheirErrors person={person.id} />
					</Asked>
				</Card>
				<Events person={person.id} />
				{mayChange("person:write") && (
					<Card title="Erase" wide>
						<Erase
							project={project.id}
							person={person}
							name={name}
							onBack={() =>
								void navigate({
									to: "/people",
									search: (previous) => ({ project: previous.project, range: previous.range }),
								})
							}
						/>
					</Card>
				)}
			</PageBody>
		</>
	);
}

function About({ person }: { person: PersonObject }) {
	const place = placeOf(person.properties);
	const device = deviceOf(person.properties);
	return (
		<Stack gap="m">
			<Facts
				facts={[
					{ label: "First seen", value: <When at={person.created_at} /> },
					{
						label: "Last seen",
						value: person.last_seen_at ? <When at={person.last_seen_at} /> : "–",
					},
					...(place ? [{ label: "Where", value: place }] : []),
					...(device ? [{ label: "On", value: device }] : []),
				]}
			/>
			<Stack gap="2xs">
				<Text variant="small" tone="muted">
					{person.distinct_ids.length === 1
						? "Distinct id"
						: `${formatCount(person.distinct_ids.length)} distinct ids`}
				</Text>
				<Capped rows={person.distinct_ids} first={5}>
					{(shown) => (
						<Stack as="ul" gap="2xs">
							{shown.map((distinct) => (
								<Stack as="li" key={distinct} minWidth="0" alignItems="start">
									<InlineCopyText value={distinct} title={distinct} variant="mono">
										{distinct}
									</InlineCopyText>
								</Stack>
							))}
						</Stack>
					)}
				</Capped>
			</Stack>
		</Stack>
	);
}

/** Their properties, by name, filtered by a word typed. */
function Properties({ properties }: { properties: Record<string, unknown> }) {
	const [typed, setTyped] = useState("");
	const word = typed.trim().toLowerCase();
	const all = Object.entries(properties).sort(([a], [b]) => a.localeCompare(b));
	const shown = word
		? all.filter(
				([key, value]) =>
					key.toLowerCase().includes(word) || valueText(value).toLowerCase().includes(word),
			)
		: all;
	if (!all.length) return <Nothing title="No properties" description="Nothing set on them yet." />;
	return (
		<Stack gap="s">
			<Input
				aria-label="Find a property"
				placeholder="Find a property"
				size="sm"
				type="search"
				value={typed}
				onChange={(event) => setTyped(event.target.value)}
			/>
			{shown.length === 0 && (
				<Text variant="small" tone="muted">
					No property's name or value holds “{typed.trim()}”.
				</Text>
			)}
			<Scrolls>
				<Table>
					<Table.Body>
						{shown.map(([key, value]) => (
							<Table.Row key={key}>
								<Table.Cell className="w-1/3 align-top">
									<Breaks>
										<Mono>{key}</Mono>
									</Breaks>
								</Table.Cell>
								<Table.Cell className="max-w-0 break-words">
									<Text variant="small">{valueText(value)}</Text>
								</Table.Cell>
								<Table.Cell className="text-end">
									<CopyButton text={valueText(value)} label={`Copy ${key}`} />
								</Table.Cell>
							</Table.Row>
						))}
					</Table.Body>
				</Table>
			</Scrolls>
		</Stack>
	);
}

function TheirRecordings({ person, long }: { person: string; long: string }) {
	const { from } = useRange();
	return (
		<RecordingTable
			question={{ kind: "recordings", window: { from }, person_id: person }}
			person={false}
			empty={{
				title: "No recordings",
				description: `None of theirs in the last ${long}.`,
			}}
		/>
	);
}

/** The issues their exceptions are in, over the range, the latest first. */
function TheirErrors({ person }: { person: string }) {
	const project = useProject();
	const { from, long } = useRange();
	const { data } = useSuspenseQuery(
		answer(project.id, {
			kind: "error_issues",
			window: { from },
			person_id: person,
			status: "all",
			order_by: "last_seen",
			limit: 20,
		}),
	);
	const issues = data.results?.issues ?? [];
	if (!issues.length)
		return <Nothing title="No errors" description={`They met none in the last ${long}.`} />;
	return (
		<Stack as="ul" gap="s">
			{issues.map((issue) => (
				<Stack as="li" key={issue.id} gap="2xs">
					<Text weight="medium">
						<Link href={`/errors/${issue.id}`}>{issue.name}</Link>
					</Text>
					<Text variant="small" wrap="pretty">
						<Breaks>{issue.description}</Breaks>
					</Text>
					<Text variant="small" tone="muted">
						{formatPlural(issue.aggregations?.occurrences ?? issue.since_committed ?? 0, "time")},
						last{" "}
						<time dateTime={issue.last_seen} title={formatMoment(issue.last_seen)}>
							{formatAgo(issue.last_seen)}
						</time>
					</Text>
				</Stack>
			))}
		</Stack>
	);
}

/** A page of their events. */
const EVENTS_PAGE = 50;

const COLUMNS = ["uuid", "timestamp", "event", "properties.$current_url"];

/** What they did, kept to one event where one is picked. */
function Events({ person }: { person: string }) {
	const project = useProject();
	const [event, setEvent] = useState<string | null>(null);
	const { data: named = [] } = useQuery(eventNames(project.id));
	return (
		<Card
			title="Events"
			aside={
				<FieldWidth>
					<EventPicker
						events={named.map((one) => one.name)}
						value={event}
						label="Event"
						placeholder="Every event"
						onChange={setEvent}
						onClear={() => setEvent(null)}
					/>
				</FieldWidth>
			}
		>
			<Asked fallback={<Placeholder height="list" />}>
				<TheirEvents key={event} person={person} event={event} />
			</Asked>
		</Card>
	);
}

/** What they did over the range, newest first, under every id of theirs. */
function TheirEvents({ person, event }: { person: string; event: string | null }) {
	const project = useProject();
	const { from, long } = useRange();
	const asked: Question<"events"> = {
		kind: "events",
		window: { from },
		person_id: person,
		...(event === null ? {} : { event }),
		columns: COLUMNS,
		limit: EVENTS_PAGE,
	};
	const { data, fetchNextPage, hasNextPage, isFetchingNextPage } = useSuspenseInfiniteQuery({
		queryKey: ["events", project.id, asked],
		queryFn: ({ pageParam, signal }) =>
			ask(project.id, pageParam ? { ...asked, cursor: pageParam } : asked, signal),
		initialPageParam: "",
		getNextPageParam: (last) => last.results?.next_cursor ?? undefined,
		staleTime: 60_000,
	});
	const rows = data.pages.flatMap((page) => page.results?.rows ?? []);
	if (!rows.length)
		return (
			<Nothing
				title="No events"
				description={
					event === null
						? `They did nothing in the last ${long}.`
						: `They sent no ${eventLabel(event)} in the last ${long}.`
				}
			/>
		);
	return (
		<Stack gap="m">
			<Stack as="ol" gap="s">
				{rows.map((row, i) => {
					const [uuid, timestamp, named, url] = row as [string, string, string, unknown];
					return (
						<Stack as="li" key={typeof uuid === "string" ? `${uuid}-${i}` : i} gap="2xs">
							<Row gap="s" alignItems="baseline" justifyContent="between">
								<EventName name={named} />
								<Text variant="small" tone="muted">
									<time dateTime={timestamp} title={formatMoment(timestamp)}>
										{formatAgo(timestamp)}
									</time>
								</Text>
							</Row>
							{typeof url === "string" && url !== "" && (
								<Text variant="small" tone="muted">
									<OneLine title={url}>{url}</OneLine>
								</Text>
							)}
						</Stack>
					);
				})}
			</Stack>
			{hasNextPage && (
				<Row>
					<Button
						size="sm"
						variant="secondary"
						loading={isFetchingNextPage}
						onClick={() => void fetchNextPage()}
					>
						Show more
					</Button>
				</Row>
			)}
		</Stack>
	);
}
