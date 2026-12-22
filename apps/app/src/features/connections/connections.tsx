/**
 * Connections (API.md §5.72, §5.64): where Plovent reads a site's data
 * from beyond its own events. Google Search Console's properties, each with
 * its service account, its search types, the last day read and what stops it
 * being read, connected here with the service account's JSON key, pasted or
 * picked as a file and never shown again; their search types changed, a read
 * started now, tested again, paused, or disconnected with their tables kept.
 * Bing Webmaster Tools' keys the same (`bing.tsx`). IndexNow turned on or
 * off, its key files and the site audit's last post (`indexnow.tsx`). AI engines' keys, each
 * the owner's own, the market, brand and day's cap, and a run now (`ai-engines.tsx`). Ad
 * accounts are listed: they are connected with the API. Each card says
 * where it stands at its head, and keeps its form behind a button (`connect.tsx`).
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { ClipboardText } from "@cloudflare/kumo/components/clipboard-text";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { InfoIcon, PlusIcon } from "@phosphor-icons/react";
import { Box, Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Breaks, OnPhone } from "../../components/bits.tsx";
import { Card, Mono } from "../../components/cards.tsx";
import { TextFile } from "../../components/form-parts.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { ScrollX } from "../../components/table-parts.tsx";
import {
	type AdAccountObject,
	changeSearchConsole,
	connectSearchConsole,
	DEPLOYMENT,
	mayChange,
	removeSearchConsole,
	type SearchConnected,
	type SearchConnection,
	syncSearchConsole,
	testSearchConsole,
} from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import {
	adAccounts,
	aiVisibility,
	bingConnections,
	indexNow,
	searchConnections,
} from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { formatSearchDay } from "../search/search.ts";
import { AiEngines } from "./ai-engines.tsx";
import { BingWebmaster } from "./bing.tsx";
import { Behind, Stands, standingOf } from "./connect.tsx";
import { IndexNow } from "./indexnow.tsx";

const DOCS = "https://plovent.com/docs/search";

/** The search types beside `web`, which is always read. */
const OTHER_TYPES = [
	{ value: "image", label: "Image" },
	{ value: "video", label: "Video" },
	{ value: "news", label: "News" },
] as const;
type OtherType = (typeof OTHER_TYPES)[number]["value"];

/** A service account's JSON key: what it holds, read here only to say whose it is before it's sent. */
function keyProblem(text: string): string | undefined {
	if (text.trim() === "") return undefined;
	try {
		const key = JSON.parse(text) as {
			type?: unknown;
			client_email?: unknown;
			private_key?: unknown;
		};
		if (
			key.type !== "service_account" ||
			typeof key.client_email !== "string" ||
			typeof key.private_key !== "string"
		) {
			return "That's not a service account's JSON key: make one under the service account's Keys, Add key, JSON.";
		}
		return undefined;
	} catch {
		return "That's not JSON: paste the whole key file, or pick it.";
	}
}

/** The service account's email a key names, said beside the form before it's sent. */
function keyEmail(text: string): string | null {
	try {
		const email = (JSON.parse(text) as { client_email?: unknown }).client_email;
		return typeof email === "string" ? email : null;
	} catch {
		return null;
	}
}

