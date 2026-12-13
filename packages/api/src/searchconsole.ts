/**
 * Search Console connections (API.md §5.72): a project's Search Console
 * properties, connected with the customer's own service account, read
 * daily into the `search_analytics_*` and `search_sitemaps` tables SQL
 * reads. The data is of pages and queries: nothing joins it to a visitor.
 *
 * - **Connecting is a person's**, as an ad account's is (§5.64): the key is
 *   a project secret, its routes need `project:write`, and the agent
 *   template is refused whatever was added to it.
 * - **The key is sealed** with `ENCRYPTION_KEY`, bound to the project and
 *   the connection (`searchSealedFor`), and never said back: a connection
 *   shows its service account's email.
 * - **Each connection is tested** with `GET /sites`: Search Console's own
 *   address, a near miss of a listed property (the listed name said), and a
 *   property the service account is an unverified user of are refused; one
 *   it is not yet a user of is kept, `needs_setup`, saying how to add it; a
 *   property none of whose hosts is the project's site's is noted.
 * - **Disconnecting keeps the tables**: their rows are the project's to
 *   drop by SQL.
 */

import type { SecretBox } from "@plovent/secrets";
import type { WarehouseTableRef } from "@plovent/sql";
import { serviceAccountOf } from "@plovent/warehouse/ads";
import {
	type Fetch,
	isPropertyForm,
	isSearchConsoleUiUrl,
	newSearchConnectionId,
	normalizeProperty,
	SEARCH_ANALYTICS_TABLES,
	SEARCH_TYPES,
	type SearchConnection,
	type SearchConnectionChange,
	type SearchConsoleClient,
	type SearchCredential,
	type SearchCredentialHint,
	type SearchNotStarted,
	type SearchRun,
	searchSealedFor,
	type SearchTableKind,
	searchTableRefs,
	type SearchTest,
	type SearchType,
	SITEMAPS_TABLE,
	testSearchConsole,
	UI_URL_PROBLEM,
} from "@plovent/warehouse/search";
import * as v from "valibot";
import { ApiError, conflict, invalid, json, notConfigured, notFound } from "./errors.ts";

/** The project's Search Console connections, as the routes ask them. */
export type SearchStore = Pick<
	SearchConsoleClient,
	| "list"
	| "get"
	| "byProperty"
	| "sealed"
	| "runs"
	| "tables"
	| "connect"
	| "recordTest"
	| "update"
	| "remove"
	| "syncNow"
>;

export interface SearchDeps {
	store: SearchStore;
	/** What seals keys; null where `ENCRYPTION_KEY` is not set. */
	box: SecretBox | null;
	/** What reaches Google. */
	fetch: Fetch;
	/** The catalog's namespace the tables are in. */
	namespace: string;
}

export interface SearchAsked {
	deps: SearchDeps | undefined;
	project: string;
	caller: { id: string; template?: string };
	now: number;
	newId: () => string;
	/** The hosts the project names as its site's: a property none of whose hosts is one is noted. */
	hosts: () => Promise<readonly string[]>;
}

const NOT_BOUND =
	"Search Console connections need the ADS Durable Object and the AD_READS Workflow, which this deployment has not bound";

function depsOf(asked: SearchAsked): SearchDeps {
	if (!asked.deps) throw notConfigured(NOT_BOUND);
	return asked.deps;
}

/** Connecting, changing, testing and reading a property are a person's: never the agent template's (§3.2). */
function searchWriter(caller: { template?: string }): void {
	if (caller.template === "agent") {
		throw new ApiError(403, {
			type: "permission_denied",
			code: "agent_search_console",
			detail:
				"`agent` is an agent's template, and a Search Console service account's key is a person's to give: connect it with a credential of full access or `project:write`",
		});
	}
}

function boxOf(deps: SearchDeps): SecretBox {
	if (!deps.box)
		throw notConfigured(
			"Search Console keys are kept sealed with ENCRYPTION_KEY, which this deployment has not set: 32 random bytes in base64, `wrangler secret put ENCRYPTION_KEY`",
		);
	return deps.box;
}

// ---- What the routes take ----------------------------------------------------------

const SearchTypes = v.pipe(v.array(v.picklist(SEARCH_TYPES)), v.minLength(1), v.maxLength(4));
const Credentials = v.strictObject({
	service_account: v.union([v.string(), v.record(v.string(), v.unknown())]),
});

