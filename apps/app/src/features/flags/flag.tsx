/**
 * One flag: its rules in order, as it decides, what it returns otherwise,
 * and every change to it, whoever made it, an agent's with its reason
 * (API.md §5.45). A person who may change flags does here what an agent
 * does through the API (the `running-measured-changes` skill): turns it on
 * or off, widens or narrows a rule's share one rung at a time, seeing what
 * that would do first, sets its guardrails, puts a change back, changes it
 * whole or deletes it; and someone with full access decides what the
 * project's agent policy held for them. Without full access, the policy
 * holds the person as it holds an agent: a change past it waits for
 * approval, and says so.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Switch } from "@cloudflare/kumo/components/switch";
import { FlaskIcon, PencilSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import {
	useMutation,
	useMutationState,
	useQuery,
	useQueryClient,
	useSuspenseQuery,
} from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Card, Facts } from "../../components/cards.tsx";
import { SearchLink } from "../../components/form-parts.tsx";
import { Principal } from "../../components/principal.tsx";
import { DetailPlaceholder } from "../../components/list-tools.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked } from "../../components/states.tsx";
import {
	ApiError,
	deleteFlag,
	type FlagObject,
	isApprovalAsked,
	mayChange,
	rolloutFlag,
	setFlagGuardrails,
	toggleFlag,
	updateFlag,
} from "../../lib/api.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import {
	experiments as experimentsQuery,
	flag as flagQuery,
	flagChanges,
	flagGuards,
	writes,
} from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { GuardrailsPanel } from "../changes/guardrails.tsx";
import { Outcome } from "../changes/outcome.tsx";
import { ChangeRecord } from "../changes/record.tsx";
import { PendingRequests } from "../changes/requests.tsx";
import { RolloutControl } from "../changes/rollout.tsx";
import { draftOf, flagChangeOf, type FlagDraft, type Problems } from "./draft.ts";
import { FlagForm } from "./flag-form.tsx";
import { PreviewLink } from "./preview.tsx";
import { experimentReading, type Rule, valueOf, whatOf, whoOf } from "./rules.ts";

const route = getRouteApi("/flags/$key");

const UP = { href: "/flags", label: "Flags" };

const RUNTIMES = { all: "Browser and server", client: "Browser only", server: "Server only" };

export function Flag() {
	const { key } = route.useParams();
	return (
		<Asked above={<PageHeader title={key} up={UP} />} fallback={<DetailPlaceholder />}>
			<FlagShown flagKey={key} />
		</Asked>
	);
}

/** Reads again everything a change to the flag can move. */
function useReread(key: string) {
	const project = useProject();
	const queryClient = useQueryClient();
	return () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: flagQuery(project.id, key).queryKey }),
			queryClient.invalidateQueries({ queryKey: flagChanges(project.id, key).queryKey }),
			queryClient.invalidateQueries({ queryKey: flagGuards(project.id, key).queryKey }),
			queryClient.invalidateQueries({ queryKey: ["flags", project.id], exact: true }),
			queryClient.invalidateQueries({ queryKey: ["approvals", project.id] }),
		]);
}

