/**
 * The project's alerts (API.md §5.29): live alerts, judged as each event is
 * stored, and the scheduled ones that check a saved insight. Each with its
 * state, when it last told, and the kinds of channel it tells; a live one
 * with its last two hours as a counter. Firing ones first. A live alert is
 * made here; a scheduled one on its insight, through the API or an agent.
 * Its Errors tab says where error tracking's notices go (`error-notices.tsx`).
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Breaks, OnPhone, OnPhoneAcross } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { Find, holds } from "../../components/list-tools.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { type AlertObject, mayChange } from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { alerts as alertsQuery } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { byUrgency, CADENCES, CHANNELS, conditionSentence, stateOf } from "./alert.ts";
import { ErrorNotices } from "./error-notices.tsx";
import { RowCounter } from "./live-counter.tsx";
import { LiveAlertForm } from "./live-form.tsx";

const route = getRouteApi("/alerts/");

const DOCS = "https://plovent.com/docs/live-alerts";
const SCHEDULED_DOCS = "https://plovent.com/docs/analytics#being-told-when-a-number-moves";

export function Alerts() {
	const { new: making, errors } = route.useSearch();
	const navigate = route.useNavigate();
	const goTo = useNavigate();
	const setMaking = (open: boolean) => {
		void navigate({ search: (previous) => ({ ...previous, new: open || undefined }) });
	};
	const writes = mayChange("alert:write");
	return (
		<>
			<PageHeader
				title="Alerts"
				description={
					errors
						? "Where you're told about errors: a new issue, one that comes back, a spike, or one past its threshold."
						: "What tells you, in seconds, when an event surges, stops or shows something new, and the insights checked on a schedule."
				}
			>
				<Segmented
					label="Alerts or errors"
					value={errors ? "errors" : "alerts"}
					options={[
						{ value: "alerts", label: "Alerts" },
						{ value: "errors", label: "Errors" },
					]}
					onChange={(next) => {
						void navigate({
							search: (previous) => ({
								...previous,
								errors: next === "errors" || undefined,
								new: undefined,
							}),
						});
					}}
				/>
				{writes && !making && !errors && (
					<Button size="sm" variant="primary" icon={<PlusIcon />} onClick={() => setMaking(true)}>
						New live alert
					</Button>
				)}
			</PageHeader>
			<PageBody>
				{errors ? (
					<ErrorNotices />
				) : (
					<AlertsTab making={writes && making === true} setMaking={setMaking} goTo={goTo} />
				)}
			</PageBody>
		</>
	);
}

/** Live and scheduled alerts, with a new live alert's form where it's being made. */
function AlertsTab({
	making,
	setMaking,
	goTo,
}: {
	making: boolean;
	setMaking: (open: boolean) => void;
	goTo: ReturnType<typeof useNavigate>;
}) {
	return (
		<>
			{making && (
				<Card title="New live alert" wide>
					<LiveAlertForm
						alert={null}
						onDone={(saved) => {
							if (saved) {
								void goTo({
									to: "/alerts/$id",
									params: { id: saved.id },
									search: (previous) => ({ ...previous, new: undefined }),
								});
							} else setMaking(false);
						}}
					/>
				</Card>
			)}
			<Asked fallback={<Placeholder height="list" />}>
				<AlertLists />
			</Asked>
		</>
	);
}

function AlertLists() {
	const project = useProject();
	// One search over both lists.
	const [typed, setTyped] = useState("");
	const { data } = useSuspenseQuery(alertsQuery(project.id));
	if (data === null) {
		return (
			<Card title="Alerts" wide>
				<Nothing
					title="Alerts are not set up"
					description="This deployment binds no LIBRARY object, so it keeps no alerts."
				/>
			</Card>
		);
	}
	const live = byUrgency(data.filter((alert) => alert.calculation_interval === "live"));
	const scheduled = byUrgency(data.filter((alert) => alert.calculation_interval !== "live"));
	const found = (alerts: readonly AlertObject[]) =>
		alerts.filter((alert) =>
			holds(
				typed,
				alert.name || "Untitled alert",
				alert.insight_display_name,
				alert.live ? conditionSentence(alert.live) : null,
				stateOf(alert).label,
			),
		);
	const find = (what: string) => (
		<Find
			label={`Search ${what} alerts by name, event or state`}
			placeholder="Name, event or state"
			value={typed}
			onChange={setTyped}
		/>
	);
	return (
		<>
			<Card title="Live alerts" wide aside={live.length > 0 && find("live")}>
				{live.length === 0 ? (
					<Nothing
						title="No live alerts yet"
						description="A live alert watches one event as it's stored and tells your channels within seconds: a count over a window, a stop, a spike, or a value seen for the first time."
						action={
							<Link href={DOCS} target="_blank" rel="noreferrer">
								How live alerts work
							</Link>
						}
					/>
				) : (
					<>
						<AlertTable alerts={found(live)} live />
						<Text variant="small" tone="muted" wrap="pretty">
							Live alerts count each event as it's stored, before the table commits it, so their
							counts are provisional. <Link href={DOCS}>How alerts work</Link>
						</Text>
					</>
				)}
			</Card>
			<Card
				title="Scheduled alerts"
				wide
				aside={live.length === 0 && scheduled.length > 0 && find("scheduled")}
			>
				{scheduled.length === 0 ? (
					<Nothing
						title="No scheduled alerts"
						description="A scheduled alert checks a saved trend, funnel or SQL insight against a threshold. Ask your agent for one with create_alert, or make one through the API."
						action={
							<Link href={SCHEDULED_DOCS} target="_blank" rel="noreferrer">
								How scheduled alerts work
							</Link>
						}
					/>
				) : (
					<AlertTable alerts={found(scheduled)} live={false} />
				)}
			</Card>
		</>
	);
}