export const ConnectSearchConsole = v.strictObject({
	property: v.pipe(v.string(), v.minLength(1), v.maxLength(2000)),
	credentials: Credentials,
	/** `web` always; `image`, `video`, `news` each a read of their own from 16 months back. */
	search_types: v.optional(SearchTypes),
	/** Whether to test before keeping it: true unless said. */
	test: v.optional(v.boolean()),
});

export const ChangeSearchConsole = v.strictObject({
	search_types: v.optional(SearchTypes),
	paused: v.optional(v.boolean()),
	credentials: v.optional(Credentials),
});

function parsed<T extends v.GenericSchema>(schema: T, body: unknown): v.InferOutput<T> {
	const out = v.safeParse(schema, body ?? {});
	if (!out.success) {
		const issue = out.issues[0];
		throw invalid("invalid_input", issue.message, v.getDotPath(issue) ?? undefined);
	}
	return out.output;
}

/** `web` first, always, then the others chosen, each once. */
const typesOf = (given: readonly SearchType[] | undefined): SearchType[] => [
	"web",
	...SEARCH_TYPES.filter((type) => type !== "web" && given?.includes(type)),
];

function keyOf(given: v.InferOutput<typeof Credentials>): {
	key: SearchCredential;
	hint: SearchCredentialHint;
} {
	const key = serviceAccountOf(given.service_account);
	if (typeof key === "string") throw invalid("invalid_credentials", key, "credentials");
	return {
		key,
		hint: {
			kind: "service_account",
			hint: key.client_email,
			cloud_project: key.project_id ?? null,
		},
	};
}

const testDeps = (deps: SearchDeps) => ({
	fetch: deps.fetch,
	now: Date.now,
	wait: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
});

/** A test, answered as the API shows one. */
function testView(test: SearchTest | null) {
	if (!test) return null;
	return test.ok
		? { ok: true, permission: test.permission, notes: test.notes }
		: { ok: false, kind: test.kind, problem: test.problem };
}

/** A refusal for good, as a 400 saying what to give instead. */
function refused(test: SearchTest): void {
	if (test.ok || !test.refuse) return;
	throw new ApiError(400, {
		type: "validation_error",
		code: test.problem.code,
		detail: `${test.problem.message}. ${test.problem.fix}`,
		attr: "property",
	});
}

/** The tables SQL may read now: each by its name, and what it holds. */
function tablesView(made: readonly SearchTableKind[]) {
	return [
		...Object.entries(SEARCH_ANALYTICS_TABLES)
			.filter(([kind]) => made.includes(kind as SearchTableKind))
			.map(([, spec]) => ({ name: spec.name, description: spec.description })),
		...(made.includes("sitemaps")
			? [{ name: SITEMAPS_TABLE.name, description: SITEMAPS_TABLE.description }]
			: []),
	];
}

async function hostsOf(asked: SearchAsked): Promise<readonly string[]> {
	return asked.hosts().catch(() => []);
}

// ---- The routes ---------------------------------------------------------------------

/** `GET /v0/search_console`. */
export async function listSearchConsole(asked: SearchAsked) {
	const deps = depsOf(asked);
	const [connections, made] = await Promise.all([deps.store.list(), deps.store.tables()]);
	return json({ results: connections, tables: tablesView(made) });
}

/** `POST /v0/search_console`: normalized, tested, sealed, kept; read at once where the test passed. */
export async function connectSearchConsole(asked: SearchAsked, body: unknown) {
	searchWriter(asked.caller);
	const deps = depsOf(asked);
	const box = boxOf(deps);
	const input = parsed(ConnectSearchConsole, body);
	const property = normalizeProperty(input.property);
	if (isSearchConsoleUiUrl(property)) {
		throw new ApiError(400, {
			type: "validation_error",
			code: UI_URL_PROBLEM.code,
			detail: `${UI_URL_PROBLEM.message}. ${UI_URL_PROBLEM.fix}`,
			attr: "property",
		});
	}
	const { key, hint } = keyOf(input.credentials);
	const test =
		input.test === false
			? null
			: await testSearchConsole(property, key, testDeps(deps), await hostsOf(asked));
	if (test) refused(test);
	if (!test && !isPropertyForm(property)) {
		throw invalid(
			"property_form",
			`\`${property}\` names no property: give it as Search Console lists it, \`https://example.com/\` or \`sc-domain:example.com\``,
			"property",
		);
	}
	if (await deps.store.byProperty(property)) {
		throw conflict(
			`${property} is connected already: change it with PATCH, or disconnect it first`,
		);
	}
	const id = newSearchConnectionId(asked.newId());
	const sealed = await box.seal(key, searchSealedFor(asked.project, id));
	const connection = await deps.store.connect(
		{
			id,
			property,
			search_types: typesOf(input.search_types),
			credential: hint,
			by: asked.caller.id,
		},
		sealed,
		test,
	);
	return json({ connection, test: testView(test) }, 201);
}

