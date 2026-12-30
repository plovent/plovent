/**
 * What installing Plovent does in an account, step by step, as the installer
 * screen shows it: the steps of /docs/deploy, said by what each leaves
 * behind, in the order Cloudflare needs them: the tables' sinks write with
 * a token the install makes, and the token for its updates can only name
 * Workers already there. Then the checks.
 */

import released from "../../../../../infra/released-columns.json" with { type: "json" };
import type { Location } from "./journey.ts";

export const STEP_IDS = [
	"bucket",
	"queue",
	"tokens",
	"tables",
	"secrets",
	"workers",
	"daily",
	"updates",
	"checks",
] as const;
export type StepId = (typeof STEP_IDS)[number];

/**
 * What updating a deployment to another release does (installer/update.ts):
 * look before changing anything, add what the release adds, make the
 * tables whose columns changed anew beside the old, put the new Workers up
 * once they answer, then let the old tables' streams go once they've drained.
 */
export const UPDATE_STEP_IDS = [
	"survey",
	"prepare",
	"tables",
	"workers",
	"daily",
	"checks",
	"tidy",
] as const;
export type UpdateStepId = (typeof UPDATE_STEP_IDS)[number];

/** Removing a whole deployment, as the person asks from its account (installer/uninstall.ts). */
export const REMOVE_STEP_IDS = ["remove"] as const;

/** A step of an install, an update or a removal. */
export type RunStepId = StepId | UpdateStepId | (typeof REMOVE_STEP_IDS)[number];

/** `needs-you`: the install waits on the person, as for its tokens (see `TOKEN_SCOPES`). */
export type StepState = "waiting" | "running" | "done" | "failed" | "needs-you";

export interface Step {
	id: RunStepId;
	label: string;
	detail: string;
	state: StepState;
	/** Why it failed, or what it waits on you for, in words to act on. */
	error?: string;
}

/** The tag an install gives a deployment's main Worker, by which signing in finds it again. */
export const DEPLOYMENT_TAG = "plovent:deployment";

/**
 * The tag on the Worker that serves a deployment's capture from a domain
 * (installer/capture.ts), by which it is known as the installer's own: one of
 * its name without it is someone else's, left as it is.
 */
export const CAPTURE_TAG = "plovent:capture";

/** The tag that says which release a deployment's Workers run, beside `DEPLOYMENT_TAG`. */
export const releaseTag = (version: string) =>
	`plovent-release-${version.toLowerCase().replaceAll(/[^a-z0-9.-]/gu, "-")}`;

/** The release a Worker's tags say it runs, or none where they don't, as before releases were tagged. */
export function releaseOfTags(tags: readonly string[] | null | undefined) {
	const prefix = releaseTag("");
	return tags?.find((tag) => tag.startsWith(prefix))?.slice(prefix.length) || undefined;
}

/** An install as the screen shows it. */
export interface Install {
	id: string;
	accountId: string;
	name: string;
	location: Location;
	/** An update of a deployment, rather than an install: from the release it ran, where known, to this one. */
	update?: { from?: string; to: string };
	/** The removal of a whole deployment, rather than an install: whether its data goes too. */
	removal?: { data: boolean };
	/** Where the deployment answers once its Workers are up. */
	url: string;
	/** Its dashboard: the deployment's root, once the install knows its subdomain. */
	dashboard?: string;
	steps: Step[];
	/** Done, whether its admin token waits to be shown, once. */
	adminTokenHeld?: boolean;
	/** Stopped, and what it made being removed, as the person asked. */
	removing?: boolean;
	/** Why removing what it made stopped, where it did. */
	removeError?: string;
	/**
	 * An install over data kept from a deployment of its name before: the data
	 * carries on, but its project's token and its sign-in's secret are new.
	 */
	keptData?: boolean;
	/** How long it has run, stops left out, before `runningSince`. */
	ranMs?: number;
	/** When it last began running (ms since the epoch), while it runs. */
	runningSince?: number;
	/**
	 * Until when it stays its beginner's to watch without signing in again
	 * (ms since the epoch): as long as the sign-in Cloudflare last gave it
	 * could be held, a day from then at most, whether or not it holds it
	 * still. Said only to the person who began it, whose session it keeps
	 * that long (session-state.ts).
	 */
	yoursUntil?: number;
}

