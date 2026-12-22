/**
 * Bing Webmaster Tools on the Connections page (API.md §5.72): the
 * project's API keys, each with the sites it reads, when it was last read
 * and what stops it being read; connected here with the key, which is
 * sealed on the deployment and never shown again, and the sites to read,
 * none for every verified site; read now, tested again, paused, or
 * disconnected with their tables kept.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { ClipboardText } from "@cloudflare/kumo/components/clipboard-text";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { InfoIcon, PlusIcon } from "@phosphor-icons/react";
import { Box, Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Breaks, OnPhone } from "../../components/bits.tsx";
import { ScrollX } from "../../components/table-parts.tsx";
import { Nothing } from "../../components/states.tsx";
import {
	type BingConnected,
	type BingConnection,
	changeBingWebmaster,
	connectBingWebmaster,
	DEPLOYMENT,
	mayChange,
	removeBingWebmaster,
	syncBingWebmaster,
	testBingWebmaster,
} from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { bingConnections } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { formatSearchDay } from "../search/search.ts";
import { Behind } from "./connect.tsx";

const DOCS = "https://plovent.com/docs/search#bing";

const STATUS: Record<
	BingConnection["status"],
	{ label: string; variant: "success" | "warning" | "secondary" }
> = {
	active: { label: "Reading", variant: "success" },
	paused: { label: "Paused", variant: "secondary" },
	needs_setup: { label: "Needs setup", variant: "warning" },
};

/** Sites as typed, one a line: blanks left out. */
const sitesOf = (text: string) =>
	text
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line !== "");

export function BingWebmaster() {
	const project = useProject();
	const { data } = useSuspenseQuery(bingConnections(project.id));
	const writes = mayChange("project:write");
	if (data === null) {
		return (
			<Nothing
				title="Bing Webmaster Tools isn't set up here"
				description="This deployment binds no ADS object, which keeps Bing's connections, or your account may not read them."
			/>
		);
	}
	return (
		<Stack gap="l">
			{data.results.length === 0 ? (
				<Nothing
					title="No key connected"
					description="Connect your Bing Webmaster Tools API key, and each verified site's queries, pages, crawl figures and crawl issues are read each week into the Search page, the site audit and SQL's bing_ tables."
				/>
			) : (
				<ScrollX>
					<Table>
						<Table.Header>
							<Table.Row>
								<Table.Head>Sites</Table.Head>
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
								<BingRow key={connection.id} connection={connection} writes={writes} />
							))}
						</Table.Body>
					</Table>
				</ScrollX>
			)}
			{writes ? (
				<Behind label="Connect a key">
					<BingConnectForm />
				</Behind>
			) : (
				<ByApi />
			)}
		</Stack>
	);
}

function ByApi() {
	return (
		<Stack gap="s">
			<Text variant="small" tone="muted" wrap="pretty">
				Connecting a key takes an account that may change the project's settings,{" "}
				<code>project:write</code>, which yours doesn't hold. Ask whoever runs this deployment, or
				connect it with a token that holds it:
			</Text>
			<ClipboardText
				text={`curl ${DEPLOYMENT}/v0/bing_webmaster -H "authorization: Bearer $PLOVENT_TOKEN" --json '{ "credentials": { "api_key": "…" } }'`}
			/>
		</Stack>
	);
}

/** What a test found, in a sentence. */
function testSaid(answer: BingConnected): string {
	const test = answer.test;
	if (!test) return "Tested.";
	if (test.ok) return `It can be read: ${(test.sites ?? []).join(", ")}.`;
	return test.problem ? `${test.problem.message}. ${test.problem.fix}` : "It can't be read yet.";
}

