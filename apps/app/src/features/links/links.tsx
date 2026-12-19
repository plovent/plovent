/**
 * The project's campaign links (API.md §5.71): each link's key, where it
 * leads, the address to share, how often it was followed over the range,
 * and, once a goal is picked, the conversions credited to the visits it
 * sent; a link's name opens its clicks in each period of the range. Made, changed and archived here by a person who may (`link:write`);
 * never deleted, since an address may be printed or posted already. With
 * full access: where links answer on the site's own address, and the hosts
 * an agent's link may lead to beside the project's own.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { ClipboardText } from "@cloudflare/kumo/components/clipboard-text";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { Breaks, FieldWidth, OneLine, OnPhoneAcross } from "../../components/bits.tsx";
import { Card, Figures, Mono } from "../../components/cards.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { LineChart } from "../../components/line-chart.tsx";
import { Panel } from "../../components/panel.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { CellButton, ScrollX } from "../../components/table-parts.tsx";
import {
	changeLink,
	changeLinksSettings,
	createLink,
	isApprovalAsked,
	type LinkObject,
	type LinksSettingsChange,
	mayChange,
} from "../../lib/api.ts";
import { formatCount, notesOn } from "../../lib/format.ts";
import { answer, eventNames, links as linksQuery, notes, settings } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { formatCredit, MODELS } from "../attribution/question.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { percentChange } from "../search/search.ts";
import {
	clicksByKey,
	clicksQuestion,
	creditByKey,
	creditQuestion,
	type Draft,
	draftOf,
	EMPTY,
	editOf,
	hostProblem,
	inputOf,
	landingOf,
	linkClicksQuestion,
	type LinksSearch,
	pathProblem,
	problemsOf,
	sendable,
	TAGS,
	workerOption,
} from "./link.ts";

const route = getRouteApi("/links");

const DOCS = "https://plovent.com/docs/links";

export function Links() {
	const search = route.useSearch();
	const navigate = route.useNavigate();
	const set = (change: Partial<LinksSearch>) => {
		void navigate({ search: (previous) => ({ ...previous, ...change }) });
	};
	// The link being made (`new`) or changed, by its id; none while the list alone shows.
	const [editing, setEditing] = useState<LinkObject | "new" | null>(null);
	const writes = mayChange("link:write");
	return (
		<>
			<PageHeader
				title="Links"
				description="Short links that lead to a page and carry its campaign tags, with how often each was followed."
			>
				<RangeChoice />
				{writes && (
					<Button
						size="sm"
						variant="primary"
						icon={<PlusIcon />}
						disabled={editing === "new"}
						onClick={() => setEditing("new")}
					>
						New link
					</Button>
				)}
			</PageHeader>
			<PageBody>
				{editing && (
					<LinkForm
						// A form of its own for each link, so one's draft is never another's.
						key={editing === "new" ? "new" : editing.id}
						link={editing === "new" ? null : editing}
						onDone={() => setEditing(null)}
					/>
				)}
				<Card
					title="Links"
					wide
					aside={
						<Row gap="m" alignItems="center" flexWrap>
							<Row gap="xs" alignItems="center">
								<Text variant="small" tone="muted" wrap="nowrap">
									Credit conversions of
								</Text>
								<Asked fallback={<Placeholder height="kpi" />}>
									<GoalPicker
										goal={search.goal ?? null}
										onGoal={(goal) => set({ goal: goal ?? undefined })}
									/>
								</Asked>
							</Row>
							<Switch
								label="Show archived"
								checked={search.archived === true}
								onCheckedChange={(on) => set({ archived: on ? true : undefined })}
							/>
						</Row>
					}
				>
					<Asked fallback={<Placeholder height="list" />}>
						<LinkTable
							goal={search.goal ?? null}
							archived={search.archived === true}
							onEdit={writes ? setEditing : undefined}
							onOpen={(key) => set({ link: key })}
						/>
					</Asked>
				</Card>
				<LinkClicks linkKey={search.link} onClose={() => set({ link: undefined })} />
				{mayChange("full_access") && mayChange("project:write") && (
					<Asked fallback={<Placeholder height="list" />}>
						<LinksSettings />
					</Asked>
				)}
			</PageBody>
		</>
	);
}

function GoalPicker({
	goal,
	onGoal,
}: {
	goal: string | null;
	onGoal: (goal: string | null) => void;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(eventNames(project.id));
	return (
		<EventPicker
			// A page view is a visit and a click is the link itself: neither is what a link led to.
			events={data
				.map((event) => event.name)
				.filter((name) => name !== "$pageview" && name !== "$link_click")}
			value={goal}
			label="Conversion event"
			placeholder="Pick an event"
			onChange={onGoal}
			onClear={() => onGoal(null)}
		/>
	);
}

/** A destination without its scheme: what a row has room for, the whole address on hover. */
const shortened = (url: string) => url.replace(/^https:\/\//u, "").replace(/\/$/u, "");

function LinkTable({
	goal,
	archived,
	onEdit,
	onOpen,
}: {
	goal: string | null;
	archived: boolean;
	/** Opens a link's form; absent where the person may not change links. */
	onEdit: ((link: LinkObject) => void) | undefined;
	/** Opens a link's clicks in each period of the range, by its key. */
	onOpen: (key: string) => void;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const { from, long } = useRange();
	const { data } = useSuspenseQuery(linksQuery(project.id, archived));
	// The counts beside the list, never in its way: a link is listed whether or not they answer.
	const clicked = useQuery({
		...answer(project.id, clicksQuestion(from)),
		enabled: data !== null && data.links.length > 0,
		throwOnError: false,
	});
	const credited = useQuery({
		...answer(project.id, creditQuestion(goal ?? "", from)),
		enabled: goal !== null && data !== null && data.links.length > 0,
		throwOnError: false,
	});
	const archive = useMutation({
		mutationFn: (link: LinkObject) => changeLink(project.id, link.id, { archived: !link.archived }),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["links", project.id] }),
	});
	if (!data)
		return (
			<Nothing
				title="Links are not set up"
				description="This deployment binds no LIBRARY object, so it keeps no links."
			/>
		);
	if (data.links.length === 0)
		return (
			<Nothing
				title={archived ? "No links" : "No links yet"}
				description="A link is a short address that leads to a page and adds its campaign tags on the way, so a newsletter or a post carries one short address. Make one here, or ask your agent to with save_link."
			/>
		);
	const clicks = clicked.data ? clicksByKey(clicked.data) : null;
	const credit = goal !== null && credited.data ? creditByKey(credited.data) : null;
	const model = credit ? MODELS[credit.model as keyof typeof MODELS]?.label : undefined;
	/** A link's buttons: in their own column, or under its name on a phone. */
	const actions = (link: LinkObject, edit: (link: LinkObject) => void) => (
		<>
			<Button size="sm" variant="ghost" onClick={() => edit(link)}>
				Edit
			</Button>
			<Button
				size="sm"
				variant="ghost"
				disabled={archive.isPending}
				onClick={() => archive.mutate(link)}
			>
				{link.archived ? "Bring back" : "Archive"}
			</Button>
		</>
	);
	return (
		<Stack gap="s">
			{archive.error && (
				<Banner variant="error" title="Not changed" description={archive.error.message} />
			)}
			{archive.data && isApprovalAsked(archive.data) && <Approval asked={archive.data} />}
			<ScrollX>
				<Table>
					<Table.Header>
						<Table.Row>
							<Table.Head>Link</Table.Head>
							<Table.Head className="max-sm:hidden">Leads to</Table.Head>
							<Table.Head className="max-sm:hidden">Address</Table.Head>
							<Table.Head className="whitespace-nowrap text-end" title={`In the last ${long}`}>
								Clicks
							</Table.Head>
							{goal !== null && (
								<Table.Head
									className="whitespace-nowrap text-end"
									title={`Conversions of ${goal} in the last ${long} credited to the visits each link sent${model ? `, ${model.toLowerCase()}` : ""}`}
								>
									Credited
								</Table.Head>
							)}
							{onEdit && <Table.Head aria-label="Actions" className="max-sm:hidden" />}
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{data.links.map((link) => (
							<Table.Row key={link.id}>
								{/* Wide enough for a key and a line of its note, whatever the address beside it takes. */}
								<Table.Cell className="min-w-44 max-sm:min-w-0 max-sm:max-w-0 max-sm:w-full">
									<Stack gap="2xs" minWidth="0">
										<Row gap="xs" alignItems="center" flexWrap>
											<Text weight="medium">
												<CellButton onClick={() => onOpen(link.key)} title="Its clicks over time">
													<Breaks>{link.key}</Breaks>
												</CellButton>
											</Text>
											{link.archived && <Badge variant="secondary">Archived</Badge>}
											{link.agent_made && <Badge variant="secondary">Agent's</Badge>}
										</Row>
										{link.note && (
											<Text variant="small" tone="muted" wrap="pretty">
												{link.note}
											</Text>
										)}
										{/* On a phone, its address and actions here, their columns hidden, so its clicks stay in sight. */}
										<OnPhoneAcross>
											<Stack gap="2xs" minWidth="0">
												<ClipboardText text={link.short_urls[0] ?? ""} />
												{onEdit && <Row gap="2xs">{actions(link, onEdit)}</Row>}
											</Stack>
										</OnPhoneAcross>
									</Stack>
								</Table.Cell>
								<Table.Cell className="max-w-0 w-1/3 max-sm:hidden">
									<OneLine title={link.url}>{shortened(link.url)}</OneLine>
								</Table.Cell>
								{/* As wide as a third of the row at most, a long address cut short rather than widening the table. */}
								<Table.Cell className="max-w-0 w-1/3 min-w-48 max-sm:hidden">
									<ClipboardText text={link.short_urls[0] ?? ""} />
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{clicks ? formatCount(clicks.get(link.key) ?? 0) : <Text tone="muted">–</Text>}
								</Table.Cell>
								{goal !== null && (
									<Table.Cell className="text-end tabular-nums">
										{credit ? (
											formatCredit(credit.credit.get(link.key) ?? 0)
										) : (
											<Text tone="muted">–</Text>
										)}
									</Table.Cell>
								)}
								{onEdit && (
									<Table.Cell className="max-sm:hidden">
										<Row gap="2xs" justifyContent="end">
											{actions(link, onEdit)}
										</Row>
									</Table.Cell>
								)}
							</Table.Row>
						))}
					</Table.Body>
				</Table>
			</ScrollX>
			<Text variant="small" tone="muted" wrap="pretty">
				{data.more ? "The newest 1,000 links. " : ""}
				Clicks leave out bots, link previews and prefetches. Credit goes to the visits a link sent,
				so a link to a page that isn't measured has clicks and no credit.{" "}
				<Link href={DOCS}>How links are counted</Link>
			</Text>
		</Stack>
	);
}

/** A link made, or one changed: its key is set once and never changed. */
function LinkForm({ link, onDone }: { link: LinkObject | null; onDone: () => void }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState<Draft>(() => (link ? draftOf(link) : EMPTY));
	const field = (name: keyof Draft) => (event: { target: { value: string } }) =>
		setDraft((previous) => ({ ...previous, [name]: event.target.value }));
	const isNew = link === null;
	const save = useMutation({
		mutationFn: () =>
			link
				? changeLink(project.id, link.id, editOf(link, draft))
				: createLink(project.id, inputOf(draft)),
		onSuccess: async (saved) => {
			await queryClient.invalidateQueries({ queryKey: ["links", project.id] });
			if (!isApprovalAsked(saved)) onDone();
		},
	});
	const problems = problemsOf(draft, isNew);
	const landing = landingOf(draft);
	const changed = link === null || Object.keys(editOf(link, draft)).length > 0;
	return (
		<Card title={link ? `Edit ${link.key}` : "New link"} wide>
			<Stack gap="l">
				<Input
					label="Leads to"
					placeholder="https://www.example.com/pricing"
					size="sm"
					maxLength={2048}
					value={draft.url}
					onChange={field("url")}
					error={problems.url}
				/>
				<FieldWidth>
					<Input
						label="Key"
						description={
							isNew
								? "The short name in the address. Left blank, one is made. It can't change once the link is made."
								: "A link's key never changes: its address may be shared already."
						}
						placeholder="spring"
						size="sm"
						maxLength={64}
						disabled={!isNew}
						value={draft.key}
						onChange={field("key")}
						error={problems.key}
					/>
				</FieldWidth>
				<Row gap="s" alignItems="end" flexWrap>
					{TAGS.map((tag) => (
						<Input
							key={tag.field}
							label={tag.label}
							placeholder={tag.placeholder}
							size="sm"
							maxLength={200}
							value={draft[tag.field]}
							onChange={field(tag.field)}
						/>
					))}
				</Row>
				<InputArea
					label="Note"
					description="For your team: never shown to whoever follows the link."
					size="sm"
					maxLength={500}
					rows={2}
					value={draft.note}
					onValueChange={(note) => setDraft((previous) => ({ ...previous, note }))}
				/>
				{landing && (
					<Stack gap="2xs">
						<Text variant="small" tone="muted">
							Whoever follows it lands on
						</Text>
						<Text variant="small">
							<Breaks>{landing}</Breaks>
						</Text>
					</Stack>
				)}
				{save.error && (
					<Banner
						variant="error"
						title={link ? "Not changed" : "Not made"}
						description={save.error.message}
					/>
				)}
				{save.data && isApprovalAsked(save.data) && <Approval asked={save.data} />}
				<Row gap="s" alignItems="center">
					<Button
						size="sm"
						variant="primary"
						loading={save.isPending}
						disabled={!sendable(draft, isNew) || !changed}
						onClick={() => save.mutate()}
					>
						{link ? "Save" : "Make the link"}
					</Button>
					<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onDone}>
						Cancel
					</Button>
				</Row>
			</Stack>
		</Card>
	);
}

