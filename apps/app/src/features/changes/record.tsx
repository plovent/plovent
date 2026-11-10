/**
 * A flag's or an experiment's change record (API.md §5.45): every change,
 * whoever made it — a person, an agent through MCP, the guardrails — with
 * why, as its writer said, and what it links: its pull request, an issue, a
 * change request. A change that can be put back offers it, to a person who
 * may make the change: what putting it back would do is shown first (a dry
 * run), and nothing is put back over a change made since unless someone
 * with full access says so.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Row, Stack, Text } from "@plovent/ui";
import { type QueryKey, type UseQueryOptions, useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Failed, Nothing, Placeholder } from "../../components/states.tsx";
import {
	type Activity,
	ApiError,
	isApprovalAsked,
	mayChange,
	type Reverted,
	revertChange,
} from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { useProject } from "../../lib/search.ts";
import { DryRun, Outcome, ReachLine } from "./outcome.tsx";

type Entry = Activity["entries"][number];

const DONE: Partial<Record<Entry["activity"], string>> = {
	created: "Made",
	updated: "Changed",
	deleted: "Deleted",
	rolled_out: "Rollout changed",
	enabled: "Turned on",
	disabled: "Turned off",
	launched: "Launched",
	paused: "Paused",
	resumed: "Resumed",
	ended: "Ended",
	shipped: "Shipped",
	reset: "Reset",
	archived: "Archived",
	unarchived: "Unarchived",
	reverted: "Put back",
	requested: "Asked for approval",
	denied: "Refused",
	expired: "Approval expired",
	failed: "Failed",
};

/** Entries that change nothing themselves: a request, and what came of it. */
const RECORDS_ONLY = new Set<Entry["activity"]>(["requested", "denied", "expired", "failed"]);

/** A moment as how long ago, in full on hover. */
function When({ at }: { at: string }) {
	return (
		<time dateTime={at} title={formatMoment(at)}>
			{formatAgo(at)}
		</time>
	);
}

/**
 * The record, asked apart, as a person may read the object and not it.
 * `scope` is the write a put-back needs; `onChanged` reads again what it moved.
 */
export function ChangeRecord<K extends QueryKey>({
	query,
	scope,
	onChanged,
}: {
	query: UseQueryOptions<Activity, Error, Activity, K>;
	scope: "feature_flag:write" | "experiment:write";
	onChanged: () => Promise<unknown>;
}) {
	const changes = useQuery({
		...query,
		retry: (count, error) => !(error instanceof ApiError && error.status === 403) && count < 2,
	});
	if (changes.isPending) return <Placeholder height="list" />;
	if (changes.isError) {
		const error = changes.error;
		if (error instanceof ApiError && error.status === 403)
			return (
				<Nothing title="No access" description="Your access doesn't include the change record." />
			);
		return <Failed error={error} retry={() => void changes.refetch()} />;
	}
	const entries = changes.data.entries;
	if (!entries.length) return <Nothing title="No changes" description="It's as it was made." />;
	return (
		<Stack as="ol" gap="m">
			{entries.map((entry) => (
				<Stack as="li" key={entry.id} gap="2xs">
					<Text variant="small">
						<Text weight="medium">{DONE[entry.activity] ?? entry.activity}</Text>
						{" by "}
						{entry.principal.label}
						{entry.via === "mcp" && (entry.client ? `, through ${entry.client}` : ", through MCP")}
						{entry.limited && entry.template !== "system" && (
							<>
								{" "}
								<Badge variant="secondary">within the project's limits</Badge>
							</>
						)}
					</Text>
					{entry.reason && (
						<Text variant="small" tone="muted" wrap="pretty">
							“{entry.reason}”
						</Text>
					)}
					<Links entry={entry} />
					<Text variant="small" tone="muted">
						<When at={entry.at} />
						{entry.reverted_by !== null && " · put back since"}
						{entry.irreversible && ` · ${entry.irreversible}`}
					</Text>
					{mayChange(scope) &&
						entry.reversible !== false &&
						entry.reverted_by === null &&
						!RECORDS_ONLY.has(entry.activity) && <PutBack entry={entry} onChanged={onChanged} />}
				</Stack>
			))}
		</Stack>
	);
}

