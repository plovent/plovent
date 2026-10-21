/**
 * A project for logs alerts' tests (API.md §5.41): the API over a real
 * `LibraryDO` on `node:sqlite`, its flags object and destinations, a clock
 * the test moves as PostHog's tests travel in time, and a tick run as the
 * `LOGS_ALERT_CHECKS` Workflow runs one (`runLogsAlertCheck`), its alerts
 * counted as the Worker counts them (`askLogsAlertCounts`) of the test's
 * engine, its internal events kept. Where PostHog's tests write a model with
 * the ORM, these write the object's tables (`sql`).
 */

import {
	type EmailSender,
	type InternalEvent,
	type InternalEventTarget,
	secretBox,
	SqlDestinations,
} from "@plovent/destinations";
import { MemoryFlagStore } from "@plovent/flags";
import {
	type CheckSteps,
	Library,
	LibraryDO,
	type LogsAlertCheckObject,
	type LogsAlertCheckParams,
	logsAlertCheckObject,
	objectLibrary,
	runLogsAlertCheck,
	savepoints,
	type Sql,
} from "@plovent/library";
import type { QueryEngine } from "@plovent/query";
import { ADMIN, type Answer, type Json, testSteps } from "./alerts.fixture.ts";
import { type ApiEnv, type ApiOptions, askLogsAlertCounts, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

export { ADMIN, type Answer, type Json };

/** The destinations object's SQL. */
type DestinationsSql = ConstructorParameters<typeof SqlDestinations>[0];

/** A key to seal secret inputs with: 32 bytes, base64. */
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));

/** An engine no question may reach: for tests whose request is refused before anything is asked. */
export const UNASKED: QueryEngine = {
	run: async () => {
		throw new Error("no question is asked in this test");
	},
};

export interface LogsAlertsProjectOptions {
	id?: string;
	/** When the project's clock starts. */
	at?: string;
	engine?: QueryEngine;
	build?: ApiOptions["build"];
	env?: Partial<ApiEnv>;
	/** The object's own settings: `LOGS_ALERTS_MAX`, `ALERTS_DAILY_BYTES`. */
	objectEnv?: { LOGS_ALERTS_MAX?: number; ALERTS_DAILY_BYTES?: number };
	/** A table's live files, for pricing a question (§3.9): none unless given. */
	tableFiles?: ApiOptions["tableFiles"];
	/** The deployment's Email Service: none unless given, so email is off. */
	email?: EmailSender;
}

/**
 * A project over these SQLs, its library object's and its destinations
 * object's: its API, its library object, its flags, its clock and its ticks.
 */
