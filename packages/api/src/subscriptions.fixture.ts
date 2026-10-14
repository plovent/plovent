/**
 * A project for subscriptions' tests (API.md §5.40): the API over a real
 * `LibraryDO` on `node:sqlite`, the deliveries its alarm and the API start
 * kept for the test to run, as their Workflow runs them
 * (`runSubscriptionDelivery`), each question asked as the deployment asks it
 * (`askSubscribed`) of the test's engine, and each event matched to the
 * project's internal destinations by their compiled filters and queued, as
 * the destinations' consumer would be handed it. Destinations are made
 * through `POST /v0/hog_functions`, as anyone makes one. A clock the test
 * moves, as PostHog's tests travel in time.
 */

import {
	type DestinationMessage,
	internalEvents,
	listeningDestinations,
	secretBox,
	SqlDestinations,
} from "@plovent/destinations";
import { MemoryFlagStore } from "@plovent/flags";
import {
	type DeliverySteps,
	Library,
	LibraryDO,
	objectLibrary,
	runSubscriptionDelivery,
	type Sql,
	type SubscriptionDeliveryParams,
	savepoints,
	subscriptionDeliveryObject,
} from "@plovent/library";
import type { QueryCache, QueryEngine } from "@plovent/query";
import { type ApiEnv, type ApiOptions, askSubscribed, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

export const ADMIN = "admin-secret-for-tests";
const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));

export type Json = Record<string, unknown>;

export interface Answer {
	status: number;
	body: Json;
	headers: Headers;
}

export interface SubscriptionsProjectOptions {
	/** When the project's clock starts. */
	at?: string;
	engine?: QueryEngine;
	cache?: QueryCache;
	build?: ApiOptions["build"];
	tableFiles?: ApiOptions["tableFiles"];
	env?: Partial<ApiEnv>;
	/** The object's own settings: `SUBSCRIPTIONS_MAX`. */
	objectEnv?: { SUBSCRIPTIONS_MAX?: number };
	/** Without the `SUBSCRIPTION_DELIVERIES` Workflow. */
	noDeliveries?: boolean;
	/** Without the library object. */
	noLibrary?: boolean;
}

