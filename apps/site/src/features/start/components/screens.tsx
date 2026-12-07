/**
 * The flow's screens, one per branch (journey.ts): sign in, choose an
 * account, and what that account leads to. The routes under /start load
 * their data and render these.
 */

import {
	ArchiveIcon,
	ArrowRightIcon,
	ArrowsClockwiseIcon,
	ArrowCircleUpIcon,
	BroomIcon,
	CubeIcon,
	KeyIcon,
	LightningIcon,
	ListChecksIcon,
	LockKeyIcon,
	MagnifyingGlassIcon,
	PaperPlaneTiltIcon,
	TableIcon,
	TimerIcon,
	TrashIcon,
} from "@phosphor-icons/react/ssr";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { type MouseEvent, type ReactNode, useEffect, useState } from "react";

import { AgentCopy } from "../../../components/agent-copy.tsx";
import { type ButtonAction, ButtonList } from "../../../components/button.tsx";
import { CopyCommand } from "../../../components/copy-command.tsx";
import { Linked } from "../../../components/dashboard-link.tsx";
import { ExternalLink } from "../../../components/external-link.tsx";
import { SensitiveSwitch } from "../../../components/sensitive-switch.tsx";
import { InstallCommand } from "../../../components/install-command.tsx";
import { InstallDiagram } from "../../../components/install-diagram.tsx";
import {
	InstallScene,
	type Piece,
	type PieceState,
} from "../../../components/install-scene/install-scene.tsx";
import { LocationMark } from "../../../components/location-mark.tsx";
import { Morph } from "../../../components/morph.tsx";
import { formatUsd } from "../../../components/price-bars.tsx";
import {
	CardChoice,
	Choice,
	ChoiceList,
	Form,
	Panel,
	SignInButton,
	StepList,
	SubmitButton,
	TextField,
	WaitlistForm,
} from "../../../components/start.tsx";
import { TermsNote } from "../../../components/terms.tsx";
import { Row, Stack, Text } from "@plovent/ui";
import { live } from "../../../lib/live/live.ts";
import {
	failure,
	finished,
	type Install,
	partsOf,
	siteHostsCommand,
	type Step,
	type RunStepId,
	waitingOnYou,
} from "../install.ts";
import type { Taken } from "../cloudflare.ts";
import { EVENTS_PER_PAGE_VIEW, estimateOf, type Traffic } from "../estimate.ts";
import {
	type Account,
	type Branch,
	type Deployment,
	LOCATIONS,
	type Location,
	type Person,
	statusOf,
} from "../journey.ts";
import {
	beginInstall,
	beginRun,
	joinWaitlist,
	openDashboard,
	revealAdminToken,
} from "../server.ts";
import type { Asked } from "../trip.ts";
import { AccountSwitcher } from "./account-switcher.tsx";
import { StartLayout } from "./start-layout.tsx";

/**
 * Begins a run from the person's own session, then goes to Cloudflare's
 * consent for it: nothing where it went, or why it didn't, to say.
 */
function useBegin() {
	const begin = useServerFn(beginRun);
	return async (asked: Asked): Promise<string | undefined> => {
		try {
			const result = await begin({ data: asked });
			if ("problem" in result) return result.problem;
			// A full page load: off to Cloudflare's consent, and back to the run's progress.
			window.location.assign(result.authorize);
			return undefined;
		} catch {
			return "That didn't go through. Try again.";
		}
	};
}

/** What /start?error= says. */
const ERRORS: Record<string, string> = {
	declined: "Cloudflare said you declined, so nothing was set up. Sign in again whenever you like.",
	expired: "That sign-in took too long or came from another tab. Sign in again.",
	lapsed: "Your sign-in with Cloudflare has ended. Sign in again.",
	failed:
		"Cloudflare didn't let the sign-in finish. Sign in again; if it keeps happening, the docs have the manual steps.",
	unavailable:
		"Signing in with Cloudflare isn't open yet. Until it is, your coding agent or the docs can set Plovent up.",
};

export function SignInScreen({ available, error }: { available: boolean; error?: string }) {
	const message = error ? ERRORS[error] : undefined;
	return (
		<StartLayout
			title="Get Started"
			lede="Plovent runs in your own Cloudflare account. Sign in, choose the account, and it sets itself up there."
		>
			<Panel enter={220}>
				{message && (
					<Text as="p" tone="accent-ink" wrap="pretty">
						{message}
					</Text>
				)}
				{available && (
					<Stack gap="s">
						<Row>
							<SignInButton
								onClick={(link) => live.capture("cta_clicked", { cta: "start_sign_in" }, link)}
							/>
						</Row>
						<TermsNote />
					</Stack>
				)}
				<Stack gap="s">
					<Text as="p" variant="small" tone="muted">
						Rather set it up from your editor? Let your agent handle setup.
					</Text>
					<Row flexWrap gap="m">
						<AgentCopy
							onCopy={(button) => live.capture("agent_copied", { from: "start" }, button)}
						/>
					</Row>
				</Stack>
			</Panel>
		</StartLayout>
	);
}

const PLAN = { paid: "Workers Paid", free: "Free plan", unknown: "Plan not shown" } as const;

const toneOf = (account: Account) => {
	const status = statusOf(account);
	if (account.deployments.length > 0) return "ready" as const;
	return status === "Ready to install" ? ("plain" as const) : ("waiting" as const);
};

export function AccountsScreen({ person, accounts }: { person: Person; accounts: Account[] }) {
	return (
		<StartLayout
			title="Choose an account"
			lede="Where Plovent runs, and where every event it takes is kept."
			person={person}
		>
			<Panel enter={220}>
				{accounts.length === 0 ? (
					<Text as="p" wrap="pretty">
						This Cloudflare login has no accounts Plovent can see. Sign out and sign in with the one
						your sites are on.
					</Text>
				) : (
					<ChoiceList label="Your Cloudflare accounts">
						{accounts.map((account) => (
							<Choice
								key={account.id}
								href={`/start/${account.id}`}
								title={account.name}
								meta={PLAN[account.plan]}
								status={statusOf(account)}
								tone={toneOf(account)}
							/>
						))}
					</ChoiceList>
				)}
			</Panel>
		</StartLayout>
	);
}

const NONE: Install[] = [];

