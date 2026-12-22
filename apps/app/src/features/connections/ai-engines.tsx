/**
 * AI engines on the Connections page (API.md §5.72): the keys AI
 * visibility asks answer engines with, each the owner's own and billed to
 * their account, sealed on the deployment and never shown again; each
 * provider's engines, paused or removed; the market asked from, the brand
 * looked for, the prompts active at most and the day's cap; what was spent today and
 * the last run, and a run now. It says, before any key is given, that each
 * prompt's text goes to the providers whose keys are given.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { GearIcon, InfoIcon, PlusIcon } from "@phosphor-icons/react";
import { Box, Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Breaks, OnPhone } from "../../components/bits.tsx";
import { ScrollX } from "../../components/table-parts.tsx";
import { Nothing } from "../../components/states.tsx";
import {
	type AiProviderId,
	type AiVisibilityState,
	changeAiEngine,
	changeAiVisibilitySettings,
	connectAiEngine,
	mayChange,
	removeAiEngine,
	runAiVisibility,
} from "../../lib/api.ts";
import { formatAgo, formatCount, formatMoment } from "../../lib/format.ts";
import { aiVisibility, settings } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Behind } from "./connect.tsx";

const DOCS = "https://plovent.com/docs/search#ai-visibility";

type Provider = AiVisibilityState["providers"][number];
type Engine = AiVisibilityState["engines"][number];

/** Each provider, how its key is given, and where to make one. */
const PROVIDERS: ReadonlyArray<{
	id: AiProviderId;
	label: string;
	login: boolean;
	where: string;
}> = [
	{
		id: "anthropic",
		label: "Anthropic",
		login: false,
		where: "Claude Console, Settings, API keys",
	},
	{ id: "openai", label: "OpenAI", login: false, where: "OpenAI's platform, API keys" },
	{ id: "perplexity", label: "Perplexity", login: false, where: "Perplexity's API settings" },
	{
		id: "dataforseo",
		label: "DataForSEO",
		login: true,
		where: "DataForSEO's dashboard, API Access: its API login and password",
	},
];

const usd = (n: number) =>
	new Intl.NumberFormat("en", {
		style: "currency",
		currency: "USD",
		maximumFractionDigits: n < 1 ? 3 : 2,
	}).format(n);

export function AiEngines() {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data } = useSuspenseQuery(aiVisibility(project.id));
	const writes = mayChange("project:write");
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: aiVisibility(project.id).queryKey });
	const run = useMutation({
		mutationFn: () => runAiVisibility(project.id),
		onSuccess: refresh,
	});
	if (data === null) {
		return (
			<Nothing
				title="AI visibility isn't set up here"
				description="This deployment binds no ADS object, which keeps AI visibility's keys and runs, or your account may not read them."
			/>
		);
	}
	const last = data.runs[0];
	return (
		<Stack gap="l">
			<Banner
				icon={<InfoIcon weight="fill" />}
				title="Your keys, your accounts"
				description={data.notice}
			/>
			{data.providers.length === 0 ? (
				<Nothing
					title="No engine's key given"
					description="Give a provider's key, and each active prompt on the Search page's AI visibility tab is asked of its engines once a day, to see whether their answers cite your site."
				/>
			) : (
				<ScrollX>
					<Table>
						<Table.Header>
							<Table.Row>
								<Table.Head>Provider</Table.Head>
								<Table.Head>Engines</Table.Head>
								<Table.Head className="max-sm:hidden">Status</Table.Head>
								{writes && (
									<Table.Head>
										<Text visuallyHidden>Actions</Text>
									</Table.Head>
								)}
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{data.providers.map((provider) => (
								<ProviderRow
									key={provider.provider}
									provider={provider}
									engines={data.engines.filter((one) => one.provider === provider.provider)}
									writes={writes}
								/>
							))}
						</Table.Body>
					</Table>
				</ScrollX>
			)}
			<Text variant="small" tone="muted" wrap="pretty" aria-live="polite">
				{`Today: ${usd(data.today.spent_usd)} of ${usd(data.settings.daily_usd)} spent, ${formatCount(data.today.calls)} ${data.today.calls === 1 ? "call" : "calls"}. `}
				{last
					? `Last run ${formatAgo(new Date(last.started_at).toISOString())}: ${last.checks} checks${last.failed > 0 ? `, ${last.failed} failed` : ""}${last.stopped === "budget" ? ", stopped at the day's cap" : ""}.`
					: "No run yet: the daily run starts from 06:00 UTC."}
			</Text>
			{writes && (
				<Row gap="xs" alignItems="center">
					<Button
						size="sm"
						variant="secondary"
						loading={run.isPending}
						disabled={data.status !== "on"}
						onClick={() => run.mutate()}
					>
						Run now
					</Button>
					{run.error && <Text variant="small">{run.error.message}</Text>}
					{run.isSuccess && (
						<Text variant="small" tone="muted">
							Running: checks are written as it ends.
						</Text>
					)}
				</Row>
			)}
			{writes && (
				<Stack gap="s">
					<Behind label="Give a key">
						<KeyForm state={data} />
					</Behind>
					<Behind label="Settings" icon={<GearIcon />}>
						<SettingsForm state={data} />
					</Behind>
				</Stack>
			)}
		</Stack>
	);
}

