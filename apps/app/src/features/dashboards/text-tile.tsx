/**
 * A dashboard's text tiles (API.md §5.28): a note in markdown put on it,
 * below its other tiles, and its words changed, each 1 to 4,000
 * characters; shown as markdown, never as HTML (`components/markdown.tsx`).
 */

import { Button } from "@cloudflare/kumo/components/button";
import { InputArea } from "@cloudflare/kumo/components/input";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { Card } from "../../components/cards.tsx";
import { addTextTile, changeTextTile, isApprovalAsked, type TileBox } from "../../lib/api.ts";
import { useProject } from "../../lib/search.ts";
import { changeKey, useRefresh } from "./changed.tsx";

/** The most a text tile holds. */
const MOST = 4000;

function NoteField({
	value,
	onChange,
	label,
}: {
	value: string;
	onChange: (value: string) => void;
	label: string;
}) {
	return (
		<InputArea
			label={label}
			description="Markdown: # headings, **bold**, _italics_, `code`, - lists and [links](https://…)."
			size="sm"
			rows={5}
			maxLength={MOST}
			value={value}
			onValueChange={onChange}
		/>
	);
}

/** A note written and put on the dashboard, at `box`. */
export function NewNote({
	dashboard,
	box,
	onDone,
}: {
	dashboard: number;
	box: TileBox;
	onDone: () => void;
}) {
	const project = useProject();
	const refresh = useRefresh();
	const [body, setBody] = useState("");
	const add = useMutation({
		mutationKey: changeKey(project.id, dashboard),
		mutationFn: () => addTextTile(project.id, dashboard, body.trim(), box),
		onSuccess: (answer) => {
			if (!isApprovalAsked(answer)) onDone();
		},
		onSettled: refresh,
	});
	return (
		<Card title="A new note" wide>
			<Stack gap="s">
				<NoteField label="The note" value={body} onChange={setBody} />
				<Row gap="xs">
					<Button size="sm" variant="ghost" disabled={add.isPending} onClick={onDone}>
						Cancel
					</Button>
					<Button
						size="sm"
						variant="primary"
						loading={add.isPending}
						disabled={!body.trim()}
						onClick={() => add.mutate()}
					>
						Add the note
					</Button>
				</Row>
			</Stack>
		</Card>
	);
}

/** A note's words changed in its tile. */
export function EditNote({
	dashboard,
	tile,
	body: was,
	onDone,
}: {
	dashboard: number;
	tile: number;
	body: string;
	onDone: () => void;
}) {
	const project = useProject();
	const refresh = useRefresh();
	const [body, setBody] = useState(was);
	const save = useMutation({
		mutationKey: changeKey(project.id, dashboard),
		mutationFn: () => changeTextTile(project.id, dashboard, tile, body.trim()),
		onSuccess: (answer) => {
			if (!isApprovalAsked(answer)) onDone();
		},
		onSettled: refresh,
	});
	return (
		<Stack gap="s">
			<NoteField label="The note" value={body} onChange={setBody} />
			{save.isSuccess && isApprovalAsked(save.data) && (
				<Text variant="small" tone="muted">
					Waiting for approval: the note is unchanged until then.
				</Text>
			)}
			<Row gap="xs">
				<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onDone}>
					Cancel
				</Button>
				<Button
					size="sm"
					variant="primary"
					loading={save.isPending}
					disabled={!body.trim() || body.trim() === was}
					onClick={() => save.mutate()}
				>
					Save the note
				</Button>
			</Row>
		</Stack>
	);
}
