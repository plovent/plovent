/**
 * The Alerts page's Errors tab (API.md §5.22): where error tracking's
 * notices go — each channel's kind, where it sends cut to its host, which
 * of the four events it hears, whether it's on and whether it works — made,
 * changed, tested, turned off or deleted (asked again in the app's own
 * dialog); and the threshold and spike detection that send two of them,
 * with their defaults. A limited person's channel that would send is asked
 * of a person first, as an agent's is.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import {
	Breaks,
	FieldWidth,
	NumberWidth,
	OnPhoneAcross,
	Unsqueezed,
	Wider,
} from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { Confirm } from "../../components/confirm.tsx";
import { Problem } from "../../components/form-parts.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import {
	addErrorChannel,
	changeErrorChannel,
	changeErrorSpikes,
	changeErrorThreshold,
	deleteErrorChannel,
	type ErrorChannel,
	isApprovalAsked,
	mayChange,
	type SpikeConfig,
	testErrorChannel,
	type ThresholdConfig,
} from "../../lib/api.ts";
import { errorChannels, errorSpikes, errorThreshold } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { healthOf } from "./alert.ts";
import {
	type ChannelDraft,
	changeOf,
	channelOf,
	draftOf,
	draftProblems,
	ERROR_EVENTS,
	ERROR_KINDS,
	type ErrorKind,
	heardOf,
	isAgent,
	kindLabel,
	newDraft,
	numbersChange,
	SPIKE_FIELDS,
	sendsTo,
	spikeSentence,
	testable,
	THRESHOLD_FIELDS,
	thresholdSentence,
} from "./error-notice.ts";

const DOCS = "https://plovent.com/docs/errors#being-told";
const SLACK_DOCS = "https://plovent.com/docs/analytics#sending-alerts-to-slack";

const KIND_ITEMS = ERROR_KINDS.map(({ value, label }) => ({ value, label }));

/** The tab: the channels, then the threshold and spike detection side by side. */
export function ErrorNotices() {
	return (
		<>
			<Card title="Where error notices go" wide>
				<Asked fallback={<Placeholder height="list" />}>
					<Channels />
				</Asked>
			</Card>
			<Card title="Past its threshold">
				<Asked fallback={<Placeholder height="kpi" />}>
					<Threshold />
				</Asked>
			</Card>
			<Card title="Spikes">
				<Asked fallback={<Placeholder height="kpi" />}>
					<Spikes />
				</Asked>
			</Card>
		</>
	);
}

/** The channels, each with its own controls, and a new one. */
function Channels() {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data } = useSuspenseQuery(errorChannels(project.id));
	const [adding, setAdding] = useState(false);
	const [editing, setEditing] = useState<string | null>(null);
	const [removing, setRemoving] = useState<ErrorChannel | null>(null);
	const writes = mayChange("hog_function:write");
	const remove = useMutation({
		mutationFn: (channel: ErrorChannel) => deleteErrorChannel(project.id, channel.id),
		onSuccess: async () => {
			setRemoving(null);
			await queryClient.invalidateQueries({ queryKey: ["error-notices", project.id] });
		},
	});
	if (data === null) {
		return (
			<Nothing
				title="Error notices are not set up"
				description="This deployment binds no FLAGS or DESTINATIONS object, so it has nowhere to send them."
			/>
		);
	}
	const editedChannel = data.find((channel) => channel.id === editing) ?? null;
	return (
		<Stack gap="l">
			<Text tone="muted" wrap="pretty">
				An issue tells each channel the moment its exception arrives: when it's new, when a resolved
				one comes back, when it spikes, or when it passes its threshold.{" "}
				<Link href={DOCS}>How error notices work</Link>
			</Text>
			{data.length === 0 ? (
				<Nothing
					title="No channels yet"
					description="Errors are grouped into issues and kept, and no one is told. Add a channel to hear about them."
				/>
			) : (
				<ChannelTable
					channels={data}
					writes={writes}
					onEdit={(channel) => {
						setAdding(false);
						setEditing(channel.id);
					}}
					onRemove={setRemoving}
				/>
			)}
			{writes && editedChannel && (
				<ChannelForm
					key={editedChannel.id}
					channel={editedChannel}
					onDone={() => setEditing(null)}
				/>
			)}
			{writes && !editedChannel && adding && (
				<ChannelForm channel={null} onDone={() => setAdding(false)} />
			)}
			{writes && !editedChannel && !adding && (
				<Row>
					<Button size="sm" variant="secondary" icon={<PlusIcon />} onClick={() => setAdding(true)}>
						Add a channel
					</Button>
				</Row>
			)}
			<Confirm
				open={removing !== null}
				onOpenChange={(open) => {
					if (!open) {
						setRemoving(null);
						remove.reset();
					}
				}}
				title="Delete this channel?"
				description={
					removing
						? `"${removing.name}"${sendsTo(removing) ? `, ${sendsTo(removing)},` : ""} stops hearing about issues. The channel itself is left as it is.`
						: ""
				}
				action="Delete the channel"
				pending={remove.isPending}
				error={remove.error}
				onConfirm={() => {
					if (removing) remove.mutate(removing);
				}}
			/>
		</Stack>
	);
}

