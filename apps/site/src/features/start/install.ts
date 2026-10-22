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
	"secrets",
	"workers",
	"checks",
	"token",
] as const;
export type StepId = (typeof STEP_IDS)[number];

export type StepState = "waiting" | "running" | "done" | "failed";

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

/** Each step's label and what it says it leaves, for a deployment of this name. */
export function stepsOf(name: string): Omit<Step, "state">[] {
	return [
		{
			id: "bucket",
			label: "A bucket and its tables",
			detail: `${name}-events in R2, written every five minutes`,
		},
		{
			id: "queue",
			label: "A queue and a database",
			detail: "For destinations, and for signing in",
		},
		{ id: "image", label: "The daily job", detail: "Compacts the tables and carries out erasures" },
		{
			id: "secrets",
			label: "Its secrets",
			detail: "Made and sealed in the Workers; nobody handles them",
		},
		{
			id: "workers",
			label: "Two Workers",
			detail: `${name} and ${name}-auth, on your workers.dev`,
		},
		{ id: "checks", label: "Checks", detail: "It answers, takes events and asks for a token" },
		{
			id: "token",
			label: "A token for updates",
			detail: "It can redeploy these two Workers, nothing else",
		},
	];
}

/** Whether every step is done. */
export const finished = (install: Install) => install.steps.every((step) => step.state === "done");

/** The step that failed, if one did: the install stops there. */
export const failure = (install: Install) => install.steps.find((step) => step.state === "failed");