/** Where links answer on the site's own address, and where an agent's link may lead: full access's. */
function LinksSettings() {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data } = useSuspenseQuery(settings(project.id));
	const kept = data.links;
	const [path, setPath] = useState(kept.site_path ?? "");
	const [host, setHost] = useState("");
	const change = useMutation({
		mutationFn: (links: LinksSettingsChange) => changeLinksSettings(project.id, links),
		onSuccess: async (changed) => {
			queryClient.setQueryData(settings(project.id).queryKey, changed);
			setPath(changed.links.site_path ?? "");
			setHost("");
			// Each link's addresses are made with the path.
			await queryClient.invalidateQueries({ queryKey: ["links", project.id] });
		},
	});
	const wanted = path.trim() === "" ? null : path.trim().replace(/\/+$/u, "");
	const pathWrong = pathProblem(path);
	const hostWrong = hostProblem(host);
	const option = workerOption(kept.site_path, kept.former_site_paths);
	const own = data.site_hosts_trusted.hosts;
	return (
		<Card title="Settings" wide>
			<Stack gap="xl">
				{change.error && (
					<Banner variant="error" title="Not changed" description={change.error.message} />
				)}
				<Stack gap="s">
					<Text weight="medium">Links on your site's own address</Text>
					<Text variant="small" tone="muted" wrap="pretty">
						A link answers on this deployment's address. Your site can answer it too, as{" "}
						<Mono>https://your-site/go/key</Mono>: name the path here, and turn it on in the site's
						config.
					</Text>
					<Row gap="s" alignItems="end" flexWrap>
						<FieldWidth>
							<Input
								label="Path on the site"
								placeholder="/go"
								size="sm"
								maxLength={100}
								value={path}
								onChange={(event) => setPath(event.target.value)}
								error={pathWrong}
							/>
						</FieldWidth>
						<Button
							size="sm"
							variant="secondary"
							loading={change.isPending}
							disabled={pathWrong !== undefined || wanted === kept.site_path}
							onClick={() => change.mutate({ site_path: wanted })}
						>
							{wanted === null && kept.site_path !== null ? "Stop listing it" : "Save"}
						</Button>
					</Row>
					{option && (
						<Stack gap="2xs">
							<Text variant="small" tone="muted" wrap="pretty">
								In the site's Plovent options, under <Mono>server</Mono>
								{kept.former_site_paths.length > 0
									? ". The former paths keep links already shared working: leave them in for as long as those links are out."
									: "."}
							</Text>
							<ClipboardText text={option} />
						</Stack>
					)}
				</Stack>
				<Stack gap="s">
					<Text weight="medium">Where agents may link</Text>
					<Text variant="small" tone="muted" wrap="pretty">
						An agent's link leads only to your own site
						{own.length > 0 ? ` (${own.join(", ")})` : ""} or a host listed here: a name, or{" "}
						<Mono>*.partner.com</Mono> for every name under it. A person's link leads anywhere.
					</Text>
					{kept.agent_hosts.length > 0 && (
						<Stack gap="2xs">
							{kept.agent_hosts.map((listed) => (
								<Row key={listed} gap="s" alignItems="center">
									<Mono>{listed}</Mono>
									<Button
										size="sm"
										variant="ghost"
										aria-label={`Remove ${listed}`}
										disabled={change.isPending}
										onClick={() =>
											change.mutate({
												agent_hosts: kept.agent_hosts.filter((one) => one !== listed),
											})
										}
									>
										Remove
									</Button>
								</Row>
							))}
						</Stack>
					)}
					<Row gap="s" alignItems="end" flexWrap>
						<FieldWidth>
							<Input
								label="Host"
								placeholder="apps.apple.com"
								size="sm"
								maxLength={255}
								value={host}
								onChange={(event) => setHost(event.target.value)}
								error={hostWrong}
							/>
						</FieldWidth>
						<Button
							size="sm"
							variant="secondary"
							disabled={
								change.isPending ||
								host.trim() === "" ||
								hostWrong !== undefined ||
								kept.agent_hosts.includes(host.trim().toLowerCase())
							}
							onClick={() =>
								change.mutate({ agent_hosts: [...kept.agent_hosts, host.trim().toLowerCase()] })
							}
						>
							Add
						</Button>
					</Row>
				</Stack>
			</Stack>
		</Card>
	);
}

