/**
 * A rollout widened or narrowed, one rule's share and nothing else, by the
 * route the agent loop uses (API.md §5.45): the ladder's rungs offered, the
 * next one marked, any share typed; what it would do shown first, as a dry
 * run — whom it reaches now and after, and every blocker the project's
 * agent policy would raise — and then made. Narrowing never waits; widening
 * is judged against the ladder, the ceiling, the dwell and the last
 * guardrail check wherever the person has no full access.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { type Changed, type FlagWritten, isApprovalAsked } from "../../lib/api.ts";
import { DryRun, Outcome, ReachLine } from "./outcome.tsx";

/** The ladder the project's agent policy widens by, unless it says another. */
export const DEFAULT_LADDER = [1, 5, 10, 25, 50, 100];

const PERCENT = /^(100(\.0{1,2})?|\d{1,2}(\.\d{1,2})?)$/;

export function RolloutControl({
	current,
	ladder = DEFAULT_LADDER,
	ceiling,
	send,
	onChanged,
}: {
	current: number;
	ladder?: readonly number[];
	/** How far the person may widen on their own, where the policy holds them. */
	ceiling?: number | undefined;
	send: (
		share: number,
		reason: string | undefined,
		dryRun: boolean,
	) => Promise<Changed<FlagWritten>>;
	onChanged: () => Promise<unknown>;
}) {
	const next = ladder.find((rung) => rung > current);
	const [typed, setTyped] = useState(String(next ?? current));
	const [reason, setReason] = useState("");
	const share = Number(typed.trim());
	const valid = PERCENT.test(typed.trim());
	const why = reason.trim() || undefined;
	const preview = useMutation({ mutationFn: () => send(share, why, true) });
	const apply = useMutation({
		mutationFn: () => send(share, why, false),
		onSettled: onChanged,
		onSuccess: () => preview.reset(),
	});
	const choose = (value: number) => {
		setTyped(String(value));
		preview.reset();
		apply.reset();
	};
	const would =
		preview.data && !isApprovalAsked(preview.data) ? (preview.data as FlagWritten) : null;
	return (
		<Stack gap="s">
			<Row gap="xs" flexWrap alignItems="center">
				{[0, ...ladder].map((rung) => (
					<Button
						key={rung}
						size="sm"
						variant={String(rung) === typed.trim() ? "primary" : "secondary"}
						aria-pressed={String(rung) === typed.trim()}
						onClick={() => choose(rung)}
					>
						{rung}%{rung === next ? " · next rung" : ""}
					</Button>
				))}
			</Row>
			<Row gap="s" flexWrap alignItems="end">
				<Input
					label="Share"
					size="sm"
					inputMode="decimal"
					value={typed}
					onChange={(event) => {
						setTyped(event.target.value);
						preview.reset();
					}}
					error={valid ? undefined : "0 to 100, at most two decimals"}
				/>
				<Input
					label="Why"
					size="sm"
					placeholder="Errors are flat at 1%: the next rung"
					maxLength={500}
					value={reason}
					onChange={(event) => setReason(event.target.value)}
				/>
			</Row>
			<Text variant="small" tone="muted" wrap="pretty">
				Now {current}%.
				{ceiling !== undefined && ceiling < 100
					? ` Past ${ceiling}% the project asks someone with full access.`
					: ""}
			</Text>
			<Row gap="xs">
				<Button
					size="sm"
					variant="secondary"
					disabled={!valid || share === current}
					loading={preview.isPending}
					onClick={() => preview.mutate()}
				>
					See what it would do
				</Button>
				<Button
					size="sm"
					variant="primary"
					disabled={!valid || share === current}
					loading={apply.isPending}
					onClick={() => apply.mutate()}
				>
					{share > current ? "Widen" : "Narrow"} to {valid ? `${share}%` : "…"}
				</Button>
			</Row>
			{would && (
				<Stack gap="2xs" aria-live="polite">
					<Text variant="small">
						{would.exposure === "increase"
							? "It would reach more people."
							: would.exposure === "decrease"
								? "It would reach fewer people."
								: "Nobody new would see it."}
					</Text>
					<ReachLine reach={would.reach} />
				</Stack>
			)}
			<DryRun error={preview.error} blockers={would?.blockers} />
			{isApprovalAsked(preview.data) && <Outcome data={preview.data} />}
			<Outcome data={apply.data} error={apply.error} />
			{apply.data && !isApprovalAsked(apply.data) && (
				<Text variant="small" tone="muted">
					Done: flag evaluation sees it within 30 seconds.
				</Text>
			)}
		</Stack>
	);
}