/**
 * What an install makes, each named after the deployment: the name is a
 * prefix, so one account can hold more than one, and each piece says whose
 * it is. Streams take underscores, as Pipelines names them; `streams` are
 * the tables' (infra/released-columns.json), as the install diagrams show
 * them, before the mark of their columns that `tablePartsOf` adds.
 */
export function partsOf(name: string) {
	const id = name.replaceAll("-", "_");
	return {
		worker: name,
		auth: `${name}-auth`,
		database: `${name}-auth`,
		streams: Object.keys(released).map((table) => `${id}_${table}`),
		/** What its Analytics Engine datasets' names start with: a table's name to the SQL API, so no `-`. */
		datasets: id,
		bucket: `${name}-events`,
		/** Capture's batches, on their way to ingest, and those ingest gave up on. */
		ingestQueue: `${name}-ingest`,
		/** Where a batch's exceptions go ahead of the rest, consumed as the ingest queue is. */
		urgentQueue: `${name}-ingest-urgent`,
		evaluationsQueue: `${name}-evaluations`,
		ingestDeadLetters: `${name}-ingest-dlq`,
		queue: `${name}-destinations`,
		/** What the destinations queue gave up on, kept to be queued again. */
		destinationsDeadLetters: `${name}-destinations-dlq`,
		daily: `${name}-daily`,
		/** The daily job's container application, named as wrangler names it. */
		application: `${name}-dailyjob`,
		tablesToken: `${name}-tables`,
		analyticsToken: `${name}-analytics`,
		token: `${name}-updates`,
		/** What serves its capture from a site's own domain, where asked (installer/capture.ts). */
		capture: `${name}-capture`,
	};
}

/**
 * Whether a stream is one an install gives a deployment's table, by its
 * name: the deployment's, a table's (infra/released-columns.json), and
 * the mark of some release's columns.
 */
export function isTableStream(stream: string, deployment: string) {
	const prefix = `${deployment.replaceAll("-", "_")}_`;
	if (!stream.startsWith(prefix)) return false;
	const rest = stream.slice(prefix.length);
	return Object.keys(released).some((table) =>
		new RegExp(`^${table}_[0-9a-f]{6}$`, "u").test(rest),
	);
}

/** A table as a release lists it: its name, and its stream's columns. */
interface TableColumns {
	table: string;
	fields: readonly { name: string; type: string; required?: boolean }[];
}

/**
 * A table's columns as six hex digits: FNV-1a over each column's name, type
 * and whether it's required. A stream's columns are fixed when it's made,
 * so its name carries them: a release that changes a table's columns names
 * a new stream, sink and pipeline, and one stream's name never stands for
 * two sets of columns.
 */