export async function logsAlertsProject(
	sql: Sql,
	destinationsSql: DestinationsSql,
	options: LogsAlertsProjectOptions = {},
) {
	const id = options.id ?? "test";
	let now = Date.parse(options.at ?? "2026-10-02T12:00:00Z");
	const env: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: id, ...options.env };
	const tokens = new MemoryTokenStore();
	const alarms: number[] = [];
	const started: Array<{ id: string; params: LogsAlertCheckParams }> = [];
	const ctx = {
		storage: {
			sql,
			transactionSync: savepoints(sql),
			setAlarm: async (at: number) => {
				alarms.push(at);
			},
			getAlarm: async () => alarms.at(-1) ?? null,
			deleteAlarm: async () => {},
		},
	};
	const objectEnv = {
		...(env.PROJECT_TIMEZONE ? { PROJECT_TIMEZONE: env.PROJECT_TIMEZONE } : {}),
		...options.objectEnv,
		LOGS_ALERT_CHECKS: {
			create: async (instance: { id: string; params: LogsAlertCheckParams }) => {
				started.push(instance);
				return { id: instance.id };
			},
		},
	};
	const object = new LibraryDO(ctx as never, objectEnv as never);
	const library = objectLibrary({ getByName: () => object } as never, id);
	const flags = new MemoryFlagStore();
	const destinations = {
		object: new SqlDestinations(destinationsSql, () => now),
		box: await secretBox(KEY),
		fetch: async () => new Response("{}", { status: 200 }),
		...(options.email ? { email: options.email } : {}),
	};
	const emitted: Array<InternalEvent & { project: string }> = [];
	const emit = async (project: string, event: InternalEvent) => {
		emitted.push({ ...event, project });
		return [];
	};
	const api: ApiOptions = {
		tokens,
		flags,
		now: () => now,
		library,
		alerts: { emit, metrics: true, logs: true },
		destinations,
		...(options.tableFiles ? { tableFiles: options.tableFiles } : {}),
		...(options.engine ? { engine: options.engine } : {}),
		...(options.build ? { build: options.build } : {}),
	};
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		token = ADMIN,
	): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: {
					...(token ? { authorization: `Bearer ${token}` } : {}),
					"content-type": "application/json",
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			env,
			api,
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return {
			status: response.status,
			body: text ? (JSON.parse(text) as Json) : {},
			headers: response.headers,
		};
	};
	/** A token holding only these scopes: limited, as every one is unless it has full access. */
	const issue = async (scopes: string[], fullAccess = false): Promise<string> => {
		const made = await call("POST", "/v0/tokens", {
			label: "test",
			scopes,
			...(fullAccess ? { full_access: true } : {}),
		});
		if (made.status !== 201) throw new Error(`no token: ${JSON.stringify(made.body)}`);
		return made.body.token as string;
	};
	const work = new Library(sql, { transact: savepoints(sql) });
	return {
		id,
		env,
		api,
		call,
		issue,
		flags,
		library,
		object,
		sql,
		/** The object's work, straight to its tables, as PostHog's tests write a model. */
		work,
		/** Every alarm the object set, in order. */
		alarms,
		/** Every tick the alarm started. */
		started,
		/** Every internal event sent. */
		emitted,
		now: () => now,
		/** The clock moved to this instant, as `time_machine.travel` moves it. */
		travel: (iso: string | number) => {
			now = typeof iso === "number" ? iso : Date.parse(iso);
		},
		/** The clock moved on, as time passes between two requests. */
		later: (ms = 1000) => {
			now += ms;
		},
		/**
		 * One tick now, as the alarm starts one and its Workflow runs it: the due
		 * alerts taken, counted, notified and recorded. The steps it ran, in
		 * order; none where nothing was due.
		 */
		tick: async (tick: TickOptions = {}): Promise<string[]> => {
			const taken = work.logsAlerts.prepare(now, { timezone: env.PROJECT_TIMEZONE ?? "UTC" }, id);
			if (!taken) return [];
			const log: string[] = [];
			const steps = testSteps(log);
			const real = logsAlertCheckObject(library);
			await runLogsAlertCheck(
				{
					do: async (name, config, run) => {
						await tick.before?.(name);
						return steps.do(name, config, run);
					},
				} as CheckSteps,
				tick.object ? tick.object(real) : real,
				{
					count: (requests, at, asking) => askLogsAlertCounts(env, api, requests, at, asking),
					emit: async (event) => {
						if (!tick.emit) return emit(id, event);
						const took = await tick.emit(event);
						emitted.push({ ...event, project: id });
						return took;
					},
				},
				{ project: id, instance: taken.instance },
				() => now,
			);
			return log;
		},
	};
}

export type LogsAlertsProject = Awaited<ReturnType<typeof logsAlertsProject>>;

/** What a test changes of a tick: work done before a step, how events are sent, the object it records to. */
export interface TickOptions {
	/** Run before each step, by its name: a clock moved, a row written, between two steps. */
	before?: (step: string) => void | Promise<void>;
	/** In place of handing events to the destinations: what took one, or a throw for none. */
	emit?: (event: InternalEvent) => Promise<InternalEventTarget[]>;
	/** The object the tick runs against, from the real one. */
	object?: (real: LogsAlertCheckObject) => LogsAlertCheckObject;
}