export function Connections() {
	return (
		<>
			<PageHeader
				title="Connections"
				description="Where Plovent reads your site's data from beyond its own visits: Google Search Console and Bing Webmaster Tools, the AI engines asked whether they cite you, and ad accounts through the API."
			/>
			<PageBody>
				<Card title="Google Search Console" wide aside={<SearchConsoleStands />}>
					<Asked fallback={<Placeholder height="list" />}>
						<SearchConsole />
					</Asked>
				</Card>
				<Card title="Bing Webmaster Tools" wide aside={<BingStands />}>
					<Asked fallback={<Placeholder height="list" />}>
						<BingWebmaster />
					</Asked>
				</Card>
				<Card title="IndexNow" wide aside={<IndexNowStands />}>
					<Asked fallback={<Placeholder height="list" />}>
						<IndexNow />
					</Asked>
				</Card>
				<Card title="AI engines" wide aside={<AiEnginesStands />}>
					<Asked fallback={<Placeholder height="list" />}>
						<AiEngines />
					</Asked>
				</Card>
				<Card title="Ad accounts" wide aside={<AdAccountsStands />}>
					<Asked fallback={<Placeholder height="list" />}>
						<AdAccounts />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

/** What a card's head says of it, read beside its list and never in its way. */
const quietly = { throwOnError: false } as const;

function SearchConsoleStands() {
	const { data } = useQuery({ ...searchConnections(useProject().id), ...quietly });
	return <Stands standing={data ? standingOf(data.results.map((one) => one.status)) : null} />;
}

function BingStands() {
	const { data } = useQuery({ ...bingConnections(useProject().id), ...quietly });
	return <Stands standing={data ? standingOf(data.results.map((one) => one.status)) : null} />;
}

function IndexNowStands() {
	const { data } = useQuery({ ...indexNow(useProject().id), ...quietly });
	return (
		<Stands
			standing={
				data
					? data.indexnow
						? { label: "On", tone: "success" }
						: { label: "Off", tone: "secondary" }
					: null
			}
		/>
	);
}

function AiEnginesStands() {
	const { data } = useQuery({ ...aiVisibility(useProject().id), ...quietly });
	return (
		<Stands
			standing={
				data
					? standingOf(
							data.providers.map((one) =>
								one.problem ? "needs_setup" : one.status === "paused" ? "paused" : "active",
							),
						)
					: null
			}
		/>
	);
}

function AdAccountsStands() {
	const { data } = useQuery({ ...adAccounts(useProject().id), ...quietly });
	return <Stands standing={data ? standingOf(data.map((one) => one.status)) : null} />;
}

function SearchConsole() {
	const project = useProject();
	const { data } = useSuspenseQuery(searchConnections(project.id));
	const writes = mayChange("project:write");
	if (data === null) {
		return (
			<Nothing
				title="Search Console isn't set up here"
				description="This deployment binds no ADS object, which keeps Search Console's connections, or your account may not read them."
			/>
		);
	}
	return (
		<Stack gap="l">
			{data.results.length === 0 ? (
				<Nothing
					title="No property connected"
					description="Connect your site's Search Console property, and its clicks, impressions and positions are read each day, 16 months back, into the Search page and SQL's search_analytics tables."
				/>
			) : (
				<ScrollX>
					<Table>
						<Table.Header>
							<Table.Row>
								<Table.Head>Property</Table.Head>
								<Table.Head className="max-md:hidden">Search types</Table.Head>
								<Table.Head className="whitespace-nowrap max-sm:hidden">Last read</Table.Head>
								<Table.Head className="max-sm:hidden">Status</Table.Head>
								{writes && (
									<Table.Head>
										<Text visuallyHidden>Actions</Text>
									</Table.Head>
								)}
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{data.results.map((connection) => (
								<ConnectionRow key={connection.id} connection={connection} writes={writes} />
							))}
						</Table.Body>
					</Table>
				</ScrollX>
			)}
			{writes ? (
				<Behind label="Connect a property">
					<ConnectForm />
				</Behind>
			) : (
				<ByApi />
			)}
		</Stack>
	);
}

/** Where the person may not connect one here: who may, and how with the API. */
function ByApi() {
	return (
		<Stack gap="s">
			<Text variant="small" tone="muted" wrap="pretty">
				Connecting a property takes an account that may change the project's settings,{" "}
				<code>project:write</code>, which yours doesn't hold. Ask whoever runs this deployment, or
				connect it with a token that holds it:
			</Text>
			<ClipboardText
				text={`curl ${DEPLOYMENT}/v0/search_console -H "authorization: Bearer $PLOVENT_TOKEN" --json '{ "property": "sc-domain:example.com", "credentials": { "service_account": … } }'`}
			/>
		</Stack>
	);
}

const STATUS: Record<
	SearchConnection["status"],
	{ label: string; variant: "success" | "warning" | "secondary" }
> = {
	active: { label: "Reading", variant: "success" },
	paused: { label: "Paused", variant: "secondary" },
	needs_setup: { label: "Needs setup", variant: "warning" },
};

function ConnectionRow({ connection, writes }: { connection: SearchConnection; writes: boolean }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [said, setSaid] = useState<string | null>(null);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: searchConnections(project.id).queryKey });
	const act = useMutation({
		mutationFn: async (what: "sync" | "test" | "pause" | "resume" | "remove") => {
			if (what === "sync") return syncSearchConsole(project.id, connection.id);
			if (what === "test") return testSearchConsole(project.id, connection.id);
			if (what === "remove") return removeSearchConsole(project.id, connection.id);
			return changeSearchConsole(project.id, connection.id, { paused: what === "pause" });
		},
		onSuccess: async (answer, what) => {
			setSaid(
				what === "sync"
					? "Reading now: a first read takes a few minutes, and reaches back 16 months over the hour after."
					: what === "test"
						? testSaid(answer as SearchConnected)
						: null,
			);
			await refresh();
		},
	});
	const read = Object.entries(connection.read_through)
		.map(
			([type, day]) =>
				`${type === "web" ? "" : `${type === "generative_ai" ? "AI Overviews" : type}: `}to ${formatSearchDay(day as string)}`,
		)
		.join(", ");
	const status = STATUS[connection.status];
	const statusSaid = (
		<Stack gap="2xs">
			<Badge variant={status.variant}>{status.label}</Badge>
			{connection.setup && (
				<Text variant="small" tone="muted" wrap="pretty">
					{/* It names the service account's email, which has nowhere to break. */}
					<Breaks>{`${connection.setup.message}. ${connection.setup.fix}`}</Breaks>
				</Text>
			)}
		</Stack>
	);
	return (
		<Table.Row>
			<Table.Cell className="min-w-48 max-w-0 w-1/3 max-sm:min-w-36">
				<Stack gap="2xs" minWidth="0">
					<Text weight="medium">
						<Breaks>{connection.property}</Breaks>
					</Text>
					<Text variant="small" tone="muted">
						<Breaks>{connection.credential.hint}</Breaks>
					</Text>
					{/* On a phone, its status and last read here, their columns hidden, so its actions stay in sight. */}
					<OnPhone>
						<Stack gap="2xs">
							{statusSaid}
							<Text variant="small" tone="muted">
								{connection.last_success_at
									? `Read ${formatAgo(new Date(connection.last_success_at).toISOString())}`
									: "Not read yet"}
							</Text>
						</Stack>
					</OnPhone>
				</Stack>
			</Table.Cell>
			<Table.Cell className="max-md:hidden">{connection.search_types.join(", ")}</Table.Cell>
			<Table.Cell className="min-w-32 max-sm:hidden">
				{connection.last_success_at ? (
					<Stack gap="2xs">
						<time
							className="whitespace-nowrap"
							dateTime={new Date(connection.last_success_at).toISOString()}
							title={formatMoment(new Date(connection.last_success_at).toISOString())}
						>
							{formatAgo(new Date(connection.last_success_at).toISOString())}
						</time>
						{/* A day for each search type read: wrapped, never pushing the row's actions off the page. */}
						{read && (
							<Text variant="small" tone="muted" wrap="pretty">
								{read}
							</Text>
						)}
					</Stack>
				) : (
					<Text tone="muted">Not yet</Text>
				)}
			</Table.Cell>
			<Table.Cell className="min-w-40 max-sm:hidden">{statusSaid}</Table.Cell>
			{writes && (
				<Table.Cell className="text-end">
					<Stack gap="xs" alignItems="end">
						{editing ? (
							<TypesForm connection={connection} onDone={() => setEditing(false)} />
						) : confirming ? (
							<Stack gap="2xs" alignItems="end">
								<Text variant="small" tone="muted" wrap="pretty">
									It's read no more. Its rows stay in SQL's tables, yours to drop.
								</Text>
								<Row gap="xs" justifyContent="end">
									<Button
										size="sm"
										variant="ghost"
										onClick={() => setConfirming(false)}
										disabled={act.isPending}
									>
										Keep
									</Button>
									<Button
										size="sm"
										variant="destructive"
										loading={act.isPending}
										onClick={() => act.mutate("remove")}
									>
										Disconnect {connection.property}
									</Button>
								</Row>
							</Stack>
						) : (
							<Row gap="2xs" justifyContent="end" flexWrap>
								<Button
									size="sm"
									variant="ghost"
									disabled={act.isPending}
									onClick={() => act.mutate("sync")}
								>
									Read now
								</Button>
								<Button
									size="sm"
									variant="ghost"
									disabled={act.isPending}
									onClick={() => act.mutate("test")}
								>
									Test
								</Button>
								<Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
									Search types
								</Button>
								<Button
									size="sm"
									variant="ghost"
									disabled={act.isPending}
									onClick={() => act.mutate(connection.status === "paused" ? "resume" : "pause")}
								>
									{connection.status === "paused" ? "Resume" : "Pause"}
								</Button>
								<Button
									size="sm"
									variant="secondary-destructive"
									onClick={() => setConfirming(true)}
								>
									Disconnect
								</Button>
							</Row>
						)}
						{act.error && (
							<Banner variant="error" title="Not done" description={act.error.message} />
						)}
						{said && (
							<Text variant="small" tone="muted" wrap="pretty" aria-live="polite">
								{said}
							</Text>
						)}
					</Stack>
				</Table.Cell>
			)}
		</Table.Row>
	);
}