/** The kinds of channel an alert tells, in words; null where the list can't say. */
function channelsOf(alert: AlertObject): string | null {
	const types = alert.destination_types;
	if (types === undefined) return null;
	if (types.length === 0) return "no one";
	return types.map((type) => CHANNELS[type] ?? type).join(", ");
}

function AlertTable({ alerts, live }: { alerts: readonly AlertObject[]; live: boolean }) {
	if (!alerts.length)
		return (
			<Text tone="muted">{live ? "No live alert matches." : "No scheduled alert matches."}</Text>
		);
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Alert</Table.Head>
					<Table.Head className="max-sm:hidden">State</Table.Head>
					{live && <Table.Head className="max-sm:hidden">Last two hours</Table.Head>}
					<Table.Head className="max-sm:hidden">Channels</Table.Head>
					<Table.Head className="whitespace-nowrap text-end max-sm:hidden">Last told</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{alerts.map((alert) => {
					const state = stateOf(alert);
					const told = alert.last_notified_at;
					return (
						<Table.Row key={alert.id}>
							<Table.Cell className="max-w-0 w-2/5 max-sm:w-full">
								<Stack gap="2xs" minWidth="0">
									<Text weight="medium">
										<Link href={`/alerts/${alert.id}`}>
											<Breaks>{alert.name || "Untitled alert"}</Breaks>
										</Link>
									</Text>
									<Text variant="small" tone="muted" wrap="pretty">
										<Breaks>
											{alert.live
												? conditionSentence(alert.live)
												: `${CADENCES[alert.calculation_interval] ?? alert.calculation_interval}, on ${alert.insight_display_name ?? "its insight"}`}
										</Breaks>
									</Text>
									{/* On a phone, its state, channels and when it last told, their columns hidden. */}
									{channelsOf(alert) !== null && (
										<OnPhoneAcross>
											<Text variant="small" tone="muted">
												Tells {channelsOf(alert)}
											</Text>
										</OnPhoneAcross>
									)}
									<OnPhone>
										<Row gap="xs" alignItems="center">
											<Badge variant={state.tone}>{state.label}</Badge>
											{told && (
												<Text variant="small" tone="muted">
													told {formatAgo(told)}
												</Text>
											)}
										</Row>
									</OnPhone>
									{live && (
										<OnPhoneAcross>
											<RowCounter id={alert.id} />
										</OnPhoneAcross>
									)}
								</Stack>
							</Table.Cell>
							<Table.Cell className="max-sm:hidden">
								<Badge variant={state.tone}>{state.label}</Badge>
							</Table.Cell>
							{live && (
								<Table.Cell className="max-sm:hidden">
									<RowCounter id={alert.id} />
								</Table.Cell>
							)}
							<Table.Cell className="max-sm:hidden">
								<Text variant="small" tone={channelsOf(alert) === "no one" ? "muted" : undefined}>
									{channelsOf(alert) === "no one" ? "None" : (channelsOf(alert) ?? "–")}
								</Text>
							</Table.Cell>
							<Table.Cell className="whitespace-nowrap text-end max-sm:hidden">
								{told ? (
									<time dateTime={told} title={formatMoment(told)}>
										{formatAgo(told)}
									</time>
								) : (
									<Text tone="muted">Never</Text>
								)}
							</Table.Cell>
						</Table.Row>
					);
				})}
			</Table.Body>
		</Table>
	);
}