function ChannelTable({
	channels,
	writes,
	onEdit,
	onRemove,
}: {
	channels: readonly ErrorChannel[];
	writes: boolean;
	onEdit: (channel: ErrorChannel) => void;
	onRemove: (channel: ErrorChannel) => void;
}) {
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Channel</Table.Head>
					<Table.Head className="max-sm:hidden">Sends to</Table.Head>
					<Table.Head className="max-sm:hidden">Hears</Table.Head>
					<Table.Head className="max-sm:hidden">Status</Table.Head>
					{writes && <Table.Head aria-label="Actions" className="max-sm:hidden" />}
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{channels.map((channel) => (
					<ChannelRow
						key={channel.id}
						channel={channel}
						writes={writes}
						onEdit={() => onEdit(channel)}
						onRemove={() => onRemove(channel)}
					/>
				))}
			</Table.Body>
		</Table>
	);
}

function ChannelRow({
	channel,
	writes,
	onEdit,
	onRemove,
}: {
	channel: ErrorChannel;
	writes: boolean;
	onEdit: () => void;
	onRemove: () => void;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const health = healthOf(channel);
	const toggle = useMutation({
		mutationFn: (enabled: boolean) => changeErrorChannel(project.id, channel.id, { enabled }),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: ["error-notices", project.id] });
		},
	});
	const test = useMutation({ mutationFn: () => testErrorChannel(project.id, channel.id) });
	const where = sendsTo(channel);
	const actions = (wrap: boolean) => (
		<Row gap="xs" alignItems="center" flexWrap={wrap} justifyContent={wrap ? undefined : "end"}>
			<Unsqueezed>
				<Switch
					label={channel.enabled ? "On" : "Off"}
					checked={channel.enabled}
					disabled={toggle.isPending}
					onCheckedChange={(enabled) => toggle.mutate(enabled)}
				/>
			</Unsqueezed>
			{testable(channel.type) && (
				<Button size="sm" variant="ghost" loading={test.isPending} onClick={() => test.mutate()}>
					Test
				</Button>
			)}
			<Button size="sm" variant="ghost" onClick={onEdit}>
				Change
			</Button>
			<Button size="sm" variant="ghost" onClick={onRemove}>
				Delete
			</Button>
		</Row>
	);
	const told = (
		<>
			{toggle.error && (
				<Banner variant="error" title="Not changed" description={toggle.error.message} />
			)}
			{toggle.data && isApprovalAsked(toggle.data) && <Approval asked={toggle.data} />}
			{test.data && test.data.status === "success" && (
				<Text variant="small" tone="muted">
					Test sent.
				</Text>
			)}
			{test.data && test.data.status !== "success" && (
				<Banner
					variant="error"
					title="The test didn't go"
					description={test.data.errors.join(" ") || "It was skipped."}
				/>
			)}
			{test.error && (
				<Banner variant="error" title="No test sent" description={test.error.message} />
			)}
		</>
	);
	return (
		<Table.Row>
			<Table.Cell className="max-w-0 w-1/4 max-sm:w-full">
				<Stack gap="2xs" minWidth="0">
					<Text weight="medium">
						<Breaks>{channel.name || kindLabel(channel.type)}</Breaks>
					</Text>
					<Text variant="small" tone="muted">
						{kindLabel(channel.type)}
					</Text>
					{/* On a phone, where it sends, what it hears, its health and its controls, their columns hidden. */}
					<OnPhoneAcross>
						<Stack gap="2xs" minWidth="0">
							{where && (
								<Text variant="small" tone="muted">
									<Breaks>{where}</Breaks>
								</Text>
							)}
							<Text variant="small">Hears {heardOf(channel)}</Text>
							<Row gap="xs" alignItems="center">
								<Badge variant={health.tone}>{health.label}</Badge>
							</Row>
							{writes && actions(true)}
						</Stack>
					</OnPhoneAcross>
					{told}
				</Stack>
			</Table.Cell>
			<Table.Cell className="max-w-0 w-1/5 max-sm:hidden">
				<Text variant="small">
					<Breaks>{where || "–"}</Breaks>
				</Text>
			</Table.Cell>
			<Table.Cell className="max-sm:hidden">
				<Text variant="small">{heardOf(channel)}</Text>
			</Table.Cell>
			<Table.Cell className="whitespace-nowrap max-sm:hidden">
				<Badge variant={health.tone}>{health.label}</Badge>
			</Table.Cell>
			{writes && (
				<Table.Cell className="whitespace-nowrap max-sm:hidden">{actions(false)}</Table.Cell>
			)}
		</Table.Row>
	);
}