export function columnsMark(fields: TableColumns["fields"]) {
	const text = fields
		.map(({ name, type, required }) => `${name}:${type}${required ? "!" : ""}`)
		.join(",");
	let hash = 0x811c9dc5;
	for (let at = 0; at < text.length; at++) {
		hash ^= text.charCodeAt(at);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0").slice(0, 6);
}

/** A table's stream, sink and pipeline, named as `partsOf` names the events', and by its columns. */
export function tablePartsOf(name: string, { table, fields }: TableColumns) {
	const stream = `${name.replaceAll("-", "_")}_${table}_${columnsMark(fields)}`;
	return { stream, sink: `${stream}_sink`, pipeline: `${stream}_pipeline` };
}

/** Each step's label and what it says it leaves, for a deployment of this name. */
export function stepsOf(name: string): Omit<Step, "state">[] {
	const parts = partsOf(name);
	return [
		{
			id: "bucket",
			label: "R2 bucket and catalog",
			detail: `${parts.bucket} in R2, its tables kept as Iceberg`,
		},
		{
			id: "queue",
			label: "Queues and D1 database",
			detail: `${parts.ingestQueue}, ${parts.urgentQueue} and ${parts.ingestDeadLetters} for capture, ${parts.evaluationsQueue} for AI evaluations, ${parts.queue} for alerts and ${parts.destinationsDeadLetters} for those it gives up on, ${parts.database} for signing in`,
		},
		{
			id: "tokens",
			label: "API tokens",
			detail: `${parts.tablesToken}, which writes and reads its tables, and ${parts.analyticsToken}, which reads the account's analytics and its sites'`,
		},
		{
			id: "tables",
			label: "Tables",
			detail: "A stream for each, written to its table every five minutes",
		},
		{
			id: "secrets",
			label: "Secrets",
			detail: "Made and sealed in the Workers; nobody handles them",
		},
		{
			id: "workers",
			label: "Workers",
			detail: `${parts.worker} and ${parts.auth}, on your workers.dev`,
		},
		{
			id: "daily",
			label: "Daily job",
			detail: `${parts.daily}: compacts the tables, carries out erasures`,
		},
		{
			id: "updates",
			label: "Update token",
			detail: `${parts.token}, which can only redeploy ${parts.worker} and ${parts.auth}`,
		},
		{ id: "checks", label: "Checks", detail: "It answers, and asks for a token" },
	];
}

/** The step of removing a deployment, as its screen says it. */
export function removeStepsOf(name: string, data: boolean): Omit<Step, "state">[] {
	const parts = partsOf(name);
	return [
		{
			id: "remove",
			label: data ? "Remove it and its data" : "Remove it",
			detail: data
				? `${parts.worker}, ${parts.auth}, its tables' streams, queues, daily job and tokens; then ${parts.bucket} and ${parts.database}, with every event, recording and account in them`
				: `${parts.worker}, ${parts.auth}, its tables' streams, queues, daily job and tokens. ${parts.bucket} and ${parts.database} stay: installing ${name} again carries them on`,
		},
	];
}

/** Each step of an update, as its screen says it, for a deployment of this name. */
export function updateStepsOf(name: string): Omit<Step, "state">[] {
	const parts = partsOf(name);
	return [
		{
			id: "survey",
			label: "Look first",
			detail: "What runs now and what this release changes, before anything does",
		},
		{
			id: "prepare",
			label: "Queues, database and bucket",
			detail: `Any the release adds, and ${parts.database}'s migrations, which only add`,
		},
		{
			id: "tables",
			label: "Tables",
			detail:
				"A new stream beside each table whose columns changed; the table and its history stay",
		},
		{
			id: "workers",
			label: "Workers",
			detail: `${parts.worker} and ${parts.auth}, checked before they take traffic, and put back if they fail`,
		},
		{
			id: "daily",
			label: "Daily job",
			detail: `${parts.daily}'s image, where the release changes it`,
		},
		{ id: "checks", label: "Checks", detail: "It answers, and asks for a token" },
		{
			id: "tidy",
			label: "Tidy up",
			detail: "The streams the new tables replaced, once what they hold has been written",
		},
	];
}

/** A host as the project's `site_hosts` setting takes one (API.md §5.16): a name, no scheme, port, path or `*`. */
const SITE_HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/u;

/**
 * The command that names the hosts a project's site is served on, its
 * `site_hosts` setting (`PATCH /v0/project/settings`, API.md §5.16), on the
 * deployment at `url`: the only hosts the deployment fetches a page of or
 * makes a preview link on once set, where otherwise it reads the hosts it
 * learned from the pages the site's Worker counts as served, and answers 409
 * `no_site_host` with neither. Said, not
 * run, as nothing here can set it: an install is told no site, only a name
 * and where its data is kept, and serving capture from a domain (capture.ts),
 * which is told one, holds Cloudflare's sign-in and no credential of the
 * deployment's. `hosts` the main one first, as serving capture knows its
 * domain, or a placeholder where none is known; anything but a host's name
 * is left out, the command being pasted into a shell. The token is the
 * person's to fill in: the setting is full access's to set.
 */
export function siteHostsCommand(url: string, hosts: readonly string[] = []): string {
	const named = hosts
		.map((host) => host.trim().toLowerCase())
		.filter((host) => SITE_HOST.test(host));
	const body = JSON.stringify({ site_hosts: named.length > 0 ? named : ["www.example.com"] });
	return `curl -X PATCH ${new URL("/v0/project/settings", url).href} -H "authorization: Bearer $ADMIN_TOKEN" --json '${body}'`;
}

/** Whether every step is done. */
export const finished = (install: Install) => install.steps.every((step) => step.state === "done");

/** The step waiting on the person, if one is: the install pauses there. */
export const waitingOnYou = (install: Install) =>
	install.steps.find((step) => step.state === "needs-you");

/** The step that failed, if one did: the install stops there. */
export const failure = (install: Install) => install.steps.find((step) => step.state === "failed");
