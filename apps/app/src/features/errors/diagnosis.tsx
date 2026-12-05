/**
 * An issue's AI diagnosis (API.md §5.22): what happened, its likely cause,
 * who it reaches and the next step, as a model wrote them from everything
 * Plovent knows of the issue. Labelled as a model's, a hypothesis to check.
 *
 * In three parts, so it can sit anywhere an issue is shown: `useDiagnosis`
 * and `useAskDiagnosis`, the query (asked again while one is being written)
 * and the ask; `DiagnosisView`, what one says, given it; and
 * `DiagnosisCard`, the two together in a card, as the issue page shows it.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { ArrowClockwiseIcon, SparkleIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Card, Facts } from "../../components/cards.tsx";
import { askDiagnosis, type IssueDiagnosis } from "../../lib/api.ts";
import { formatAgo } from "../../lib/format.ts";
import { diagnosis } from "../../lib/queries.ts";

/** An issue's diagnosis: undefined while first asked, null where none was written. */
export function useDiagnosis(project: string, issue: string) {
	return useQuery(diagnosis(project, issue));
}

/** Asks for the issue to be diagnosed again; the query follows it as it is written. */
export function useAskDiagnosis(project: string, issue: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () => askDiagnosis(project, issue),
		onSuccess: (running) => {
			queryClient.setQueryData(diagnosis(project, issue).queryKey, running);
		},
	});
}

/** What the model read, as a person says it. */
const SOURCES: Record<string, string> = {
	issue: "the issue",
	exception: "the exception",
	stack: "its stack",
	release: "the release",
	incident: "the incident",
	recording: "the recording",
	server_occurrences: "the Worker's errors",
	worker_logs: "the Worker's logs",
	worker_traces: "the Worker's traces",
};

const readList = (items: readonly string[]) =>
	items.length <= 1
		? (items[0] ?? "")
		: `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/** What a diagnosis says, given one: none written, being written, written, or why it failed. */
export function DiagnosisView({
	diagnosis: shown,
	onAsk,
	asking,
	error,
}: {
	diagnosis: IssueDiagnosis | null;
	/** Ask for another: none offered without it. */
	onAsk?: () => void;
	asking?: boolean;
	error?: string | null;
}) {
	const ask = onAsk ? (
		<Row>
			<Button
				size="sm"
				variant="secondary"
				icon={shown ? <ArrowClockwiseIcon /> : <SparkleIcon />}
				loading={asking}
				disabled={asking || shown?.state === "running"}
				onClick={onAsk}
			>
				{shown ? "Diagnose again" : "Diagnose"}
			</Button>
		</Row>
	) : null;
	const failed = error ? (
		<Text variant="small" tone="muted">
			{error}
		</Text>
	) : null;

	if (!shown) {
		return (
			<Stack gap="s">
				<Text variant="small" tone="muted">
					Not diagnosed yet. A diagnosis is written when an alert of the site's own code opens an
					incident, or when asked.
				</Text>
				{ask}
				{failed}
			</Stack>
		);
	}
	if (shown.state === "running") {
		return (
			<Stack gap="s" aria-live="polite">
				<Text variant="small" tone="muted">
					Reading the exception, its stack, the recording and the Worker's logs…
				</Text>
			</Stack>
		);
	}
	if (shown.state === "failed" || !shown.summary) {
		return (
			<Stack gap="s">
				<Text variant="small" tone="muted">
					The last diagnosis failed: {shown.reason ?? "no reason given"}.
				</Text>
				{ask}
				{failed}
			</Stack>
		);
	}
	const read = shown.sources.map((source) => SOURCES[source] ?? source);
	return (
		<Stack gap="m">
			<Facts
				prose
				facts={[
					{ label: "What happened", value: shown.summary.what_happened },
					{ label: "Likely cause", value: shown.summary.likely_cause },
					{ label: "Who it affects", value: shown.summary.who_is_affected },
					{ label: "Next step", value: shown.summary.suggested_next_step },
				]}
			/>
			<Text variant="small" tone="muted">
				Written by {shown.model}
				{shown.finished_at ? ` ${formatAgo(shown.finished_at)}` : ""}
				{read.length > 0 ? ` from ${readList(read)}` : ""}. A model's reading: check it before
				acting on it.
			</Text>
			{ask}
			{failed}
		</Stack>
	);
}

/** The issue's diagnosis in a card, with a way to ask for another. */
export function DiagnosisCard({ project, issue }: { project: string; issue: string }) {
	const { data, error } = useDiagnosis(project, issue);
	const asked = useAskDiagnosis(project, issue);
	return (
		<Card
			title="Diagnosis"
			aside={
				<Badge variant="secondary">
					<SparkleIcon /> AI
				</Badge>
			}
		>
			{data === undefined ? (
				<Text variant="small" tone="muted">
					{error ? error.message : "Loading…"}
				</Text>
			) : (
				<DiagnosisView
					diagnosis={data}
					onAsk={() => asked.mutate()}
					asking={asked.isPending}
					error={asked.error?.message ?? null}
				/>
			)}
		</Card>
	);
}