/** The screen an account leads to. */
export function AccountScreen({
	person,
	account,
	branch,
	origin,
	error,
	needsWorkersPaid = false,
	left,
	near,
	unfinished = NONE,
	traffic = null,
	served,
}: {
	person: Person;
	account: Account;
	branch: Branch;
	/** The site's own, for links to send. */
	origin: string;
	/** Why Install's consent came back without an install. */
	error?: string;
	/** An install's first step found the account without Workers Paid. */
	needsWorkersPaid?: boolean;
	/** The install form as it was left, back from Cloudflare's consent. */
	left?: {
		name?: string | undefined;
		location?: string | undefined;
		taken?: string | undefined;
	};
	/** Where the install form's location starts: near the person installing. */
	near?: Location | undefined;
	/** Their installs here that haven't finished. */
	unfinished?: Install[];
	/** What the account's sites drew last week, where Cloudflare said. */
	traffic?: Traffic | null;
	/** A deployment whose capture was just served from a domain, and where. */
	served?: { name: string; at: string } | undefined;
}) {
	if (needsWorkersPaid && branch.kind === "install")
		return <UpgradeScreen person={person} account={account} found />;
	switch (branch.kind) {
		case "open":
			return (
				<OpenScreen
					person={person}
					account={account}
					deployments={[branch.deployment]}
					unfinished={unfinished}
					error={error}
					served={served}
				/>
			);
		case "choose":
			return (
				<OpenScreen
					person={person}
					account={account}
					deployments={branch.deployments}
					unfinished={unfinished}
					error={error}
					served={served}
				/>
			);
		case "install":
			return (
				<InstallForm
					person={person}
					account={account}
					error={error}
					left={left}
					near={near}
					unfinished={unfinished}
					traffic={traffic}
				/>
			);
		case "upgrade":
			return <UpgradeScreen person={person} account={account} />;
		case "ask-admin":
			return <AskAdminScreen person={person} account={account} origin={origin} />;
	}
}

function OpenScreen({
	person,
	account,
	deployments,
	unfinished,
	error,
	served,
}: {
	person: Person;
	account: Account;
	deployments: Deployment[];
	unfinished: Install[];
	error?: string | undefined;
	served?: { name: string; at: string } | undefined;
}) {
	const one = deployments.length === 1;
	return (
		<StartLayout
			above={<AccountSwitcher />}
			title={one ? "Plovent is already here" : "Choose a deployment"}
			lede={
				one
					? `It runs in ${account.name}, and you're one of the account's members, so it's yours to open.`
					: `${account.name} runs ${deployments.length} of them.`
			}
			person={person}
		>
			<Unfinished installs={unfinished} />
			<Panel enter={220}>
				<ChoiceList label="Deployments">
					{deployments.map((deployment) => (
						<Choice
							key={deployment.name}
							href={deployment.url}
							title={deployment.name}
							meta={new URL(deployment.url).host}
							status="Open"
							tone="ready"
							external
						/>
					))}
				</ChoiceList>
			</Panel>
			<Updates account={account} deployments={deployments} error={error} />
			{account.canDeploy && (
				<ServeCapture account={account} deployments={deployments} error={error} served={served} />
			)}
			{account.canDeploy && <RemoveDeployment account={account} deployments={deployments} />}
		</StartLayout>
	);
}

/**
 * Removing a deployment, from its account: its name typed to confirm, and
 * its data kept unless the person says otherwise. Folded away, as it's rare.
 */
function RemoveDeployment({
	account,
	deployments,
}: {
	account: Account;
	deployments: Deployment[];
}) {
	const only = deployments.length === 1 ? deployments[0]?.name : undefined;
	const [typed, setTyped] = useState("");
	const [data, setData] = useState<"keep" | "delete">("keep");
	const [problem, setProblem] = useState<string | undefined>();
	const begin = useBegin();
	const submit = async () => {
		const chosen = deployments.find((one) => one.name === typed.trim());
		if (!chosen) {
			setProblem("Type the deployment's name exactly to remove it.");
			return;
		}
		live.capture("cta_clicked", { cta: "deployment_remove", data });
		// The name as typed goes with it: the site checks it again before it asks Cloudflare.
		setProblem(
			await begin({
				kind: "uninstall",
				accountId: account.id,
				name: chosen.name,
				confirm: typed.trim(),
				data: data === "delete",
			}),
		);
	};
	return (
		<Panel enter={300}>
			<details>
				<summary>
					<Text as="span" weight="medium">
						Remove a deployment
					</Text>
				</summary>
				<Stack gap="m" paddingTop="m">
					<Form onSubmit={() => void submit()}>
						<TextField
							label={only ? `Type ${only} to remove it` : "Type the name of the one to remove"}
							name="confirm"
							value={typed}
							onChange={(value) => {
								setTyped(value);
								setProblem(undefined);
							}}
							hint="Its Workers, tables' streams, queues, daily job and tokens go from your account"
							problem={problem}
						/>
						<CardChoice
							label="Its data"
							name="data"
							options={[
								{
									id: "keep",
									label: "Keep it",
									note: "The bucket and database stay: installing it again under its name carries them on",
								},
								{
									id: "delete",
									label: "Delete it too",
									note: "Every event, recording and account in it, for good",
								},
							]}
							value={data}
							onChange={setData}
						/>
						<SubmitButton>
							{data === "delete" ? "Remove it and its data" : "Remove it"}
						</SubmitButton>
					</Form>
				</Stack>
			</details>
		</Panel>
	);
}

/** What /start/<account>?error= says, back from serving capture from a domain. */
const SERVE_ERRORS: Record<string, string> = {
	"no-domain": "That isn't a domain. Type one such as example.com.",
	"domain-elsewhere":
		"That domain isn't on this Cloudflare account. Capture can be served only from a domain on the account Plovent runs on.",
	"domain-pending":
		"That domain isn't active on Cloudflare yet: its nameservers must point to Cloudflare first.",
	"domain-unproxied":
		"That domain's DNS record isn't proxied (its cloud is grey), so a request never reaches the Worker. Switch it to Proxied in the domain's DNS settings, then try again.",
	"domain-unresolved":
		"That domain has no DNS record on Cloudflare (A, AAAA or CNAME), so nothing reaches it. Add one, proxied, then try again.",
	"route-taken":
		"Another Worker already serves /_p on that domain. Take its route off first, or use another domain.",
	"worker-taken":
		"This account already has a Worker of the name Plovent's capture Worker takes, the deployment's with -capture, and Plovent didn't make it. Rename or delete it, then try again.",
	"capture-release": "That deployment runs an older release: update it first, above.",
};

