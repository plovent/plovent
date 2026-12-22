/**
 * One cohort (FLAGS.md §5): who it holds, in words, and the people in it
 * now, as the `persons` question lists a cohort's (API.md §5.7). A person
 * who may (`cohort:write`) renames it, redefines a dynamic one's conditions
 * where the app can edit them (`conditions.ts`), adds and takes out a
 * static one's people, and deletes it once confirmed. A change to the
 * conditions of a cohort a running flag reads may wait for a person's
 * approval (API.md §5.45), and a cohort a flag or another cohort names
 * can't be deleted: the API says so, and the page says what it said.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { PencilSimpleIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import {
	useMutation,
	useQueryClient,
	useSuspenseInfiniteQuery,
	useSuspenseQuery,
} from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Indented } from "../../components/bits.tsx";
import { Card, Facts, Mono } from "../../components/cards.tsx";
import { Principal } from "../../components/principal.tsx";
import { DetailPlaceholder } from "../../components/list-tools.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import {
	ApiError,
	ask,
	changeCohort,
	type CohortObject,
	deleteCohort,
	isApprovalAsked,
	type MembersChanged,
	mayChange,
	type Question,
	removeMembers,
} from "../../lib/api.ts";
import { formatAgo, formatCount, formatMoment } from "../../lib/format.ts";
import { cohort as cohortQuery, cohorts as cohortsQuery } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { When } from "../people/people.tsx";
import { idsOf, labelOf } from "../people/who.ts";
import { ConditionEditor } from "./condition-editor.tsx";
import { complete, type Conditions, describe, fromFilters, toFilters } from "./conditions.ts";
import { addPasted, MEMBERS_AT_ONCE } from "./new-cohort.tsx";

const route = getRouteApi("/cohorts/$id");

const UP = { href: "/cohorts", label: "Cohorts" };

export function Cohort() {
	const { id } = route.useParams();
	const cohort = Number(id);
	if (!Number.isSafeInteger(cohort) || cohort < 1)
		return (
			<>
				<PageHeader title="Cohort" up={UP} />
				<Nothing title="No such cohort" description="That's not a cohort's id." />
			</>
		);
	return (
		<Asked above={<PageHeader title="Cohort" up={UP} />} fallback={<DetailPlaceholder />}>
			<CohortShown id={cohort} />
		</Asked>
	);
}

function CohortShown({ id }: { id: number }) {
	const project = useProject();
	const { data: cohort } = useSuspenseQuery({
		...cohortQuery(project.id, id),
		retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
	});
	const [editing, setEditing] = useState(false);
	const may = mayChange("cohort:write");
	return (
		<>
			<PageHeader title={cohort.name} up={UP} description={cohort.description || undefined}>
				<Badge variant="secondary">{cohort.is_static ? "Static" : "Dynamic"}</Badge>
				{may && !editing && (
					<Button
						size="sm"
						variant="secondary"
						icon={<PencilSimpleIcon />}
						onClick={() => setEditing(true)}
					>
						Edit
					</Button>
				)}
			</PageHeader>
			<PageBody>
				{editing ? (
					<Card title="Edit" wide>
						<Edit cohort={cohort} onDone={() => setEditing(false)} />
					</Card>
				) : (
					<Card title="Who">
						<Who cohort={cohort} />
					</Card>
				)}
				<Card title="About">
					<Facts
						facts={[
							{ label: "Kind", value: cohort.is_static ? "Static: added by hand" : "Dynamic" },
							{
								label: "People",
								value: cohort.count === null ? "Worked out when asked" : formatCount(cohort.count),
							},
							{ label: "Made", value: <When at={cohort.created_at} /> },
							{ label: "Changed", value: <When at={cohort.updated_at} /> },
							{
								label: "Made by",
								value: <Principal project={project.id} id={cohort.created_by} />,
							},
							{ label: "Id", value: <Mono>{cohort.id}</Mono> },
							...(cohort.realtime
								? [
										{
											label: "Flags",
											value: cohort.realtime.ready
												? "Can answer it"
												: "Counting what people did before: flags naming it fail until then",
										},
									]
								: []),
						]}
					/>
				</Card>
				<Card title="People" wide>
					<Stack gap="m">
						{cohort.is_static && may && <AddPeople cohort={cohort} />}
						<Asked fallback={<Placeholder height="list" />}>
							<Members cohort={cohort} removable={cohort.is_static && may} />
						</Asked>
					</Stack>
				</Card>
				{may && (
					<Card title="Delete" wide>
						<Delete cohort={cohort} />
					</Card>
				)}
			</PageBody>
		</>
	);
}

/** Who's in it, in words. */
function Who({ cohort }: { cohort: CohortObject }) {
	if (cohort.is_static)
		return (
			<Text variant="small" wrap="pretty">
				The people added to it, by hand or by the API, whoever they are now.
			</Text>
		);
	const lines = describe(cohort.filters);
	if (!lines.length) return <Text variant="small">No conditions: no one.</Text>;
	return (
		<Stack as="ul" gap="2xs">
			{lines.map((line, i) => (
				// A line is its place in the description.
				// oxlint-disable-next-line react/no-array-index-key
				<Stack as="li" key={i}>
					<Text variant="small">
						<Indented>{line}</Indented>
					</Text>
				</Stack>
			))}
		</Stack>
	);
}

