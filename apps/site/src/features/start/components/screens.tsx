/**
 * The flow's screens, one per branch (journey.ts): sign in, choose an
 * account, and what that account leads to. The routes under /start load
 * their data and render these.
 */

import { useNavigate, useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useState } from "react";

import { AgentCopy } from "../../../components/agent-copy.tsx";
import { ButtonList } from "../../../components/button.tsx";
import { CopyCommand } from "../../../components/copy-command.tsx";
import { InstallCommand } from "../../../components/install-command.tsx";
import { InstallDiagram } from "../../../components/install-diagram.tsx";
import { InstallScene } from "../../../components/install-scene/install-scene.tsx";
import { LocationMark } from "../../../components/location-mark.tsx";
import { Morph } from "../../../components/morph.tsx";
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
import { Row, Stack } from "../../../components/ui/box.tsx";
import { Text } from "../../../components/ui/text.tsx";
import { live } from "../../../lib/live/live.ts";
import { failure, finished, type Install, partsOf, waitingOnYou } from "../install.ts";
import {
	type Account,
	type Branch,
	type Deployment,
	LOCATIONS,
	type Location,
	type Person,
	statusOf,
} from "../journey.ts";
import { beginInstall, joinWaitlist, revealAdminToken } from "../server.ts";
import { AccountSwitcher } from "./account-switcher.tsx";
import { StartLayout } from "./start-layout.tsx";

/** What /start?error= says. */
const ERRORS: Record<string, string> = {
	declined: "Cloudflare said you declined, so nothing was set up. Sign in again whenever you like.",
	expired: "That sign-in took too long or came from another tab. Sign in again.",
	failed:
		"Cloudflare didn't let the sign-in finish. Sign in again; if it keeps happening, the docs have the manual steps.",
	unavailable:
		"Signing in with Cloudflare isn't open yet. Until it is, your coding agent or the docs can set Plovent up.",
};