/** What a test found, in a sentence. */
function testSaid(answer: SearchConnected): string {
	const test = answer.test;
	if (!test) return "Tested.";
	if (test.ok) return ["It can be read.", ...(test.notes ?? [])].join(" ");
	return test.problem ? `${test.problem.message}. ${test.problem.fix}` : "It can't be read yet.";
}

/** The search types read beside `web`, changed: each one added is read 16 months back. */
function TypesForm({ connection, onDone }: { connection: SearchConnection; onDone: () => void }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [types, setTypes] = useState<Set<OtherType>>(
		() => new Set(connection.search_types.filter((type): type is OtherType => type !== "web")),
	);
	const save = useMutation({
		mutationFn: () =>
			changeSearchConsole(project.id, connection.id, { search_types: ["web", ...types] }),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: searchConnections(project.id).queryKey });
			onDone();
		},
	});
	return (
		<Stack gap="xs" alignItems="end">
			<TypeChoice types={types} onChange={setTypes} />
			{save.error && (
				<Banner variant="error" title="Not changed" description={save.error.message} />
			)}
			<Row gap="xs" justifyContent="end">
				<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onDone}>
					Cancel
				</Button>
				<Button size="sm" variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
					Save
				</Button>
			</Row>
		</Stack>
	);
}