/** Its name, description and, for a dynamic one the app can edit, its conditions. */
function Edit({ cohort, onDone }: { cohort: CohortObject; onDone: () => void }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const editable = cohort.is_static ? null : fromFilters(cohort.filters);
	const [name, setName] = useState(cohort.name);
	const [description, setDescription] = useState(cohort.description);
	const [conditions, setConditions] = useState<Conditions | null>(editable);
	// The conditions as the form opened on them: only a change to them is sent, so a rename is a
	// rename, which the project's policy lets through where it holds a change to who's in it.
	const [opened] = useState(conditions);
	const redefined =
		conditions !== null && opened !== null && JSON.stringify(conditions) !== JSON.stringify(opened);
	const change = {
		...(name.trim() !== cohort.name ? { name: name.trim() } : {}),
		...(description !== cohort.description ? { description } : {}),
		...(redefined ? { filters: toFilters(conditions) } : {}),
	};
	const save = useMutation({
		mutationFn: () => changeCohort(project.id, cohort.id, change),
		onSuccess: async (answer) => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: cohortsQuery(project.id).queryKey }),
				queryClient.invalidateQueries({ queryKey: ["persons", project.id] }),
			]);
			if (!isApprovalAsked(answer)) onDone();
		},
	});
	const ready = name.trim() !== "" && (conditions === null || complete(conditions));
	return (
		<Stack gap="l">
			<Input
				label="Name"
				size="sm"
				maxLength={400}
				value={name}
				onChange={(event) => setName(event.target.value)}
			/>
			<InputArea
				label="Description"
				size="sm"
				rows={2}
				maxLength={1000}
				value={description}
				onValueChange={setDescription}
			/>
			{conditions ? (
				<ConditionEditor value={conditions} onChange={setConditions} />
			) : (
				!cohort.is_static && (
					<Stack gap="2xs">
						<Who cohort={cohort} />
						<Text variant="small" tone="muted" wrap="pretty">
							These conditions are more than the app edits: change them with the API or an
							assistant.
						</Text>
					</Stack>
				)
			)}
			{save.data && isApprovalAsked(save.data) && <Approval asked={save.data} />}
			{save.error && <Banner variant="error" title="Not saved" description={save.error.message} />}
			<Row gap="xs">
				<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onDone}>
					Cancel
				</Button>
				<Button
					size="sm"
					variant="primary"
					loading={save.isPending}
					disabled={!ready}
					onClick={() => (Object.keys(change).length > 0 ? save.mutate() : onDone())}
				>
					Save
				</Button>
			</Row>
		</Stack>
	);
}

/** A page of the cohort's people. */
const PAGE = 50;