function FlagShown({ flagKey }: { flagKey: string }) {
	const project = useProject();
	const { data: flag } = useSuspenseQuery(flagQuery(project.id, flagKey));
	const reread = useReread(flag.key);
	const [editing, setEditing] = useState(false);
	const rules = flag.filters.rules as Rule[];
	const changes = mayChange("feature_flag:write");
	// The experiments reading its split rules, where it has one and the person may read them.
	const { data: experiments = [] } = useQuery({
		...experimentsQuery(project.id),
		enabled: rules.some((rule) => rule.rule_type === "experiment"),
		retry: false,
	});
	return (
		<>
			<PageHeader title={flag.key} up={UP} description={flag.name || undefined}>
				{changes ? (
					<OnOff flag={flag} />
				) : (
					<Badge variant={flag.active ? "success" : "secondary"}>
						{flag.active ? "On" : "Off"}
					</Badge>
				)}
			</PageHeader>
			<PageBody>
				<PendingRequests scope="FeatureFlag" item={String(flag.id)} onDecided={reread} />
				{editing ? (
					<Card title="Change it" wide>
						<EditFlag flag={flag} onDone={() => setEditing(false)} />
					</Card>
				) : (
					<Card
						title="Rules"
						wide
						aside={
							changes && (
								<Row gap="xs">
									<Button
										size="sm"
										variant="secondary"
										icon={<PencilSimpleIcon />}
										onClick={() => setEditing(true)}
									>
										Change it
									</Button>
								</Row>
							)
						}
					>
						<Stack gap="m">
							<Toggled flagKey={flag.key} />
							{!flag.active && (
								<Text variant="small" tone="muted">
									Off: everyone gets {valueOf(flag.filters.default_value)}, whatever the rules say.
								</Text>
							)}
							{rules.length === 0 ? (
								<Text variant="small">No rules: everyone gets the default.</Text>
							) : (
								<Stack as="ol" gap="s">
									{rules.map((rule, index) => {
										// By the rule it reads, not the rule's own number: no link where none reads it.
										const reading =
											rule.rule_type === "experiment"
												? experimentReading(rule, flag.key, experiments)
												: undefined;
										return (
											<Stack as="li" key={rule.id} gap="2xs">
												<Text variant="small" tone="muted">
													{index === 0 ? "First" : "Then"}
												</Text>
												<Text weight="medium">{whoOf(rule)}</Text>
												<Text variant="small">
													{whatOf(rule)}
													{reading && (
														<>
															{" · "}
															<Link href={`/experiments/${reading.id}`}>See the experiment</Link>
														</>
													)}
												</Text>
											</Stack>
										);
									})}
									<Stack as="li" gap="2xs">
										<Text variant="small" tone="muted">
											Anyone else
										</Text>
										<Text variant="small">gets {valueOf(flag.filters.default_value)}</Text>
									</Stack>
								</Stack>
							)}
						</Stack>
					</Card>
				)}
				{changes && <Rollouts flag={flag} rules={rules} onChanged={reread} />}
				{previewable(rules).length > 0 && (
					<Card title="Preview" wide>
						<PreviewLink flagKey={flag.key} variants={previewable(rules)} onMade={reread} />
					</Card>
				)}
				<Card title="Guardrails">
					<GuardrailsPanel
						query={flagGuards(project.id, flag.key)}
						scope="feature_flag:write"
						set={(change) => setFlagGuardrails(project.id, flag.key, change)}
						onChanged={reread}
					/>
				</Card>
				<Card title="About">
					<Stack gap="m">
						<Facts
							facts={[
								{ label: "Returns", value: flag.filters.return_type },
								{ label: "Evaluated in", value: RUNTIMES[flag.evaluation_runtime] },
								{ label: "Version", value: flag.version },
								{ label: "Made", value: <When at={flag.created_at} /> },
								{ label: "Changed", value: <When at={flag.updated_at} /> },
								{
									label: "Made by",
									value: <Principal project={project.id} id={flag.created_by} />,
								},
							]}
						/>
						{mayChange("experiment:write") && (
							<Row>
								<SearchLink to="/experiments" search={{ new: true, flag: flag.key }}>
									<FlaskIcon aria-hidden /> Measure it with an experiment
								</SearchLink>
							</Row>
						)}
						{changes && <DeleteFlag flag={flag} />}
					</Stack>
				</Card>
				<Card title="Changes" wide>
					<ChangeRecord
						query={flagChanges(project.id, flag.key)}
						scope="feature_flag:write"
						onChanged={reread}
					/>
				</Card>
			</PageBody>
		</>
	);
}

/**
 * Each rule with a share, widened or narrowed by the rollout route, as an
 * agent widens it: the project's ladder offered where its policy holds the
 * person, a dry run first.
 */
