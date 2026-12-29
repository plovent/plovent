/**
 * A project for insight alerts' tests (API.md §5.29): the API over a real
 * `LibraryDO` on `node:sqlite`, its alarm and the checks it starts kept for
 * the test to read, and a check run as the Workflow runs one
 * (`runAlertCheck`), each step tried as its policy allows, its question
 * asked as `/v0/query` answers it (`askSaved`) of the test's engine — an SQL
 * insight's as `/v0/sql` does (`askSavedSql`) — its internal events kept. A
 * clock the test moves, as PostHog's tests travel in time. Where PostHog's
 * tests write a model with the ORM, these write the object's tables (`work`).
 */

import { MemoryFlagStore } from "@plovent/flags";
import {
	type EmailSender,
	type InternalEvent,
	type InternalEventTarget,
	type SecretBox,
	SqlDestinations,
} from "@plovent/destinations";
import {
	type AlertCheckParams,
	type AskQuestion,
	type AskSql,
	alertCheckObject,
	type CheckSteps,
	Library,
	LibraryDO,
	objectLibrary,
	runAlertCheck,
	runLiveSeed,
	type Sql,
	savepoints,
} from "@plovent/library";
import type { QueryCache, QueryEngine } from "@plovent/query";
import { type ApiEnv, type ApiOptions, askSaved, askSavedSql, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

export const ADMIN = "admin-secret-for-tests";

/** How a check asks: its budget, and its reads told. */
type AskOptions = NonNullable<Parameters<AskQuestion>[1]>;
/** How a check asks SQL: its budget, its reads told, and what the probe read. */
type AskSqlOptions = NonNullable<Parameters<AskSql>[1]>;

export type Json = Record<string, unknown>;

export interface Answer {
	status: number;
	body: Json;
	headers: Headers;
}

export interface AlertsProjectOptions {
	id?: string;
	/** When the project's clock starts. */
	at?: string;
	engine?: QueryEngine;
	cache?: QueryCache;
	build?: ApiOptions["build"];
	flags?: MemoryFlagStore;
	env?: Partial<ApiEnv>;
	/** The object's own settings: `ALERTS_MAX`, `REAL_TIME_ALERTS_MAX`, `ALERTS_DAILY_BYTES`, `LIVE_ALERTS_MAX`. */
	objectEnv?: {
		ALERTS_MAX?: number;
		REAL_TIME_ALERTS_MAX?: number;
		ALERTS_DAILY_BYTES?: number;
		LIVE_ALERTS_MAX?: number;
	};
	/** A table's live files, for pricing a question (§3.9): none unless given. */
	tableFiles?: ApiOptions["tableFiles"];
	/** The destinations an emitted event reaches: none unless given. */
	targets?: (event: InternalEvent) => InternalEventTarget[] | Promise<InternalEventTarget[]>;
	/** Without a Workflow to start checks with. */
	noChecks?: boolean;
	/** The destinations object's SQL, and the Email Service, where an alert's own destinations are made. */
	destinations?: {
		sql: ConstructorParameters<typeof SqlDestinations>[0];
		email?: EmailSender;
		/** What seals secret inputs, a Slack webhook's URL among them; none unless given. */
		box?: SecretBox;
		slack?: NonNullable<ApiOptions["destinations"]>["slack"];
		fetch?: NonNullable<ApiOptions["destinations"]>["fetch"];
	};
	/** Where a person approves a change request: the auth Worker's page (§5.45). */
	approvalPage?: ApiOptions["approvalPage"];
}

/**
 * Steps as a Workflow runs them, with no waiting: each tried its policy's
 * tries, its result kept by name, as a replayed Workflow keeps it.
 */
export function testSteps(log: string[] = []): CheckSteps {
	return {
		async do(name, config, run) {
			const tries = (config.retries?.limit ?? 0) + 1;
			let failure: unknown;
			for (let attempt = 1; attempt <= tries; attempt++) {
				try {
					const value = await run();
					log.push(name);
					return value;
				} catch (error) {
					log.push(`${name} failed`);
					failure = error;
				}
			}
			throw failure;
		},
	};
}

/** A project over this SQL: its API, its library object, its clock, its alarm and its checks. */
export function alertsProject(sql: Sql, options: AlertsProjectOptions = {}) {
	const id = options.id ?? "test";
	let now = Date.parse(options.at ?? "2026-10-02T12:00:00Z");
	const env: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: id, ...options.env };
	const tokens = new MemoryTokenStore();
	const alarms: number[] = [];
	const started: Array<{ id: string; params: AlertCheckParams }> = [];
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
		...(env.WEEK_START ? { WEEK_START: env.WEEK_START } : {}),
		...options.objectEnv,
		...(options.noChecks
			? {}
			: {
					ALERT_CHECKS: {
						create: async (instance: { id: string; params: AlertCheckParams }) => {
							started.push(instance);
							return { id: instance.id };
						},
					},
				}),
	};
	const object = new LibraryDO(ctx as never, objectEnv as never);
	const library = objectLibrary({ getByName: () => object } as never, id);
	const flags = options.flags ?? new MemoryFlagStore();
	const emitted: Array<InternalEvent & { project: string }> = [];
	const emit = async (project: string, event: InternalEvent): Promise<InternalEventTarget[]> => {
		emitted.push({ ...event, project });
		return options.targets ? options.targets(event) : [];
	};
	const api: ApiOptions = {
		tokens,
		flags,
		now: () => now,
		library,
		alerts: { emit },
		...(options.destinations
			? {
					destinations: {
						object: new SqlDestinations(options.destinations.sql, () => now),
						box: options.destinations.box ?? null,
						slack: options.destinations.slack,
						fetch: options.destinations.fetch ?? (async () => new Response("{}", { status: 200 })),
						...(options.destinations.email ? { email: options.destinations.email } : {}),
					},
				}
			: {}),
		...(options.tableFiles ? { tableFiles: options.tableFiles } : {}),
		...(options.approvalPage ? { approvalPage: options.approvalPage } : {}),
		...(options.engine ? { engine: options.engine } : {}),
		...(options.cache ? { cache: options.cache } : {}),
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
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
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
	/** The question asked as `/v0/query` answers it, now, as a check asks it. */
	const ask = (question: Record<string, unknown>, options?: AskOptions) =>
		askSaved(env, api, question, options ?? {});
	/** An SQL insight's SQL asked as `/v0/sql` answers it, its `LIMIT` probed, now, as a check asks it. */
	const askSql = (question: Record<string, unknown>, options?: AskSqlOptions) =>
		askSavedSql(env, api, question, options ?? {});
	return {
		id,
		/** The deployment's vars and the API's options: what an MCP endpoint over it asks with. */
		env,
		options: api,
		call,
		issue,
		flags,
		library,
		object,
		/** The object's work, straight to its tables, as PostHog's tests write a model. */
		work: new Library(sql, { transact: savepoints(sql) }),
		/** Every alarm the object set, in order. */
		alarms,
		/** Every check the alarm started. */
		started,
		/** Every internal event sent, a test delivery's and a check's. */
		emitted,
		ask,
		askSql,
		now: () => now,
		/** The clock moved to this instant, as `time_machine.travel` moves it. */
		travel: (iso: string) => {
			now = Date.parse(iso);
		},
		/** The clock moved on, as time passes between two requests. */
		later: (ms = 1000) => {
			now += ms;
		},
		/**
		 * One check of an alert now, as its Workflow runs it: the steps it ran
		 * and failed, in order. The question is asked of `ask` unless given.
		 */
		check: async (
			alertId: string,
			kit: {
				ask?: (question: Record<string, unknown>, options?: AskOptions) => Promise<unknown>;
				askSql?: typeof askSql;
			} = {},
		): Promise<string[]> => {
			const log: string[] = [];
			await runAlertCheck(
				testSteps(log),
				alertCheckObject(library),
				{
					ask: kit.ask ?? ask,
					askSql: kit.askSql ?? askSql,
					emit: (event) => emit(id, event),
				},
				{ alertId, instance: `alert-${alertId}-${now}` },
				() => now,
			);
			return log;
		},
		/**
		 * A live alert's reading of the table now, as its Workflow runs it
		 * (API.md §5.29): the steps it ran and failed, in order.
		 */
		seedLive: async (alertId: string): Promise<string[]> => {
			const log: string[] = [];
			await runLiveSeed(testSteps(log), library, { ask, askSql }, { alertId }, () => now);
			return log;
		},
	};
}

export type AlertsProject = ReturnType<typeof alertsProject>;