/** Web, always; image, video and news, each a choice. */
function TypeChoice({
	types,
	onChange,
}: {
	types: ReadonlySet<OtherType>;
	onChange: (types: Set<OtherType>) => void;
}) {
	return (
		<Row gap="m" alignItems="center" flexWrap>
			<Checkbox label="Web" checked disabled />
			{OTHER_TYPES.map((type) => (
				<Checkbox
					key={type.value}
					label={type.label}
					checked={types.has(type.value)}
					onCheckedChange={(checked) => {
						const next = new Set(types);
						if (checked) next.add(type.value);
						else next.delete(type.value);
						onChange(next);
					}}
				/>
			))}
		</Row>
	);
}

/** A property connected: its name, the service account's key, pasted or picked, and its search types. */
function ConnectForm() {
	const project = useProject();
	const queryClient = useQueryClient();
	const [property, setProperty] = useState("");
	const [key, setKey] = useState("");
	const [types, setTypes] = useState<Set<OtherType>>(() => new Set());
	const connect = useMutation({
		mutationFn: () =>
			connectSearchConsole(project.id, {
				property: property.trim(),
				credentials: { service_account: key },
				search_types: ["web", ...types],
			}),
		onSuccess: async () => {
			// The key goes with the request: never kept here, never shown again.
			setKey("");
			setProperty("");
			setTypes(new Set());
			await queryClient.invalidateQueries({ queryKey: searchConnections(project.id).queryKey });
		},
	});
	const problem = keyProblem(key);
	const email = problem ? null : keyEmail(key);
	const connected = connect.data;
	return (
		<Stack gap="m">
			<Stack gap="xs">
				<Text weight="medium">Connect a property</Text>
				<Text variant="small" tone="muted" wrap="pretty">
					In Google Cloud, make a service account in any project (no billing needed), enable the
					Google Search Console API there, and make the service account a JSON key. Then in Search
					Console, under Settings, Users and permissions, add the service account's email as a{" "}
					<Text weight="semibold">Restricted</Text> user of the property.{" "}
					<Link href={DOCS} target="_blank" rel="noreferrer">
						Step by step
					</Link>
				</Text>
			</Stack>
			{connected && <Connected answer={connected} />}
			<Box maxWidth="lede">
				<Input
					label="Property"
					description="As Search Console lists it: sc-domain:example.com, or https://www.example.com/. Its address from Search Console works too."
					placeholder="sc-domain:example.com"
					size="sm"
					maxLength={2000}
					value={property}
					onChange={(event) => setProperty(event.target.value)}
				/>
			</Box>
			<InputArea
				label="Service account key"
				description="Paste the JSON key file, or pick it below. It's sealed on the deployment and never shown again."
				size="sm"
				rows={4}
				spellCheck={false}
				autoComplete="off"
				value={key}
				onValueChange={setKey}
				error={problem}
			/>
			<TextFile
				id="search-console-key-file"
				label="Or pick the key file"
				accept="application/json,.json"
				maxBytes={16_384}
				tooLarge="That file is too large to be a service account's key."
				onText={setKey}
			/>
			{email && (
				<Text variant="small" tone="muted">
					Add <Mono>{email}</Mono> to the property as a Restricted user, if it isn't yet.
				</Text>
			)}
			<Stack gap="2xs">
				<Text variant="small" tone="muted">
					Search types
				</Text>
				<TypeChoice types={types} onChange={setTypes} />
			</Stack>
			{connect.error && (
				<Banner variant="error" title="Not connected" description={connect.error.message} />
			)}
			<Row>
				<Button
					size="sm"
					variant="primary"
					icon={<PlusIcon />}
					loading={connect.isPending}
					disabled={property.trim() === "" || key.trim() === "" || problem !== undefined}
					onClick={() => connect.mutate()}
				>
					Connect
				</Button>
			</Row>
		</Stack>
	);
}

