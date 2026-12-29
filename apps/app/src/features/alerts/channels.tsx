/**
 * An alert's own destinations (API.md §5.29, `…/destinations`): where it
 * tells, each said as far as it can be without its credential, whether it
 * works, and a way to take it off, asked again in the app's own dialog.
 * Another added: a Slack, Discord or Microsoft Teams channel's incoming
 * webhook, any webhook, or email to the project's own addresses. A limited
 * person's is asked of a person first, as an agent's is.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Breaks, OnPhoneAcross, Wider } from "../../components/bits.tsx";
import { Confirm } from "../../components/confirm.tsx";
import {
	SLACK_INSTALL,
	addAlertDestination,
	type AlertDestination,
	isApprovalAsked,
	mayChange,
	removeAlertDestination,
} from "../../lib/api.ts";
import { alertDestinations } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import {
	CHANNELS,
	type ChannelKind,
	destinationOf,
	destinationProblem,
	healthOf,
	whereOf,
} from "./alert.ts";

const SLACK_DOCS = "https://plovent.com/docs/analytics#sending-alerts-to-slack";

const KIND_ITEMS = Object.entries(CHANNELS).map(([value, label]) => ({ value, label }));

/** An alert's channels: listed, taken off, and one added. */
export function Channels({ alertId, live }: { alertId: string; live: boolean }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data } = useSuspenseQuery(alertDestinations(project.id, alertId));
	const [removing, setRemoving] = useState<AlertDestination | null>(null);
	const writes = mayChange("alert:write") && mayChange("hog_function:write");
	const remove = useMutation({
		mutationFn: (destination: AlertDestination) =>
			removeAlertDestination(project.id, alertId, destination.hog_function_ids),
		onSuccess: async () => {
			setRemoving(null);
			await queryClient.invalidateQueries({ queryKey: ["alerts", project.id] });
		},
	});
	return (
		<Stack gap="l">
			{data.length === 0 ? (
				<Text tone="muted" wrap="pretty">
					{live
						? "Nowhere yet: it fires and resolves, and tells no one. Add a channel to hear it."
						: "Nowhere yet: its checks run, and tell no one. Add a channel to hear it."}
				</Text>
			) : (
				<Table>
					<Table.Header>
						<Table.Row>
							<Table.Head>Channel</Table.Head>
							<Table.Head className="max-sm:hidden">Sends to</Table.Head>
							<Table.Head className="max-sm:hidden">Status</Table.Head>
							{writes && <Table.Head aria-label="Actions" className="max-sm:hidden" />}
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{data.map((destination) => {
							const health = healthOf(destination);
							const action = (
								<Button size="sm" variant="ghost" onClick={() => setRemoving(destination)}>
									Remove
								</Button>
							);
							return (
								<Table.Row key={destination.hog_function_ids.join(" ")}>
									<Table.Cell className="max-sm:max-w-0 max-sm:w-full">
										<Stack gap="2xs" minWidth="0">
											<Text weight="medium">{CHANNELS[destination.type] ?? destination.type}</Text>
											{/* On a phone, where it sends, how it's doing and its button, their columns hidden. */}
											<OnPhoneAcross>
												<Stack gap="2xs" minWidth="0">
													<Text variant="small" tone="muted">
														<Breaks>{whereOf(destination)}</Breaks>
													</Text>
													<Row gap="xs" alignItems="center">
														<Badge variant={health.tone}>{health.label}</Badge>
														{writes && action}
													</Row>
												</Stack>
											</OnPhoneAcross>
										</Stack>
									</Table.Cell>
									<Table.Cell className="max-w-0 w-1/2 max-sm:hidden">
										<Text variant="small">
											<Breaks>{whereOf(destination)}</Breaks>
										</Text>
									</Table.Cell>
									<Table.Cell className="whitespace-nowrap max-sm:hidden">
										<Badge variant={health.tone}>{health.label}</Badge>
									</Table.Cell>
									{writes && <Table.Cell className="text-end max-sm:hidden">{action}</Table.Cell>}
								</Table.Row>
							);
						})}
					</Table.Body>
				</Table>
			)}
			{writes && data.length < 5 && <AddChannel alertId={alertId} />}
			{writes && data.length >= 5 && (
				<Text variant="small" tone="muted">
					Five channels at most: remove one to add another.
				</Text>
			)}
			<Confirm
				open={removing !== null}
				onOpenChange={(open) => {
					if (!open) {
						setRemoving(null);
						remove.reset();
					}
				}}
				title="Remove this channel?"
				description={
					removing
						? `${CHANNELS[removing.type] ?? removing.type}${whereOf(removing) ? `, ${whereOf(removing)},` : ""} stops hearing this alert. The channel itself is left as it is.`
						: ""
				}
				action="Remove the channel"
				pending={remove.isPending}
				error={remove.error}
				onConfirm={() => {
					if (removing) remove.mutate(removing);
				}}
			/>
		</Stack>
	);
}

