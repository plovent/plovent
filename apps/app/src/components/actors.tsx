/**
 * Who is behind one of a question's numbers (API.md §5.15): its actors, a
 * page at a time, most events first as the API lists them. Each with the
 * recording of the events the number counts them at, where one was
 * recorded (`include_recordings`); and opened, their recordings over the
 * range, each linked to its player, those the number counts marked; and a
 * person's profile. A funnel's step and a trend's period open it, each
 * saying it its own way.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Link } from "@cloudflare/kumo/components/link";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";

import { labelOf, nameOf as nameFrom } from "../features/people/who.ts";
import { ApiError, type AnswerTo, ask, type Question } from "../lib/api.ts";
import { formatAgo, formatDuration, formatMoment } from "../lib/format.ts";
import { answer } from "../lib/queries.ts";
import { useProject, useRange } from "../lib/search.ts";
import { Mono } from "./cards.tsx";
import { Asked, Nothing, Placeholder } from "./states.tsx";

type ActorsAnswer = AnswerTo<Question<"actors">>;
export type Actor = NonNullable<ActorsAnswer["results"]>["actors"][number];

/** A page of people: as many as a panel shows before asking for more. */
const PAGE = 50;

/** How a number's list says what it counts each actor at. */
export interface ActorWords {
	/** Before the moment each was last counted: "Reached it", "Last step". */
	seen: (actor: Actor) => string;
	/** The link to the latest recording the number counts them in. */
	watch: string;
	/** Beside each of their recordings the number counts them in. */
	marked: string;
}

/**
 * A page of the number's actors, with their matched recordings where the
 * person may watch recordings and the deployment records; without them
 * where it refuses (403, or 501 for a deployment that does not record).
 */
async function actorsPage(
	project: string,
	question: Question<"actors">,
	signal: AbortSignal,
): Promise<{ answer: ActorsAnswer; recordings: boolean }> {
	try {
		return {
			answer: await ask(project, { ...question, include_recordings: true }, signal),
			recordings: true,
		};
	} catch (error) {
		// Refused for the recordings alone: unread (403), unrecorded (501), or a deployment
		// from before `include_recordings` (400 on that field).
		const refused =
			error instanceof ApiError &&
			(error.status === 403 ||
				error.status === 501 ||
				(error.status === 400 && error.body?.attr === "include_recordings"));
		if (!refused) throw error;
		return { answer: await ask(project, question, signal), recordings: false };
	}
}

