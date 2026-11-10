/**
 * Recordings, a page at a time, as a recordings question lists them (API.md
 * §5.8): each opening in the auth Worker's player (its `player_url`), which
 * this app links to and never rebuilds, with how long it ran, how much of
 * it was active, its console errors and where it began. Who recorded it
 * opens their profile, looked up on the click.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseInfiniteQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { OneLine } from "../../components/bits.tsx";
import { Mono } from "../../components/cards.tsx";
import { Nothing } from "../../components/states.tsx";
import { ApiError, type AnswerTo, ask, type Question } from "../../lib/api.ts";
import { formatAgo, formatCount, formatDuration, formatMoment } from "../../lib/format.ts";
import { useProject } from "../../lib/search.ts";
import { DistinctIdLink } from "../people/person-link.tsx";

export type Recording = NonNullable<
	AnswerTo<Question<"recordings">>["results"]
>["recordings"][number];

/** A page of recordings. */
const PAGE = 25;

/**
 * The recordings a question asks for, `PAGE` at a time; or, where the
 * deployment records nothing (501) or the person may not watch (403), why not.
 */
export function RecordingTable({
	question,
	person = true,
	empty,
}: {
	/** Without `limit` or `cursor`: those are the table's. */
	question: Question<"recordings">;
	/** Whether to say who recorded each: not on a person's own page. */
	person?: boolean;
	empty: { title: string; description: string; action?: ReactNode };
}) {
	const project = useProject();
	const asked: Question<"recordings"> = { ...question, limit: PAGE };
	const { data, fetchNextPage, hasNextPage, isFetchingNextPage } = useSuspenseInfiniteQuery({
		queryKey: ["recordings", project.id, asked],
		queryFn: async ({ pageParam, signal }) => {
			try {
				return await ask(project.id, pageParam ? { ...asked, cursor: pageParam } : asked, signal);
			} catch (error) {
				if (error instanceof ApiError && (error.status === 403 || error.status === 501))
					return { refused: error.status } as const;
				throw error;
			}
		},
		initialPageParam: "",
		getNextPageParam: (last) =>
			"refused" in last ? undefined : (last.results?.next_cursor ?? undefined),
		staleTime: 60_000,
	});
	const first = data.pages[0];
	if (first && "refused" in first) {
		return first.refused === 403 ? (
			<Nothing title="No access" description="Your access doesn't include session recordings." />
		) : (
			<Nothing
				title="Not recording"
				description="This deployment doesn't record sessions: turn recording on in the SDK and the deployment to see them here."
			/>
		);
	}
	const recordings = data.pages.flatMap((page) =>
		"refused" in page ? [] : (page.results?.recordings ?? []),
	);
	if (!recordings.length) return <Nothing {...empty} />;
	return (
		<Stack gap="m">
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head>Recording</Table.Head>
						{person && <Table.Head className="max-md:hidden">Person</Table.Head>}
						<Table.Head className="text-end">Length</Table.Head>
						<Table.Head className="text-end max-sm:hidden">Active</Table.Head>
						<Table.Head className="text-end max-sm:hidden">Errors</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{recordings.map((recording) => (
						<RecordingRow key={recording.id} recording={recording} person={person} />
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

function RecordingRow({ recording, person }: { recording: Recording; person: boolean }) {
	const started = formatMoment(recording.start_time);
	const errors = recording.console_error_count;
	return (
		<Table.Row>
			<Table.Cell className="max-w-0 w-full">
				<Stack gap="2xs" minWidth="0">
					<Row gap="xs" alignItems="baseline" flexWrap>
						{recording.player_url ? (
							<Link
								href={recording.player_url}
								target="_blank"
								rel="noopener"
								aria-label={`Watch the recording from ${started}`}
							>
								{started}
								<Link.ExternalIcon />
							</Link>
						) : (
							<Text weight="medium">{started}</Text>
						)}
						<Text variant="small" tone="muted">
							<time dateTime={recording.start_time}>{formatAgo(recording.start_time)}</time>
						</Text>
						{recording.ongoing && <Badge variant="info">Live</Badge>}
						{recording.snapshot_source === "mobile" && <Badge variant="secondary">Mobile</Badge>}
					</Row>
					{recording.start_url && (
						<Text variant="small" tone="muted">
							<OneLine title={recording.start_url}>
								<Mono>{recording.start_url}</Mono>
							</OneLine>
						</Text>
					)}
				</Stack>
			</Table.Cell>
			{person && (
				<Table.Cell className="max-md:hidden">
					<DistinctIdLink distinctId={recording.distinct_id} />
				</Table.Cell>
			)}
			<Table.Cell className="whitespace-nowrap text-end tabular-nums">
				{formatDuration(recording.recording_duration)}
			</Table.Cell>
			<Table.Cell className="whitespace-nowrap text-end tabular-nums max-sm:hidden">
				{formatDuration(recording.active_seconds)}
			</Table.Cell>
			<Table.Cell className="whitespace-nowrap text-end tabular-nums max-sm:hidden">
				{errors > 0 ? (
					<Badge variant="error">{formatCount(errors)}</Badge>
				) : (
					<Text tone="muted">0</Text>
				)}
			</Table.Cell>
		</Table.Row>
	);
}