/** A channel added: its kind, and where it sends. */
function AddChannel({ alertId }: { alertId: string }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [kind, setKind] = useState<ChannelKind>("slack");
	const [address, setAddress] = useState("");
	const add = useMutation({
		mutationFn: () => addAlertDestination(project.id, alertId, destinationOf(kind, address)),
		onSuccess: async (made) => {
			if (!isApprovalAsked(made)) setAddress("");
			await queryClient.invalidateQueries({ queryKey: ["alerts", project.id] });
		},
	});
	const connect = useMutation({
		mutationFn: async () => {
			const params = new URLSearchParams({ project: project.id, alert: alertId });
			const res = await fetch(`${SLACK_INSTALL}?${params}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			if (!res.ok) throw new Error("Check your permissions and Slack configuration.");
			const data = (await res.json()) as { url: string };
			const to = new URL(data.url);
			if (to.origin !== "https://slack.com" || to.pathname !== "/oauth/v2/authorize")
				throw new Error("Invalid Slack authorization address.");
			location.assign(to.href);
		},
	});
	const problem = destinationProblem(kind, address);
	const email = kind === "email";
	return (
		<Stack gap="s">
			<Text weight="medium">Add a channel</Text>
			<Row gap="s" alignItems="start" flexWrap>
				<Stack gap="xs">
					<Text variant="small">Kind</Text>
					<Select
						aria-label="Kind of channel"
						size="sm"
						value={kind}
						onValueChange={(next) => {
							if (typeof next === "string" && next in CHANNELS) {
								setKind(next as ChannelKind);
								add.reset();
							}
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
				<Wider>
					<Input
						label={email ? "Email addresses" : "Webhook address"}
						description={
							email
								? "The project's own addresses, separated by commas."
								: kind === "slack"
									? "An incoming webhook made in your own Slack workspace. It's kept secret."
									: "Whoever has this address can post to the channel: it's never shown again in full."
						}
						placeholder={
							email
								? "team@example.com"
								: kind === "slack"
									? "https://hooks.slack.com/services/…"
									: "https://…"
						}
						size="sm"
						type={email ? "text" : "url"}
						autoComplete="off"
						spellCheck={false}
						value={address}
						onChange={(event) => setAddress(event.target.value)}
						error={problem}
					/>
				</Wider>
			</Row>
			{kind === "slack" && SLACK_INSTALL && mayChange("full_access") && (
				<Stack gap="xs">
					<Row>
						<Button
							variant="secondary"
							size="sm"
							disabled={connect.isPending}
							onClick={() => connect.mutate()}
						>
							Choose a channel in Slack
						</Button>
					</Row>
					{connect.isError && (
						<Text tone="muted">
							Could not connect. Check your Slack configuration and permissions.
						</Text>
					)}
				</Stack>
			)}
			{kind === "slack" && (
				<Text variant="small" tone="muted" wrap="pretty">
					<Link href={SLACK_DOCS}>How to make a Slack incoming webhook</Link>
				</Text>
			)}
			{add.error && <Banner variant="error" title="Not added" description={add.error.message} />}
			{add.data && isApprovalAsked(add.data) && <Approval asked={add.data} />}
			<Row>
				<Button
					size="sm"
					variant="secondary"
					icon={<PlusIcon />}
					loading={add.isPending}
					disabled={address.trim() === "" || problem !== undefined}
					onClick={() => add.mutate()}
				>
					Add the channel
				</Button>
			</Row>
		</Stack>
	);
}