function Rollouts({
	flag,
	rules,
	onChanged,
}: {
	flag: FlagObject;
	rules: Rule[];
	onChanged: () => Promise<unknown>;
}) {
	const project = useProject();
	const { data: held } = useQuery({ ...writes(project.id), retry: false });
	const shared = rules.filter(
		(rule): rule is Exclude<Rule, { rule_type: "targeted_release" }> =>
			rule.rule_type !== "targeted_release",
	);
	return (
		<Card title="Rollout" wide>
			{shared.length === 0 ? (
				<Text variant="small" tone="muted" wrap="pretty">
					No rule gives a share of people: change it to add one, at the ladder's first rung or at 0%
					to deploy dark.
				</Text>
			) : (
				<Stack gap="l">
					{!flag.active && (
						<Text variant="small" tone="muted">
							It's off: a share set now reaches people once it's turned on.
						</Text>
					)}
					{shared.map((rule) => (
						<Stack key={rule.id} gap="xs">
							{shared.length > 1 && (
								<Text weight="medium" variant="small">
									{whoOf(rule)}: {whatOf(rule)}
								</Text>
							)}
							<RolloutControl
								current={rule.rollout_percentage}
								ladder={held?.rollout?.ladder}
								ceiling={held?.rollout?.ceiling}
								onChanged={onChanged}
								send={(share, reason, dryRun) =>
									rolloutFlag(project.id, flag.key, {
										rollout_percentage: share,
										...(shared.length > 1 ? { rule_id: rule.id } : {}),
										expected_version: flag.version,
										...(reason ? { reason } : {}),
										...(dryRun ? { dry_run: true } : {}),
									})
								}
							/>
						</Stack>
					))}
				</Stack>
			)}
		</Card>
	);
}

/**
 * The flag changed whole, from what the form read: its draft is kept with
 * the version it was made from, so a change since is a conflict, not a lost
 * edit, however often the page reads the flag again (after a refusal, a
 * rollout, an approval). The form says when the flag changed under it, and
 * starts again from the flag as it is now where asked.
 */
function EditFlag({ flag, onDone }: { flag: FlagObject; onDone: () => void }) {
	const project = useProject();
	const reread = useReread(flag.key);
	const [draft, setDraft] = useState<FlagDraft>(() => draftOf(flag));
	// The version the draft was made from: the page's own is newer once it reads the flag again.
	const [version, setVersion] = useState(flag.version);
	const [shown, setShown] = useState<Problems>({});
	const save = useMutation({
		mutationFn: (change: ReturnType<typeof flagChangeOf>["change"]) =>
			updateFlag(project.id, flag.key, change),
		onSettled: reread,
		onSuccess: (answer) => {
			if (!isApprovalAsked(answer)) onDone();
		},
	});
	const submit = () => {
		const { change, problems } = flagChangeOf(draft, version);
		setShown(problems);
		if (Object.keys(problems).length === 0) save.mutate(change);
	};
	const startAgain = () => {
		setDraft(draftOf(flag));
		setVersion(flag.version);
		setShown({});
		save.reset();
	};
	return (
		<FlagForm draft={draft} onChange={setDraft} problems={shown} making={false}>
			<Stack gap="s">
				{flag.version !== version && (
					<Banner
						variant="alert"
						title="It changed since you opened this"
						description="Saving this is refused rather than undoing that change. Start again from the flag as it is now: what you changed here is lost."
						action={<Banner.Action onClick={startAgain}>Start again</Banner.Action>}
					/>
				)}
				<Row gap="xs">
					<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onDone}>
						Cancel
					</Button>
					<Button size="sm" variant="primary" loading={save.isPending} onClick={submit}>
						Save the flag
					</Button>
				</Row>
				{Object.keys(shown).length > 0 && (
					<Text variant="small" tone="muted">
						Some fields need a look: each says what's wrong.
					</Text>
				)}
				<Outcome
					data={save.data}
					error={save.error}
					conflict="Someone changed this flag since you opened it: start again from it as it is now, then change it again."
				/>
			</Stack>
		</FlagForm>
	);
}

