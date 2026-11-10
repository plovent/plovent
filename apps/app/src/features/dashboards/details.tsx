/**
 * A dashboard's name and description changed in place, and the dashboard
 * duplicated (API.md §5.28, `use_dashboard`): its tiles on the same
 * insights and texts, or on copies of them, and its filters.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { CopyIcon } from "@phosphor-icons/react";
import { Row, Stack } from "@plovent/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { SubmitOnEnter } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { NameDialog } from "../../components/name-form.tsx";
import {
	changeDashboard,
	createDashboard,
	isApprovalAsked,
	type SavedDashboard,
} from "../../lib/api.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { useRefresh } from "./changed.tsx";

/** The most a dashboard's name takes. */
const MOST = 400;

export const nameOfDashboard = (dashboard: Pick<SavedDashboard, "id" | "name">) =>
	dashboard.name || `Dashboard ${dashboard.id}`;

/** The name and description, edited where the page shows them. */
export function Rename({ dashboard, onDone }: { dashboard: SavedDashboard; onDone: () => void }) {
	const project = useProject();
	const refresh = useRefresh();
	const [name, setName] = useState(dashboard.name ?? "");
	const [description, setDescription] = useState(dashboard.description);
	const save = useMutation({
		mutationFn: () =>
			changeDashboard(project.id, dashboard.id, {
				...(name.trim() !== (dashboard.name ?? "") ? { name: name.trim() } : {}),
				...(description.trim() !== dashboard.description
					? { description: description.trim() }
					: {}),
			}),
		onSuccess: async (answer) => {
			await refresh();
			if (!isApprovalAsked(answer)) onDone();
		},
	});
	const changed =
		name.trim() !== (dashboard.name ?? "") || description.trim() !== dashboard.description;
	return (
		<Card title="Name and description" wide>
			<SubmitOnEnter
				onSubmit={() => {
					if (changed && name.trim()) save.mutate();
				}}
			>
				<Stack gap="s">
					<Input
						label="Name"
						size="sm"
						maxLength={MOST}
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
					<InputArea
						label="Description"
						size="sm"
						rows={2}
						value={description}
						onValueChange={setDescription}
					/>
					{save.data && isApprovalAsked(save.data) && <Approval asked={save.data} />}
					{save.error && (
						<Banner variant="error" title="Not saved" description={save.error.message} />
					)}
					<Row gap="xs">
						<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onDone}>
							Cancel
						</Button>
						<Button
							type="submit"
							size="sm"
							variant="primary"
							loading={save.isPending}
							disabled={!changed || !name.trim()}
						>
							Save
						</Button>
					</Row>
				</Stack>
			</SubmitOnEnter>
		</Card>
	);
}

/** A copy made, named, and opened. */
export function Duplicate({ dashboard }: { dashboard: SavedDashboard }) {
	const project = useProject();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [name, setName] = useState("");
	const [copies, setCopies] = useState(false);
	const make = useMutation({
		mutationFn: () =>
			createDashboard(project.id, {
				name: name.trim(),
				use_dashboard: dashboard.id,
				...(copies ? { duplicate_tiles: true } : {}),
			}),
		onSuccess: async (made) => {
			if (isApprovalAsked(made)) return;
			setOpen(false);
			await queryClient.invalidateQueries({ queryKey: ["dashboards", project.id] });
			if (copies) await queryClient.invalidateQueries({ queryKey: ["insights", project.id] });
			void navigate({
				to: "/dashboards/$id",
				params: { id: String(made.id) },
				search: ({ project, range }) => ({ project, range }),
			});
		},
	});
	return (
		<>
			<Button
				size="sm"
				variant="secondary"
				icon={<CopyIcon />}
				onClick={() => {
					setName(`${nameOfDashboard(dashboard)} (Copy)`);
					setCopies(false);
					make.reset();
					setOpen(true);
				}}
			>
				Duplicate
			</Button>
			<NameDialog
				open={open}
				onOpenChange={setOpen}
				title={`Duplicate ${nameOfDashboard(dashboard)}`}
				description="A new dashboard with its tiles and its filters: on the same insights, so a change to one shows on both, or on copies of them."
				value={name}
				onChange={setName}
				onSubmit={() => make.mutate()}
				pending={make.isPending}
				error={make.error}
				submit="Make the copy"
			>
				<Checkbox
					label="Copy the insights too"
					checked={copies}
					onCheckedChange={(checked) => setCopies(checked === true)}
				/>
				{make.isSuccess && isApprovalAsked(make.data) && <Approval asked={make.data} />}
			</NameDialog>
		</>
	);
}