export function SignInScreen({ available, error }: { available: boolean; error?: string }) {
	const message = error ? ERRORS[error] : undefined;
	return (
		<StartLayout
			label="Get started"
			title="Sign in with Cloudflare"
			lede="Plovent runs in your own Cloudflare account. Sign in, choose the account, and it sets itself up there."
		>
			<Panel enter={220}>
				{message && (
					<Text as="p" tone="accent-ink" wrap="pretty">
						{message}
					</Text>
				)}
				{available && (
					<Row>
						<SignInButton
							onClick={(link) => live.capture("cta_clicked", { cta: "start_sign_in" }, link)}
						/>
					</Row>
				)}
				<Stack gap="s">
					<Text as="p" variant="small" tone="muted" wrap="pretty">
						Cloudflare asks you what Plovent may do: create Workers, a bucket and its tables, a
						queue and a database in the account you choose.
					</Text>
					<Text as="p" variant="small" tone="muted" wrap="pretty">
						Your token never leaves this browser&apos;s session: it is sealed in a cookie, and gone
						when you sign out or in an hour. An install holds its own while it runs, then revokes
						it.
					</Text>
				</Stack>
			</Panel>
			<Stack gap="m" enter={300}>
				<Text as="p" variant="small" tone="hero-copy">
					Rather set it up from your editor? Let your agent handle setup.
				</Text>
				<Row flexWrap gap="m">
					<AgentCopy onCopy={(button) => live.capture("agent_copied", { from: "start" }, button)} />
				</Row>
			</Stack>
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
			label="Signed in"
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
	left?: { name?: string | undefined; location?: string | undefined };
	/** Where the install form's location starts: near the person installing. */
	near?: Location | undefined;
}) {
	if (needsWorkersPaid && branch.kind === "install")
		return <UpgradeScreen person={person} account={account} found />;
	switch (branch.kind) {
		case "open":
			return <OpenScreen person={person} account={account} deployments={[branch.deployment]} />;
		case "choose":
			return <OpenScreen person={person} account={account} deployments={branch.deployments} />;
		case "install":
			return (
				<InstallForm person={person} account={account} error={error} left={left} near={near} />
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
}: {
	person: Person;
	account: Account;
	deployments: Deployment[];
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
		</StartLayout>
	);
}

/** The window's location, apart from the form's own `location`, which is where data is kept. */
const location_ = { assign: (url: string) => window.location.assign(url) };

/** What /start/<account>?error= says, back from Install's consent. */
const INSTALL_ERRORS: Record<string, string> = {
	declined: "Cloudflare said you declined, so nothing was installed.",
	narrowed:
		"Cloudflare didn't grant every permission installing needs: one was switched off on its screen. Install again and leave them on.",
	expired: "That took too long, or came from another tab. Install again.",
	refused: "Cloudflare refused part of the install. Nothing half-made is left running.",
	"unavailable-install":
		"This account can't take that install any more: the name may have been taken meanwhile.",
	failed:
		"Cloudflare didn't let it finish. Install again; if it keeps happening, the docs have the manual steps.",
};

function InstallForm({
	person,
	account,
	error,
	left,
	near,
}: {
	person: Person;
	account: Account;
	error?: string | undefined;
	left?: { name?: string | undefined; location?: string | undefined } | undefined;
	near?: Location | undefined;
}) {
	const begin = useServerFn(beginInstall);
	const [name, setName] = useState(left?.name ?? "plovent");
	// What the diagram names things after: the name as typed, or a placeholder while it is empty.
	const shown = name.trim() || "plovent";
	const [location, setLocation] = useState<Location>(
		LOCATIONS.find((one) => one.id === left?.location)?.id ?? near ?? "auto",
	);
	const [problem, setProblem] = useState<string | undefined>(
		error ? INSTALL_ERRORS[error] : undefined,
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
						problem={problem}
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
					<SubmitButton pending={pending ? "Starting…" : undefined}>Install</SubmitButton>
				</Form>
			</Panel>
		</StartLayout>
	);
}

const markOf = (location: Location) => <LocationMark location={location} />;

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
	"tokens-off":
		"Cloudflare left “Account API Tokens Write” switched off, so no token was made. It sits under Sensitive scopes, off until you switch it on.",
	narrowed:
		"Cloudflare didn't grant every permission installing needs: one was switched off on its screen. Try again and leave them on.",
	declined: "Cloudflare said you declined, so nothing went on.",
	expired: "That took too long, or came from another tab. Try again.",
	refused: "Cloudflare refused to carry it on.",
	failed: "Cloudflare didn't let it finish. Try again.",
};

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
	const carry = (why: "tokens" | "retry") =>
		`/auth/cloudflare?${new URLSearchParams({ account: install.accountId, [why]: install.id })}`;
	const carryError = error ? CARRY_ERRORS[error] : undefined;
	useEffect(() => {
		// Nothing moves while it waits on the person, so nothing to ask for.
		if (done || failed || waiting) return;
		const timer = setInterval(() => void router.invalidate(), 1000);
		return () => clearInterval(timer);
	}, [done, failed, waiting, router]);
	useEffect(() => {
		if (done) live.capture("install_finished", { location: install.location });
		if (failed) live.capture("install_failed", { step: failed.id });
	}, [done, failed, install.location]);
	return (
		<StartLayout
			label={done ? "Installed" : failed ? "Stopped" : waiting ? "Waiting on you" : "Installing"}
			title={
				<Morph
					value={
						done
							? `${install.name} is running`
							: failed
								? "The install stopped"
								: `Installing ${install.name}`
					}
				/>
			}
			lede={
				done
					? "Next, add it to a site: your coding agent can, or one command and two lines of config."
					: failed
						? "Fix what it says, then try again: it carries on from the step that stopped, and makes nothing twice."
						: atTokens
							? "It has stopped at its tokens, and goes on once they're made. Nothing past them has been made yet."
							: waiting
								? "It stopped because Cloudflare's sign-in lapsed. Sign in again and it carries on where it stopped."
								: "This takes a couple of minutes. You can leave this page: it carries on in your account."
			}
			person={person}
		>
			<Panel enter={220}>
				<StepList steps={install.steps} />
			</Panel>
			{atTokens && (
				<Panel enter={0}>
					<Stack gap="s">
						<Text as="p" weight="medium">
							Let Plovent make its tokens
						</Text>
						<Text as="p" variant="small" tone="muted" wrap="pretty">
							{install.name} needs three tokens of its own: two to read and write its tables, and
							one that can only redeploy its two Workers. Making them takes Cloudflare&apos;s
							“Account API Tokens Write”, which it lists under Sensitive scopes, switched off:
							switch it on, make them, and nothing else is done with it.
						</Text>
						{carryError && (
							<Text as="p" variant="small" tone="accent-ink" wrap="pretty">
								{carryError}
							</Text>
						)}
					</Stack>
					<ButtonList
						actions={[
							{
								label: "Continue on Cloudflare",
								variant: "primary",
								href: carry("tokens"),
								ownEvent: true,
								onClick: (event) =>
									live.capture("cta_clicked", { cta: "install_tokens" }, event.currentTarget),
							},
							{ label: "Or make them yourself", variant: "glass", href: "/docs/deploy" },
						]}
					/>
				</Panel>
			)}
			{done && (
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
					<ButtonList
						actions={[
							{
								label: `Open ${install.name}`,
								variant: "glass",
								href: install.url,
								target: "_blank",
								rel: "noreferrer",
							},
						]}
					/>
				</Panel>
			)}
			{done && <AdminToken install={install} />}
			{(failed || (waiting && !atTokens)) && (
				<Stack gap="m">
					{carryError && (
						<Text as="p" variant="small" tone="accent-ink" wrap="pretty">
							{carryError}
						</Text>
					)}
					<ButtonList
						actions={[
							{
								label: failed ? "Try again" : "Sign in again",
								variant: "primary",
								href: carry("retry"),
								ownEvent: true,
								onClick: (event) =>
									live.capture(
										"cta_clicked",
										{ cta: failed ? "install_retry" : "install_sign_in_again" },
										event.currentTarget,
									),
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
						]}
					/>
				</Stack>
			)}
		</StartLayout>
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
					Its admin token
				</Text>
				<Text as="p" variant="small" tone="muted" wrap="pretty">
					{typeof token === "string"
						? "Keep it somewhere safe, as a password manager: it won't be shown again, and Plovent no longer has it."
						: held
							? `The one token with full access to ${install.name}: for issuing narrower tokens, and for emergencies. Plovent shows it once and forgets it, or forgets it unseen after a day.`
							: "Plovent no longer has it: it was shown, or a day passed. To set a new one, run this with a long random value."}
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
