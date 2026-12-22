/**
 * One alert (API.md §5.29): what it watches, its state, and what it told.
 * A live alert's last two hours, read again every 15 seconds while the page
 * is in sight, the line it fires at drawn across, and the last 50 notices
 * it told, each sent, waiting or being tried again; a scheduled alert's
 * newest checks, with a link to its insight. Its channels; and, where the
 * person may, turned on or off, snoozed or woken, tested, a live one
 * changed, and deleted, asked again in the app's own dialog.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Table } from "@cloudflare/kumo/components/table";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Breaks, OnPhone } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { Confirm } from "../../components/confirm.tsx";
import { DetailPlaceholder } from "../../components/list-tools.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Wide } from "../../components/slot.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import {
	type AlertEdit,
	type AlertObject,
	ApiError,
	changeAlert,
	deleteAlert,
	isApprovalAsked,
	type LiveReadingObject,
	mayChange,
	testAlert,
} from "../../lib/api.ts";
import { formatAgo, formatCount, formatMoment } from "../../lib/format.ts";
import { alert as alertQuery, liveReading } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import {
	CADENCES,
	conditionSentence,
	NOTICE_KINDS,
	noticeStatus,
	SNOOZES,
	snoozed,
	stateOf,
} from "./alert.ts";
import { Channels } from "./channels.tsx";
import { LiveChart } from "./live-counter.tsx";
import { LiveAlertForm } from "./live-form.tsx";

const route = getRouteApi("/alerts/$id");

const UP = { href: "/alerts", label: "Alerts" };

export function AlertPage() {
	return (
		<Asked above={<PageHeader title="Alert" up={UP} />} fallback={<DetailPlaceholder />}>
			<AlertScreen />
		</Asked>
	);
}

function AlertScreen() {
	const { id } = route.useParams();
	const project = useProject();
	const { data: alert } = useSuspenseQuery(alertQuery(project.id, id));
	const [editing, setEditing] = useState(false);
	const live = alert.live !== undefined;
	const state = stateOf(alert);
	return (
		<>
			<PageHeader
				title={alert.name || "Untitled alert"}
				up={UP}
				description={
					<Row gap="xs" alignItems="center" flexWrap>
						<Badge variant={state.tone}>{state.label}</Badge>
						<Breaks>
							{alert.live ? (
								conditionSentence(alert.live)
							) : (
								<>
									{CADENCES[alert.calculation_interval] ?? alert.calculation_interval}, on{" "}
									{alert.insight !== null ? (
										<Link href={`/insights/${alert.insight}`}>
											{alert.insight_display_name ?? "its insight"}
										</Link>
									) : (
										"its insight"
									)}
								</>
							)}
						</Breaks>
					</Row>
				}
			>
				{mayChange("alert:write") && (
					<Actions alert={alert} editing={editing} onEdit={() => setEditing(true)} />
				)}
			</PageHeader>
			<PageBody>
				<Problems alert={alert} />
				{editing && (
					<Card title="Change the alert" wide>
						<LiveAlertForm alert={alert} onDone={() => setEditing(false)} />
					</Card>
				)}
				{live ? (
					<Asked fallback={<Placeholder height="chart" />}>
						<LiveCards alertId={alert.id} />
					</Asked>
				) : (
					<Card title="Recent checks" wide>
						<Checks alert={alert} />
					</Card>
				)}
				<Card title="Channels" wide>
					<Asked fallback={<Placeholder height="kpi" />}>
						<Channels alertId={alert.id} live={live} />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

/** Why it isn't judging, or couldn't read what it judges against, where it says. */
function Problems({ alert }: { alert: AlertObject }) {
	const halted = alert.live?.halted;
	const unread = alert.live?.read_error;
	if (!halted && !unread) return null;
	return (
		<Wide>
			<Stack gap="s">
				{halted && <Banner variant="error" title="It no longer judges" description={halted} />}
				{unread && (
					<Banner
						variant="alert"
						title="It couldn't read the table"
						description={`${unread} It reads again within the hour.`}
					/>
				)}
			</Stack>
		</Wide>
	);
}

