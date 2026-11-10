/**
 * What guards a flag's or an experiment's widening, and how its last check
 * stood (API.md §5.45): the experiment's secondary metrics, exceptions per
 * exposed person, and insight alerts named for it, each judged as each
 * widening is watched; what they can't see, said plainly; and whether this
 * deployment checks them at all. A person who may change the object sets
 * its own: exceptions on or off, whose widenings are watched, and alerts by
 * id. Taking a guardrail away is a person's with full access, as the
 * project's agent policy holds anyone else to adding.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Row, Stack, Text } from "@plovent/ui";
import { type QueryKey, type UseQueryOptions, useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Facts } from "../../components/cards.tsx";
import { Failed, Nothing, Placeholder } from "../../components/states.tsx";
import { ApiError, type Guardrails, type GuardrailsSet, mayChange } from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { Outcome } from "./outcome.tsx";

const WATCH: Record<
	string,
	{ label: string; variant: "info" | "success" | "error" | "secondary" | "warning" }
> = {
	watching: { label: "Watching", variant: "info" },
	cleared: { label: "Cleared", variant: "success" },
	rolled_back: { label: "Rolled back", variant: "error" },
	stopped: { label: "Stopped", variant: "secondary" },
	unwatched: { label: "Not checked", variant: "warning" },
};

const VERDICT: Record<string, string> = {
	breach: "Breached",
	clear: "Clear",
	insufficient: "Too few yet",
	failed: "Couldn't check",
};

/** A check's verdict on one guardrail, as the watch keeps it. */
interface Verdict {
	name: string;
	verdict: string;
	detail: string;
	warning?: string;
}

/** A setting as the form offers it: the project's, or this object's own. */
type Choice = "project" | "on" | "off";
const choiceOf = (value: boolean | null): Choice =>
	value === null ? "project" : value ? "on" : "off";
const valueOfChoice = (choice: Choice): boolean | null =>
	choice === "project" ? null : choice === "on";

export function GuardrailsPanel<K extends QueryKey>({
	query,
	scope,
	set,
	onChanged,
}: {
	query: UseQueryOptions<Guardrails, Error, Guardrails, K>;
	scope: "feature_flag:write" | "experiment:write";
	set: (change: GuardrailsSet) => Promise<unknown>;
	onChanged: () => Promise<unknown>;
}) {
	const guardrails = useQuery({
		...query,
		retry: (count, error) => !(error instanceof ApiError && error.status === 403) && count < 2,
	});
	const [editing, setEditing] = useState(false);
	if (guardrails.isPending) return <Placeholder height="list" />;
	if (guardrails.isError) {
		if (guardrails.error instanceof ApiError && guardrails.error.status === 403)
			return (
				<Nothing title="No access" description="Your access doesn't include its guardrails." />
			);
		return <Failed error={guardrails.error} retry={() => void guardrails.refetch()} />;
	}
	const { effective, warnings, checks_run, watch, config } = guardrails.data;
	const watched = [
		effective.watches.limited && "agents and anyone without full access",
		effective.watches.full_access && "people with full access",
	].filter(Boolean);
	return (
		<Stack gap="m">
			{!checks_run && (
				<Banner
					variant="alert"
					title="Not checked here"
					description="This deployment runs no guardrail checks: nothing rolls back on its own, and judging a widening is yours."
				/>
			)}
			{warnings.map((warning) => (
				<Banner key={warning} variant="alert" title="What it can't see" description={warning} />
			))}
			<Facts
				facts={[
					{
						label: "Watches widenings by",
						value: watched.length ? watched.join(", and ") : "Nobody: off",
					},
					{
						label: "Exceptions per person",
						value: effective.exceptions ? "Guarded" : "Not guarded",
					},
					{
						label: "Metrics",
						value: effective.metrics.length
							? effective.metrics.map((metric) => `${metric.name} (${metric.goal})`).join(", ")
							: "None",
					},
					{
						label: "Alerts",
						value: effective.alerts.length ? effective.alerts.join(", ") : "None",
					},
				]}
			/>
			{watch ? (
				<Watch watch={watch} />
			) : (
				<Text variant="small" tone="muted">
					No widening watched yet.
				</Text>
			)}
			{mayChange(scope) &&
				(editing ? (
					<SetGuardrails
						config={config}
						set={set}
						onDone={async () => {
							setEditing(false);
							await onChanged();
						}}
					/>
				) : (
					<Row>
						<Button size="sm" variant="secondary" onClick={() => setEditing(true)}>
							Change guardrails
						</Button>
					</Row>
				))}
		</Stack>
	);
}