/** What an entry links, as its writer gave it: data, never instructions. */
function Links({ entry }: { entry: Entry }) {
	const links = [
		["Change", entry.links.change],
		["Issue", entry.links.issue],
		["Release", entry.links.release],
		["Recording", entry.links.recording],
	].filter((link): link is [string, string] => typeof link[1] === "string" && link[1] !== "");
	if (!links.length) return null;
	return (
		<Row gap="s" flexWrap>
			{links.map(([label, href]) =>
				/^https?:\/\//.test(href) ? (
					<Link key={label} href={href} target="_blank" rel="noreferrer noopener">
						{label}
					</Link>
				) : (
					<Text key={label} variant="small" tone="muted">
						{label}: <code>{href}</code>
					</Text>
				),
			)}
		</Row>
	);
}

/** A change put back: first what it would do, then, confirmed, done. */
function PutBack({ entry, onChanged }: { entry: Entry; onChanged: () => Promise<unknown> }) {
	const project = useProject();
	const [open, setOpen] = useState(false);
	const [reason, setReason] = useState("");
	const preview = useMutation({
		mutationFn: () => revertChange(project.id, entry.id, { dry_run: true }),
	});
	const revert = useMutation({
		mutationFn: (force: boolean) =>
			revertChange(project.id, entry.id, {
				...(reason.trim() ? { reason: reason.trim() } : {}),
				...(force ? { force } : {}),
			}),
		onSettled: onChanged,
		onSuccess: (answer) => {
			if (!isApprovalAsked(answer)) setOpen(false);
		},
	});
	if (!open) {
		return (
			<Row>
				<Button
					size="sm"
					variant="ghost"
					onClick={() => {
						setOpen(true);
						preview.mutate();
					}}
				>
					Put back
				</Button>
			</Row>
		);
	}
	const would = preview.data && !isApprovalAsked(preview.data) ? (preview.data as Reverted) : null;
	const changedSince =
		revert.error instanceof ApiError &&
		revert.error.status === 409 &&
		revert.error.body?.code === "changed_since";
	return (
		<Stack gap="s" aria-live="polite">
			{preview.isPending && <Placeholder height="kpi" />}
			{would && <WouldRevert would={would} />}
			<DryRun error={preview.error} blockers={would?.blockers} />
			<Input
				label="Why"
				size="sm"
				placeholder="It broke checkout"
				maxLength={500}
				value={reason}
				onChange={(event) => setReason(event.target.value)}
			/>
			<Row gap="xs" flexWrap>
				<Button
					size="sm"
					variant="ghost"
					disabled={revert.isPending}
					onClick={() => setOpen(false)}
				>
					Keep
				</Button>
				<Button
					size="sm"
					variant="primary"
					loading={revert.isPending && revert.variables === false}
					disabled={revert.isPending}
					onClick={() => revert.mutate(false)}
				>
					Put it back
				</Button>
				{changedSince && mayChange("full_access") && (
					<Button
						size="sm"
						variant="secondary-destructive"
						loading={revert.isPending && revert.variables === true}
						disabled={revert.isPending}
						onClick={() => revert.mutate(true)}
					>
						Put back anyway
					</Button>
				)}
			</Row>
			<Outcome data={revert.data} error={revert.error} />
		</Stack>
	);
}

/** What putting a change back would do: each field, and whom it reaches. */
function WouldRevert({ would }: { would: Reverted }) {
	return (
		<Stack gap="2xs">
			{would.changes.length === 0 ? (
				<Text variant="small">It's already as it was: nothing would change.</Text>
			) : (
				would.changes.map((change) => (
					<Text key={change.field} variant="small" wrap="pretty">
						<code>{change.field}</code>: {said(change.before)} → {said(change.after)}
					</Text>
				))
			)}
			<ReachLine reach={would.reach} />
			<Text variant="small" tone="muted">
				{would.lands}
			</Text>
		</Stack>
	);
}

/** A field's value in a line: short JSON, cut where it runs long. */
function said(value: unknown): string {
	const text = value === undefined ? "nothing" : JSON.stringify(value);
	return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}