/** A channel made, or one changed: its kind (when made), name, where it sends and what it hears. */
function ChannelForm({ channel, onDone }: { channel: ErrorChannel | null; onDone: () => void }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState<ChannelDraft>(() => (channel ? draftOf(channel) : newDraft()));
	const [tried, setTried] = useState(false);
	const changing = channel !== null;
	const kind: ErrorKind | "other" = channel?.type ?? draft.kind;
	const problems = draftProblems(draft, changing);
	const save = useMutation({
		mutationFn: () =>
			channel
				? changeErrorChannel(project.id, channel.id, changeOf(channel, draft))
				: addErrorChannel(project.id, channelOf(draft)),
		onSuccess: async (saved) => {
			await queryClient.invalidateQueries({ queryKey: ["error-notices", project.id] });
			if (!isApprovalAsked(saved)) onDone();
		},
	});
	const set = (part: Partial<ChannelDraft>) => {
		setDraft((previous) => ({ ...previous, ...part }));
		save.reset();
	};
	const agent = ERROR_KINDS.find((one) => one.value === kind)?.agent;
	const shown = (key: string) => (tried ? problems[key] : undefined);
	return (
		<Stack gap="m">
			<Text weight="medium">{changing ? `Change "${channel.name}"` : "Add a channel"}</Text>
			<Row gap="s" alignItems="start" flexWrap>
				{!changing && (
					<Stack gap="xs">
						<Text variant="small">Kind</Text>
						<Select
							aria-label="Kind of channel"
							size="sm"
							value={draft.kind}
							onValueChange={(next) => {
								const found = ERROR_KINDS.find((one) => one.value === next);
								if (found) setDraft(newDraft(found.value));
							}}
							items={KIND_ITEMS}
						>
							{KIND_ITEMS.map(({ value, label }) => (
								<Select.Option key={value} value={value}>
									{label}
								</Select.Option>
							))}
						</Select>
					</Stack>
				)}
				<FieldWidth>
					<Input
						label="Name"
						placeholder={`Issues → ${kindLabel(kind)}`}
						size="sm"
						value={draft.name}
						onChange={(event) => set({ name: event.target.value })}
						error={shown("name")}
					/>
				</FieldWidth>
			</Row>
			{kind === "other" ? (
				<Text variant="small" tone="muted" wrap="pretty">
					This function was made through the API: change where it sends there, with PATCH
					/v0/hog_functions/{channel?.hog_function_ids[0]}.
				</Text>
			) : agent ? (
				<Row gap="s" alignItems="start" flexWrap>
					{kind === "cursor_agent" && (
						<Checkbox
							label="Create a pull request automatically"
							checked={draft.autoCreatePR}
							onCheckedChange={(checked) => set({ autoCreatePR: !!checked })}
						/>
					)}
					{agent.map((field) => (
						<Wider key={field.key}>
							<Input
								label={field.label}
								description={
									field.secret
										? changing
											? "Kept secret. Leave it empty to keep the one set."
											: "Kept secret: never shown again."
										: changing
											? "Leave it empty to keep the one set."
											: field.description
								}
								placeholder={field.placeholder}
								size="sm"
								type={field.secret ? "password" : "text"}
								autoComplete="off"
								spellCheck={false}
								value={draft.inputs[field.key] ?? ""}
								onChange={(event) =>
									set({ inputs: { ...draft.inputs, [field.key]: event.target.value } })
								}
								error={shown(field.key)}
							/>
						</Wider>
					))}
				</Row>
			) : (
				<Stack gap="xs">
					{/* In a row, as Wider's basis is a row's width, never a column's height. */}
					<Row>
						<Wider>
							<Input
								label={kind === "email" ? "Email addresses" : "Webhook address"}
								description={
									changing
										? `Sends to ${sendsTo(channel) || "its address"}. Leave it empty to keep it.`
										: kind === "email"
											? "The project's own addresses, separated by commas."
											: kind === "slack"
												? "An incoming webhook made in your own Slack workspace. It's kept secret."
												: "Whoever has this address can post to it: it's never shown again in full."
								}
								placeholder={
									kind === "email"
										? "team@example.com"
										: kind === "slack"
											? "https://hooks.slack.com/services/…"
											: "https://…"
								}
								size="sm"
								type={kind === "email" ? "text" : "url"}
								autoComplete="off"
								spellCheck={false}
								value={draft.address}
								onChange={(event) => set({ address: event.target.value })}
								error={draft.address.trim() !== "" || tried ? problems.address : undefined}
							/>
						</Wider>
					</Row>
					{kind === "slack" && !changing && (
						<Text variant="small" tone="muted" wrap="pretty">
							<Link href={SLACK_DOCS}>How to make a Slack incoming webhook</Link>
						</Text>
					)}
				</Stack>
			)}
			<Stack gap="xs">
				<Text variant="small" weight="medium">
					Tell it when
				</Text>
				{ERROR_EVENTS.map((event) => {
					const barred = isAgent(kind) && event.id === "$error_tracking_issue_created";
					return (
						<Checkbox
							key={event.id}
							label={barred ? `${event.label}: never for a coding agent` : event.label}
							checked={draft.events.includes(event.id)}
							disabled={barred}
							onCheckedChange={(checked) =>
								set({
									events: checked
										? [...draft.events, event.id]
										: draft.events.filter((one) => one !== event.id),
								})
							}
						/>
					);
				})}
				{shown("events") && <Problem>{shown("events")}</Problem>}
				{isAgent(kind) && (
					<Text variant="small" tone="muted" wrap="pretty">
						A coding agent hears only issues in your site's own code, ten a day at most and one an
						issue a day.
					</Text>
				)}
			</Stack>
			{save.error && (
				<Banner
					variant="error"
					title={changing ? "Not changed" : "Not added"}
					description={save.error.message}
				/>
			)}
			{save.data && isApprovalAsked(save.data) && <Approval asked={save.data} />}
			<Row gap="xs">
				<Button
					size="sm"
					variant="primary"
					loading={save.isPending}
					onClick={() => {
						setTried(true);
						if (Object.keys(problems).length === 0) save.mutate();
					}}
				>
					{changing ? "Save the channel" : "Add the channel"}
				</Button>
				<Button size="sm" variant="secondary" onClick={onDone}>
					Cancel
				</Button>
			</Row>
		</Stack>
	);
}