/** The number's actors, `PAGE` at a time, each with its recordings. */
export function ActorList({
	question,
	words,
}: {
	/** The number opened, without `limit`, `cursor` or `include_recordings`: those are the list's. */
	question: Question<"actors">;
	words: ActorWords;
}) {
	const project = useProject();
	const asked: Question<"actors"> = { ...question, limit: PAGE };
	const { data, fetchNextPage, hasNextPage, isFetchingNextPage } = useSuspenseInfiniteQuery({
		queryKey: ["actors", project.id, asked],
		queryFn: ({ pageParam, signal }) =>
			actorsPage(project.id, pageParam ? { ...asked, cursor: pageParam } : asked, signal),
		initialPageParam: "",
		getNextPageParam: (last) => last.answer.results?.next_cursor ?? undefined,
		staleTime: 5 * 60_000,
	});
	const actors = data.pages.flatMap((page) => page.answer.results?.actors ?? []);
	const recordings = data.pages[0]?.recordings ?? false;
	if (!actors.length)
		return <Nothing title="No one" description="No one is behind this number in the range." />;
	return (
		<Stack gap="m">
			{!recordings && (
				<Text as="p" variant="small" tone="muted" wrap="pretty">
					Recordings aren't listed: this deployment doesn't record sessions, or you can't watch
					them.
				</Text>
			)}
			<Stack as="ol" gap="s">
				{actors.map((actor, i) => (
					<ActorItem key={keyOf(actor, i)} actor={actor} words={words} recordings={recordings} />
				))}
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

const keyOf = (actor: Actor, i: number) =>
	actor.type === "person"
		? (actor.id ?? `erased-${i}`)
		: actor.type === "session"
			? actor.session_id
			: actor.key;

/** Who an actor is, as a list names them: an email or a name where they have one. */
function nameOf(actor: Actor): string {
	if (actor.type === "session") return actor.session_id;
	if (actor.type === "value") return actor.key;
	if (actor.type === "group") return nameFrom(actor.properties, actor.key);
	return actor.id === null
		? nameFrom(actor.properties, "Erased")
		: labelOf(actor.properties, actor.id, actor.is_identified);
}

/** One actor: who, when the number last counts them, its recording, and theirs over the range on opening. */
function ActorItem({
	actor,
	words,
	recordings,
}: {
	actor: Actor;
	words: ActorWords;
	recordings: boolean;
}) {
	// The latest session first, as the API lists them.
	const matched = actor.matched_recordings ?? [];
	const latest = matched[0];
	const person = actor.type === "person" ? actor.id : null;
	return (
		<Stack as="li" gap="2xs">
			<Collapsible.Root>
				<Row gap="s" alignItems="center" justifyContent="between" flexWrap>
					<Stack gap="2xs" minWidth="0">
						{person && recordings ? (
							<Collapsible.DefaultTrigger>{nameOf(actor)}</Collapsible.DefaultTrigger>
						) : (
							<Text weight="medium">{nameOf(actor)}</Text>
						)}
						{actor.last_seen && (
							<Text variant="small" tone="muted">
								{words.seen(actor)}{" "}
								<time dateTime={actor.last_seen} title={formatMoment(actor.last_seen)}>
									{formatAgo(actor.last_seen)}
								</time>
							</Text>
						)}
						{person && (
							<Text variant="small">
								<Link href={`/people/${person}`}>Their profile</Link>
							</Text>
						)}
					</Stack>
					{recordings &&
						(latest?.player_url ? (
							<Row gap="xs" alignItems="baseline">
								<Link href={latest.player_url} target="_blank" rel="noopener">
									{words.watch}
									<Link.ExternalIcon />
								</Link>
								{matched.length > 1 && (
									<Text variant="small" tone="muted">
										of {matched.length}
									</Text>
								)}
							</Row>
						) : (
							<Text variant="small" tone="muted">
								{latest ? <Mono>{latest.session_id}</Mono> : "Not recorded"}
							</Text>
						))}
				</Row>
				{person && recordings && (
					<Collapsible.DefaultPanel>
						<Asked fallback={<Placeholder height="kpi" />}>
							<PersonRecordings
								person={person}
								matched={matched.map((recording) => recording.session_id)}
								marked={words.marked}
							/>
						</Asked>
					</Collapsible.DefaultPanel>
				)}
			</Collapsible.Root>
		</Stack>
	);
}

/** A person's recordings over the range, newest first, those the number counts marked. */
function PersonRecordings({
	person,
	matched,
	marked,
}: {
	person: string;
	matched: readonly string[];
	marked: string;
}) {
	const project = useProject();
	const { from, long } = useRange();
	const { data } = useSuspenseQuery(
		answer(project.id, { kind: "recordings", window: { from }, person_id: person, limit: 20 }),
	);
	const recorded = data.results?.recordings ?? [];
	if (!recorded.length)
		return (
			<Text as="p" variant="small" tone="muted">
				No recordings of theirs in the last {long}.
			</Text>
		);
	return (
		<Stack as="ul" gap="xs">
			{recorded.map((recording) => (
				<Row as="li" key={recording.id} gap="s" alignItems="baseline" flexWrap>
					{recording.player_url ? (
						<Link href={recording.player_url} target="_blank" rel="noopener">
							{formatMoment(recording.start_time)}
						</Link>
					) : (
						<Text>{formatMoment(recording.start_time)}</Text>
					)}
					<Text variant="small" tone="muted" tabular>
						{formatDuration(recording.recording_duration)}
					</Text>
					{matched.includes(recording.id) && <Badge variant="secondary">{marked}</Badge>}
					{recording.start_url && (
						<Text variant="small" tone="muted">
							<Mono>{recording.start_url}</Mono>
						</Text>
					)}
				</Row>
			))}
		</Stack>
	);
}