/** Its buttons: on or off, a snooze, a test, a change and deleting it. */
function Actions({
	alert,
	editing,
	onEdit,
}: {
	alert: AlertObject;
	editing: boolean;
	onEdit: () => void;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [deleting, setDeleting] = useState(false);
	const change = useMutation({
		mutationFn: (edit: AlertEdit) => changeAlert(project.id, alert.id, edit),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: ["alerts", project.id] });
		},
	});
	const test = useMutation({ mutationFn: () => testAlert(project.id, alert.id) });
	const remove = useMutation({
		mutationFn: () => deleteAlert(project.id, alert.id),
		onSuccess: async (answered) => {
			if (isApprovalAsked(answered)) return;
			setDeleting(false);
			queryClient.removeQueries({ queryKey: ["alerts", project.id, alert.id] });
			await queryClient.invalidateQueries({ queryKey: ["alerts", project.id] });
			void navigate({ to: "/alerts", search: (previous) => previous });
		},
	});
	const quiet = snoozed(alert);
	return (
		<Stack gap="s" alignItems="start">
			<Row gap="s" alignItems="center" flexWrap>
				<Switch
					label={alert.enabled ? "On" : "Off"}
					checked={alert.enabled}
					disabled={change.isPending}
					onCheckedChange={(enabled) => change.mutate({ enabled })}
				/>
				{alert.enabled &&
					(quiet ? (
						<Button
							size="sm"
							variant="secondary"
							disabled={change.isPending}
							title={`Snoozed until ${formatMoment(alert.snoozed_until as string)}`}
							onClick={() => change.mutate({ snoozed_until: null })}
						>
							Wake it
						</Button>
					) : (
						<Select
							aria-label="Snooze"
							placeholder="Snooze"
							size="sm"
							value={null}
							disabled={change.isPending}
							onValueChange={(next) => {
								if (typeof next === "string") change.mutate({ snoozed_until: next });
							}}
							items={SNOOZES.map(({ value, label }) => ({ value, label }))}
						>
							{SNOOZES.map(({ value, label }) => (
								<Select.Option key={value} value={value}>
									{label}
								</Select.Option>
							))}
						</Select>
					))}
				<Button
					size="sm"
					variant="secondary"
					loading={test.isPending}
					onClick={() => test.mutate()}
				>
					Send a test
				</Button>
				{alert.live && !editing && (
					<Button size="sm" variant="secondary" onClick={onEdit}>
						Change
					</Button>
				)}
				<Button size="sm" variant="ghost" onClick={() => setDeleting(true)}>
					Delete
				</Button>
			</Row>
			{change.error && (
				<Banner variant="error" title="Not changed" description={change.error.message} />
			)}
			{change.data && isApprovalAsked(change.data) && <Approval asked={change.data} />}
			{test.data && (
				<Text variant="small" tone="muted">
					Test sent to{" "}
					{test.data.destination_count === 1
						? "1 channel"
						: `${test.data.destination_count} channels`}
					.
				</Text>
			)}
			{test.error && (
				<Banner
					variant="error"
					title="No test sent"
					description={
						test.error instanceof ApiError && test.error.status === 409
							? "Add a channel first: a test goes to the alert's channels."
							: test.error.message
					}
				/>
			)}
			<Confirm
				open={deleting}
				onOpenChange={(open) => {
					setDeleting(open);
					if (!open) remove.reset();
				}}
				title="Delete this alert?"
				description={`"${alert.name || "Untitled alert"}" stops watching, and its channels stop hearing it. What it counted and told goes with it.`}
				action="Delete the alert"
				pending={remove.isPending}
				error={remove.error}
				notice={
					remove.data && isApprovalAsked(remove.data) ? <Approval asked={remove.data} /> : null
				}
				onConfirm={() => remove.mutate()}
			/>
		</Stack>
	);
}

/** A live alert's counter and what it told, from one reading. */
function LiveCards({ alertId }: { alertId: string }) {
	const project = useProject();
	const { data: reading } = useSuspenseQuery(liveReading(project.id, alertId));
	const condition = reading.condition as Record<string, unknown>;
	return (
		<>
			<Card title="Last two hours" wide>
				<Stack gap="m">
					<LiveChart reading={reading} />
					<Text variant="small" tone="muted" wrap="pretty">
						Provisional: counted as each event is stored, by when it arrived, before the table
						commits it. Watching since{" "}
						<time dateTime={reading.observing_since} title={formatMoment(reading.observing_since)}>
							{formatAgo(reading.observing_since)}
						</time>
						{reading.last_checked_at && (
							<>
								, last judged{" "}
								<time
									dateTime={reading.last_checked_at}
									title={formatMoment(reading.last_checked_at)}
								>
									{formatAgo(reading.last_checked_at)}
								</time>
							</>
						)}
						.
						{condition.kind === "first_seen" && reading.first_seen_values !== undefined
							? ` It knows ${formatCount(reading.first_seen_values)} values of ${String(condition.property)}${reading.read_at ? "" : ", and tells none until it has read the last 90 days"}.`
							: ""}
						{condition.kind === "stopped" && reading.expected === undefined
							? " It judges once it has read the last 7 days' rate."
							: ""}
					</Text>
				</Stack>
			</Card>
			<Card title="Recent notices" wide>
				<Notices notices={reading.notices} />
			</Card>
		</>
	);
}

