/**
 * The project's people (API.md §5.7): who they are, where and on what, when
 * first and last seen, a page at a time, the latest seen first. Searched by
 * email or name, or an exact person id, and by a distinct id, which the
 * person objects answer (§7.1). Filtered by any of their properties, all of
 * the filters to match (`filters.ts`). What's searched, and the filters'
 * values, stay on the page, never in its URL: an address is shared and kept
 * in history, and a person's email or id is theirs.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { Breaks, OffPhone, SubmitOnEnter } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { CopyButton } from "../../components/list-tools.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { type AnswerTo, ask, personByDistinctId, type Question } from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { useProject } from "../../lib/search.ts";
import { filtersOf, type PersonFilter, type Where, MOST_FILTERS } from "./filters.ts";
import { PropertyFilters } from "./property-filters.tsx";
import { deviceOf, labelOf, placeOf } from "./who.ts";

const route = getRouteApi("/people/");

/** A page of people. */
const PAGE = 50;

export type Order = "last_seen_at" | "created_at";

const ORDERS = { last_seen_at: "Last seen", created_at: "Newest" };

/** The filter that keeps the list to people the site told an email of: the nearest the API has to "identified". */
const KNOWN: Where = { key: "email", op: "is_set" };
const isKnown = (where: Where) => where.key === KNOWN.key && where.op === KNOWN.op;

export function People() {
	const navigate = route.useNavigate();
	const asked = route.useSearch();
	const order: Order = asked.order ?? "last_seen_at";
	const where = asked.where ?? [];
	const [typed, setTyped] = useState("");
	const [search, setSearch] = useState("");
	// Each filter's value, by its place: as typed, and as asked.
	const [typedValues, setTypedValues] = useState<string[]>([]);
	const [values, setValues] = useState<string[]>([]);
	const known = where.findIndex(isKnown);
	const setWhere = (next: Where[], removed?: number) => {
		if (removed !== undefined) {
			const without = (list: string[]) => list.filter((_, i) => i !== removed);
			setTypedValues(without);
			setValues(without);
		}
		void navigate({
			search: (previous) => ({ ...previous, where: next.length ? next : undefined }),
		});
	};
	return (
		<>
			<PageHeader
				title="People"
				description="Everyone your sites have seen, as they are now: identified, and anonymous visitors with a person."
			/>
			<PageBody>
				<Card
					title="People"
					wide
					aside={
						<Row gap="s" alignItems="center" flexWrap>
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
									<Button
										size="sm"
										variant="secondary"
										type="submit"
										icon={<MagnifyingGlassIcon />}
									>
										Search
									</Button>
								</Row>
							</SubmitOnEnter>
							<Choice
								quiet
								label="Order"
								value={order}
								choices={ORDERS}
								onChange={(next) => {
									void navigate({
										search: (previous) => ({
											...previous,
											order: next === "created_at" ? "created_at" : undefined,
										}),
									});
								}}
							/>
						</Row>
					}
				>
					<Stack gap="m">
						<Row>
							<Segmented
								label="Which people"
								value={known === -1 ? "everyone" : "known"}
								options={[
									{ value: "everyone", label: "Everyone" },
									{ value: "known", label: "With an email" },
								]}
								onChange={(next) => {
									if (next === "known") {
										if (where.length < MOST_FILTERS) setWhere([...where, KNOWN]);
									} else
										setWhere(
											where.filter((_, i) => i !== known),
											known,
										);
								}}
							/>
						</Row>
						<PropertyFilters
							where={where}
							typed={typedValues}
							applied={values}
							onWhere={setWhere}
							onTyped={setTypedValues}
							onApply={() => setValues(typedValues)}
						/>
						<Asked fallback={<Placeholder height="list" />}>
							<PeopleTable search={search} order={order} filters={filtersOf(where, values)} />
						</Asked>
					</Stack>
				</Card>
			</PageBody>
		</>
	);
}

type PersonRow = NonNullable<AnswerTo<Question<"persons">>["results"]>["persons"][number];

/**
 * The people, `PAGE` at a time; one a searched distinct id belongs to
 * first, where no filter holds them to properties the person objects can't say.
 */
function PeopleTable({
	search,
	order,
	filters,
}: {
	search: string;
	order: Order;
	filters: PersonFilter[];
}) {
	const project = useProject();
	const asked: Question<"persons"> = {
		kind: "persons",
		order,
		limit: PAGE,
		...(search ? { search } : {}),
		...(filters.length ? { filters } : {}),
	};
	const byId = search !== "" && filters.length === 0;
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
		queryKey: ["person-by-distinct-id", project.id, byId ? search : ""],
		queryFn: ({ signal }) => (byId ? personByDistinctId(project.id, search, signal) : null),
		staleTime: 60_000,
	});
	const listed = data.pages.flatMap((page) => page.results?.persons ?? []);
	const people: PersonRow[] = byDistinctId
		? [byDistinctId, ...listed.filter((one) => one.id !== byDistinctId.id)]
		: listed;
	if (!people.length) {
		if (filters.length) {
			return (
				<Nothing
					title="No one matches"
					description={`No one's properties match every filter${search ? ", and that search," : ""} as they are now.`}
				/>
			);
		}
		return search ? (
			<Nothing
				title="No one found"
				description="No one's email or name holds that, and no person or distinct id is it."
			/>
		) : (
			<Nothing
				title="No people yet"
				description="Anonymous visitors are counted in your analytics but kept off this list. Someone appears here once your site identifies them, at sign-up or sign-in."
				action={
					<Link
						href="https://plovent.com/docs/analytics#people-and-cohorts"
						target="_blank"
						rel="noreferrer"
					>
						How people are counted
					</Link>
				}
			/>
		);
	}
	// A column of dashes says nothing: shown once someone listed has it.
	const placed = people.some((person) => placeOf(person.properties));
	const devices = people.some((person) => deviceOf(person.properties));
	return (
		<Stack gap="m">
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head>Person</Table.Head>
						{placed && <Table.Head className="max-md:hidden">Where</Table.Head>}
						{devices && <Table.Head className="max-lg:hidden">On</Table.Head>}
						<Table.Head className="whitespace-nowrap text-end max-sm:hidden">First seen</Table.Head>
						<Table.Head className="whitespace-nowrap text-end">Last seen</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{people.map((person) => (
						<Table.Row key={person.id}>
							<Table.Cell className="max-w-0 w-full">
								<Stack gap="2xs" minWidth="0">
									<Row gap="2xs" alignItems="center" minWidth="0">
										<Text weight="medium">
											<Link href={`/people/${person.id}`} title={person.id}>
												<Breaks>
													{labelOf(person.properties, person.id, person.is_identified)}
												</Breaks>
											</Link>
										</Text>
										<OffPhone>
											<CopyButton text={person.id} label="Copy their id" />
										</OffPhone>
									</Row>
									{byDistinctId?.id === person.id && (
										<Text variant="small" tone="muted">
											Has that distinct id
										</Text>
									)}
								</Stack>
							</Table.Cell>
							{placed && (
								<Table.Cell className="whitespace-nowrap max-md:hidden">
									<Text variant="small">{placeOf(person.properties) ?? "–"}</Text>
								</Table.Cell>
							)}
							{devices && (
								<Table.Cell className="whitespace-nowrap max-lg:hidden">
									<Text variant="small">{deviceOf(person.properties) ?? "–"}</Text>
								</Table.Cell>
							)}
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
