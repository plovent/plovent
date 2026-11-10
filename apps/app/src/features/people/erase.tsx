/**
 * Erasing a person (API.md §7.4), from their page: offered only where the
 * host says the person signed in holds `person:write`, which only an
 * account holding everything does, and done only once confirmed, by typing
 * `erase`. Their person, every distinct id of theirs, their events and
 * recordings and error tracking's links to them are hidden from every
 * question at once, and their rows leave the tables with the daily job.
 * Nothing undoes it. What the API says it did, and what no erasure reaches,
 * is said after.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { type Erased, erasePerson, type PersonObject } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";

/** What confirms it, typed. */
export const CONFIRM = "erase";

export function Erase({
	project,
	person,
	name,
	onBack,
}: {
	project: string;
	person: PersonObject;
	name: string;
	/** Back to the list, once they're erased. */
	onBack: () => void;
}) {
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const [typed, setTyped] = useState("");
	const erase = useMutation({
		// Any distinct id of theirs names them; the first is as good as any.
		mutationFn: (distinctId: string) => erasePerson(project, distinctId),
		onSuccess: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: ["persons", project] }),
				queryClient.invalidateQueries({ queryKey: ["recordings", project] }),
				queryClient.invalidateQueries({ queryKey: ["events", project] }),
			]),
	});
	const first = person.distinct_ids[0];
	if (erase.data) {
		return (
			<Stack gap="s" aria-live="polite">
				<ErasedSaid erased={erase.data} />
				<Row>
					<Button
						size="sm"
						variant="secondary"
						onClick={() => {
							queryClient.removeQueries({ queryKey: ["person", project, person.id] });
							onBack();
						}}
					>
						Back to People
					</Button>
				</Row>
			</Stack>
		);
	}
	if (first === undefined) {
		return (
			<Text variant="small" tone="muted">
				They have no distinct id to erase them by.
			</Text>
		);
	}
	return (
		<Stack gap="s">
			<Text variant="small" tone="muted" wrap="pretty">
				Erasing {name} hides them, every distinct id of theirs, their events, their recordings and
				error tracking's links to them from everything at once; the daily job then removes their
				rows. It can't be undone. Events sent under their ids afterwards make a new person.
			</Text>
			{confirming ? (
				<Stack gap="s">
					<Input
						label={`Type ${CONFIRM} to confirm`}
						size="sm"
						autoComplete="off"
						value={typed}
						onChange={(event) => setTyped(event.target.value)}
					/>
					<Row gap="xs">
						<Button
							size="sm"
							variant="ghost"
							disabled={erase.isPending}
							onClick={() => {
								setConfirming(false);
								setTyped("");
							}}
						>
							Keep them
						</Button>
						<Button
							size="sm"
							variant="destructive"
							loading={erase.isPending}
							disabled={typed.trim().toLowerCase() !== CONFIRM}
							onClick={() => erase.mutate(first)}
						>
							Erase {name}
						</Button>
					</Row>
					{erase.error && (
						<Banner variant="error" title="Not erased" description={erase.error.message} />
					)}
				</Stack>
			) : (
				<Row>
					<Button size="sm" variant="secondary-destructive" onClick={() => setConfirming(true)}>
						Erase this person
					</Button>
				</Row>
			)}
		</Stack>
	);
}

/** What the erasure did, in counts, and what no erasure reaches. */
function ErasedSaid({ erased }: { erased: Erased }) {
	const ids = erased.erased.distinct_ids.length;
	const left = erased.erased.objects_left ?? 0;
	const events = (erased.hidden?.events as { rows?: number } | undefined)?.rows;
	const blocks = (erased.recordings as { blocks_deleted?: number } | undefined)?.blocks_deleted;
	return (
		<Banner
			variant="default"
			title="Erased"
			description={
				<Stack gap="2xs">
					<Text variant="small">
						{formatCount(ids)} distinct {ids === 1 ? "id" : "ids"} erased
						{events === undefined ? "" : `, ${formatCount(events)} events hidden`}
						{blocks === undefined ? "" : `, ${formatCount(blocks)} recording blocks deleted`}.
						{left > 0 ? ` ${formatCount(left)} more of their objects are being wiped.` : ""}
					</Text>
					<Text variant="small" tone="muted" wrap="pretty">
						{erased.note}
					</Text>
					{erased.external.map((copy) => (
						<Text key={copy.where} variant="small" tone="muted" wrap="pretty">
							{copy.holds} {copy.why} {copy.expires}
						</Text>
					))}
				</Stack>
			}
		/>
	);
}
