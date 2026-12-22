/**
 * Session recordings over the range (API.md §5.8), filtered by how long
 * they ran, whether something failed in them, a page they went to and an
 * event they hold, and sorted; each opens in the deployment's player. The
 * filters live in the URL, so a list is a link; who recorded them, searched
 * by email, stays on the page.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { ArrowClockwiseIcon, XIcon } from "@phosphor-icons/react";
import { Row, Stack } from "@plovent/ui";
import { useIsFetching, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { FieldWidth, SubmitOnEnter } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import { eventNames } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import {
	FAILURES,
	type Failure,
	LENGTHS,
	type Length,
	ORDERS,
	type Order,
	type ReplayFilters,
	recordingsQuestion,
} from "./filters.ts";
import { RecordingTable } from "./recording-table.tsx";

const route = getRouteApi("/replays");

const ANY = "any";

export function Replays() {
	const filters = route.useSearch();
	const navigate = route.useNavigate();
	const { from, long, stale } = useRange();
	const [email, setEmail] = useState("");
	const [typedEmail, setTypedEmail] = useState("");
	const set = (change: Partial<ReplayFilters>) => {
		void navigate({ search: (previous) => ({ ...previous, ...change }) });
	};
	const filtered =
		Boolean(filters.length || filters.failed || filters.page || filters.event) || email !== "";
	return (
		<>
			<PageHeader title="Replays" description="Session recordings: what people did on screen.">
				<RangeChoice />
			</PageHeader>
			<PageBody>
				<Card
					title="Recordings"
					wide
					stale={stale}
					aside={
						<Row gap="xs" alignItems="center">
							<Choice
								quiet
								label="Sort"
								value={filters.order ?? "start_time"}
								choices={ORDERS}
								onChange={(order) =>
									set({ order: order === "start_time" ? undefined : (order as Order) })
								}
							/>
							<AskAgain />
						</Row>
					}
				>
					<Stack gap="m">
						<Row gap="s" alignItems="center" flexWrap>
							<Choice
								quiet
								label="Length"
								value={filters.length ?? ANY}
								choices={{ [ANY]: "Any length", ...labelsOf(LENGTHS) }}
								onChange={(length) =>
									set({ length: length === ANY ? undefined : (length as Length) })
								}
							/>
							<Choice
								quiet
								label="Errors"
								value={filters.failed ?? ANY}
								choices={{ [ANY]: "With or without errors", ...FAILURES }}
								onChange={(failed) =>
									set({ failed: failed === ANY ? undefined : (failed as Failure) })
								}
							/>
							<TextFilter
								label="Went to a page"
								placeholder="Page, as /checkout"
								value={filters.page ?? ""}
								onChange={(page) => set({ page: page || undefined })}
							/>
							<SubmitOnEnter onSubmit={() => setEmail(typedEmail.trim())}>
								<Input
									aria-label="Person's email, or part of it"
									placeholder="Person's email"
									size="sm"
									type="search"
									value={typedEmail}
									onChange={(event) => {
										setTypedEmail(event.target.value);
										if (event.target.value === "") setEmail("");
									}}
									onBlur={() => setEmail(typedEmail.trim())}
								/>
							</SubmitOnEnter>
							<Asked fallback={<Placeholder height="kpi" />}>
								<EventFilter value={filters.event ?? null} onChange={(event) => set({ event })} />
							</Asked>
							{filtered && (
								<Button
									size="sm"
									variant="ghost"
									icon={<XIcon />}
									onClick={() => {
										setEmail("");
										setTypedEmail("");
										set({
											length: undefined,
											failed: undefined,
											page: undefined,
											event: undefined,
										});
									}}
								>
									Clear filters
								</Button>
							)}
						</Row>
						<Asked fallback={<Placeholder height="list" />}>
							<RecordingTable
								question={recordingsQuestion(filters, from, email)}
								empty={
									filtered
										? {
												title: "No recordings match",
												description: `None in the last ${long} match these filters: loosen one, or pick a longer range.`,
											}
										: {
												title: `No recordings in the last ${long}`,
												description:
													"Sessions your sites record appear here: turn on session recording in the SDK.",
											}
								}
							/>
						</Asked>
					</Stack>
				</Card>
			</PageBody>
		</>
	);
}

const labelsOf = <T extends Record<string, { label: string }>>(choices: T) =>
	Object.fromEntries(Object.entries(choices).map(([key, choice]) => [key, choice.label]));

/** The list asked again, for what was recorded since: live sessions land by the minute. */
function AskAgain() {
	const project = useProject();
	const queryClient = useQueryClient();
	const key = ["recordings", project.id];
	const asking = useIsFetching({ queryKey: key }) > 0;
	return (
		<Button
			size="sm"
			variant="ghost"
			shape="square"
			icon={<ArrowClockwiseIcon />}
			aria-label="Refresh the list"
			title="Refresh the list"
			loading={asking}
			onClick={() => void queryClient.invalidateQueries({ queryKey: key })}
		/>
	);
}

/** Text taken on Enter or on leaving the field, so the list isn't asked again at each key. */
function TextFilter({
	label,
	placeholder,
	value,
	onChange,
}: {
	label: string;
	placeholder: string;
	value: string;
	onChange: (value: string) => void;
}) {
	const [draft, setDraft] = useState<string | null>(null);
	const take = () => {
		if (draft === null) return;
		onChange(draft.trim());
		setDraft(null);
	};
	return (
		<Input
			aria-label={label}
			placeholder={placeholder}
			size="sm"
			type="search"
			value={draft ?? value}
			onChange={(event) => {
				setDraft(event.target.value);
				if (event.target.value === "") {
					onChange("");
					setDraft(null);
				}
			}}
			onKeyDown={(event) => {
				if (event.key === "Enter") take();
			}}
			onBlur={take}
		/>
	);
}

/** An event the recording holds, from the project's events. */
function EventFilter({
	value,
	onChange,
}: {
	value: string | null;
	onChange: (event: string | undefined) => void;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(eventNames(project.id));
	return (
		<FieldWidth>
			<EventPicker
				events={data.map((event) => event.name)}
				value={value}
				label="Did an event"
				placeholder="Did an event…"
				onChange={(event) => onChange(event)}
				onClear={() => onChange(undefined)}
			/>
		</FieldWidth>
	);
}
