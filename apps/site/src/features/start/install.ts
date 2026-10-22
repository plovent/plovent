/**
 * What installing plovent does in an account, step by step, as the installer
 * screen shows it: the six steps of /docs/deploy, said by what each leaves
 * behind, then the checks, then the one token the deployment keeps for its
 * own updates.
 */

import type { Location } from "./journey.ts";

export const STEP_IDS = [
	"bucket",
	"queue",
	"image",
	"tokens",
	"secrets",
	"workers",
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
	/** Why it failed, in words to act on. */
	error?: string;
}

/** An install as the screen shows it. */
export interface Install {
	id: string;
	accountId: string;
	name: string;
	location: Location;
	/** Where the deployment answers once its Workers are up. */
	url: string;
	steps: Step[];
}

/**
 * What an install makes, each named after the deployment: the name is a
 * prefix, so one account can hold more than one, and each piece says whose
 * it is. Streams take underscores, as Pipelines names them. (The install
 * scripts of today name streams `plovent_*` whatever the name; the
 * installer follows this.)
 */
export function partsOf(name: string) {
	const id = name.replaceAll("-", "_");
	return {
		worker: name,
		auth: `${name}-auth`,
		database: `${name}-auth`,
		streams: `${id}_events`,
		bucket: `${name}-events`,
		queue: `${name}-destinations`,
		daily: `${name}-daily`,
		token: `${name}-updates`,
	};
}

/** Each step's label and what it says it leaves, for a deployment of this name. */
export function stepsOf(name: string): Omit<Step, "state">[] {
	const parts = partsOf(name);
	return [
		{
			id: "bucket",
			label: "A bucket and its tables",
			detail: `${parts.bucket} in R2, fed by ${parts.streams} and the other streams`,
		},
		{
			id: "queue",
			label: "A queue and a database",
			detail: `${parts.queue} for alerts, ${parts.database} for signing in`,
		},
		{
			id: "image",
			label: "The daily job",
			detail: `${parts.daily}: compacts the tables, carries out erasures`,
		},
		{
			id: "tokens",
			label: "Its tokens",
			detail: `Two for its tables, and ${parts.token}, which can only redeploy ${parts.worker} and ${parts.auth}`,
		},
		{
			id: "secrets",
			label: "Its secrets",
			detail: "Made and sealed in the Workers; nobody handles them",
		},
		{
			id: "workers",
			label: "Two Workers",
			detail: `${parts.worker} and ${parts.auth}, on your workers.dev`,
		},
		{ id: "checks", label: "Checks", detail: "It answers, takes events and asks for a token" },
	];
}

/** Whether every step is done. */
export const finished = (install: Install) => install.steps.every((step) => step.state === "done");

/** The step waiting on the person, if one is: the install pauses there. */
export const waitingOnYou = (install: Install) =>
	install.steps.find((step) => step.state === "needs-you");

/** The step that failed, if one did: the install stops there. */
export const failure = (install: Install) => install.steps.find((step) => step.state === "failed");
