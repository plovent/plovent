/**
 * PostHog's batch exports (API.md §5.26): an export of a project's events,
 * every interval, to S3 or an S3-compatible store such as Cloudflare R2;
 * its runs, backfills and logs; and the integrations holding the
 * credentials they write with. Kept in the project's batch exports object
 * (`@plovent/batch-exports`), checked as PostHog's serializers check them.
 * Runs and backfills are their own resources here, by id, where PostHog
 * nests them under their export.
 */

import {
	backfillJson,
	BatchExportValidationError,
	batchExportJson,
	type BatchExport,
	type Backfill,
	IntegrationError,
	type Integration,
	integrationJson,
	type IntegrationKind,
	makeIntegration,
	type Run,
	type RunsQuery,
	RUN_STATUSES,
	runJson,
	saveBatchExport,
	offsetDay,
	offsetHour,
} from "@plovent/batch-exports";
import { INSTANT_FORMS, instantAt, Zone } from "@plovent/query";
import type { SecretBox } from "@plovent/secrets";
import { ApiError, invalid, notFound } from "./errors.ts";
import type { Clock } from "./time.ts";

/** The project's batch exports object, as the API asks it. */
export interface BatchExportsStore {
	list(): Promise<BatchExport[]>;
	get(id: string): Promise<BatchExport | null>;
	put(exported: BatchExport): Promise<BatchExport>;
	delete(id: string): Promise<boolean>;
	latestRuns(id: string): Promise<Run[]>;
	runs(id: string, query: RunsQuery): Promise<Run[]>;
	run(runId: string): Promise<Run | null>;
	cancelRun(runId: string): Promise<Run | null>;
	createBackfill(exportId: string, startAt: number | null, endAt: number | null): Promise<Backfill>;
	backfills(exportId: string): Promise<(Backfill & { progress: unknown })[]>;
	backfill(id: string): Promise<(Backfill & { progress: unknown }) | null>;
	runningBackfills(): Promise<number>;
	cancelBackfill(id: string): Promise<Backfill | null>;
	logs(
		exportId: string,
		query: {
			limit: number;
			after: number;
			before?: number;
			levels?: string[];
			search?: string;
			instanceId?: string;
		},
	): Promise<unknown[]>;
	integrations(kind?: string): Promise<Integration[]>;
	integration(id: number): Promise<Integration | null>;
	addIntegration(integration: Omit<Integration, "id">): Promise<Integration>;
	integrationNameTaken(kind: string, name: string): Promise<boolean>;
	deleteIntegration(id: number): Promise<{ deleted: boolean; usedBy: string[] }>;
}

export interface BatchExportsDeps {
	store: BatchExportsStore;
	/** What seals integrations' credentials; null where `ENCRYPTION_KEY` is not set. */
	box: SecretBox | null;
	/** Where STS is asked about an AWS key pair. */
	fetch: (url: string, init: RequestInit) => Promise<Response>;
}

/** PostHog's `BATCH_EXPORT_MAX_CONCURRENT_BACKFILLS_PER_TEAM`. */
export const MAX_CONCURRENT_BACKFILLS = 100;

const noExport = (id: string) => notFound(`BatchExport ID '${id}' not found.`);
const noRun = (id: string) => notFound(`there is no batch export run with the id ${id}`);
const noBackfill = (id: string) => notFound(`there is no batch export backfill with the id ${id}`);
const noIntegration = (id: string) => notFound(`there is no integration with the id ${id}`);

const keyMissing = () =>
	new ApiError(501, {
		type: "server_error",
		code: "not_configured",
		detail:
			"integrations' credentials need the ENCRYPTION_KEY secret: 32 random bytes in base64, `wrangler secret put ENCRYPTION_KEY`",
	});

/** A path's segments as this API writes them: `destination.config`. */
const refusalOf = (error: BatchExportValidationError | IntegrationError) =>
	invalid(
		error instanceof BatchExportValidationError ? error.code : "invalid_input",
		error.message,
		error.attr,
	);

export async function exportAt(deps: BatchExportsDeps, id: string): Promise<BatchExport> {
	const exported = await deps.store.get(id);
	if (!exported || exported.deleted) throw noExport(id);
	return exported;
}

export async function exportOut(deps: BatchExportsDeps, exported: BatchExport, project: string) {
	return batchExportJson(exported, await deps.store.latestRuns(exported.id), project);
}

/** `GET /v0/batch_exports`: newest first, deleted ones gone. */
export async function listBatchExports(deps: BatchExportsDeps, project: string) {
	const exports = (await deps.store.list()).filter((exported) => !exported.deleted);
	return {
		batch_exports: await Promise.all(exports.map((exported) => exportOut(deps, exported, project))),
	};
}