/** A link's clicks in each period of the range, over the page. */
function LinkClicks({ linkKey, onClose }: { linkKey: string | undefined; onClose: () => void }) {
	const { interval, long } = useRange();
	return (
		<Panel
			open={linkKey !== undefined}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={linkKey ?? ""}
			description={`Its clicks each ${interval} over the last ${long}, against the ${long} before, without bots, link previews and prefetches.`}
		>
			{linkKey !== undefined && (
				<Asked fallback={<Placeholder height="chart" />}>
					<ClicksOverTime linkKey={linkKey} />
				</Asked>
			)}
		</Panel>
	);
}

function ClicksOverTime({ linkKey }: { linkKey: string }) {
	const project = useProject();
	const { from, interval, long } = useRange();
	const { data } = useSuspenseQuery(
		answer(project.id, linkClicksQuestion(linkKey, from, interval)),
	);
	const periods = data.results?.periods ?? [];
	const values = data.results?.series[0]?.values ?? [];
	const before = data.results?.previous?.series[0]?.values;
	const sum = (counts: readonly number[]) => counts.reduce((total, count) => total + count, 0);
	const total = sum(values);
	// What the project noted, a post or a send, beside the clicks it brought.
	const { data: marked = [] } = useQuery(notes(project.id, periods[0] ?? from));
	return (
		<Stack gap="m">
			<Figures
				figures={[
					{
						key: "clicks",
						label: "Clicks",
						value: formatCount(total),
						change: before ? percentChange(total, sum(before)) : null,
					},
				]}
				against={`the ${long} before`}
			/>
			<LineChart
				label={`Clicks on ${linkKey} each ${interval} over the last ${long}, against the ${long} before`}
				periods={periods}
				interval={interval}
				timeZone={data.meta.timezone}
				current={values}
				previous={before}
				format={formatCount}
				currentName="Clicks"
				previousName="Before"
				notes={notesOn(periods, marked)}
			/>
		</Stack>
	);
}
