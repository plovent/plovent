/**
 * The project's feature flags (FLAGS.md): each on or off, whom it serves
 * what, in a line, and when it last changed. Found by what's typed, kept to
 * those on or off (`?turned=on`), and turned on or off in place, where the
 * person may, as is a new one made (`?new=true`).
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";
import * as v from "valibot";

import { Breaks, OnPhone } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { Problem } from "../../components/form-parts.tsx";
import { CopyButton, Find, holds } from "../../components/list-tools.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { type FlagObject, isApprovalAsked, mayChange, toggleFlag } from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { flags } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { NewFlag } from "./new-flag.tsx";
import { summaryOf } from "./rules.ts";

/** What the Flags screen's URL holds: whether a new flag's form is open, and which flags are listed. */
export const FlagsSearch = v.object({
	new: v.fallback(v.optional(v.boolean()), undefined),
	turned: v.fallback(v.optional(v.picklist(["on", "off"])), undefined),
});

const route = getRouteApi("/flags/");

export function Flags() {
	const { new: making, turned } = route.useSearch();
	const navigate = route.useNavigate();
	const setMaking = (open: boolean) => {
		void navigate({ search: (previous) => ({ ...previous, new: open || undefined }) });
	};
	const [typed, setTyped] = useState("");
	const may = mayChange("feature_flag:write");
	return (
		<>
			<PageHeader
				title="Flags"
				description="Turn a feature on for some people or all of them, or serve each their own variant, without a deploy."
			>
				{may && !making && (
					<Button size="sm" variant="primary" icon={<PlusIcon />} onClick={() => setMaking(true)}>
						New flag
					</Button>
				)}
			</PageHeader>
			<PageBody>
				{may && making && (
					<Card title="New flag" wide>
						<NewFlag onClose={() => setMaking(false)} />
					</Card>
				)}
				<Card
					title="Feature flags"
					wide
					aside={
						<Row gap="s" alignItems="center" flexWrap>
							<Find
								label="Search flags by key or name"
								placeholder="Key or name"
								value={typed}
								onChange={setTyped}
							/>
							<Choice
								quiet
								label="Status"
								value={turned ?? "any"}
								choices={{ any: "On and off", on: "On", off: "Off" }}
								onChange={(next) => {
									void navigate({
										search: (previous) => ({
											...previous,
											turned: next === "any" ? undefined : (next as "on" | "off"),
										}),
									});
								}}
							/>
						</Row>
					}
				>
					<Asked fallback={<Placeholder height="list" />}>
						<FlagTable typed={typed} turned={turned} />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

function FlagTable({ typed, turned }: { typed: string; turned: "on" | "off" | undefined }) {
	const project = useProject();
	const { data } = useSuspenseQuery(flags(project.id));
	if (!data.length) {
		return (
			<Nothing
				title="No flags yet"
				description={
					mayChange("feature_flag:write")
						? "Make one here, or a connected agent makes them within your project's limits."
						: "A connected agent makes them, within your project's limits."
				}
				action={
					<Link href="https://plovent.com/docs/agents" target="_blank" rel="noreferrer">
						Connect an agent
					</Link>
				}
			/>
		);
	}
	const shown = data.filter(
		(flag) =>
			(turned === undefined || flag.active === (turned === "on")) &&
			holds(typed, flag.key, flag.name),
	);
	if (!shown.length)
		return (
			<Nothing
				title="No flag matches"
				description="None has that in its key or name and that status."
			/>
		);
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Flag</Table.Head>
					<Table.Head className="max-sm:hidden">Status</Table.Head>
					<Table.Head className="max-md:hidden">Serves</Table.Head>
					<Table.Head className="whitespace-nowrap text-end">Changed</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{shown.map((flag) => (
					<Table.Row key={flag.id}>
						<Table.Cell className="max-w-0 w-1/3 max-md:w-3/5 max-sm:w-full">
							<Stack gap="2xs" minWidth="0">
								<Row gap="2xs" alignItems="center" minWidth="0">
									<Text weight="medium">
										<Link href={`/flags/${flag.key}`}>
											<code>
												<Breaks>{flag.key}</Breaks>
											</code>
										</Link>
									</Text>
									<CopyButton text={flag.key} label={`Copy ${flag.key}`} />
								</Row>
								{flag.name && (
									<Text variant="small" tone="muted" wrap="pretty">
										{flag.name}
									</Text>
								)}
								<OnPhone>
									<FlagSwitch flag={flag} />
								</OnPhone>
							</Stack>
						</Table.Cell>
						<Table.Cell className="max-sm:hidden">
							<FlagSwitch flag={flag} />
						</Table.Cell>
						<Table.Cell className="max-md:hidden">
							<Text variant="small" wrap="pretty">
								{summaryOf(flag)}
							</Text>
						</Table.Cell>
						<Table.Cell className="whitespace-nowrap text-end">
							<time dateTime={flag.updated_at} title={formatMoment(flag.updated_at)}>
								{formatAgo(flag.updated_at)}
							</time>
						</Table.Cell>
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}

/**
 * A flag on or off, turned from its row where the person may, as it was
 * when the list read it: one changed since is refused, and the list read again.
 */
function FlagSwitch({ flag }: { flag: FlagObject }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const toggle = useMutation({
		mutationFn: (on: boolean) => toggleFlag(project.id, flag.key, on, flag.version),
		onSettled: () => queryClient.invalidateQueries({ queryKey: flags(project.id).queryKey }),
	});
	const word = flag.active ? "On" : "Off";
	if (!mayChange("feature_flag:write"))
		return <Badge variant={flag.active ? "success" : "secondary"}>{word}</Badge>;
	const held = isApprovalAsked(toggle.data) ? toggle.data.request.approve_url : undefined;
	return (
		<Stack gap="2xs">
			<Switch
				size="sm"
				label={word}
				aria-label={`${flag.key} is ${word.toLowerCase()}`}
				checked={flag.active}
				disabled={toggle.isPending}
				transitioning={toggle.isPending}
				onCheckedChange={(on) => toggle.mutate(on)}
			/>
			{held !== undefined && (
				<Text variant="small" tone="muted">
					{held ? <Link href={held}>Waiting for approval</Link> : "Waiting for approval"}
				</Text>
			)}
			{toggle.error && <Problem>Not changed: {toggle.error.message}</Problem>}
		</Stack>
	);
}