function ProviderRow({
	provider,
	engines,
	writes,
}: {
	provider: Provider;
	engines: Engine[];
	writes: boolean;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const act = useMutation({
		mutationFn: async (what: "pause" | "resume" | "remove") =>
			what === "remove"
				? removeAiEngine(project.id, provider.provider)
				: changeAiEngine(project.id, provider.provider, { paused: what === "pause" }),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: aiVisibility(project.id).queryKey }),
	});
	const toggle = useMutation({
		mutationFn: (next: Engine["engine"][]) =>
			changeAiEngine(project.id, provider.provider, { engines: next }),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: aiVisibility(project.id).queryKey }),
	});
	const statusSaid = (
		<Stack gap="2xs">
			<Badge variant={provider.status === "paused" ? "secondary" : "success"}>
				{provider.status === "paused" ? "Paused" : "On"}
			</Badge>
			{provider.problem && (
				<Text variant="small" tone="muted" wrap="pretty">
					{`${provider.problem.message}. ${provider.problem.fix}`}
				</Text>
			)}
			{provider.last_check_at && (
				<Text variant="small" tone="muted">
					Last asked{" "}
					<time
						dateTime={new Date(provider.last_check_at).toISOString()}
						title={formatMoment(new Date(provider.last_check_at).toISOString())}
					>
						{formatAgo(new Date(provider.last_check_at).toISOString())}
					</time>
				</Text>
			)}
		</Stack>
	);
	return (
		<Table.Row>
			<Table.Cell className="min-w-40 max-sm:min-w-0">
				<Stack gap="2xs">
					<Text weight="medium">{provider.label}</Text>
					<Text variant="small" tone="muted">
						{provider.credential.kind === "login" ? "Login " : "Key "}
						{/* A login is an email, which has nowhere to break. */}
						<Breaks>{provider.credential.hint}</Breaks>
						{provider.model ? `, ${provider.model}` : ""}
					</Text>
					{/* On a phone, its status here, its column hidden, so its engines and actions stay in sight. */}
					<OnPhone>{statusSaid}</OnPhone>
				</Stack>
			</Table.Cell>
			<Table.Cell className="min-w-56 max-sm:min-w-0">
				<Stack gap="2xs">
					{engines.map((engine) => (
						<Checkbox
							key={engine.engine}
							label={`${engine.label}, about ${usd(engine.measured_usd)} a check`}
							checked={provider.engines.includes(engine.engine)}
							disabled={!writes || toggle.isPending}
							onCheckedChange={(checked) => {
								const next = checked
									? [...provider.engines, engine.engine]
									: provider.engines.filter((one) => one !== engine.engine);
								if (next.length > 0) toggle.mutate(next);
							}}
						/>
					))}
				</Stack>
			</Table.Cell>
			<Table.Cell className="min-w-40 max-sm:hidden">{statusSaid}</Table.Cell>
			{writes && (
				<Table.Cell className="text-end">
					{confirming ? (
						<Row gap="xs" justifyContent="end">
							<Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
								Keep
							</Button>
							<Button
								size="sm"
								variant="destructive"
								loading={act.isPending}
								onClick={() => act.mutate("remove")}
							>
								Remove {provider.label}'s key
							</Button>
						</Row>
					) : (
						<Row gap="2xs" justifyContent="end" flexWrap>
							<Button
								size="sm"
								variant="ghost"
								disabled={act.isPending}
								onClick={() => act.mutate(provider.status === "paused" ? "resume" : "pause")}
							>
								{provider.status === "paused" ? "Resume" : "Pause"}
							</Button>
							<Button size="sm" variant="secondary-destructive" onClick={() => setConfirming(true)}>
								Remove
							</Button>
						</Row>
					)}
					{(act.error ?? toggle.error) && (
						<Banner
							variant="error"
							title="Not done"
							description={(act.error ?? toggle.error)?.message}
						/>
					)}
				</Table.Cell>
			)}
		</Table.Row>
	);
}