function BingRow({ connection, writes }: { connection: BingConnection; writes: boolean }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [said, setSaid] = useState<string | null>(null);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: bingConnections(project.id).queryKey });
	const act = useMutation({
		mutationFn: async (what: "sync" | "test" | "pause" | "resume" | "remove") => {
			if (what === "sync") return syncBingWebmaster(project.id, connection.id);
			if (what === "test") return testBingWebmaster(project.id, connection.id);
			if (what === "remove") return removeBingWebmaster(project.id, connection.id);
			return changeBingWebmaster(project.id, connection.id, { paused: what === "pause" });
		},
		onSuccess: async (answer, what) => {
			setSaid(
				what === "sync"
					? "Reading now: a read takes a few minutes."
					: what === "test"
						? testSaid(answer as BingConnected)
						: null,
			);
			await refresh();
		},
	});
	const sites = connection.read_sites.length > 0 ? connection.read_sites : connection.sites;
	const status = STATUS[connection.status];
	const statusSaid = (
		<Stack gap="2xs">
			<Badge variant={status.variant}>{status.label}</Badge>
			{connection.setup && (
				<Text variant="small" tone="muted" wrap="pretty">
					{`${connection.setup.message}. ${connection.setup.fix}`}
				</Text>
			)}
		</Stack>
	);
	return (
		<Table.Row>
			<Table.Cell className="min-w-48 max-w-0 w-1/2 max-sm:min-w-36">
				<Stack gap="2xs" minWidth="0">
					{sites.length === 0 ? (
						<Text tone="muted">Every verified site</Text>
					) : (
						sites.map((site) => (
							<Text key={site} weight="medium">
								<Breaks>{site}</Breaks>
								{connection.read_through[site] && (
									<Text as="span" variant="small" tone="muted">
										{` to ${formatSearchDay(connection.read_through[site])}`}
									</Text>
								)}
							</Text>
						))
					)}
					<Text variant="small" tone="muted">
						Key {connection.credential.hint}
						{connection.sites.length === 0 && sites.length > 0 ? ", every verified site" : ""}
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
			<Table.Cell className="whitespace-nowrap max-sm:hidden">
				{connection.last_success_at ? (
					<time
						dateTime={new Date(connection.last_success_at).toISOString()}
						title={formatMoment(new Date(connection.last_success_at).toISOString())}
					>
						{formatAgo(new Date(connection.last_success_at).toISOString())}
					</time>
				) : (
					<Text tone="muted">Not yet</Text>
				)}
			</Table.Cell>
			<Table.Cell className="min-w-40 max-sm:hidden">{statusSaid}</Table.Cell>
			{writes && (
				<Table.Cell className="text-end">
					<Stack gap="xs" alignItems="end">
						{editing ? (
							<SitesForm connection={connection} onDone={() => setEditing(false)} />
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
										Disconnect key {connection.credential.hint}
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
									Sites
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

/** The sites a key reads, changed: tested before they're kept. */
function SitesForm({ connection, onDone }: { connection: BingConnection; onDone: () => void }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [sites, setSites] = useState(connection.sites.join("\n"));
	const save = useMutation({
		mutationFn: () => changeBingWebmaster(project.id, connection.id, { sites: sitesOf(sites) }),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: bingConnections(project.id).queryKey });
			onDone();
		},
	});
	return (
		<Stack gap="xs" alignItems="end">
			<InputArea
				label="Sites"
				description="One a line; none for every verified site."
				size="sm"
				rows={3}
				spellCheck={false}
				value={sites}
				onValueChange={setSites}
			/>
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

/** A key connected: the key, never kept here, and the sites to read. */
function BingConnectForm() {
	const project = useProject();
	const queryClient = useQueryClient();
	const [key, setKey] = useState("");
	const [sites, setSites] = useState("");
	const connect = useMutation({
		mutationFn: () =>
			connectBingWebmaster(project.id, {
				credentials: { api_key: key.trim() },
				sites: sitesOf(sites),
			}),
		onSuccess: async () => {
			// The key goes with the request: never kept here, never shown again.
			setKey("");
			setSites("");
			await queryClient.invalidateQueries({ queryKey: bingConnections(project.id).queryKey });
		},
	});
	const connected = connect.data;
	const short = key.trim() !== "" && key.trim().length < 8;
	return (
		<Stack gap="m">
			<Stack gap="xs">
				<Text weight="medium">Connect a key</Text>
				<Text variant="small" tone="muted" wrap="pretty">
					In Bing Webmaster Tools, open Settings (top right), then API access, accept the terms, and
					under API Key choose Generate API Key. One key reads every site you've verified there.{" "}
					<Link href={DOCS} target="_blank" rel="noreferrer">
						Step by step
					</Link>
				</Text>
			</Stack>
			{connected && <Connected answer={connected} />}
			<Box maxWidth="lede">
				<Input
					label="API key"
					description="It's sealed on the deployment and never shown again."
					type="password"
					autoComplete="off"
					size="sm"
					maxLength={200}
					value={key}
					onChange={(event) => setKey(event.target.value)}
					error={short ? "That's too short to be a Bing Webmaster Tools key." : undefined}
				/>
			</Box>
			<InputArea
				label="Sites"
				description="Optional, one a line, as Bing lists them (https://example.com/) or a bare host: none for every verified site."
				size="sm"
				rows={2}
				spellCheck={false}
				value={sites}
				onValueChange={setSites}
			/>
			{connect.error && (
				<Banner variant="error" title="Not connected" description={connect.error.message} />
			)}
			<Row>
				<Button
					size="sm"
					variant="primary"
					icon={<PlusIcon />}
					loading={connect.isPending}
					disabled={key.trim() === "" || short}
					onClick={() => connect.mutate()}
				>
					Connect
				</Button>
			</Row>
		</Stack>
	);
}

/** What connecting found: read at once, or what to do before it can be. */
function Connected({ answer }: { answer: BingConnected }) {
	const connection = answer.connection;
	if (!connection) return null;
	if (connection.status === "needs_setup" && connection.setup) {
		return (
			<Banner
				variant="alert"
				icon={<InfoIcon weight="fill" />}
				title="The key is kept, and can't be read yet"
				description={`${connection.setup.message}. ${connection.setup.fix}`}
			/>
		);
	}
	return (
		<Banner
			icon={<InfoIcon weight="fill" />}
			title={`Connected: ${connection.read_sites.join(", ")}`}
			description="Its first read has started and takes a few minutes. Bing updates its figures weekly; each read takes the last six months it keeps."
		/>
	);
}