/** `POST /v0/batch_exports`, `PUT /v0/batch_exports/{id}` and `PATCH` it, a partial change. */
export async function writeBatchExport(
	deps: BatchExportsDeps,
	body: unknown,
	current: BatchExport | null,
	writer: { by: string; now: number; newId: () => string },
	partial = false,
): Promise<BatchExport> {
	const integrations = new Map((await deps.store.integrations()).map((one) => [one.id, one]));
	let exported: BatchExport;
	try {
		exported = saveBatchExport(body, {
			current,
			integration: (id) => integrations.get(id) ?? null,
			newId: writer.newId,
			by: writer.by,
			now: writer.now,
			partial,
		});
	} catch (error) {
		if (error instanceof BatchExportValidationError) throw refusalOf(error);
		throw error;
	}
	// Paused or unpaused by the change, as `pause` and `unpause` would.
	if (current && exported.paused && !current.paused) exported.last_paused_at = writer.now;
	return deps.store.put(exported);
}

/** `POST /v0/batch_exports/{id}/pause`: `{"paused": true}`, a no-op when it is. */
export async function pauseBatchExport(deps: BatchExportsDeps, id: string, now: number) {
	const exported = await exportAt(deps, id);
	if (!exported.paused)
		await deps.store.put({ ...exported, paused: true, last_paused_at: now, last_updated_at: now });
	return { paused: true };
}

/**
 * `POST /v0/batch_exports/{id}/unpause`: `{"paused": false}`; with
 * `backfill: true`, what the pause skipped backfilled, from when it was
 * paused to now.
 */
export async function unpauseBatchExport(
	deps: BatchExportsDeps,
	id: string,
	body: unknown,
	now: number,
) {
	const exported = await exportAt(deps, id);
	const backfill = (body as { backfill?: unknown } | null)?.backfill === true;
	if (exported.paused) {
		await deps.store.put({ ...exported, paused: false, last_updated_at: now });
		if (backfill && exported.last_paused_at !== null && exported.last_paused_at < now) {
			await deps.store.createBackfill(id, exported.last_paused_at, now);
		}
	}
	return { paused: false };
}

/** PostHog's run statuses, which a list may filter by, though no run here ends in the last four. */
const STATUS_CHOICES = new Set<string>([
	...RUN_STATUSES,
	"ContinuedAsNew",
	"FailedBilling",
	"Terminated",
	"TimedOut",
]);

const ORDERINGS = [
	"created_at",
	"-created_at",
	"data_interval_start",
	"-data_interval_start",
] as const;

/**
 * `GET /v0/batch_exports/{id}/runs`: at most 100, newest made first.
 * `status`, repeatable; `after` and `before` bound when they were made, from
 * `-7d` to now unless said. Ordered by `data_interval_start` instead, `start`
 * and `end` bound their intervals. A relative date is exact, as PostHog's
 * `relative_date_parse` reads it; a blank one absent. An export the project
 * does not have has none, as PostHog lists them.
 */
export async function listRuns(deps: BatchExportsDeps, id: string, url: URL, clock: Clock) {
	const params = url.searchParams;
	const statuses = params.getAll("status");
	for (const status of statuses) {
		if (!STATUS_CHOICES.has(status))
			throw invalid("invalid_choice", `"${status}" is not a valid choice.`, "status");
	}
	const at = (name: string, fallback?: string) => {
		const value = params.get(name) || fallback;
		if (value === undefined) return clock.now;
		const ms = instantAt(value, "from", clock, true);
		if (ms === null) throw invalid("invalid_value", `\`${name}\` must be ${INSTANT_FORMS}`, name);
		return ms;
	};
	const ordering = ORDERINGS.find((one) => one === params.get("ordering"));
	const byInterval = ordering === "data_interval_start" || ordering === "-data_interval_start";
	const runs = await deps.store.runs(id, {
		...(statuses.length ? { statuses } : {}),
		...(byInterval
			? { start: at("start", "-7d"), end: at("end") }
			: { after: at("after", "-7d"), before: at("before") }),
		...(ordering ? { ordering } : {}),
		limit: 100,
	});
	return { runs: runs.map(runJson) };
}

export async function runAt(deps: BatchExportsDeps, runId: string) {
	const run = await deps.store.run(runId);
	if (!run) throw noRun(runId);
	return run;
}

/** `POST /v0/batch_export_runs/{id}/retry`: a backfill of exactly the run's interval (`retry_batch_export_run`). */
export async function retryRun(deps: BatchExportsDeps, runId: string) {
	const run = await runAt(deps, runId);
	await exportAt(deps, run.batch_export_id);
	if (run.data_interval_start === null)
		throw invalid("invalid_input", "A run from the beginning of time cannot be retried");
	const backfill = await deps.store.createBackfill(
		run.batch_export_id,
		run.data_interval_start,
		run.data_interval_end,
	);
	return { backfill_id: backfill.id };
}