async function connectionOf(deps: SearchDeps, id: string): Promise<SearchConnection> {
	const connection = await deps.store.get(id);
	if (!connection) throw notFound(`there is no Search Console connection ${id}`);
	return connection;
}

/** `GET /v0/search_console/{id}`: the connection and its last runs. */
export async function searchConsoleConnection(asked: SearchAsked, id: string) {
	const deps = depsOf(asked);
	const connection = await connectionOf(deps, id);
	return json({ connection, runs: await deps.store.runs(id, 10) });
}

/** `PATCH /v0/search_console/{id}`: search types, paused, a new key (tested). */
export async function updateSearchConsole(asked: SearchAsked, id: string, body: unknown) {
	searchWriter(asked.caller);
	const deps = depsOf(asked);
	const input = parsed(ChangeSearchConsole, body);
	const connection = await connectionOf(deps, id);
	const change: SearchConnectionChange = {};
	if (input.search_types) change.search_types = typesOf(input.search_types);
	if (input.paused !== undefined) change.paused = input.paused;
	let sealed: string | undefined;
	let test: SearchTest | null = null;
	if (input.credentials) {
		const { key, hint } = keyOf(input.credentials);
		change.credential = hint;
		test = await testSearchConsole(connection.property, key, testDeps(deps), await hostsOf(asked));
		refused(test);
		sealed = await boxOf(deps).seal(key, searchSealedFor(asked.project, id));
	}
	let updated = await deps.store.update(id, change, sealed);
	if (test) updated = await deps.store.recordTest(id, test);
	return json({ connection: updated, test: testView(test) });
}

/** `DELETE /v0/search_console/{id}`: gone, a read running stopped at its next step; its rows kept. */
export async function removeSearchConsole(asked: SearchAsked, id: string) {
	searchWriter(asked.caller);
	const deps = depsOf(asked);
	await connectionOf(deps, id);
	const connection = await deps.store.remove(id);
	return json({ connection });
}

/** `POST /v0/search_console/{id}/test`: `GET /sites` again, its setup problem said as what to do. */
export async function testSearchConsoleRoute(asked: SearchAsked, id: string) {
	searchWriter(asked.caller);
	const deps = depsOf(asked);
	const connection = await connectionOf(deps, id);
	const sealed = await deps.store.sealed(id);
	if (!sealed) throw notFound(`there is no Search Console connection ${id}`);
	let key: SearchCredential;
	try {
		key = await boxOf(deps).open<SearchCredential>(sealed, searchSealedFor(asked.project, id));
	} catch (error) {
		if (error instanceof ApiError) throw error;
		throw new ApiError(409, {
			type: "invalid_request",
			code: "credential_unopened",
			detail:
				"the connection's key cannot be opened with this deployment's ENCRYPTION_KEY: give it again with PATCH",
		});
	}
	const tested = await testSearchConsole(
		connection.property,
		key,
		testDeps(deps),
		await hostsOf(asked),
	);
	// A refusal for good of a property kept is its setup problem: it cannot be read as it is.
	const test: SearchTest =
		!tested.ok && tested.refuse ? { ...tested, kind: "setup", refuse: false } : tested;
	const updated = await deps.store.recordTest(id, test);
	return json({ connection: updated, test: testView(test) });
}

/** `POST /v0/search_console/{id}/sync`: a read now, where none runs and the day's four by hand allow it. */
export async function syncSearchConsole(asked: SearchAsked, id: string) {
	searchWriter(asked.caller);
	const deps = depsOf(asked);
	await connectionOf(deps, id);
	const run = (await deps.store.syncNow(id, asked.caller.id)) as
		| SearchRun
		| SearchNotStarted
		| null;
	if (!run) throw notFound(`there is no Search Console connection ${id}`);
	if ("refused" in run) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: `sync_${run.refused}`,
			detail: run.detail,
		});
	}
	return json({ run }, 202);
}

// ---- The tables, as SQL reads them --------------------------------------------------

/** The project's Search Console tables SQL may read: those made. */
export async function searchSqlTables(
	deps: SearchDeps | undefined,
	project: string,
): Promise<WarehouseTableRef[]> {
	if (!deps) return [];
	const made = await deps.store.tables().catch(() => [] as SearchTableKind[]);
	return searchTableRefs(deps.namespace, project, new Set(made));
}