/**
 * Serving a deployment's capture from one of the account's domains, for a
 * site with Plovent's script tag: its capture Worker on `<domain>/_p/*`
 * (installer/capture.ts). Once served, the tags to use: the page-view
 * beacon's, `/_p/beacon.js`, for page views alone, or the browser client's
 * `apiHost`. A site built with the Vite plugin or the Astro integration and
 * bound to the deployment serves `/_p` itself. Folded away until it's done,
 * or went wrong.
 */
function ServeCapture({
	account,
	deployments,
	error,
	served,
}: {
	account: Account;
	deployments: Deployment[];
	error?: string | undefined;
	served?: { name: string; at: string } | undefined;
}) {
	const [chosen, setChosen] = useState(deployments[0]?.name ?? "");
	const [domain, setDomain] = useState("");
	const failed = error ? SERVE_ERRORS[error] : undefined;
	// Where its project's token is shown: the product's Install page, at the deployment's root.
	const servedUrl = served && deployments.find((one) => one.name === served.name)?.url;
	const installPage = servedUrl ? new URL("/install", servedUrl).href : undefined;
	// Where its API answers: its workers.dev address, not the dashboard's page of it where none was read.
	const servedApi =
		servedUrl && new URL(servedUrl).host.endsWith(".workers.dev") ? servedUrl : undefined;
	const [problem, setProblem] = useState(failed);
	const begin = useBegin();
	const submit = async () => {
		if (
			!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/iu.test(
				domain
					.trim()
					.replace(/^https?:\/\//iu, "")
					.replace(/\/.*$/u, ""),
			)
		) {
			setProblem(SERVE_ERRORS["no-domain"]);
			return;
		}
		live.capture("cta_clicked", { cta: "deployment_serve_capture" });
		setProblem(
			await begin({ kind: "serve", accountId: account.id, name: chosen, domain: domain.trim() }),
		);
	};
	return (
		<Panel enter={280}>
			<details open={served !== undefined || failed !== undefined}>
				<summary>
					<Text as="span" weight="medium">
						Serve capture from your domain
					</Text>
				</summary>
				<Stack gap="m" paddingTop="m">
					{served ? (
						<Stack gap="s">
							<Text as="p" wrap="pretty">
								{served.name}'s capture is served at {served.at}. For page views alone, give your
								pages its beacon, about 1.2 KB, with your project's token from{" "}
								{installPage ? (
									<ExternalLink href={installPage}>its Install page</ExternalLink>
								) : (
									"its Install page"
								)}
								:
							</Text>
							<CopyCommand
								snippet
								command={`<script defer src="${served.at}/beacon.js" data-token="phc_…"></script>`}
							/>
							<Text as="p" wrap="pretty">
								Or, for everything else, point the browser client there:
							</Text>
							<CopyCommand snippet command={`apiHost: "${served.at}"`} />
							{servedApi && (
								<SiteHosts url={servedApi} host={new URL(served.at).host}>
									Serving its capture doesn&apos;t tell {served.name} that this is its site. Plovent
									learns a site&apos;s hosts by itself once the site&apos;s Worker serves a page.
									Where no Worker counts your pages, or to choose the hosts yourself, name this one
									in the project&apos;s site_hosts setting, with a token that has full access, so
									that Plovent checks and previews your pages there. It replaces the list, and what
									was learned is then no longer read:
								</SiteHosts>
							)}
						</Stack>
					) : (
						<Text as="p" variant="small" tone="muted" wrap="pretty">
							Your visitors' browsers send to your own domain, which blockers that go by a list of
							analytics domains leave alone. A site built with Plovent's Vite plugin or Astro
							integration, bound to the deployment, does this itself.
						</Text>
					)}
					<Form onSubmit={() => void submit()}>
						{deployments.length > 1 && (
							<CardChoice
								label="Deployment"
								name="deployment"
								options={deployments.map((one) => ({
									id: one.name,
									label: one.name,
									note: new URL(one.url).host,
								}))}
								value={chosen}
								onChange={setChosen}
							/>
						)}
						<TextField
							label="Your site's domain"
							name="domain"
							value={domain}
							onChange={(value) => {
								setDomain(value);
								setProblem(undefined);
							}}
							hint="On this Cloudflare account: Plovent's Worker goes on its /_p, and nothing else of the site changes"
							problem={problem}
						/>
						<SubmitButton>Serve from this domain</SubmitButton>
					</Form>
				</Stack>
			</details>
		</Panel>
	);
}

/** What /start/<account>?error= says, back from an update's consent or a removal's. */
const UPDATE_ERRORS: Record<string, string> = {
	declined: "Cloudflare said you declined, so nothing was changed.",
	narrowed:
		"Cloudflare didn't grant every permission this needs: one was switched off on its screen. Try again and leave them on.",
	"tokens-off":
		"Cloudflare left “Account API Tokens Write” switched off, which removing a deployment's tokens takes, so nothing was changed.",
	expired: "That took too long, or came from another tab. Try again.",
	"someone-else":
		"Cloudflare signed in someone other than the person signed in here, so nothing was done. Sign in here as them, then try again.",
	"unavailable-install": "That deployment isn't in this account any more.",
	unfinished:
		"That deployment is already being updated, installed or removed: carry that on, above.",
	"unfinished-other":
		"Someone else in this account is already updating, installing or removing it.",
	refused: "Cloudflare refused to start it. Nothing was changed.",
	failed: "Cloudflare didn't let it start. Nothing was changed: try again.",
};

/** Deployments here running a release other than the site's, each offered the update. */
function Updates({
	account,
	deployments,
	error,
}: {
	account: Account;
	deployments: Deployment[];
	error?: string | undefined;
}) {
	const release = account.release;
	const begin = useBegin();
	// Why an update couldn't begin from here, before Cloudflare was asked at all.
	const [stopped, setStopped] = useState<string | undefined>();
	const problem = stopped ?? (error ? UPDATE_ERRORS[error] : undefined);
	if (!release || !account.canDeploy) return null;
	const behind = deployments.filter((deployment) => deployment.release !== release);
	if (behind.length === 0 && !problem) return null;
	return (
		<Panel enter={260}>
			<Stack gap="l">
				{problem && (
					<Text as="p" variant="small" tone="accent-ink" wrap="pretty">
						{problem}
					</Text>
				)}
				{behind.map((deployment) => (
					<Row key={deployment.name} flexWrap gap="m" alignItems="center" justifyContent="between">
						<Stack gap="2xs">
							<Text as="p" weight="medium">
								{deployment.name} can be updated
							</Text>
							<Text as="p" variant="small" tone="muted" wrap="pretty">
								{deployment.release ? `It runs ${deployment.release}; ` : ""}
								{release} is out. Its data and settings stay, and what serves changes only once the
								new release answers.
							</Text>
						</Stack>
						<ButtonList
							size="small"
							actions={[
								{
									label: `Update to ${release}`,
									icon: <ArrowCircleUpIcon size={16} weight="bold" aria-hidden="true" />,
									variant: "primary",
									href: `/start/${account.id}`,
									ownEvent: true,
									onClick: (event) => {
										event.preventDefault();
										live.capture("cta_clicked", { cta: "deployment_update" }, event.currentTarget);
										void begin({
											kind: "update",
											accountId: account.id,
											name: deployment.name,
										}).then(setStopped);
									},
								},
							]}
						/>
					</Row>
				))}
			</Stack>
		</Panel>
	);
}

/** The things whose names an install needs free, as the form says them. */
const TAKEN: Record<Taken, string> = {
	worker: "a Worker",
	queue: "a queue",
	pipelines: "Pipelines streams",
	container: "a Container",
	workflow: "Workflows",
	bucket: "a bucket that isn't Plovent's",
	database: "a D1 database that isn't Plovent's",
};

/** Why an install was refused because names it would give are taken: which, from `taken`. */
function takenProblem(name: string, taken: string | undefined) {
	const kinds = (taken ?? "")
		.split(",")
		.flatMap((kind) => (kind in TAKEN ? [TAKEN[kind as Taken]] : []));
	const what = kinds.length > 0 ? listed(kinds) : "something";
	return `This account already has ${what} with the names ${name} would use, so Plovent won't install over them. Pick another name.`;
}

const listed = (items: readonly string[]) =>
	items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** The window's location, apart from the form's own `location`, which is where data is kept. */
const location_ = { assign: (url: string) => window.location.assign(url) };

/** What /start/<account>?error= says, back from Install's consent. */
const INSTALL_ERRORS: Record<string, string> = {
	declined: "Cloudflare said you declined, so nothing was installed.",
	"tokens-off":
		"Cloudflare left “Account API Tokens Write” switched off, so nothing was installed.",
	narrowed:
		"Cloudflare didn't grant every permission installing needs: one was switched off on its screen. Install again and leave them on.",
	expired: "That took too long, or came from another tab. Install again.",
	"someone-else":
		"Cloudflare signed in someone other than the person signed in here, so nothing was done. Sign in here as them, then try again.",
	refused: "Cloudflare refused part of the install. Nothing half-made is left running.",
	"unavailable-install":
		"This account can't take that install any more: the name may have been taken meanwhile.",
	subdomain:
		"This account has no workers.dev subdomain yet: choose one in the dashboard (Workers & Pages), then install.",
	r2: "R2 isn't turned on in this account: turn it on in the dashboard (R2), then install.",
	room: "This account has no room for another deployment's tables. One deployment serves several sites: add this one as a project of the deployment you have.",
	unfinished:
		"You have an unfinished install of that name here: carry it on or remove what it made, above, or pick another name.",
	"unfinished-other":
		"Someone else in this account has an unfinished install of that name. Pick another name.",
	failed:
		"Cloudflare didn't let it finish. Install again; if it keeps happening, the docs have the manual steps.",
};

function InstallForm({
	person,
	account,
	error,
	left,
	near,
	unfinished,
	traffic,
}: {
	person: Person;
	account: Account;
	error?: string | undefined;
	left?:
		| {
				name?: string | undefined;
				location?: string | undefined;
				taken?: string | undefined;
		  }
		| undefined;
	near?: Location | undefined;
	unfinished: Install[];
	traffic: Traffic | null;
}) {
	const begin = useServerFn(beginInstall);
	const [name, setName] = useState(left?.name ?? "plovent");
	// What the diagram names things after: the name as typed, or a placeholder while it is empty.
	const shown = name.trim() || "plovent";
	const [location, setLocation] = useState<Location>(
		LOCATIONS.find((one) => one.id === left?.location)?.id ?? near ?? "auto",
	);
	// Left off on Cloudflare's screen, the token switch is said beside its drawing, not the name.
	const tokensOff = error === "tokens-off";
	const [problem, setProblem] = useState<string | undefined>(
		error === "taken"
			? takenProblem(left?.name ?? "", left?.taken)
			: error && !tokensOff
				? INSTALL_ERRORS[error]
				: undefined,
	);
	const [pending, setPending] = useState(false);
	const submit = async () => {
		setPending(true);
		live.capture("install_started", { location });
		try {
			const result = await begin({ data: { accountId: account.id, name, location } });
			// A full page load: off to Cloudflare's consent, and back to the install's progress.
			if ("authorize" in result && result.authorize) return location_.assign(result.authorize);
			setProblem(result.problem);
		} catch {
			setProblem("That didn't go through. Try again.");
		}
		setPending(false);
	};
	return (
		<StartLayout
			above={<AccountSwitcher />}
			title="Install Plovent"
			lede="The following components will be deployed to your Cloudflare account."
			person={person}
			wide={<InstallScene prefix={shown} parts={partsOf(shown)} />}
		>
			<Unfinished installs={unfinished} />
			{traffic && <Costs traffic={traffic} />}
			<Panel enter={220}>
				<Form onSubmit={() => void submit()}>
					<TextField
						label="Name"
						name="name"
						value={name}
						onChange={(value) => {
							setName(value.toLowerCase());
							setProblem(undefined);
						}}
						hint="The start of every name below"
						problem={problem && <Linked text={problem} accountId={account.id} />}
					/>
					<InstallDiagram prefix={shown} parts={partsOf(shown)} />
					<CardChoice
						label="Where its data is kept"
						name="location"
						options={LOCATIONS}
						value={location}
						onChange={setLocation}
						wide="auto"
						mark={markOf}
						warning="Set once. Cloudflare places storage when it's made, so moving it later means a new deployment, starting empty."
					/>
					{tokensOff && (
						<Text as="p" variant="small" tone="accent-ink" wrap="pretty">
							{INSTALL_ERRORS["tokens-off"]}
						</Text>
					)}
					<SensitiveSwitch />
					<SubmitButton pending={pending ? "Starting…" : undefined}>Install</SubmitButton>
				</Form>
			</Panel>
		</StartLayout>
	);
}

const markOf = (location: Location) => <LocationMark location={location} />;

/** A count a month, in the fewest digits that say it. */
const monthly = (n: number) =>
	n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : `${Math.round(n / 1e3)}k`;

const usdRange = ({ low, high }: { low: number; high: number }) =>
	formatUsd(low) === formatUsd(high) ? formatUsd(high) : `${formatUsd(low)}–${formatUsd(high)}`;

/**
 * What the deployment would add to the account's Cloudflare bill, from what
 * its sites drew last week (estimate.ts): said before installing, so the
 * bill is no surprise. Nothing where Cloudflare counted no page views.
 */
function Costs({ traffic }: { traffic: Traffic }) {
	const estimate = estimateOf(traffic);
	if (!estimate) return null;
	const { all, people } = estimate;
	// Bots don't run the snippet, so without them is the likelier month, where Cloudflare said.
	const month = people ?? all;
	const busiest = traffic.sites.slice(0, 3);
	const botShare = people ? 1 - people.pageViews / all.pageViews : 0;
	return (
		<Panel enter={160}>
			<Stack gap="s">
				<Text as="h2" weight="medium">
					What it would cost
				</Text>
				<Text as="p" wrap="pretty">
					Over the last {traffic.days} days, your sites (
					{busiest.map((site) => site.name).join(", ")}
					{traffic.sites.length > busiest.length
						? ` and ${traffic.sites.length - busiest.length} more`
						: ""}
					) had page views that come to {monthly(all.pageViews)} a month
					{people && botShare >= 0.005
						? `, ${Math.round(botShare * 100)}% of them from known bots such as AI and search crawlers, which don't run the snippet`
						: ""}
					. Measured on {people ? "the rest" : "all of them"}, that&apos;s{" "}
					{monthly(month.events.low)} to {monthly(month.events.high)} events a month:{" "}
					<Text as="span" weight="medium">
						about {usdRange(month.usd)} a month
					</Text>{" "}
					on your Cloudflare bill, including Workers Paid&apos;s $5, or{" "}
					{usdRange(month.identifiedUsd)} if every visitor signs in.
					{people && botShare >= 0.005
						? ` Counting the bots too: ${usdRange(all.usd)}, or ${usdRange(all.identifiedUsd)} signed in.`
						: ""}
				</Text>
				<Text as="p" variant="small" tone="muted" wrap="pretty">
					{EVENTS_PER_PAGE_VIEW.low} events a page view with only page views on,{" "}
					{EVENTS_PER_PAGE_VIEW.high} with autocapture, heatmaps and web vitals, priced as the
					calculator on plovent.com prices them. Bots Cloudflare doesn&apos;t know are still
					counted. An estimate, not a quote.
				</Text>
			</Stack>
		</Panel>
	);
}

/** Where an unfinished install stands, in a few words. */
function standing(install: Install) {
	if (install.removing) return "Removing what it made";
	if (install.removeError) return install.removeError;
	const step = install.steps.find((one) => one.state !== "done");
	if (!step) return "Installed";
	const at = step.label;
	if (step.state === "needs-you") return `Waiting on you at ${at}`;
	if (step.state === "failed") return `Stopped at ${at}`;
	return `${install.removal ? "Removing" : install.update ? "Updating" : "Installing"}: ${at}`;
}

/** Installs of theirs here that haven't finished: each to carry on, or, stopped, to remove. */
function Unfinished({ installs }: { installs: Install[] }) {
	const begin = useBegin();
	const [problem, setProblem] = useState<string | undefined>();
	if (installs.length === 0) return null;
	return (
		<Panel enter={180}>
			<Text as="h2" weight="medium">
				{installs.some((install) => install.update || install.removal)
					? "Unfinished"
					: "Unfinished installs"}
			</Text>
			{problem && (
				<Text as="p" variant="small" tone="accent-ink" wrap="pretty">
					{problem}
				</Text>
			)}
			<Stack gap="l">
				{installs.map((install) => {
					const stopped = (failure(install) || waitingOnYou(install)) && !install.removing;
					const actions: ButtonAction[] = [
						{
							label: install.removing ? "Open" : "Carry on",
							icon: <ArrowRightIcon size={16} weight="bold" aria-hidden="true" />,
							variant: "glass",
							href: `/start/${install.accountId}/install/${encodeURIComponent(install.id)}`,
						},
					];
					// Only an install has its own to remove: an update's deployment was there before
					// it, and a removal removes. Either gives way to a new one begun from the account.
					if (stopped && !install.update && !install.removal)
						actions.push({
							label: "Remove what it made",
							icon: <TrashIcon size={16} weight="bold" aria-hidden="true" />,
							variant: "glass",
							href: `/start/${install.accountId}/install/${encodeURIComponent(install.id)}`,
							ownEvent: true,
							onClick: (event) => {
								event.preventDefault();
								live.capture("cta_clicked", { cta: "install_remove" }, event.currentTarget);
								void begin({
									kind: "carry",
									accountId: install.accountId,
									installId: install.id,
									why: "remove",
								}).then(setProblem);
							},
						});
					return (
						<Row key={install.id} flexWrap gap="m" alignItems="center" justifyContent="between">
							<Stack gap="2xs">
								<Text as="p" weight="medium">
									{install.name}
								</Text>
								<Text
									as="p"
									variant="small"
									tone={install.removeError ? "accent-ink" : "muted"}
									wrap="pretty"
								>
									{standing(install)}
								</Text>
							</Stack>
							<ButtonList size="small" actions={actions} />
						</Row>
					);
				})}
			</Stack>
		</Panel>
	);
}

function UpgradeScreen({
	person,
	account,
	found = false,
}: {
	person: Person;
	account: Account;
	/** Found by an install's first step, rather than known at sign-in. */
	found?: boolean;
}) {
	const navigate = useNavigate();
	return (
		<StartLayout
			above={<AccountSwitcher />}
			title={
				found
					? "Cloudflare says this account needs Workers Paid"
					: "This account needs Workers Paid"
			}
			lede="Plovent takes events through Pipelines and tidies its tables with a Container, and both come with Workers Paid: $5 a month, billed by Cloudflare."
			person={person}
		>
			<Panel enter={220}>
				<Text as="p" variant="small" tone="muted" wrap="pretty">
					At a few million events a month, the $5 is most of what Plovent costs to run. Upgrade,
					come back, and this page carries on.
				</Text>
				<ButtonList
					actions={[
						{
							label: "Upgrade on Cloudflare",
							variant: "primary",
							href: `https://dash.cloudflare.com/${account.id}/workers/plans`,
							target: "_blank",
							rel: "noreferrer",
							ownEvent: true,
							onClick: (event) =>
								live.capture("cta_clicked", { cta: "upgrade_workers_paid" }, event.currentTarget),
						},
						{
							label: "I've upgraded",
							variant: "glass",
							href: `/start/${account.id}`,
							onClick: (event) => {
								event.preventDefault();
								void navigate({
									to: "/start/$account",
									params: { account: account.id },
									search: {},
								});
							},
						},
					]}
				/>
			</Panel>
			<Panel enter={300}>
				<Waitlist reason="free_plan" />
			</Panel>
		</StartLayout>
	);
}

function AskAdminScreen({
	person,
	account,
	origin,
}: {
	person: Person;
	account: Account;
	origin: string;
}) {
	const link = `${origin}/start`;
	return (
		<StartLayout
			above={<AccountSwitcher />}
			title="An admin installs Plovent"
			lede={`Your role in ${account.name} can't create Workers or buckets. Send an admin this link: they sign in, choose ${account.name}, and it's set up for everyone in it.`}
			person={person}
		>
			<Panel enter={220}>
				<CopyCommand command={link} link />
				<Text as="p" variant="small" tone="muted" wrap="pretty">
					Once it&apos;s installed, sign in again and it opens for you.
				</Text>
			</Panel>
			<Panel enter={300}>
				<Waitlist reason="no_rights" />
			</Panel>
		</StartLayout>
	);
}

function Waitlist({ reason }: { reason: string }) {
	const join = useServerFn(joinWaitlist);
	return (
		<WaitlistForm
			join={async (email) => {
				const result = await join({ data: { email, reason } });
				if ("joined" in result) live.capture("hosted_waitlist_joined", { reason });
				return result;
			}}
		/>
	);
}

/** An install, from its first step to running: it asks again every second until it ends. */
/** What the install page says, back from Cloudflare's consent to carry it on. */
const CARRY_ERRORS: Record<string, string> = {
	"tokens-off": "Cloudflare left “Account API Tokens Write” switched off, so nothing went on.",
	narrowed:
		"Cloudflare didn't grant every permission installing needs: one was switched off on its screen. Try again and leave them on.",
	declined: "Cloudflare said you declined, so nothing went on.",
	expired: "That took too long, or came from another tab. Try again.",
	"someone-else":
		"Cloudflare signed in someone other than the person signed in here, so nothing was done. Sign in here as them, then try again.",
	refused: "Cloudflare refused to carry it on.",
	failed: "Cloudflare didn't let it finish. Try again.",
};

/**
 * How long to allow for a clean install: more than it has taken, so the page
 * never runs past what it promised (129 s on 2026-10-26, 4:43 on 2026-12-07,
 * a removal 2:20). The owner's word: promise ten minutes, and come in under.
 */
const USUALLY = "allow up to 10 minutes";

const clock = (ms: number) => {
	const seconds = Math.max(0, Math.round(ms / 1000));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/** How long the install has run, ticking while it runs, its stops left out. */
function Elapsed({ install }: { install: Install }) {
	const { ranMs, runningSince } = install;
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (runningSince === undefined) return;
		const tick = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(tick);
	}, [runningSince]);
	if (ranMs === undefined) return null;
	const ran = ranMs + (runningSince === undefined ? 0 : now - runningSince);
	return (
		<Row gap="xs" alignItems="center">
			<Text as="span" tone="muted">
				<TimerIcon size={16} aria-hidden="true" />
			</Text>
			<Text as="p" variant="small" tone="muted">
				<Text as="span" variant="small" tone="ink" tabular>
					{clock(ran)}
				</Text>
				{finished(install)
					? install.update
						? " to update"
						: install.removal
							? " to remove"
							: " to install"
					: runningSince === undefined
						? " so far"
						: install.update
							? ""
							: ` · ${USUALLY}`}
			</Text>
		</Row>
	);
}