/** Steps as a Workflow runs them, with no waiting: each tried as its policy allows, told which try it is. */
export function testSteps(log: string[] = []): DeliverySteps {
	return {
		async do(name, config, run) {
			const tries = (config.retries?.limit ?? 0) + 1;
			let failure: unknown;
			for (let attempt = 1; attempt <= tries; attempt++) {
				try {
					const value = await run({ attempt });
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

/**
 * A project over these SQL databases, its library object's and its
 * destinations' object's: its API, its clock, and its deliveries.
 */
export async function subscriptionsProject(
	databases: { library: Sql; destinations: Sql },
	options: SubscriptionsProjectOptions = {},
) {
	const sql = databases.library;
	const id = "test";
	let now = Date.parse(options.at ?? "2026-10-05T08:00:00Z");
	const env: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: id, ...options.env };
	const tokens = new MemoryTokenStore();
	const alarms: number[] = [];
	const started: Array<{ id: string; params: SubscriptionDeliveryParams }> = [];
	let refusing = false;
	const workflow = {
		create: async (instance: { id: string; params: SubscriptionDeliveryParams }) => {
			if (refusing) throw new Error("the Workflows service said no");
			started.push(instance);
			return { id: instance.id };
		},
		createBatch: async (batch: Array<{ id: string; params: SubscriptionDeliveryParams }>) => {
			if (refusing) throw new Error("the Workflows service said no");
			const fresh = batch.filter((one) => !started.some((s) => s.id === one.id));
			started.push(...fresh);
			return fresh;
		},
	};
	const ctx = {
		storage: {
			sql,
			transactionSync: savepoints(sql),
			setAlarm: async (at: number) => {
				alarms.push(at);
			},
		},
	};
	const objectEnv = {
		...(env.PROJECT_TIMEZONE ? { PROJECT_TIMEZONE: env.PROJECT_TIMEZONE } : {}),
		...options.objectEnv,
		...(options.noDeliveries ? {} : { SUBSCRIPTION_DELIVERIES: workflow }),
	};
	const object = new LibraryDO(ctx as never, objectEnv as never);
	const library = objectLibrary({ getByName: () => object } as never, id);
	const flags = new MemoryFlagStore();
	const destinations = {
		object: new SqlDestinations(databases.destinations, () => now),
		box: await secretBox(KEY),
		fetch: async () => new Response("{}", { status: 200 }),
	};
	const api: ApiOptions = {
		tokens,
		flags,
		now: () => now,
		destinations,
		...(options.noLibrary ? {} : { library }),
		...(options.noDeliveries ? {} : { subscriptions: { deliveries: workflow } }),
		...(options.engine ? { engine: options.engine } : {}),
		...(options.cache ? { cache: options.cache } : {}),
		...(options.build ? { build: options.build } : {}),
		...(options.tableFiles ? { tableFiles: options.tableFiles } : {}),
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
	/** A token holding only these scopes. */
	const issue = async (scopes: string[]): Promise<string> => {
		const made = await call("POST", "/v0/tokens", { label: "test", scopes });
		if (made.status !== 201) throw new Error(`no token: ${JSON.stringify(made.body)}`);
		return made.body.token as string;
	};
	/** What the destinations' queue was handed. */
	const queued: DestinationMessage[] = [];
	const events = internalEvents({
		functions: async () => flags.listHogFunctions(),
		send: async (messages) => {
			queued.push(...messages);
		},
		project: () => ({ name: "Test project", siteUrl: "https://plovent.example" }),
		now: () => now,
	});
	/** Every event a delivery sent: what it asked, as its uuid and properties. */
	const emitted: Array<{ event: string; properties: Json; uuid: string }> = [];
	const kit = {
		ask: (asked: Parameters<typeof askSubscribed>[2], read: { read: (bytes: number) => void }) =>
			askSubscribed(env, api, asked, read),
		listening: async (subscription: number) =>
			listeningDestinations(await flags.listHogFunctions(), subscription),
		emit: async (event: { event: string; properties: Json; uuid: string }) => {
			emitted.push(event);
			return events.emit(id, event);
		},
	};
	return {
		id,
		env,
		call,
		issue,
		flags,
		library,
		object,
		/** The object's work, straight to its tables, as PostHog's tests write a model. */
		work: new Library(sql, { transact: savepoints(sql) }),
		alarms,
		started,
		emitted,
		queued,
		now: () => now,
		travel: (iso: string) => {
			now = Date.parse(iso);
		},
		later: (ms = 1000) => {
			now += ms;
		},
		/** The Workflows service refusing to start instances, or not. */
		refuse: (yes = true) => {
			refusing = yes;
		},
		/** A webhook internal destination made through the API, on `$subscription_delivered`, naming these properties. */
		webhook: async (properties: Json[] = [], fields: Json = {}) => {
			const made = await call("POST", "/v0/hog_functions", {
				type: "internal_destination",
				template_id: "template-webhook",
				name: "Webhook https://hooks.example.com/abc",
				enabled: true,
				inputs: { url: { value: "https://hooks.example.com/abc" } },
				filters: {
					source: "internal-events",
					events: [{ id: "$subscription_delivered", type: "events" }],
					properties,
				},
				...fields,
			});
			if (made.status !== 201) throw new Error(`no webhook: ${JSON.stringify(made.body)}`);
			return made.body.id as string;
		},
		/** The alarm's tick, now. */
		tick: async () => {
			const real = Date.now;
			Date.now = () => now;
			try {
				await object.alarm();
			} finally {
				Date.now = real;
			}
		},
		/** Each delivery started and not yet run, run as its Workflow runs it: the steps each ran. */
		deliver: async (): Promise<string[][]> => {
			const runs: string[][] = [];
			for (const one of started.splice(0)) {
				const log: string[] = [];
				await runSubscriptionDelivery(
					testSteps(log),
					subscriptionDeliveryObject(library),
					kit,
					{ ...one.params, instance: one.id },
					() => now,
				);
				runs.push(log);
			}
			return runs;
		},
	};
}

export type SubscriptionsProject = Awaited<ReturnType<typeof subscriptionsProject>>;