function Notices({ notices }: { notices: LiveReadingObject["notices"] }) {
	if (notices.length === 0) {
		return (
			<Text tone="muted" wrap="pretty">
				Nothing told this week.
			</Text>
		);
	}
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head className="whitespace-nowrap">When</Table.Head>
					<Table.Head>What it said</Table.Head>
					<Table.Head className="max-sm:hidden">Sent</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{notices.map((notice) => {
					const kind = NOTICE_KINDS[notice.kind] ?? { label: notice.kind, tone: "secondary" };
					return (
						<Table.Row key={notice.id}>
							<Table.Cell className="whitespace-nowrap align-top">
								<time dateTime={notice.at} title={formatMoment(notice.at)}>
									{formatAgo(notice.at)}
								</time>
							</Table.Cell>
							<Table.Cell className="max-w-0 w-full">
								<Stack gap="2xs" minWidth="0">
									<Row gap="xs" alignItems="center" flexWrap>
										<Badge variant={kind.tone}>{kind.label}</Badge>
										<OnPhone>
											<Text variant="small" tone="muted">
												{noticeStatus(notice)}
											</Text>
										</OnPhone>
									</Row>
									<Text variant="small" wrap="pretty">
										<Breaks>{notice.message ?? ""}</Breaks>
									</Text>
								</Stack>
							</Table.Cell>
							<Table.Cell className="whitespace-nowrap align-top max-sm:hidden">
								{noticeStatus(notice)}
							</Table.Cell>
						</Table.Row>
					);
				})}
			</Table.Body>
		</Table>
	);
}

/** A scheduled alert's newest checks: when, what it left the alert as, the value, whether it told. */
function Checks({ alert }: { alert: AlertObject }) {
	const checks = alert.checks ?? [];
	if (checks.length === 0) {
		return (
			<Text tone="muted" wrap="pretty">
				{alert.next_check_at
					? `Not checked yet: next ${formatAgo(alert.next_check_at)}.`
					: "Not checked yet: it's due now."}
			</Text>
		);
	}
	return (
		<Stack gap="s">
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head className="whitespace-nowrap">When</Table.Head>
						<Table.Head>Result</Table.Head>
						<Table.Head className="whitespace-nowrap text-end max-sm:hidden">Value</Table.Head>
						<Table.Head className="max-sm:hidden">Told</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{checks.map((check) => {
						const state = stateOf({ enabled: true, state: check.state });
						return (
							<Table.Row key={check.id}>
								<Table.Cell className="whitespace-nowrap align-top">
									<time dateTime={check.created_at} title={formatMoment(check.created_at)}>
										{formatAgo(check.created_at)}
									</time>
								</Table.Cell>
								<Table.Cell className="max-w-0 w-full">
									<Stack gap="2xs" minWidth="0">
										<Row gap="xs" alignItems="center" flexWrap>
											<Badge variant={state.tone}>{state.label}</Badge>
											<OnPhone>
												<Text variant="small" tone="muted">
													{check.calculated_value === null
														? ""
														: formatCount(check.calculated_value)}
												</Text>
											</OnPhone>
										</Row>
										{check.error && (
											<Text variant="small" wrap="pretty">
												<Breaks>{check.error.message}</Breaks>
											</Text>
										)}
									</Stack>
								</Table.Cell>
								<Table.Cell className="whitespace-nowrap text-end tabular-nums align-top max-sm:hidden">
									{check.calculated_value === null ? "–" : formatCount(check.calculated_value)}
								</Table.Cell>
								<Table.Cell className="whitespace-nowrap align-top max-sm:hidden">
									{check.targets_notified ? "Yes" : <Text tone="muted">No</Text>}
								</Table.Cell>
							</Table.Row>
						);
					})}
				</Table.Body>
			</Table>
			{alert.next_check_at && (
				<Text variant="small" tone="muted">
					Next check{" "}
					<time dateTime={alert.next_check_at} title={formatMoment(alert.next_check_at)}>
						{formatAgo(alert.next_check_at)}
					</time>
					. Its threshold and question are changed on the insight or through the API.
				</Text>
			)}
		</Stack>
	);
}
