/**
 * Saving the question on an insight's page (API.md §5.28): as a new
 * insight, named, or over the one the page opened, its name kept. Offered
 * only where the person holds `insight:write`; the project's agent policy
 * may hold a change to someone else's for a person to approve, as it holds
 * an assistant's, and the page says so.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { FloppyDiskIcon } from "@phosphor-icons/react";
import { Row } from "@plovent/ui";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { NameDialog } from "../../components/name-form.tsx";
import { Wide } from "../../components/slot.tsx";
import {
	changeInsight,
	createInsight,
	type InsightQuestion,
	isApprovalAsked,
	mayChange,
} from "../../lib/api.ts";
import { insight as insightQuery } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { nameOf } from "./saved.ts";

/** The key saves are kept under, so the page's notice reads what the last one answered. */
const saveKey = (project: string) => ["save-insight", project];

/** The page's title: the saved insight's name where it opened one. */
export function useSavedTitle(id: number | undefined, fallback: string) {
	const project = useProject();
	const { data } = useQuery({ ...insightQuery(project.id, id ?? 0), enabled: id !== undefined });
	return id !== undefined && data ? nameOf(data) : fallback;
}

export function SaveInsight({
	insight,
	question,
	chart,
	derivedName,
	disabled = false,
	onSaved,
}: {
	/** The saved insight the page opened, which Save changes. */
	insight: number | undefined;
	question: InsightQuestion;
	/** PostHog's display name, kept with it so other clients draw it alike. */
	chart?: string | undefined;
	/** What it is called unless named. */
	derivedName: string;
	disabled?: boolean;
	/** A new insight saved: its id, for the page to open as it. */
	onSaved: (id: number) => void;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [naming, setNaming] = useState(false);
	const [name, setName] = useState("");
	const display = chart ? { chart } : undefined;
	const save = useMutation({
		mutationKey: saveKey(project.id),
		mutationFn: async (as: { name: string } | null) => {
			if (as !== null || insight === undefined) {
				return createInsight(project.id, {
					name: as?.name || derivedName,
					question,
					...(display ? { display } : {}),
				});
			}
			if (!display) return changeInsight(project.id, insight, { question });
			// Its display as it's kept, the chart set in it: what another client keeps there, a
			// legend or an axis, isn't this page's to drop.
			const kept = await queryClient.query(insightQuery(project.id, insight));
			return changeInsight(project.id, insight, {
				question,
				display: { ...kept.display, ...display },
			});
		},
		onSuccess: async (answer, as) => {
			if (isApprovalAsked(answer)) return;
			setNaming(false);
			await queryClient.invalidateQueries({ queryKey: ["insights", project.id] });
			if (as !== null) onSaved(answer.id);
		},
	});
	if (!mayChange("insight:write")) return null;
	const open = () => {
		setName(derivedName);
		save.reset();
		setNaming(true);
	};
	return (
		<Row gap="xs" alignItems="center">
			{insight === undefined ? (
				<Button size="sm" icon={<FloppyDiskIcon />} disabled={disabled} onClick={open}>
					Save
				</Button>
			) : (
				<>
					<Button
						size="sm"
						icon={<FloppyDiskIcon />}
						disabled={disabled || save.isPending}
						loading={save.isPending && save.variables === null}
						onClick={() => save.mutate(null)}
					>
						Save
					</Button>
					<Button size="sm" variant="secondary" disabled={disabled} onClick={open}>
						Save as new
					</Button>
				</>
			)}
			<NameDialog
				open={naming}
				onOpenChange={setNaming}
				title="Save as an insight"
				description="Saved insights are listed under Insights, and go on dashboards."
				value={name}
				onChange={setName}
				onSubmit={() => save.mutate({ name: name.trim() })}
				pending={save.isPending}
				error={save.error}
			/>
		</Row>
	);
}

/** What the last save answered, where it saved nothing: waiting for approval, or why not. */
export function Saved() {
	const project = useProject();
	const state = useMutationState({
		filters: { mutationKey: saveKey(project.id) },
		select: (mutation) => ({ ...mutation.state }),
	}).at(-1);
	if (!state) return null;
	if (state.status === "success" && isApprovalAsked(state.data)) {
		return (
			<Wide>
				<Approval asked={state.data} />
			</Wide>
		);
	}
	// A new insight's failure is said in its dialog.
	if (state.status === "error" && state.error && state.variables === null) {
		return (
			<Wide>
				<Banner variant="error" title="Not saved" description={state.error.message} />
			</Wide>
		);
	}
	return null;
}