/** The people in it now, as the persons question lists a cohort's. */
function Members({ cohort, removable }: { cohort: CohortObject; removable: boolean }) {
	const project = useProject();
	const asked: Question<"persons"> = {
		kind: "persons",
		filters: [{ type: "cohort", key: "id", value: cohort.id }],
		order: "last_seen_at",
		limit: PAGE,
	};
	const { data, fetchNextPage, hasNextPage, isFetchingNextPage } = useSuspenseInfiniteQuery({
		queryKey: ["persons", project.id, asked, cohort.version],
		queryFn: ({ pageParam, signal }) =>
			ask(project.id, pageParam ? { ...asked, cursor: pageParam } : asked, signal),
		initialPageParam: "",
		getNextPageParam: (last) => last.results?.next_cursor ?? undefined,
		staleTime: 5 * 60_000,
	});
	const people = data.pages.flatMap((page) => page.results?.persons ?? []);
	if (!people.length)
		return (
			<Nothing
				title="No one"
				description={
					cohort.is_static ? "Add people to it above." : "No one matches its conditions now."
				}
			/>
		);
	return (
		<Stack gap="m">
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head>Person</Table.Head>
						<Table.Head className="whitespace-nowrap text-end">Last seen</Table.Head>
						{removable && (
							<Table.Head>
								<Text visuallyHidden>Take out</Text>
							</Table.Head>
						)}
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{people.map((person) => (
						<Table.Row key={person.id}>
							<Table.Cell className="max-w-0 w-full">
								<Link href={`/people/${person.id}`} title={person.id}>
									{labelOf(person.properties, person.id, person.is_identified)}
								</Link>
							</Table.Cell>
							<Table.Cell className="whitespace-nowrap text-end">
								{person.last_seen_at ? (
									<time dateTime={person.last_seen_at} title={formatMoment(person.last_seen_at)}>
										{formatAgo(person.last_seen_at)}
									</time>
								) : (
									<Text tone="muted">–</Text>
								)}
							</Table.Cell>
							{removable && (
								<Table.Cell className="text-end">
									<TakeOut cohort={cohort} person={person.id} />
								</Table.Cell>
							)}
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

/** Asks the cohort, its list and its people again, after its people changed. */
function useAfterMembers(cohort: CohortObject) {
	const project = useProject();
	const queryClient = useQueryClient();
	return () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: cohortsQuery(project.id).queryKey }),
			queryClient.invalidateQueries({ queryKey: ["persons", project.id] }),
			queryClient.invalidateQueries({ queryKey: cohortQuery(project.id, cohort.id).queryKey }),
		]);
}

/** One of a static cohort's people, taken out. */
function TakeOut({ cohort, person }: { cohort: CohortObject; person: string }) {
	const project = useProject();
	const after = useAfterMembers(cohort);
	const remove = useMutation({
		mutationFn: () => removeMembers(project.id, cohort.id, { person_ids: [person] }),
		onSuccess: after,
	});
	return (
		<Stack gap="2xs" alignItems="end">
			<Button
				size="sm"
				variant="secondary-destructive"
				loading={remove.isPending}
				onClick={() => remove.mutate()}
			>
				Take out
			</Button>
			{remove.error && (
				<Text variant="small" tone="muted">
					{remove.error.message}
				</Text>
			)}
		</Stack>
	);
}

/** People pasted in, by person id or distinct id, 100 at a time. */
function AddPeople({ cohort }: { cohort: CohortObject }) {
	const project = useProject();
	const after = useAfterMembers(cohort);
	const [pasted, setPasted] = useState("");
	const ids = idsOf(pasted);
	const many = ids.person_ids.length + ids.distinct_ids.length;
	const add = useMutation({
		mutationFn: () => addPasted(project.id, cohort.id, pasted),
		onSuccess: async () => {
			setPasted("");
			await after();
		},
	});
	return (
		<Stack gap="s">
			<InputArea
				label="Add people"
				description={`Person ids or distinct ids, one a line, ${MEMBERS_AT_ONCE} at a time.`}
				size="sm"
				rows={3}
				value={pasted}
				onValueChange={setPasted}
				error={many > MEMBERS_AT_ONCE ? `${many} ids: ${MEMBERS_AT_ONCE} at a time` : undefined}
			/>
			<Row gap="s" alignItems="center">
				<Button
					size="sm"
					variant="secondary"
					loading={add.isPending}
					disabled={many === 0 || many > MEMBERS_AT_ONCE}
					onClick={() => add.mutate()}
				>
					Add {many > 0 ? formatCount(many) : ""}
				</Button>
				{add.data && <Added changed={add.data} />}
			</Row>
			{add.error && <Banner variant="error" title="Not added" description={add.error.message} />}
		</Stack>
	);
}

function Added({ changed }: { changed: MembersChanged }) {
	return (
		<Text variant="small" tone="muted" aria-live="polite">
			{formatCount(changed.persons.length)} added; {formatCount(changed.count)} in it now.
			{changed.not_found.length > 0 &&
				` ${formatCount(changed.not_found.length)} named no one: ${changed.not_found.slice(0, 5).join(", ")}${changed.not_found.length > 5 ? "…" : ""}`}
		</Text>
	);
}

/** Deleted once confirmed: refused while a flag or another cohort names it. */
function Delete({ cohort }: { cohort: CohortObject }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [confirming, setConfirming] = useState(false);
	const remove = useMutation({
		mutationFn: () => deleteCohort(project.id, cohort.id),
		onSuccess: async () => {
			queryClient.removeQueries({ queryKey: cohortQuery(project.id, cohort.id).queryKey });
			await queryClient.invalidateQueries({
				queryKey: cohortsQuery(project.id).queryKey,
				exact: true,
			});
			void navigate({ to: "/cohorts", search: (previous) => previous });
		},
	});
	return (
		<Stack gap="s">
			<Text variant="small" tone="muted" wrap="pretty">
				Deleting it can't be undone. A cohort a flag or another cohort names can't be deleted until
				they no longer name it.
			</Text>
			{confirming ? (
				<Row gap="xs">
					<Button
						size="sm"
						variant="ghost"
						disabled={remove.isPending}
						onClick={() => setConfirming(false)}
					>
						Keep it
					</Button>
					<Button
						size="sm"
						variant="destructive"
						loading={remove.isPending}
						onClick={() => remove.mutate()}
					>
						Delete {cohort.name}
					</Button>
				</Row>
			) : (
				<Row>
					<Button size="sm" variant="secondary-destructive" onClick={() => setConfirming(true)}>
						Delete this cohort
					</Button>
				</Row>
			)}
			{remove.error && (
				<Banner variant="error" title="Not deleted" description={remove.error.message} />
			)}
		</Stack>
	);
}