/** A provider's key given: never kept here, never shown again. */
function KeyForm({ state }: { state: AiVisibilityState }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [provider, setProvider] = useState<AiProviderId>("anthropic");
	const [key, setKey] = useState("");
	const [login, setLogin] = useState("");
	const [model, setModel] = useState("");
	const chosen = PROVIDERS.find((one) => one.id === provider) ?? PROVIDERS[0];
	const settable = state.engines.some((one) => one.provider === provider && one.model_settable);
	const given = state.providers.some((one) => one.provider === provider);
	const save = useMutation({
		mutationFn: () =>
			connectAiEngine(project.id, provider, {
				credentials: chosen?.login
					? { login: login.trim(), password: key }
					: { api_key: key.trim() },
				...(settable && model.trim() ? { model: model.trim() } : {}),
			}),
		onSuccess: async () => {
			// The key goes with the request: never kept here, never shown again.
			setKey("");
			setLogin("");
			setModel("");
			await queryClient.invalidateQueries({ queryKey: aiVisibility(project.id).queryKey });
		},
	});
	const ready = key.trim().length >= 8 && (!chosen?.login || login.trim().length >= 3);
	return (
		<Stack gap="m">
			<Stack gap="xs">
				<Text weight="medium">Give a key</Text>
				<Text variant="small" tone="muted" wrap="pretty">
					Each provider bills its own calls to your account: Claude with web search about $0.08 a
					check, OpenAI's about $0.03, Perplexity's under a cent, and DataForSEO's surfaces
					(ChatGPT, Google AI Overview and AI Mode, Gemini) under half a cent, as PostHog measured
					them.{" "}
					<Link href={DOCS} target="_blank" rel="noreferrer">
						What each costs
					</Link>
				</Text>
			</Stack>
			<Row gap="xs" flexWrap>
				{PROVIDERS.map((one) => (
					<Button
						key={one.id}
						size="sm"
						variant={one.id === provider ? "primary" : "ghost"}
						aria-pressed={one.id === provider}
						onClick={() => setProvider(one.id)}
					>
						{one.label}
					</Button>
				))}
			</Row>
			<Text variant="small" tone="muted">
				{`From ${chosen?.where}.${given ? " A new one replaces the key given." : ""}`}
			</Text>
			<Box maxWidth="lede">
				<Stack gap="s">
					{chosen?.login && (
						<Input
							label="API login"
							size="sm"
							autoComplete="off"
							maxLength={200}
							value={login}
							onChange={(event) => setLogin(event.target.value)}
						/>
					)}
					<Input
						label={chosen?.login ? "API password" : "API key"}
						description="It's sealed on the deployment and never shown again."
						type="password"
						autoComplete="off"
						size="sm"
						maxLength={400}
						value={key}
						onChange={(event) => setKey(event.target.value)}
					/>
					{settable && (
						<Input
							label="Model"
							description={`Optional: ${state.engines.find((one) => one.provider === provider)?.model ?? ""} unless set.`}
							size="sm"
							spellCheck={false}
							maxLength={80}
							value={model}
							onChange={(event) => setModel(event.target.value)}
						/>
					)}
				</Stack>
			</Box>
			{save.error && <Banner variant="error" title="Not kept" description={save.error.message} />}
			<Row>
				<Button
					size="sm"
					variant="primary"
					icon={<PlusIcon />}
					loading={save.isPending}
					disabled={!ready}
					onClick={() => save.mutate()}
				>
					{given ? "Replace key" : "Give key"}
				</Button>
			</Row>
		</Stack>
	);
}

/** The market asked from, the brand looked for, the prompts active at most and the day's cap. */
function SettingsForm({ state }: { state: AiVisibilityState }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [cap, setCap] = useState(String(state.settings.daily_usd));
	const [prompts, setPrompts] = useState(String(state.settings.prompts));
	const [brand, setBrand] = useState(state.settings.brand ?? "");
	const [country, setCountry] = useState(state.settings.country);
	const [language, setLanguage] = useState(state.settings.language);
	const save = useMutation({
		mutationFn: () =>
			changeAiVisibilitySettings(project.id, {
				ai_visibility_daily_usd: Number(cap),
				ai_visibility_prompts: Number(prompts),
				ai_visibility_brand: brand.trim() === "" ? null : brand.trim(),
				ai_visibility_country: country.trim().toUpperCase(),
				ai_visibility_language: language.trim().toLowerCase(),
			}),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: aiVisibility(project.id).queryKey }),
				queryClient.invalidateQueries({ queryKey: settings(project.id).queryKey }),
			]);
		},
	});
	return (
		<Stack gap="s">
			<Text weight="medium">Settings</Text>
			<Row gap="s" flexWrap alignItems="start">
				<Input
					label="Day's cap, US dollars"
					size="sm"
					inputMode="decimal"
					value={cap}
					onChange={(event) => setCap(event.target.value)}
				/>
				<Input
					label="Active prompts"
					description="At most, 1 to 100"
					size="sm"
					inputMode="numeric"
					value={prompts}
					onChange={(event) => setPrompts(event.target.value)}
				/>
				<Input
					label="Brand name"
					description="Looked for in answers, beside your hosts' names"
					size="sm"
					maxLength={100}
					value={brand}
					onChange={(event) => setBrand(event.target.value)}
				/>
				<Input
					label="Country"
					description="Two letters: US, GB, DE"
					size="sm"
					maxLength={2}
					value={country}
					onChange={(event) => setCountry(event.target.value)}
				/>
				<Input
					label="Language"
					description="Two letters: en, de"
					size="sm"
					maxLength={2}
					value={language}
					onChange={(event) => setLanguage(event.target.value)}
				/>
			</Row>
			{save.error && (
				<Banner variant="error" title="Not changed" description={save.error.message} />
			)}
			<Row>
				<Button
					size="sm"
					variant="secondary"
					loading={save.isPending}
					onClick={() => save.mutate()}
				>
					Save settings
				</Button>
			</Row>
		</Stack>
	);
}