/** Each step's icon. */
const STEP_ICONS: Record<RunStepId, typeof KeyIcon> = {
	bucket: ArchiveIcon,
	queue: PaperPlaneTiltIcon,
	tokens: KeyIcon,
	tables: TableIcon,
	secrets: LockKeyIcon,
	workers: LightningIcon,
	daily: CubeIcon,
	updates: ArrowsClockwiseIcon,
	checks: ListChecksIcon,
	survey: MagnifyingGlassIcon,
	prepare: PaperPlaneTiltIcon,
	tidy: BroomIcon,
	remove: TrashIcon,
};

function iconOf(step: Step) {
	const Icon = STEP_ICONS[step.id];
	return <Icon size={16} weight="duotone" />;
}

/** The scene's pieces each step makes. */
const MAKES: Partial<Record<RunStepId, Piece[]>> = {
	bucket: ["bucket"],
	prepare: ["bucket", "queue", "database"],
	queue: ["queue", "database"],
	tables: ["streams"],
	workers: ["worker", "auth"],
	daily: ["daily"],
	updates: ["token"],
};

/** Where the install has got to with each piece, by the step that makes it. */
function onlineOf(install: Install) {
	const online = {} as Record<Piece, PieceState>;
	for (const step of install.steps)
		for (const piece of MAKES[step.id] ?? [])
			online[piece] = step.state === "done" ? "on" : step.state === "running" ? "making" : "off";
	return online;
}