/** `POST /v0/batch_export_runs/{id}/cancel`: only a run starting or running. */
export async function cancelRun(deps: BatchExportsDeps, runId: string) {
	const run = await runAt(deps, runId);
	if (run.status !== "Running" && run.status !== "Starting") {
		throw invalid("invalid_input", `Cannot cancel a run that is in '${run.status}' status`);
	}
	await deps.store.cancelRun(runId);
	return { cancelled: true };
}

/**
 * A backfill's bound (`validate_date_input`): a date for a daily or weekly
 * export, on its day of the week for a weekly one, at its hour in its zone;
 * else a date-time with an offset.
 */
export function backfillBound(value: unknown, exported: BatchExport, attr: string): number {
	const text = typeof value === "string" ? value : String(value);
	if (exported.interval === "day" || exported.interval === "week") {
		if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
			throw invalid(
				"invalid_input",
				`Input '${text}' is not a valid ISO formatted date. Daily or weekly batch export backfills expect only the date component, but a time was included.`,
				attr,
			);
		}
		if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) {
			throw invalid("invalid_input", `Input '${text}' is not a valid ISO formatted date.`, attr);
		}
		const [year, month, day] = text.split("-").map(Number) as [number, number, number];
		if (exported.interval === "week") {
			const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
			const wanted = offsetDay(exported) ?? 0;
			if (weekday !== wanted) {
				const names = [
					"Sunday",
					"Monday",
					"Tuesday",
					"Wednesday",
					"Thursday",
					"Friday",
					"Saturday",
				];
				throw invalid(
					"invalid_input",
					`Input ${text} is not on the correct day of the week for this batch export. ${text} is a ${names[weekday]} but this batch export is configured to run weekly on ${names[wanted]}.`,
					attr,
				);
			}
		}
		// That date, at the export's hour, in its zone.
		return Zone.of(exported.timezone).at(year, month, day, offsetHour(exported) ?? 0);
	}
	if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text) || Number.isNaN(Date.parse(text))) {
		throw invalid("invalid_input", `Input ${text} is not a valid ISO formatted datetime.`, attr);
	}
	if (!/(Z|[+-]\d{2}:?\d{2})$/.test(text))
		throw invalid("invalid_input", `Input ${text} is naive.`, attr);
	return Date.parse(text);
}

/** `POST /v0/batch_exports/{id}/backfills`: `{"backfill_id"}` (`create_backfill`). */
export async function createBackfill(
	deps: BatchExportsDeps,
	id: string,
	body: unknown,
	now: number,
) {
	const exported = await exportAt(deps, id);
	const given = (body ?? {}) as { start_at?: unknown; end_at?: unknown };
	// PostHog's earliest backfill, behind its flag there: everyone a persons
	// export has, in one run read a page at a time. Events have no pages to
	// read all of history by, so they need a start.
	const earliest = given.start_at === undefined || given.start_at === null;
	if (earliest && exported.model !== "persons") {
		throw invalid(
			"invalid_input",
			"Backfilling from the beginning of time is only enabled for a persons export: give `start_at`.",
			"start_at",
		);
	}
	if ((await deps.store.runningBackfills()) >= MAX_CONCURRENT_BACKFILLS) {
		throw new ApiError(429, {
			type: "throttled_error",
			code: "too_many_concurrent_backfills",
			detail: `This team already has ${MAX_CONCURRENT_BACKFILLS} batch export backfills running. Wait for some to finish or cancel them before creating more.`,
		});
	}
	const startAt = earliest ? null : backfillBound(given.start_at, exported, "start_at");
	// PostHog's unending backfill, for HTTP exports there: no end, it runs
	// until it has caught up, then hands the export on to its schedule.
	const unending = given.end_at === undefined || given.end_at === null;
	if (unending) {
		const running = await deps.store.backfills(id);
		if (running.some((one) => one.end_at === null && one.status === "Running")) {
			throw invalid(
				"invalid_input",
				"This batch export already has a backfill running until it catches up: cancel it first.",
				"end_at",
			);
		}
	}
	const endAt = unending ? null : backfillBound(given.end_at, exported, "end_at");
	if (startAt !== null && endAt !== null && startAt >= endAt)
		throw invalid(
			"invalid_input",
			"The initial backfill datetime 'start_at' must be before 'end_at'",
		);
	if (startAt !== null && endAt === null && startAt > now)
		throw invalid(
			"invalid_input",
			`The provided 'start_at' (${new Date(startAt).toISOString().replace("Z", "+00:00")}) is in the future`,
			"start_at",
		);
	if (endAt !== null && endAt > now)
		throw invalid(
			"invalid_input",
			`The provided 'end_at' (${new Date(endAt).toISOString().replace("Z", "+00:00")}) is in the future`,
			"end_at",
		);
	const backfill = await deps.store.createBackfill(id, startAt, endAt);
	return { backfill_id: backfill.id };
}

