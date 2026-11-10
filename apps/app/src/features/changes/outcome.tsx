/**
 * What a change to a flag or an experiment answered, said plainly: made;
 * held for a person to approve (202, API.md §5.45), with where they do;
 * or refused, in the API's own words, with every blocker the project's
 * agent policy names, in the order to clear them, and what lifts each.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Stack, Text } from "@plovent/ui";

import { ApiError, isApprovalAsked } from "../../lib/api.ts";
import { formatCount, formatMoment } from "../../lib/format.ts";
import { Approval } from "../errors/issue-actions.tsx";

/** One way the agent policy holds a write, as a refusal lists them. */
interface Blocker {
	code: string;
	detail: string;
	approvable: boolean;
	retry_at?: string;
}

/** The answer of a change, or its failure: nothing where it was simply made. */
export function Outcome({
	data,
	error,
	conflict = "Someone changed this since you opened it. It's shown as it is now: try again.",
}: {
	data?: unknown;
	error?: Error | null;
	/** What a 409 says, where the page reads the object again. */
	conflict?: string;
}) {
	if (isApprovalAsked(data)) return <Approval asked={data} />;
	if (error) return <Refused error={error} conflict={conflict} />;
	return null;
}

/** A refusal: the API's detail as it says it, and every blocker past the first. */
export function Refused({ error, conflict }: { error: Error; conflict?: string }) {
	const body = error instanceof ApiError ? error.body : null;
	const blockers = (body?.blockers ?? []) as Blocker[];
	const stale = error instanceof ApiError && error.status === 409 && body?.code !== "changed_since";
	return (
		<Banner
			variant="error"
			title="Not changed"
			description={
				<Stack gap="xs">
					<Text variant="small" wrap="pretty">
						{stale && conflict ? `${conflict} ` : ""}
						{error.message}
					</Text>
					{blockers.length > 1 && <Blockers blockers={blockers} />}
				</Stack>
			}
		/>
	);
}

/** What holds a write, each with what lifts it: a person's approval, time, or neither. */
export function Blockers({ blockers }: { blockers: readonly Blocker[] }) {
	return (
		<Stack as="ol" gap="2xs">
			{blockers.map((blocker) => (
				<Stack as="li" key={blocker.code} gap="2xs">
					<Text variant="small" wrap="pretty">
						{blocker.detail}
					</Text>
					{(blocker.retry_at || blocker.approvable) && (
						<Text variant="small" tone="muted">
							{blocker.retry_at
								? `Lifts ${formatMoment(blocker.retry_at)}.`
								: "A person with full access can approve it."}
						</Text>
					)}
				</Stack>
			))}
		</Stack>
	);
}

/** Whom a write reaches, as a dry run counts it (API.md §5.45): now, and after. */
export function ReachLine({ reach }: { reach: unknown }) {
	if (!reach || typeof reach !== "object") return null;
	const counted = reach as
		| { available: true; before: number; after: number; total: number }
		| { available: false; detail: string };
	if (!counted.available) {
		return (
			<Text variant="small" tone="muted" wrap="pretty">
				Whom it reaches couldn't be counted: {counted.detail}
			</Text>
		);
	}
	return (
		<Text variant="small" wrap="pretty">
			Reaches {formatCount(counted.before)} of {formatCount(counted.total)} people now,{" "}
			<Text as="span" weight="medium" variant="small">
				{formatCount(counted.after)}
			</Text>{" "}
			after, as the persons table counts them.
		</Text>
	);
}

/** A dry run's blockers, where the write would be held: none where it would be made. */
export function DryRun({ error, blockers }: { error?: Error | null; blockers?: unknown }) {
	const body = error instanceof ApiError ? error.body : null;
	const held = (body?.blockers ?? blockers ?? []) as Blocker[];
	if (error && held.length === 0) return <Refused error={error} />;
	if (held.length === 0) return null;
	return (
		<Banner
			variant={body?.asks_person ? "default" : "error"}
			title={body?.asks_person ? "It would wait for approval" : "It would be refused"}
			description={<Blockers blockers={held} />}
		/>
	);
}