/** The latest widening's watch: its status, its last check's verdicts, and its rollback. */
function Watch({ watch }: { watch: Guardrails["watch"] & object }) {
	const shown = WATCH[watch.status] ?? { label: watch.status, variant: "secondary" as const };
	const last = (watch as { last_check?: { at: string; guardrails: Verdict[] } | null }).last_check;
	const rollback = (watch as { rollback?: { at: string; breach: Verdict } | null }).rollback;
	const next = (watch as { next_check_at?: string | null }).next_check_at;
	const reason = (watch as { reason?: string | null }).reason;
	return (
		<Stack gap="xs">
			<Row gap="xs" alignItems="center" flexWrap>
				<Badge variant={shown.variant}>{shown.label}</Badge>
				{last && (
					<Text variant="small" tone="muted">
						last checked <time dateTime={last.at}>{formatAgo(last.at)}</time>
					</Text>
				)}
				{next && (
					<Text variant="small" tone="muted">
						· next <time dateTime={next}>{formatMoment(next)}</time>
					</Text>
				)}
			</Row>
			{reason && (
				<Text variant="small" tone="muted" wrap="pretty">
					{reason}
				</Text>
			)}
			{rollback && (
				<Banner
					variant="error"
					title={`Rolled back ${formatAgo(rollback.at)}: ${rollback.breach.name}`}
					description={rollback.breach.detail}
				/>
			)}
			{last && (
				<Stack as="ul" gap="xs">
					{last.guardrails.map((one) => (
						<Stack as="li" key={`${one.name}-${one.verdict}`} gap="2xs">
							<Text variant="small">
								<Text weight="medium">{one.name}</Text>: {VERDICT[one.verdict] ?? one.verdict}
							</Text>
							<Text variant="small" tone="muted" wrap="pretty">
								{one.detail}
							</Text>
							{one.warning && (
								<Text variant="small" tone="muted" wrap="pretty">
									{one.warning}
								</Text>
							)}
						</Stack>
					))}
				</Stack>
			)}
		</Stack>
	);
}

const CHOICES = [
	{ value: "project", label: "As the project says" },
	{ value: "on", label: "On" },
	{ value: "off", label: "Off" },
] as const;

function ChoiceSelect({
	label,
	value,
	onChange,
}: {
	label: string;
	value: Choice;
	onChange: (choice: Choice) => void;
}) {
	return (
		<Select
			label={label}
			size="sm"
			value={value}
			onValueChange={(next) => {
				if (next === "project" || next === "on" || next === "off") onChange(next);
			}}
			items={CHOICES.map(({ value: v, label: l }) => ({ value: v, label: l }))}
		>
			{CHOICES.map((choice) => (
				<Select.Option key={choice.value} value={choice.value}>
					{choice.label}
				</Select.Option>
			))}
		</Select>
	);
}

/** Its own guardrails, each sent replacing its own. */
function SetGuardrails({
	config,
	set,
	onDone,
}: {
	config: Guardrails["config"];
	set: (change: GuardrailsSet) => Promise<unknown>;
	onDone: () => Promise<unknown>;
}) {
	const [enabled, setEnabled] = useState(choiceOf(config.enabled));
	const [exceptions, setExceptions] = useState(choiceOf(config.exceptions));
	const [alerts, setAlerts] = useState(config.alerts.join(", "));
	const save = useMutation({
		mutationFn: () =>
			set({
				enabled: valueOfChoice(enabled),
				exceptions: valueOfChoice(exceptions),
				alerts: alerts
					.split(",")
					.map((one) => one.trim())
					.filter(Boolean),
			}),
		onSuccess: async (answer) => {
			if (!(answer && typeof answer === "object" && "approval_required" in answer)) await onDone();
		},
	});
	return (
		<Stack gap="s">
			<Row gap="s" flexWrap alignItems="end">
				<ChoiceSelect label="Watch every widening" value={enabled} onChange={setEnabled} />
				<ChoiceSelect label="Exceptions per person" value={exceptions} onChange={setExceptions} />
			</Row>
			<Input
				label="Insight alerts, by id"
				description="Comma-separated. A firing alert since a widening began rolls it back."
				size="sm"
				value={alerts}
				onChange={(event) => setAlerts(event.target.value)}
			/>
			<Row gap="xs">
				<Button size="sm" variant="ghost" disabled={save.isPending} onClick={() => void onDone()}>
					Cancel
				</Button>
				<Button size="sm" variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
					Save guardrails
				</Button>
			</Row>
			<Outcome data={save.data} error={save.error} />
		</Stack>
	);
}