export function InstallScreen({
	person,
	install,
	error,
}: {
	person: Person;
	install: Install;
	error?: string | undefined;
}) {
	const router = useRouter();
	const done = finished(install);
	const failed = failure(install);
	const waiting = waitingOnYou(install);
	// Waiting on its tokens, or on a sign-in that lapsed.
	const atTokens = waiting?.id === "tokens";
	const begin = useBegin();
	// Why it couldn't go on from here, before Cloudflare was asked at all.
	const [stopped, setStopped] = useState<string | undefined>();
	/**
	 * A button that carries this install on (`tokens`, `retry`) or removes what
	 * it made (`remove`): begun from the person's session, then off to
	 * Cloudflare's consent. `cta` names its click's event.
	 */
	const going = (why: "tokens" | "retry" | "remove", cta?: string) => ({
		href: `/start/${install.accountId}/install/${encodeURIComponent(install.id)}`,
		ownEvent: cta !== undefined,
		onClick: (event: MouseEvent<HTMLAnchorElement>) => {
			event.preventDefault();
			if (cta) live.capture("cta_clicked", { cta }, event.currentTarget);
			void begin({
				kind: "carry",
				accountId: install.accountId,
				installId: install.id,
				why,
			}).then(setStopped);
		},
	});
	const carryError = stopped ?? (error ? CARRY_ERRORS[error] : undefined);
	const removing = install.removing === true;
	useEffect(() => {
		// Nothing moves while it waits on the person, so nothing to ask for; removing, it's gone
		// once done, and the page goes on to the account.
		if (!removing && (done || failed || waiting)) return;
		const timer = setInterval(() => void router.invalidate(), 1000);
		return () => clearInterval(timer);
	}, [done, failed, waiting, removing, router]);
	useEffect(() => {
		if (done) live.capture("install_finished", { location: install.location });
		if (failed) live.capture("install_failed", { step: failed.id });
	}, [done, failed, install.location]);
	// What to do under the step that waits on you or stopped.
	const action = (step: Step) => {
		if (removing) return null;
		if (step.state !== "needs-you" && step.state !== "failed") return null;
		// Removing what it made stopped: try that again, or carry on installing after all.
		if (install.removeError)
			return (
				<Stack gap="s" paddingTop="xs">
					{carryError && (
						<Text as="p" variant="small" tone="accent-ink" wrap="pretty">
							{carryError}
						</Text>
					)}
					<SensitiveSwitch />
					<ButtonList
						size="small"
						actions={[
							{
								label: "Remove it again",
								icon: <TrashIcon size={16} weight="bold" aria-hidden="true" />,
								variant: "primary",
								...going("remove"),
							},
							{
								label: "Carry on installing",
								icon: <ArrowRightIcon size={16} weight="bold" aria-hidden="true" />,
								variant: "glass",
								...going(step.id === "tokens" ? "tokens" : "retry"),
							},
						]}
					/>
				</Stack>
			);
		const tokens = step.state === "needs-you" && step.id === "tokens";
		return (
			<Stack gap="s" paddingTop="xs">
				{carryError && (
					<Text as="p" variant="small" tone="accent-ink" wrap="pretty">
						{carryError}
					</Text>
				)}
				<SensitiveSwitch />
				<ButtonList
					size="small"
					actions={
						tokens
							? [
									{
										label: "Continue on Cloudflare",
										variant: "primary",
										...going("tokens", "install_tokens"),
									},
									{ label: "Or make them yourself", variant: "glass", href: "/docs/deploy" },
								]
							: [
									{
										label: failed ? "Try again" : "Sign in again",
										variant: "primary",
										...going("retry", failed ? "install_retry" : "install_sign_in_again"),
									},
									...(failed
										? [
												{
													label: "Start again",
													variant: "glass" as const,
													href: `/start/${install.accountId}`,
												},
											]
										: []),
								]
					}
				/>
			</Stack>
		);
	};
	const update = install.update;
	const removal = install.removal;
	const tidying = update && install.steps.find((step) => step.state !== "done")?.id === "tidy";
	return (
		<StartLayout
			title={
				<Morph
					value={
						removal
							? done
								? `${install.name} is removed`
								: failed || waiting
									? "Removing it stopped"
									: `Removing ${install.name}`
							: update
								? done
									? `${install.name} is up to date`
									: failed || waiting
										? "The update stopped"
										: `Updating ${install.name}`
								: removing
									? `Removing ${install.name}`
									: install.removeError
										? "Removing it stopped"
										: done
											? `${install.name} is running`
											: failed
												? "The install stopped"
												: `Installing ${install.name}`
					}
				/>
			}
			lede={
				removal
					? done
						? removal.data
							? "It's gone, with its data: nothing of it is left in your account."
							: `It's gone. Its bucket and database stay, with every event and account in them: installing ${install.name} again carries them on.`
						: failed
							? "Fix what it says, then try again: it carries on from where it stopped, and what's gone stays gone."
							: waiting
								? "It's waiting on you, and carries on once you've signed in again."
								: "Deleting it from your account. You can leave this page: it carries on in your account."
					: update
						? done
							? `It runs ${update.to} now${update.from ? `, from ${update.from}` : ""}.`
							: failed
								? "Fix what it says, then try again: it carries on from the step that stopped. Unless it says otherwise, what was serving serves on."
								: waiting
									? "It's waiting on you, and carries on once you've signed in again. What was serving serves on meanwhile."
									: tidying
										? "The new release is serving. The streams it replaced are kept a quarter of an hour, until what they hold is written, then go."
										: "Nothing that serves changes until the new release answers. You can leave this page: it carries on in your account."
						: removing
							? "Deleting what it made from your account. Data that was there before it stays."
							: install.removeError
								? install.removeError
								: done
									? "Next, add it to a site: your coding agent can, or one command and two lines of config."
									: failed
										? "Fix what it says, then try again: it carries on from the step that stopped, and makes nothing twice."
										: atTokens
											? "It has stopped at its tokens, and goes on once they're made. Nothing past them has been made yet."
											: waiting
												? "It stopped because Cloudflare's sign-in lapsed. Sign in again and it carries on where it stopped."
												: "This can take up to ten minutes. You can leave this page: it carries on in your account."
			}
			person={person}
			wide={
				<InstallScene
					prefix={install.name}
					parts={partsOf(install.name)}
					online={onlineOf(install)}
				/>
			}
		>
			<Panel enter={220}>
				<Elapsed install={install} />
				<StepList
					steps={install.steps}
					icon={iconOf}
					action={action}
					accountId={install.accountId}
				/>
			</Panel>
			{done && !update && !removal && (
				<Panel enter={0}>
					<Stack gap="m">
						<Text as="p" weight="medium">
							Add it to a site
						</Text>
						<Row flexWrap gap="m">
							<AgentCopy
								onCopy={(button) => live.capture("agent_copied", { from: "installed" }, button)}
							/>
						</Row>
						<InstallCommand pkg="@plovent/vite" />
					</Stack>
					{install.keptData && (
						<Text as="p" variant="small" tone="accent-ink" wrap="pretty">
							It carries on the data kept from {install.name} before. Its project token is new,
							though: a site still sending the old one isn&apos;t counted until it has the new one,
							from the dashboard&apos;s Install page, and everyone signs in again.
						</Text>
					)}
					{/* Its own address, known once its Workers are up: never the dashboard's page of it. */}
					{install.dashboard && (
						<SiteHosts url={install.dashboard}>
							An install isn&apos;t told which site it is for, and until it knows Plovent fetches
							and previews none of the site&apos;s pages: its checks for search engines and for
							agents, slot renders and preview links all ask for a host. It learns one by itself
							once the site&apos;s Worker serves a page. For a site with no Worker counting its
							pages, or to choose the hosts yourself, set site_hosts to the hosts the site is served
							on, the main one first, with the admin token below. Once set, it is the only list
							read:
						</SiteHosts>
					)}
					<OpenDashboard install={install} />
				</Panel>
			)}
			{done && !update && !removal && <AdminToken install={install} />}
		</StartLayout>
	);
}