/** The threshold: on or off, and its three numbers, each with its default. */
function Threshold() {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data } = useSuspenseQuery(errorThreshold(project.id));
	const writes = mayChange("error_tracking:write");
	const [typed, setTyped] = useState(() => textsOf(data));
	const [tried, setTried] = useState(false);
	const { change, problems } = numbersChange(THRESHOLD_FIELDS, typed, data);
	const save = useMutation({
		mutationFn: (body: Partial<ThresholdConfig>) => changeErrorThreshold(project.id, body),
		onSuccess: async (saved) => {
			if (!isApprovalAsked(saved)) {
				queryClient.setQueryData(errorThreshold(project.id).queryKey, saved);
				setTyped(textsOf(saved));
				setTried(false);
			}
		},
	});
	return (
		<Stack gap="m">
			<Text tone="muted" wrap="pretty">
				{data.enabled ? thresholdSentence(data) : "Off: no issue says it passed its threshold."}{" "}
				Enough that one visitor's broken browser, or one flaky request, tells no one.
			</Text>
			{writes && (
				<Switch
					label={data.enabled ? "On" : "Off"}
					checked={data.enabled}
					disabled={save.isPending}
					onCheckedChange={(enabled) => save.mutate({ enabled })}
				/>
			)}
			<Numbers
				fields={THRESHOLD_FIELDS}
				typed={typed}
				problems={tried ? problems : {}}
				disabled={!writes}
				onChange={(key, value) => {
					setTyped((previous) => ({ ...previous, [key]: value }));
					save.reset();
				}}
			/>
			{save.error && (
				<Banner variant="error" title="Not changed" description={save.error.message} />
			)}
			{save.data && isApprovalAsked(save.data) && <Approval asked={save.data} />}
			{writes && (
				<Row>
					<Button
						size="sm"
						variant="secondary"
						loading={save.isPending}
						disabled={Object.keys(change).length === 0 && Object.keys(problems).length === 0}
						onClick={() => {
							setTried(true);
							if (Object.keys(problems).length === 0) save.mutate(change);
						}}
					>
						Save the threshold
					</Button>
				</Row>
			)}
		</Stack>
	);
}

