/**
 * Who is behind one of a funnel's numbers (API.md §5.15): the people who
 * reached a step, or dropped before it, a page at a time, most recent
 * first as the API lists them. Each with the recording of the very event
 * the number counts them at — their step, or the one before for those who
 * dropped — where it was recorded (`include_recordings`); and opened, their
 * recordings over the range, each linked to its player.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Link } from "@cloudflare/kumo/components/link";
import { Stack, Row, Text } from "@plovent/ui";
import { useSuspenseInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";

import { Mono } from "../../components/cards.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { ApiError, type AnswerTo, ask, type Question } from "../../lib/api.ts";
import { formatAgo, formatDuration, formatMoment } from "../../lib/format.ts";
import { answer } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import type { FunnelQuestion, Opened } from "./steps.ts";

type ActorsAnswer = AnswerTo<Question<"actors">>;
type Actor = NonNullable<ActorsAnswer["results"]>["actors"][number];

/** A page of people: as many as a panel shows before asking for more. */
const PAGE = 50;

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

export function Actors({ question, opened }: { question: FunnelQuestion; opened: Opened }) {
	const project = useProject();
	const asked: Question<"actors"> = {
		kind: "actors",
		question,
		step: opened.step,
		...(opened.dropped ? { dropped: true } : {}),
		limit: PAGE,
	};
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
					<ActorItem
						key={keyOf(actor, i)}
						actor={actor}
						dropped={opened.dropped}
						recordings={recordings}
					/>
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
	const props = actor.properties;
	for (const key of ["email", "$email", "name", "$name", "username"]) {
		const value = props[key];
		if (typeof value === "string" && value !== "") return value;
	}
	if (actor.type === "group") return actor.key;
	return actor.id ?? "Erased";
}

/** One person: who, when the number counts them, its recording, and theirs over the range on opening. */
function ActorItem({
	actor,
	dropped,
	recordings,
}: {
	actor: Actor;
	dropped: boolean;
	recordings: boolean;
}) {
	const matched = actor.matched_recordings?.[0];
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
								{dropped ? "Last step " : "Reached it "}
								<time dateTime={actor.last_seen} title={formatMoment(actor.last_seen)}>
									{formatAgo(actor.last_seen)}
								</time>
							</Text>
						)}
					</Stack>
					{recordings &&
						(matched?.player_url ? (
							<Link href={matched.player_url} target="_blank" rel="noopener">
								Watch {dropped ? "their last step" : "this step"}
								<Link.ExternalIcon />
							</Link>
						) : (
							<Text variant="small" tone="muted">
								{matched ? <Mono>{matched.session_id}</Mono> : "Not recorded"}
							</Text>
						))}
				</Row>
				{person && recordings && (
					<Collapsible.DefaultPanel>
						<Asked fallback={<Placeholder height="kpi" />}>
							<PersonRecordings
								person={person}
								matched={matched?.session_id ?? null}
								dropped={dropped}
							/>
						</Asked>
					</Collapsible.DefaultPanel>
				)}
			</Collapsible.Root>
		</Stack>
	);
}

/** A person's recordings over the range, newest first, the step's own marked. */
function PersonRecordings({
	person,
	matched,
	dropped,
}: {
	person: string;
	matched: string | null;
	dropped: boolean;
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
					{recording.id === matched && (
						<Badge variant="secondary">{dropped ? "Their last step" : "This step"}</Badge>
					)}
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