/**
 * How to name the hosts a project's site is served on, its `site_hosts`
 * setting, and why: said with the command (install.ts's `siteHostsCommand`),
 * as neither an install, told no site, nor serving capture from a domain,
 * which holds no credential of the deployment's, can set it. The deployment
 * learns a host by itself from the pages the site's Worker counts as served
 * (API.md §5.16), so the command is for a site with no such Worker, or to
 * choose the hosts. `host` where one is known, as the domain capture was
 * just served from.
 */
function SiteHosts({
	url,
	host,
	children,
}: {
	url: string;
	host?: string | undefined;
	children: ReactNode;
}) {
	return (
		<Stack gap="s">
			<Text as="p" variant="small" tone="muted" wrap="pretty">
				{children}
			</Text>
			<CopyCommand command={siteHostsCommand(url, host ? [host] : [])} />
		</Stack>
	);
}

/**
 * The dashboard: while the install holds the admin token, a link made as the
 * person asks that signs them in once as its owner; after, its sign-in page.
 */
function OpenDashboard({ install }: { install: Install }) {
	const open = useServerFn(openDashboard);
	const [pending, setPending] = useState(false);
	const [problem, setProblem] = useState<string | undefined>();
	const dashboard = install.dashboard ?? install.url;
	// In a tab of its own, opened as the person clicks so it isn't taken for a pop-up, and
	// cut from this one before it goes anywhere: this screen keeps the admin token to show.
	const signIn = async () => {
		const tab = window.open("about:blank", "_blank");
		if (tab) tab.opener = null;
		setPending(true);
		setProblem(undefined);
		try {
			const link = await open({ data: { accountId: install.accountId, installId: install.id } });
			if ("url" in link) {
				if (tab) tab.location.href = link.url;
				else location.assign(link.url);
			} else {
				tab?.close();
				setProblem(link.error);
			}
		} catch {
			tab?.close();
			setProblem("That didn't go through. Try again.");
		}
		setPending(false);
	};
	return (
		<Stack gap="s">
			{problem && (
				<Text as="p" variant="small" tone="accent-ink" wrap="pretty">
					{problem}
				</Text>
			)}
			<ButtonList
				actions={[
					{
						label: pending ? "Opening…" : "Open dashboard",
						variant: "glass",
						href: dashboard,
						...(install.adminTokenHeld
							? {
									onClick: (event) => {
										event.preventDefault();
										if (!pending) void signIn();
									},
								}
							: { target: "_blank", rel: "noreferrer" }),
					},
				]}
			/>
		</Stack>
	);
}

