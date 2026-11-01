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

/** `needs-you`: the install waits on the person, as for its tokens (see `TOKEN_SCOPES`). */
export type StepState = "waiting" | "running" | "done" | "failed" | "needs-you";

export interface Step {
	id: StepId;
	label: string;
	detail: string;
	state: StepState;
	/** Why it failed, or what it waits on you for, in words to act on. */
	error?: string;
}

/** The tag an install gives a deployment's main Worker, by which signing in finds it again. */
export const DEPLOYMENT_TAG = "plovent:deployment";

/** An install as the screen shows it. */
export interface Install {
	id: string;
	accountId: string;
	name: string;
	location: Location;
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
	/** How long it has run, stops left out, before `runningSince`. */
	ranMs?: number;
	/** When it last began running (ms since the epoch), while it runs. */
	runningSince?: number;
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
		bucket: `${name}-events`,
		/** Capture's batches, on their way to ingest, and those ingest gave up on. */
		ingestQueue: `${name}-ingest`,
		ingestDeadLetters: `${name}-ingest-dlq`,
		queue: `${name}-destinations`,
		daily: `${name}-daily`,
		/** The daily job's container application, named as wrangler names it. */
		application: `${name}-dailyjob`,
		tablesToken: `${name}-tables`,
		analyticsToken: `${name}-analytics`,
		token: `${name}-updates`,
	};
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
			detail: `${parts.ingestQueue} and ${parts.ingestDeadLetters} for capture, ${parts.queue} for alerts, ${parts.database} for signing in`,
		},
		{
			id: "tokens",
			label: "API tokens",
			detail: `${parts.tablesToken}, which writes and reads its tables, and ${parts.analyticsToken}`,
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

/** Whether every step is done. */
export const finished = (install: Install) => install.steps.every((step) => step.state === "done");

/** The step waiting on the person, if one is: the install pauses there. */
export const waitingOnYou = (install: Install) =>
	install.steps.find((step) => step.state === "needs-you");

/** The step that failed, if one did: the install stops there. */
export const failure = (install: Install) => install.steps.find((step) => step.state === "failed");
