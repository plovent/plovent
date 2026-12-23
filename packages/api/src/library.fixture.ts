/**
 * A project for the insights' and dashboards' tests (API.md §5.28): the API
 * over a real `LibraryDO`, its SQL `node:sqlite` (the test hands it in, as
 * `nodeSql()`), a flags store for actions, cohorts and destinations, and a
 * clock the test moves, as PostHog's tests travel in time. Where PostHog's
 * tests write a model with the ORM, these write the object's tables
 * (`library.insights`, `library.dashboards`).
 */

import { MemoryFlagStore } from "@plovent/flags";
import { Library, LibraryDO, objectLibrary, type Sql, savepoints } from "@plovent/library";
import type { QueryCache, QueryEngine } from "@plovent/query";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

export const ADMIN = "admin-secret-for-tests";

export type Json = Record<string, unknown>;

export interface Answer {
	status: number;
	body: Json;
	headers: Headers;
}

export interface ProjectOptions {
	id?: string;
	/** When the project's clock starts. */
	at?: string;
	engine?: QueryEngine;
	cache?: QueryCache;
	/** The project's erasure epoch, which its kept answers are keyed by (§3.8). */
	erasureEpoch?: ApiOptions["erasureEpoch"];
	build?: ApiOptions["build"];
	tableFiles?: ApiOptions["tableFiles"];
	flags?: MemoryFlagStore;
	env?: Partial<ApiEnv>;
	/** Without the library object: the deployment that has not bound it. */
	noLibrary?: boolean;
	/** Session replay's blocks and rows: a recording playlist's pins and recordings. */
	recordings?: ApiOptions["recordings"];
	/** Where a location keeps endpoints' definitions and answers (§5.36), kept by the project's clock. */
	endpointCache?: (now: () => number) => NonNullable<ApiOptions["endpointCache"]>;
	/** Where a location keeps what was written about events and properties (§4.6), kept by the project's clock. */
	definitionCache?: (now: () => number) => NonNullable<ApiOptions["definitionCache"]>;
	/** The `EXPERIMENT_POINTS` Workflow, as the API starts backfills on it: guardrails are checked where it is (§5.45). */
	experimentPoints?: ApiOptions["experimentPoints"];
	/** Where a person approves a change request: the auth Worker's page (§5.45). */
	approvalPage?: ApiOptions["approvalPage"];
	/** Internal events handed to the project's internal destinations: a change request waiting (§5.45). */
	internalEvents?: ApiOptions["internalEvents"];
	/** Where REST requests by limited credentials are recorded (§5.48), and what keeps their records alive. */
	agentCalls?: ApiOptions["agentCalls"];
	/** The project's monthly budget as configured (§3.10). */
	monthlyBudget?: number | null;
	/** The project's error tracking (§5.22). */
	issues?: ApiOptions["issues"];
	bots?: ApiOptions["bots"];
	/** The project's people, as their objects answer: a static cohort's members are changed on them. */
	people?: ApiOptions["people"];
	waitUntil?: ApiOptions["waitUntil"];
	/** The deployment's key preview links' keys are derived from (§5.46). */
	previewKey?: ApiOptions["previewKey"];
	/** What a proposed slot variant's gates are given: a browser, a screenshot store (§5.52). */
	slotGates?: ApiOptions["slotGates"];
	/** Where a proposed slot variant's render runs, apart from its request (§5.52). */
	slotRenders?: ApiOptions["slotRenders"];
	/** Where a slot variant's images are kept (§5.52). */
	slotAssets?: ApiOptions["slotAssets"];
	/** The app's origin, which an editor's session lets frame the site's page (§5.67). */
	editorOrigin?: ApiOptions["editorOrigin"];
	/** AI visibility's object, keys and table (§5.72). */
	aiVisibility?: ApiOptions["aiVisibility"];
	forms?: ApiOptions["forms"];
}

/** A project over this SQL: its API, its library object's work, and its clock. */
export function libraryProject(sql: Sql, options: ProjectOptions = {}) {
	const id = options.id ?? "test";
	let now = Date.parse(options.at ?? "2026-10-02T12:00:00Z");
	const env: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: id, ...options.env };
	const tokens = new MemoryTokenStore();
	const ctx = { storage: { sql, transactionSync: savepoints(sql) } };
	const object = new LibraryDO(ctx as never, {} as never);
	const library = objectLibrary({ getByName: () => object } as never, id);
	const flags = options.flags ?? new MemoryFlagStore();
	const api: ApiOptions = {
		forms: options.forms,
		tokens,
		flags,
		now: () => now,
		...(options.noLibrary ? {} : { library }),
		...(options.engine ? { engine: options.engine } : {}),
		...(options.cache ? { cache: options.cache } : {}),
		...(options.erasureEpoch ? { erasureEpoch: options.erasureEpoch } : {}),
		...(options.build ? { build: options.build } : {}),
		...(options.tableFiles ? { tableFiles: options.tableFiles } : {}),
		...(options.recordings ? { recordings: options.recordings } : {}),
		...(options.endpointCache ? { endpointCache: options.endpointCache(() => now) } : {}),
		...(options.definitionCache ? { definitionCache: options.definitionCache(() => now) } : {}),
		...(options.experimentPoints ? { experimentPoints: options.experimentPoints } : {}),
		...(options.approvalPage ? { approvalPage: options.approvalPage } : {}),
		...(options.internalEvents ? { internalEvents: options.internalEvents } : {}),
		...(options.agentCalls ? { agentCalls: options.agentCalls } : {}),
		...(options.waitUntil ? { waitUntil: options.waitUntil } : {}),
		...(options.issues ? { issues: options.issues } : {}),
		...(options.bots ? { bots: options.bots } : {}),
		...(options.people ? { people: options.people } : {}),
		...(options.monthlyBudget !== undefined ? { monthlyBudget: options.monthlyBudget } : {}),
		...(options.previewKey ? { previewKey: options.previewKey } : {}),
		...(options.slotGates ? { slotGates: options.slotGates } : {}),
		...(options.slotRenders ? { slotRenders: options.slotRenders } : {}),
		...(options.slotAssets ? { slotAssets: options.slotAssets } : {}),
		...(options.editorOrigin ? { editorOrigin: options.editorOrigin } : {}),
		...(options.aiVisibility ? { aiVisibility: options.aiVisibility } : {}),
	};
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		token = ADMIN,
		/** Headers besides, and what is in front says of the caller: a person OAuth signed in, through MCP. */
		more: { headers?: Record<string, string>; options?: Pick<ApiOptions, "caller" | "via"> } = {},
	): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					...more.headers,
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			env,
			{ ...api, ...more.options },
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
	return {
		id,
		call,
		issue,
		flags,
		/** The deployment's vars and objects, as a Workflow outside any request is given them. */
		env,
		options: api,
		library,
		/** The object's work, straight to its tables, as PostHog's tests write a model. */
		work: new Library(sql, { transact: savepoints(sql) }),
		now: () => now,
		/** The clock moved to this instant, as `time_machine.travel` moves it. */
		travel: (iso: string) => {
			now = Date.parse(iso);
		},
		/** The clock moved on, as time passes between two requests. */
		later: (ms = 1000) => {
			now += ms;
		},
	};
}

export type Project = ReturnType<typeof libraryProject>;