/** `GET /v0/batch_exports/{id}/backfills`: at most 50, newest first; an export the project does not have has none. */
export async function listBackfills(deps: BatchExportsDeps, id: string, project: string) {
	return { backfills: (await deps.store.backfills(id)).map((one) => backfillJson(one, project)) };
}

export async function backfillAt(deps: BatchExportsDeps, id: string) {
	const backfill = await deps.store.backfill(id);
	if (!backfill) throw noBackfill(id);
	return backfill;
}

/** `POST /v0/batch_export_backfills/{id}/cancel`: only one starting or running. */
export async function cancelBackfill(deps: BatchExportsDeps, id: string) {
	const backfill = await backfillAt(deps, id);
	if (backfill.status !== "Running" && backfill.status !== "Starting") {
		throw invalid(
			"invalid_input",
			`Cannot cancel a backfill that is in '${backfill.status}' status`,
		);
	}
	await deps.store.cancelBackfill(id);
	return { cancelled: true };
}

/** `GET /v0/batch_exports/{id}/logs`: PostHog's `LogEntryMixin`. */
export async function batchExportLogs(deps: BatchExportsDeps, id: string, url: URL, now: number) {
	await exportAt(deps, id);
	const params = url.searchParams;
	const limitText = params.get("limit");
	const limit = limitText === null ? 50 : Number(limitText);
	if (!Number.isInteger(limit) || limit < 1 || limit > 500)
		throw invalid("invalid_input", "Ensure this value is between 1 and 500.", "limit");
	const at = (name: string) => {
		const value = params.get(name);
		if (value === null) return undefined;
		const ms = Date.parse(value);
		if (Number.isNaN(ms))
			throw invalid("invalid_input", "Datetime has wrong format. Use an ISO 8601 date-time.", name);
		return ms;
	};
	const before = at("before");
	const after = at("after") ?? (before ?? now) - 7 * 86_400_000;
	const levels = params.get("level")?.split(",").filter(Boolean);
	const search = params.get("search") ?? undefined;
	const instanceId = params.get("instance_id") ?? undefined;
	return {
		results: await deps.store.logs(id, {
			limit,
			after,
			...(before === undefined ? {} : { before }),
			...(levels?.length ? { levels } : {}),
			...(search ? { search } : {}),
			...(instanceId ? { instanceId } : {}),
		}),
	};
}

// ---- Integrations ----------------------------------------------------------

/** `GET /v0/integrations`, of a `kind` where asked. */
export async function listIntegrations(deps: BatchExportsDeps, url: URL) {
	const kind = url.searchParams.get("kind") ?? undefined;
	return { integrations: (await deps.store.integrations(kind)).map(integrationJson) };
}

export async function integrationAt(deps: BatchExportsDeps, id: string) {
	const integration = /^\d+$/.test(id) ? await deps.store.integration(Number(id)) : null;
	if (!integration) throw noIntegration(id);
	return integration;
}

/** `POST /v0/integrations`: an `aws-s3` or `s3-compatible` key pair, checked and sealed. */
export async function createIntegration(
	deps: BatchExportsDeps,
	body: unknown,
	writer: { by: string; now: number },
) {
	if (!deps.box) throw keyMissing();
	const taken = new Set(
		(await deps.store.integrations()).map((one) => `${one.kind}\u0000${one.config.name}`),
	);
	try {
		const made = await makeIntegration(body, {
			box: deps.box,
			fetch: deps.fetch,
			now: writer.now,
			by: writer.by,
			taken: (kind: IntegrationKind, name: string) => taken.has(`${kind}\u0000${name}`),
		});
		return integrationJson(await deps.store.addIntegration(made));
	} catch (error) {
		if (error instanceof IntegrationError) throw refusalOf(error);
		throw error;
	}
}

/** `DELETE /v0/integrations/{id}`: refused while an export names it, as PostHog refuses it. */
export async function deleteIntegration(deps: BatchExportsDeps, id: string) {
	const integration = await integrationAt(deps, id);
	const result = await deps.store.deleteIntegration(integration.id);
	if (!result.deleted) {
		throw invalid(
			"invalid_input",
			`This integration is used by batch exports: ${[...result.usedBy].sort().join(", ")}. Update them to use a different integration before disconnecting it.`,
		);
	}
}