/** Spike detection: its three numbers, each with its default. */
function Spikes() {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data } = useSuspenseQuery(errorSpikes(project.id));
	const writes = mayChange("error_tracking:write");
	const [typed, setTyped] = useState(() => textsOf(data));
	const [tried, setTried] = useState(false);
	const { change, problems } = numbersChange(SPIKE_FIELDS, typed, data);
	const save = useMutation({
		mutationFn: (body: Partial<SpikeConfig>) => changeErrorSpikes(project.id, body),
		onSuccess: (saved) => {
			queryClient.setQueryData(errorSpikes(project.id).queryKey, saved);
			setTyped(textsOf(saved));
			setTried(false);
		},
	});
	return (
		<Stack gap="m">
			<Text tone="muted" wrap="pretty">
				{spikeSentence(data)}
			</Text>
			<Numbers
				fields={SPIKE_FIELDS}
				typed={typed}
				problems={tried ? problems : {}}
				disabled={!writes}
				onChange={(key, value) => {
					setTyped((previous) => ({ ...previous, [key]: value }));
					save.reset();
				}}
			/>
			{save.error && (
				<Banner variant="error" title="Not changed" description={save.error.message} />
			)}
			{writes && (
				<Row>
					<Button
						size="sm"
						variant="secondary"
						loading={save.isPending}
						disabled={Object.keys(change).length === 0 && Object.keys(problems).length === 0}
						onClick={() => {
							setTried(true);
							if (Object.keys(problems).length === 0) save.mutate(change);
						}}
					>
						Save spike detection
					</Button>
				</Row>
			)}
		</Stack>
	);
}

/** A config's numbers as the fields hold them: text. */
function textsOf<T extends object>(config: T): Record<keyof T & string, string> {
	return Object.fromEntries(
		Object.entries(config)
			.filter(([, value]) => typeof value === "number")
			.map(([key, value]) => [key, String(value)]),
	) as Record<keyof T & string, string>;
}

/** Number fields in a row, each saying its default. */
function Numbers<K extends string>({
	fields,
	typed,
	problems,
	disabled,
	onChange,
}: {
	fields: ReadonlyArray<{ key: K; label: string; default: number }>;
	typed: Readonly<Record<K, string>>;
	problems: Partial<Record<K, string>>;
	disabled: boolean;
	onChange: (key: K, value: string) => void;
}) {
	return (
		<Row gap="s" alignItems="start" flexWrap>
			{fields.map((field) => (
				<NumberWidth key={field.key}>
					<Input
						label={field.label}
						description={`Default ${field.default.toLocaleString("en-US")}`}
						size="sm"
						className="w-full"
						inputMode="numeric"
						disabled={disabled}
						value={typed[field.key] ?? ""}
						onChange={(event) => onChange(field.key, event.target.value)}
						error={problems[field.key]}
					/>
				</NumberWidth>
			))}
		</Row>
	);
}
