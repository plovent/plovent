/**
 * A new flag, made from the Flags screen (FLAGS.md §5): on/off by default,
 * one rule giving a share of people the flag, at the project's first rung
 * where its agent policy holds the person, or at 0% to deploy dark, as the
 * `running-measured-changes` skill makes one. Made, it opens.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { createFlag, isApprovalAsked } from "../../lib/api.ts";
import { writes } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Outcome } from "../changes/outcome.tsx";
import { type FlagDraft, flagRequestOf, newFlag, type Problems } from "./draft.ts";
import { FlagForm } from "./flag-form.tsx";

export function NewFlag({ onClose }: { onClose: () => void }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const { data: held } = useQuery({ ...writes(project.id), retry: false });
	const [draft, setDraft] = useState<FlagDraft>(newFlag);
	const [shown, setShown] = useState<Problems>({});
	const make = useMutation({
		mutationFn: (flag: ReturnType<typeof flagRequestOf>["flag"]) => createFlag(project.id, flag),
		onSuccess: async (answer) => {
			await queryClient.invalidateQueries({ queryKey: ["flags", project.id], exact: true });
			if (isApprovalAsked(answer)) return;
			await navigate({
				to: "/flags/$key",
				params: { key: answer.key },
				search: (previous) => ({ ...previous, new: undefined }),
			});
		},
	});
	const first = held?.rollout?.ladder[0];
	const submit = () => {
		const { flag, problems } = flagRequestOf(draft);
		setShown(problems);
		if (Object.keys(problems).length === 0) make.mutate(flag);
	};
	return (
		<FlagForm draft={draft} onChange={setDraft} problems={shown} making>
			<Stack gap="s">
				<Text variant="small" tone="muted" wrap="pretty">
					Start small: a share of 0% deploys it dark
					{first === undefined
						? ", and widening it a rung at a time lets its guardrails see each step."
						: `, and your project's limits widen it from ${first}% a rung at a time.`}
				</Text>
				<Row gap="xs">
					<Button size="sm" variant="ghost" disabled={make.isPending} onClick={onClose}>
						Cancel
					</Button>
					<Button size="sm" variant="primary" loading={make.isPending} onClick={submit}>
						Make the flag
					</Button>
				</Row>
				{Object.keys(shown).length > 0 && (
					<Text variant="small" tone="muted">
						Some fields need a look: each says what's wrong.
					</Text>
				)}
				<Outcome data={make.data} error={make.error} />
			</Stack>
		</FlagForm>
	);
}
