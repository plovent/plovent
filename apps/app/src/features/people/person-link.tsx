/**
 * A distinct id, as a recording or an event names its sender, that opens
 * whoever it belongs to now (API.md §7.1). Looked up on the click, not
 * before: a list of recordings names many, and most are never opened. The
 * person's page is at their person id; the distinct id is never put in an
 * address. One an SDK made shows by its end alone, the whole on hover.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Stack, Text } from "@plovent/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { OneLine } from "../../components/bits.tsx";
import { Mono } from "../../components/cards.tsx";
import { personByDistinctId } from "../../lib/api.ts";
import { useProject } from "../../lib/search.ts";
import { shownId } from "./who.ts";

export function DistinctIdLink({ distinctId }: { distinctId: string }) {
	const project = useProject();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [state, setState] = useState<"idle" | "looking" | "nobody" | "failed">("idle");
	const open = async () => {
		setState("looking");
		try {
			const found = await queryClient.query({
				queryKey: ["person-by-distinct-id", project.id, distinctId],
				queryFn: ({ signal }) => personByDistinctId(project.id, distinctId, signal),
				staleTime: 60_000,
				// As `fetchQuery` asked: once.
				retry: false,
			});
			if (!found) {
				setState("nobody");
				return;
			}
			setState("idle");
			void navigate({
				to: "/people/$id",
				params: { id: found.id },
				search: (previous) => ({ project: previous.project, range: previous.range }),
			});
		} catch {
			setState("failed");
		}
	};
	return (
		<Stack gap="2xs" alignItems="start" minWidth="0">
			<Button
				size="xs"
				variant="ghost"
				loading={state === "looking"}
				title={distinctId}
				aria-label={`Open who ${distinctId} is`}
				onClick={() => void open()}
			>
				<OneLine>
					<Mono>{shownId(distinctId)}</Mono>
				</OneLine>
			</Button>
			{state === "nobody" && (
				<Text variant="small" tone="muted">
					No person: an anonymous visitor
				</Text>
			)}
			{state === "failed" && (
				<Text variant="small" tone="muted">
					Couldn't look them up
				</Text>
			)}
		</Stack>
	);
}