/** What connecting found: read at once, or what to do before it can be. */
function Connected({ answer }: { answer: SearchConnected }) {
	const connection = answer.connection;
	if (!connection) return null;
	const test = answer.test;
	if (connection.status === "needs_setup" && connection.setup) {
		return (
			<Banner
				variant="alert"
				icon={<InfoIcon weight="fill" />}
				title={`${connection.property} is kept, and can't be read yet`}
				description={`${connection.setup.message}. ${connection.setup.fix}`}
			/>
		);
	}
	return (
		<Banner
			icon={<InfoIcon weight="fill" />}
			title={`${connection.property} is connected`}
			description={[
				"Its first read has started: the last few days within minutes, 16 months back over the hour after.",
				...(test?.notes ?? []),
			].join(" ")}
		/>
	);
}

const PLATFORMS: Record<AdAccountObject["platform"], string> = {
	google: "Google Ads",
	meta: "Meta",
	openai: "OpenAI",
};

/** The project's ad accounts, listed: connected with the API, as their credentials are a person's to give there. */
function AdAccounts() {
	const project = useProject();
	const { data } = useSuspenseQuery(adAccounts(project.id));
	const how = (
		<Text variant="small" tone="muted" wrap="pretty">
			Ad accounts are connected with the API, <code>POST /v0/ad_accounts</code>, or the{" "}
			<code>ad_accounts</code> MCP tool, by a person with <code>project:write</code>: the credential
			is theirs to give.
		</Text>
	);
	if (data === null) {
		return (
			<Nothing
				title="Ad accounts aren't set up here"
				description="This deployment binds no ADS object, or your account may not read them."
			/>
		);
	}
	if (data.length === 0) {
		return (
			<Stack gap="s">
				<Nothing
					title="No ad accounts connected"
					description="Google Ads, Meta and OpenAI ad accounts are read each day beside the visits their ads send."
				/>
				{how}
			</Stack>
		);
	}
	return (
		<Stack gap="s">
			<ScrollX>
				<Table>
					<Table.Header>
						<Table.Row>
							<Table.Head>Account</Table.Head>
							<Table.Head>Platform</Table.Head>
							<Table.Head className="whitespace-nowrap">Last read</Table.Head>
							<Table.Head>Status</Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{data.map((account) => (
							<Table.Row key={account.id}>
								<Table.Cell>
									<Stack gap="2xs">
										<Text weight="medium">{account.name ?? account.account_id}</Text>
										{account.name && (
											<Text variant="small" tone="muted">
												{account.account_id}
											</Text>
										)}
									</Stack>
								</Table.Cell>
								<Table.Cell>{PLATFORMS[account.platform]}</Table.Cell>
								<Table.Cell className="whitespace-nowrap">
									{account.last_success_at ? (
										formatAgo(new Date(account.last_success_at).toISOString())
									) : (
										<Text tone="muted">Not yet</Text>
									)}
								</Table.Cell>
								<Table.Cell>
									<Stack gap="2xs">
										<Badge
											variant={
												account.status === "active"
													? "success"
													: account.status === "needs_setup"
														? "warning"
														: "secondary"
											}
										>
											{account.status === "needs_setup"
												? "Needs setup"
												: account.status === "active"
													? "Reading"
													: account.status === "paused"
														? "Paused"
														: "Removing"}
										</Badge>
										{account.setup && (
											<Text variant="small" tone="muted" wrap="pretty">
												{`${account.setup.message}. ${account.setup.fix}`}
											</Text>
										)}
									</Stack>
								</Table.Cell>
							</Table.Row>
						))}
					</Table.Body>
				</Table>
			</ScrollX>
			{how}
		</Stack>
	);
}