/** The flag deleted, once confirmed: its key is free again, and the list is where it lands. */
function DeleteFlag({ flag }: { flag: FlagObject }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [confirming, setConfirming] = useState(false);
	const remove = useMutation({
		mutationFn: () => deleteFlag(project.id, flag.key),
		onSuccess: async (answer) => {
			if (isApprovalAsked(answer)) return;
			queryClient.removeQueries({ queryKey: flagQuery(project.id, flag.key).queryKey });
			await queryClient.invalidateQueries({ queryKey: ["flags", project.id], exact: true });
			await navigate({ to: "/flags", search: (previous) => previous });
		},
	});
	if (!confirming) {
		return (
			<Row>
				<Button
					size="sm"
					variant="secondary-destructive"
					icon={<TrashIcon />}
					onClick={() => setConfirming(true)}
				>
					Delete the flag
				</Button>
			</Row>
		);
	}
	return (
		<Stack gap="xs">
			<Text variant="small" wrap="pretty">
				Code that asks for <code>{flag.key}</code> gets its own default from then on. It can't be
				put back.
			</Text>
			<Row gap="xs">
				<Button
					size="sm"
					variant="ghost"
					disabled={remove.isPending}
					onClick={() => setConfirming(false)}
				>
					Keep it
				</Button>
				<Button
					size="sm"
					variant="destructive"
					loading={remove.isPending}
					onClick={() => remove.mutate()}
				>
					Delete {flag.key}
				</Button>
			</Row>
			<Outcome data={remove.data} error={remove.error} />
		</Stack>
	);
}

/** The key a flag's toggle is kept under, so the page's notice reads what it answered. */
const toggleKey = (project: string, key: string) => ["toggle-flag", project, key];

/**
 * The flag turned on or off, as it was when the page read it: a change since
 * is refused, and the page reads it again. The project's agent policy may
 * hold it for a person to approve, as it holds an assistant's.
 */
function OnOff({ flag }: { flag: FlagObject }) {
	const project = useProject();
	const reread = useReread(flag.key);
	const toggle = useMutation({
		mutationKey: toggleKey(project.id, flag.key),
		mutationFn: (on: boolean) => toggleFlag(project.id, flag.key, on, flag.version),
		onSettled: reread,
	});
	return (
		<Switch
			label={flag.active ? "On" : "Off"}
			checked={flag.active}
			disabled={toggle.isPending}
			transitioning={toggle.isPending}
			onCheckedChange={(on) => toggle.mutate(on)}
		/>
	);
}

/** What the last toggle answered, where it changed nothing: waiting for approval, or why not. */
function Toggled({ flagKey }: { flagKey: string }) {
	const project = useProject();
	const state = useMutationState({
		filters: { mutationKey: toggleKey(project.id, flagKey) },
		select: (mutation) => mutation.state,
	}).at(-1);
	if (!state) return null;
	if (state.status === "success" && isApprovalAsked(state.data)) {
		return <Approval asked={state.data} />;
	}
	if (state.status === "error" && state.error) {
		return (
			<Banner
				variant="error"
				title="Not changed"
				description={
					state.error instanceof ApiError && state.error.status === 409
						? "Someone changed this flag since you opened it. It's shown as it is now: try again."
						: state.error.message
				}
			/>
		);
	}
	return null;
}

/** The variants a preview link can show: each experiment rule's, a draft's too, each once. */
export function previewable(rules: Rule[]): string[] {
	const keys = rules.flatMap((rule) =>
		rule.rule_type === "experiment" ? rule.variants.map((variant) => variant.key) : [],
	);
	return [...new Set(keys)];
}

/** A moment as how long ago, in full on hover. */
function When({ at }: { at: string }) {
	return (
		<time dateTime={at} title={formatMoment(at)}>
			{formatAgo(at)}
		</time>
	);
}