/**
 * A done install's admin token: shown once, when the person asks, and
 * forgotten by Plovent as it is. Gone, how to set a new one.
 */
function AdminToken({ install }: { install: Install }) {
	const reveal = useServerFn(revealAdminToken);
	// Not asked for yet; shown; or asked for and gone.
	const [token, setToken] = useState<string | null | undefined>();
	const [pending, setPending] = useState(false);
	const [problem, setProblem] = useState<string | undefined>();
	const show = async () => {
		setPending(true);
		setProblem(undefined);
		try {
			const result = await reveal({
				data: { accountId: install.accountId, installId: install.id },
			});
			setToken(result.token);
		} catch {
			setProblem("That didn't go through. Try again.");
		}
		setPending(false);
	};
	const held = token === undefined && install.adminTokenHeld === true;
	return (
		<Panel enter={0}>
			<Stack gap="s">
				<Text as="p" weight="medium">
					Admin token
				</Text>
				<Text as="p" variant="small" tone="muted" wrap="pretty">
					{typeof token === "string"
						? "Save it now. It won't be shown again."
						: held
							? `Full access to ${install.name}. Shown once.`
							: "Already shown, or expired. To set a new one:"}
				</Text>
				{problem && (
					<Text as="p" variant="small" tone="accent-ink" wrap="pretty">
						{problem}
					</Text>
				)}
			</Stack>
			{typeof token === "string" ? (
				<CopyCommand secret command={token} />
			) : held ? (
				<Form onSubmit={() => void show()}>
					<SubmitButton pending={pending ? "Showing…" : undefined}>Show admin token</SubmitButton>
				</Form>
			) : (
				<CopyCommand command={`pnpm dlx wrangler secret put ADMIN_TOKEN --name ${install.name}`} />
			)}
		</Panel>
	);
}
