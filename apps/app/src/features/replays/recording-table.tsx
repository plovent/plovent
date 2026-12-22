/**
 * Recordings, a page at a time, as a recordings question lists them (API.md
 * §5.8): each opening in the auth Worker's player (its `player_url`), which
 * this app links to and never rebuilds, by the page it began on, with how
 * long it ran, how much of it was active, its clicks and its console
 * errors, beside its most telling moment, which plays when pointed at
 * (`recording-thumbnail.tsx`). It opens in this tab, the list left for the player to go on
 * through and back to (`queue.ts`), and one opened before says so. Who
 * recorded it opens their profile, looked up on the click.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseInfiniteQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

import { OffPhone, OneLine } from "../../components/bits.tsx";
import { SiteIcon, ThumbnailLink } from "../../components/recording-thumbnail.tsx";
import { Nothing } from "../../components/states.tsx";
import { ApiError, type AnswerTo, ask, type Question } from "../../lib/api.ts";
import {
	formatAgo,
	formatCount,
	formatDuration,
	formatMoment,
	formatPlural,
} from "../../lib/format.ts";
import { useProject } from "../../lib/search.ts";
import { DistinctIdLink } from "../people/person-link.tsx";
import { openedRecordings, openFrom } from "./queue.ts";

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
	const back = useRouterState({ select: (state) => state.location.href });
	// As it was when the list came: one opened leaves the page.
	const [opened] = useState(openedRecordings);
	// Each site's icon, by its host, as the first recording of it says: the rest share it.
	const [icons, setIcons] = useState<Readonly<Record<string, string>>>({});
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
						{person && <Table.Head className="max-lg:hidden">Person</Table.Head>}
						<Table.Head className="text-end">Length</Table.Head>
						<Table.Head className="text-end max-lg:hidden">Active</Table.Head>
						<Table.Head className="text-end max-xl:hidden">Clicks</Table.Head>
						<Table.Head className="text-end max-sm:hidden">Errors</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{recordings.map((recording) => (
						<RecordingRow
							key={recording.id}
							recording={recording}
							person={person}
							opened={opened.has(recording.id)}
							icon={icons[hostOf(recording)]}
							onIcon={(icon) =>
								setIcons((known) =>
									known[hostOf(recording)] ? known : { ...known, [hostOf(recording)]: icon },
								)
							}
							onOpen={() =>
								openFrom(
									{ project: project.id, ids: recordings.map((one) => one.id), back },
									recording.id,
								)
							}
						/>
					))}
				</Table.Body>
			</Table>
			<Row gap="s" alignItems="center">
				{hasNextPage && (
					<Button
						size="sm"
						variant="secondary"
						loading={isFetchingNextPage}
						onClick={() => void fetchNextPage()}
					>
						Show more
					</Button>
				)}
				<Text variant="small" tone="muted">
					{formatPlural(recordings.length, "recording")}
					{hasNextPage ? " so far" : ""}
				</Text>
			</Row>
		</Stack>
	);
}

/** Where it began, as the row names it: the address without its scheme, or that nothing said. */
const nameOf = (recording: Recording) =>
	recording.start_url?.replace(/^https?:\/\//, "").replace(/\/$/, "") ||
	(recording.snapshot_source === "mobile" ? "A mobile app" : "An unknown page");

/** The site it began on, whose icon it shows. */
const hostOf = (recording: Recording) => nameOf(recording).split(/[/?#]/)[0] ?? "";

function RecordingRow({
	recording,
	person,
	opened,
	icon,
	onIcon,
	onOpen,
}: {
	recording: Recording;
	person: boolean;
	/** Opened before, in this browser. */
	opened: boolean;
	icon: string | undefined;
	onIcon: (icon: string) => void;
	onOpen: () => void;
}) {
	const started = formatMoment(recording.start_time);
	const errors = recording.console_error_count;
	const [focused, setFocused] = useState(false);
	return (
		<Table.Row>
			<Table.Cell className="max-w-0 w-full">
				<Row gap="m" alignItems="center" minWidth="0">
					{recording.player_url && (
						<ThumbnailLink
							href={recording.player_url}
							focused={focused}
							onOpen={onOpen}
							onIcon={onIcon}
						/>
					)}
					<Stack gap="2xs" minWidth="0">
						<Row gap="s" alignItems="center" minWidth="0">
							{recording.snapshot_source !== "mobile" && <SiteIcon src={icon} />}
							{recording.player_url ? (
								<OneLine>
									<Link
										href={recording.player_url}
										onClick={onOpen}
										onAuxClick={onOpen}
										onFocus={() => setFocused(true)}
										onBlur={() => setFocused(false)}
										title={recording.start_url ?? undefined}
										aria-label={`Watch the recording of ${nameOf(recording)} from ${started}`}
									>
										{nameOf(recording)}
									</Link>
								</OneLine>
							) : (
								<Text weight="medium">{nameOf(recording)}</Text>
							)}
							{recording.ongoing && <Badge variant="info">Live</Badge>}
							{recording.snapshot_source === "mobile" && <Badge variant="secondary">Mobile</Badge>}
						</Row>
						<Text variant="small" tone="muted">
							<time dateTime={recording.start_time}>{started}</time>
							<OffPhone> · {formatAgo(recording.start_time)}</OffPhone>
							{opened && " · Opened"}
						</Text>
					</Stack>
				</Row>
			</Table.Cell>
			{person && (
				<Table.Cell className="max-lg:hidden">
					<DistinctIdLink distinctId={recording.distinct_id} />
				</Table.Cell>
			)}
			<Table.Cell className="whitespace-nowrap text-end tabular-nums">
				{formatDuration(recording.recording_duration)}
			</Table.Cell>
			<Table.Cell className="whitespace-nowrap text-end tabular-nums max-lg:hidden">
				{formatDuration(recording.active_seconds)}
			</Table.Cell>
			<Table.Cell className="whitespace-nowrap text-end tabular-nums max-xl:hidden">
				{formatCount(recording.click_count)}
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
