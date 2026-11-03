/**
 * How what the deployment runs on its own keeps its heartbeat: in the health
 * object, one for the deployment (`health.ts`, API.md §4.8). Apart from the
 * check itself, which reads the daily job's object, so that the daily job's
 * object can keep its backup's heartbeat without importing what imports it.
 */

import type { HealthDO } from "./health.ts";

/** The one object. */
export const HEALTH_OBJECT = "health";

/** How one run of something went. */
export interface Outcome {
	ok: boolean;
	/** The error's name, never its message: a message can carry what it was working on. */
	error?: string;
	/** Gone well, by when it should go well again; null where nothing is due. */
	due_at?: number | null;
	/** What the run did, by count, where it says: the backup's files and bytes. */
	report?: Record<string, number>;
}

/** An error as a heartbeat names it. */
export const errorName = (error: unknown): string =>
	error instanceof Error ? error.name : typeof error === "string" ? "Error" : typeof error;

/** The health object's namespace, as callers hold it. */
export type HealthNamespace = DurableObjectNamespace<HealthDO>;

/** The `HEALTH` binding of an object's env, whatever else the env is. */
export const healthBinding = (env: unknown): HealthNamespace | undefined =>
	(env as { HEALTH?: HealthNamespace } | null)?.HEALTH;

/** Keeps a heartbeat; never fails what it watches. */
export async function keepHeartbeat(
	health: HealthNamespace | undefined,
	name: string,
	outcome: Outcome,
): Promise<void> {
	if (!health) return;
	try {
		await health.getByName(HEALTH_OBJECT).beat(name, outcome, Date.now());
	} catch (error) {
		console.error("heartbeat not kept", name, errorName(error));
	}
}

/**
 * Expects a heartbeat by `due_at`, where none is kept yet: something started
 * for the first time that never goes well is late then, as one that stops
 * going well is. Never fails what it watches.
 */
export async function expectHeartbeat(
	health: HealthNamespace | undefined,
	name: string,
	due_at: number,
): Promise<void> {
	if (!health) return;
	try {
		await health.getByName(HEALTH_OBJECT).expect(name, due_at, Date.now());
	} catch (error) {
		console.error("heartbeat not expected", name, errorName(error));
	}
}

/**
 * Moves a heartbeat's deadline to `due_at`, saying nothing of how anything
 * went: an alarm set again outside its run, later than the run had set it, is
 * due then, not by the deadline that run left. Never fails what it watches.
 */
export async function moveHeartbeat(
	health: HealthNamespace | undefined,
	name: string,
	due_at: number,
): Promise<void> {
	if (!health) return;
	try {
		await health.getByName(HEALTH_OBJECT).due(name, due_at, Date.now());
	} catch (error) {
		console.error("heartbeat not moved", name, errorName(error));
	}
}

/** Forgets a heartbeat: what it watched is not run here any more, so is never late. */
export async function forgetHeartbeat(
	health: HealthNamespace | undefined,
	name: string,
): Promise<void> {
	if (!health) return;
	try {
		await health.getByName(HEALTH_OBJECT).forget(name);
	} catch (error) {
		console.error("heartbeat not forgotten", name, errorName(error));
	}
}
