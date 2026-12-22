/**
 * What guards a flag's widening or an experiment's whole run, and how its
 * last check stood (API.md §5.45): exceptions per exposed person, an
 * experiment's primary metric against its margin, page speed where its pages
 * send web vitals, the metrics it names, its split, and insight alerts named
 * for it; the variants its guardrails cut, each restorable by a person; what
 * they can't see, said plainly; and whether this deployment checks them at
 * all. A person who may change the object sets its own: exceptions on or
 * off, whose widenings are watched, alerts by id, and an experiment's primary
 * guardrail, its margin and what its last variant's breach does. Taking a
 * guardrail away is a person's with full access, as the project's agent
 * policy holds anyone else to adding.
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
	/** A breach a person overrode: said, never acted on again. */
	acknowledged?: boolean;
}

/** A variant an experiment's guardrails cut, as its watch keeps it. */
interface Cut {
	variant: string;
	at: string;
	restored_at: string | null;
	breaches: Verdict[];
}

/** What a rollback did, in words. */
const ACTION: Record<string, string> = {
	paused: "Paused",
	turned_off: "Turned off",
	restored: "Rolled back",
	already_narrowed: "Found narrowed already",
	cut: "Cut",
	ended: "Ended, its control shipped",
};

const percent = (share: number) => `${Number((share * 100).toPrecision(3))}%`;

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
	const experiment = guardrails.data.scope === "Experiment";
	const run = experiment && effective.whole_run === true;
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
					run
						? {
								label: "Watches",
								value: "Its whole run: every test variant against its control, whoever launched it",
							}
						: {
								label: "Watches widenings by",
								value: watched.length ? watched.join(", and ") : "Nobody: off",
							},
					{
						label: "Exceptions per person",
						value: effective.exceptions ? "Guarded" : "Not guarded",
					},
					...(experiment
						? [
								{
									label: "Primary metric",
									value: effective.primary
										? `${effective.primary.name}: cut once surely ${percent(effective.primary.margin)} worse`
										: "Not guarded",
								},
								{
									label: "Page speed",
									value: effective.page_speed
										? "Guarded (largest contentful paint)"
										: "Not guarded: the project's pages send no web vitals",
								},
								{
									label: "Split",
									value: effective.srm ? "A mismatch pauses it" : "Not checked",
								},
								{
									label: "Last variant's breach",
									value:
										effective.ab_action === "rollback"
											? "Ends it, its control shipped"
											: "Pauses it",
								},
							]
						: []),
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
				<Watch
					watch={watch}
					restore={
						experiment && mayChange(scope)
							? async (variant) => {
									const answer = await set({ restore: [variant] });
									if (!(answer && typeof answer === "object" && "approval_required" in answer))
										await onChanged();
									return answer;
								}
							: undefined
					}
				/>
			) : (
				<Text variant="small" tone="muted">
					{experiment ? "Not watched yet." : "No widening watched yet."}
				</Text>
			)}
			{mayChange(scope) &&
				(editing ? (
					<SetGuardrails
						config={config}
						experiment={experiment}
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

/** The latest watch: its status, its last check's verdicts, its rollback, and the variants it cut. */
function Watch({
	watch,
	restore,
}: {
	watch: Guardrails["watch"] & object;
	/** Restores a cut variant, where the person may change it: a limited one's is asked of another. */
	restore?: ((variant: string) => Promise<unknown>) | undefined;
}) {
	const shown = WATCH[watch.status] ?? { label: watch.status, variant: "secondary" as const };
	const last = (watch as { last_check?: { at: string; guardrails: Verdict[] } | null }).last_check;
	const rollback = (
		watch as {
			rollback?: { at: string; action: string; breach: Verdict; variants?: string[] } | null;
		}
	).rollback;
	const next = (watch as { next_check_at?: string | null }).next_check_at;
	const reason = (watch as { reason?: string | null }).reason;
	// Said once: a rollback's banner has its reason, which the watch and its last check repeat.
	const said = rollback?.breach.detail;
	const cuts = ((watch as { cuts?: Cut[] }).cuts ?? []).filter((cut) => cut.restored_at === null);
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
			{reason && !(said && reason.includes(said)) && (
				<Text variant="small" tone="muted" wrap="pretty">
					{reason}
				</Text>
			)}
			{rollback && (
				<Banner
					variant="error"
					title={`${
						rollback.action === "cut"
							? `Cut ${(rollback.variants ?? []).join(", ")}`
							: (ACTION[rollback.action] ?? "Rolled back")
					} ${formatAgo(rollback.at)}: ${rollback.breach.name}`}
					description={rollback.breach.detail}
				/>
			)}
			{cuts.length > 0 && (
				<Stack as="ul" gap="xs">
					{cuts.map((cut) => (
						<CutVariant key={cut.variant} cut={cut} restore={restore} />
					))}
				</Stack>
			)}
			{last && (
				<Stack as="ul" gap="xs">
					{last.guardrails.map((one) => (
						<Stack as="li" key={`${one.name}-${one.verdict}`} gap="2xs">
							<Text variant="small">
								<Text weight="medium">{one.name}</Text>: {VERDICT[one.verdict] ?? one.verdict}
								{one.acknowledged ? ", overridden by a person" : ""}
							</Text>
							{one.detail !== said && (
								<Text variant="small" tone="muted" wrap="pretty">
									{one.detail}
								</Text>
							)}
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

/** A variant its guardrails cut: when and why, and, for a person who may, its restore. */
function CutVariant({
	cut,
	restore,
}: {
	cut: Cut;
	restore?: ((variant: string) => Promise<unknown>) | undefined;
}) {
	const restoring = useMutation({ mutationFn: () => (restore ?? (async () => null))(cut.variant) });
	return (
		<Stack as="li" gap="2xs">
			<Row gap="xs" alignItems="center" flexWrap>
				<Badge variant="error">Cut</Badge>
				<Text variant="small">
					<Text weight="medium">{cut.variant}</Text>,{" "}
					<time dateTime={cut.at}>{formatAgo(cut.at)}</time>: its share is shown the control
				</Text>
				{restore && (
					<Button
						size="sm"
						variant="secondary"
						loading={restoring.isPending}
						onClick={() => restoring.mutate()}
					>
						Restore {cut.variant}
					</Button>
				)}
			</Row>
			{cut.breaches.map((breach) => (
				<Text key={breach.name} variant="small" tone="muted" wrap="pretty">
					{breach.detail}
				</Text>
			))}
			<Outcome data={restoring.data} error={restoring.error} />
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
	experiment,
	set,
	onDone,
}: {
	config: Guardrails["config"];
	experiment: boolean;
	set: (change: GuardrailsSet) => Promise<unknown>;
	onDone: () => Promise<unknown>;
}) {
	const [enabled, setEnabled] = useState(choiceOf(config.enabled));
	const [exceptions, setExceptions] = useState(choiceOf(config.exceptions));
	const [alerts, setAlerts] = useState(config.alerts.join(", "));
	const [primary, setPrimary] = useState(choiceOf(config.primary ?? null));
	const [margin, setMargin] = useState(
		config.primary_margin === null || config.primary_margin === undefined
			? ""
			: String(Number((config.primary_margin * 100).toPrecision(3))),
	);
	const [abAction, setAbAction] = useState<"project" | "pause" | "rollback">(
		config.ab_action ?? "project",
	);
	const marginShare = margin.trim() === "" ? null : Number(margin) / 100;
	const save = useMutation({
		mutationFn: () =>
			set({
				enabled: valueOfChoice(enabled),
				exceptions: valueOfChoice(exceptions),
				alerts: alerts
					.split(",")
					.map((one) => one.trim())
					.filter(Boolean),
				...(experiment
					? {
							primary: valueOfChoice(primary),
							primary_margin:
								marginShare === null || !Number.isFinite(marginShare) ? null : marginShare,
							ab_action: abAction === "project" ? null : abAction,
						}
					: {}),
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
			{experiment && (
				<Row gap="s" flexWrap alignItems="end">
					<ChoiceSelect label="Primary metric guards it" value={primary} onChange={setPrimary} />
					<Input
						label="Its margin, %"
						description="Cut a variant once surely this much worse. Empty: the project's."
						size="sm"
						inputMode="decimal"
						value={margin}
						onChange={(event) => setMargin(event.target.value)}
					/>
					<Select
						label="Last variant's breach"
						size="sm"
						value={abAction}
						onValueChange={(next) => {
							if (next === "project" || next === "pause" || next === "rollback") setAbAction(next);
						}}
						items={[
							{ value: "project", label: "As the project says" },
							{ value: "pause", label: "Pause it" },
							{ value: "rollback", label: "End it, control shipped" },
						]}
					>
						<Select.Option value="project">As the project says</Select.Option>
						<Select.Option value="pause">Pause it</Select.Option>
						<Select.Option value="rollback">End it, control shipped</Select.Option>
					</Select>
				</Row>
			)}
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
