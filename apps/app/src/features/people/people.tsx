/**
 * The project's people (API.md §5.7): who they are, where and on what, when
 * first and last seen, a page at a time, the latest seen first. Searched by
 * email or name, or an exact person id, and by a distinct id, which the
 * person objects answer (§7.1). What's searched stays on the page, never in
 * its URL: an address is shared and kept in history, and a person's email
 * or id is theirs.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { SubmitOnEnter } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { type AnswerTo, ask, personByDistinctId, type Question } from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { useProject } from "../../lib/search.ts";
import { deviceOf, nameOf, placeOf } from "./who.ts";

const route = getRouteApi("/people/");

/** A page of people. */
const PAGE = 50;

export type Order = "last_seen_at" | "created_at";

const ORDERS = [
	{ value: "last_seen_at", label: "Last seen" },
	{ value: "created_at", label: "First seen" },
] as const;

export function People() {
	const navigate = route.useNavigate();
	const order: Order = route.useSearch().order ?? "last_seen_at";
	const [typed, setTyped] = useState("");
	const [search, setSearch] = useState("");
	return (
		<>
			<PageHeader
				title="People"
				description="Everyone your sites have seen, as they are now: identified, and anonymous visitors with a person."
			>
				<Segmented
					label="Order"
					value={order}
					options={ORDERS}
					onChange={(next) => {
						void navigate({
							search: (previous) => ({
								...previous,
								order: next === "created_at" ? "created_at" : undefined,
							}),
						});
					}}
				/>
			</PageHeader>
			<PageBody>
				<Card
					title="People"
					wide
					aside={
						<SubmitOnEnter search onSubmit={() => setSearch(typed.trim())}>
							<Row gap="xs" alignItems="center">
								<Input
									aria-label="Search people: an email, a name, a person id or a distinct id"
									placeholder="Email, name or id"
									size="sm"
									type="search"
									value={typed}
									onChange={(event) => {
										setTyped(event.target.value);
										// Cleared: everyone again.
										if (event.target.value === "") setSearch("");
									}}
								/>
								<Button size="sm" variant="secondary" type="submit" icon={<MagnifyingGlassIcon />}>
									Search
								</Button>
							</Row>
						</SubmitOnEnter>
					}
				>
					<Asked fallback={<Placeholder height="list" />}>
						<PeopleTable search={search} order={order} />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

type PersonRow = NonNullable<AnswerTo<Question<"persons">>["results"]>["persons"][number];

/** The people, `PAGE` at a time; one a searched distinct id belongs to first. */
function PeopleTable({ search, order }: { search: string; order: Order }) {
	const project = useProject();
	const asked: Question<"persons"> = {
		kind: "persons",
		order,
		limit: PAGE,
		...(search ? { search } : {}),
	};
	const { data, fetchNextPage, hasNextPage, isFetchingNextPage } = useSuspenseInfiniteQuery({
		queryKey: ["persons", project.id, asked],
		queryFn: ({ pageParam, signal }) =>
			ask(project.id, pageParam ? { ...asked, cursor: pageParam } : asked, signal),
		initialPageParam: "",
		getNextPageParam: (last) => last.results?.next_cursor ?? undefined,
		staleTime: 5 * 60_000,
	});
	// A distinct id names no one in the persons table, so it is asked of the person objects.
	const { data: byDistinctId } = useSuspenseQuery({
		queryKey: ["person-by-distinct-id", project.id, search],
		queryFn: ({ signal }) => (search ? personByDistinctId(project.id, search, signal) : null),
		staleTime: 60_000,
	});
	const listed = data.pages.flatMap((page) => page.results?.persons ?? []);
	const people: PersonRow[] = byDistinctId
		? [byDistinctId, ...listed.filter((one) => one.id !== byDistinctId.id)]
		: listed;
	if (!people.length) {
		return search ? (
			<Nothing
				title="No one found"
				description="No one's email or name holds that, and no person or distinct id is it."
			/>
		) : (
			<Nothing
				title="No people yet"
				description="People appear once your sites send events: identify someone to name them."
			/>
		);
	}
	return (
		<Stack gap="m">
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head>Person</Table.Head>
						<Table.Head className="max-md:hidden">Where</Table.Head>
						<Table.Head className="max-lg:hidden">On</Table.Head>
						<Table.Head className="whitespace-nowrap text-end max-sm:hidden">First seen</Table.Head>
						<Table.Head className="whitespace-nowrap text-end">Last seen</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{people.map((person) => (
						<Table.Row key={person.id}>
							<Table.Cell className="max-w-0 w-full">
								<Stack gap="2xs" minWidth="0">
									<Text weight="medium">
										<Link href={`/people/${person.id}`}>
											{nameOf(person.properties, person.id)}
										</Link>{" "}
										{!person.is_identified && <Badge variant="secondary">Anonymous</Badge>}
									</Text>
									{byDistinctId?.id === person.id && (
										<Text variant="small" tone="muted">
											Has that distinct id
										</Text>
									)}
								</Stack>
							</Table.Cell>
							<Table.Cell className="max-md:hidden">
								<Text variant="small">{placeOf(person.properties) ?? "–"}</Text>
							</Table.Cell>
							<Table.Cell className="max-lg:hidden">
								<Text variant="small">{deviceOf(person.properties) ?? "–"}</Text>
							</Table.Cell>
							<Table.Cell className="whitespace-nowrap text-end max-sm:hidden">
								<When at={person.created_at} />
							</Table.Cell>
							<Table.Cell className="whitespace-nowrap text-end">
								{person.last_seen_at ? (
									<When at={person.last_seen_at} />
								) : (
									<Text tone="muted">–</Text>
								)}
							</Table.Cell>
						</Table.Row>
					))}
				</Table.Body>
			</Table>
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

/** A moment as how long ago, in full on hover. */
export function When({ at }: { at: string }) {
	return (
		<time dateTime={at} title={formatMoment(at)}>
			{formatAgo(at)}
		</time>
	);
}
