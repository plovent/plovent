/**
 * Bing Webmaster Tools connections (API.md §5.72): a project's Bing
 * Webmaster Tools API key, read weekly into the `bing_query_stats`,
 * `bing_page_stats`, `bing_crawl_stats` and `bing_crawl_issues` tables SQL
 * reads. The data is of pages and queries: nothing joins it to a visitor.
 *
 * - **Connecting is a person's**, as a Search Console property's is: the
 *   key is a project secret, its routes need `project:write`, and the agent
 *   template is refused whatever was added to it.
 * - **The key is sealed** with `ENCRYPTION_KEY`, bound to the project and
 *   the connection (`bingSealedFor`), never said back (a connection shows
 *   its last four characters) and never written to an error.
 * - **Each connection is tested** with `GetUserSites`: a key Bing refuses,
 *   and a site asked for that the key's account has not verified, are
 *   refused with what to give instead; an account with no verified site is
 *   kept, `needs_setup`, saying how to verify one. One site is read by one
 *   connection.
 * - **Disconnecting keeps the tables**: their rows are the project's to
 *   drop by SQL.
 */

import type { SecretBox } from "@plovent/secrets";
import type { WarehouseTableRef } from "@plovent/sql";
import {
	BING_TABLE_KINDS,
	BING_TABLES,
	type BingConnection,
	type BingConnectionChange,
	type BingCredential,
	bingKeyHint,
	type BingNotStarted,
	type BingRun,
	bingSealedFor,
	type BingTableKind,
	bingTableRefs,
	type BingTest,
	type BingWebmasterClient,
	type Fetch,
	newBingConnectionId,
	siteKey,
	siteListOf,
	testBing,
} from "@plovent/warehouse/bing";
import * as v from "valibot";
import { ApiError, conflict, invalid, json, notConfigured, notFound } from "./errors.ts";
import { ChangeBingWebmaster, ConnectBingWebmaster } from "./bingwebmasterschema.ts";

/** The project's Bing connections, as the routes ask them. */
export type BingStore = Pick<
	BingWebmasterClient,
	| "list"
	| "get"
	| "sealed"
	| "runs"
	| "tables"
	| "connect"
	| "recordTest"
	| "update"
	| "remove"
	| "syncNow"
>;

export interface BingDeps {
	store: BingStore;
	/** What seals keys; null where `ENCRYPTION_KEY` is not set. */
	box: SecretBox | null;
	/** What reaches Bing. */
	fetch: Fetch;
	/** The catalog's namespace the tables are in. */
	namespace: string;
}

export interface BingAsked {
	deps: BingDeps | undefined;
	project: string;
	caller: { id: string; template?: string };
	now: number;
	newId: () => string;
}

const NOT_BOUND =
	"Bing Webmaster Tools connections need the ADS Durable Object and the AD_READS Workflow, which this deployment has not bound";

function depsOf(asked: BingAsked): BingDeps {
	if (!asked.deps) throw notConfigured(NOT_BOUND);
	return asked.deps;
}

/** Connecting, changing, testing and reading a key are a person's: never the agent template's (§3.2). */
function bingWriter(caller: { template?: string }): void {
	if (caller.template === "agent") {
		throw new ApiError(403, {
			type: "permission_denied",
			code: "agent_bing_webmaster",
			detail:
				"`agent` is an agent's template, and a Bing Webmaster Tools API key is a person's to give: connect it with a credential of full access or `project:write`",
		});
	}
}

function boxOf(deps: BingDeps): SecretBox {
	if (!deps.box)
		throw notConfigured(
			"Bing Webmaster Tools keys are kept sealed with ENCRYPTION_KEY, which this deployment has not set: 32 random bytes in base64, `wrangler secret put ENCRYPTION_KEY`",
		);
	return deps.box;
}

function parsed<T extends v.GenericSchema>(schema: T, body: unknown): v.InferOutput<T> {
	const out = v.safeParse(schema, body ?? {});
	if (!out.success) {
		const issue = out.issues[0];
		// Never the value given: it may be the key.
		throw invalid(
			"invalid_input",
			issue.message.replace(/".*"/u, "the value"),
			v.getDotPath(issue) ?? undefined,
		);
	}
	return out.output;
}

const testDeps = (deps: BingDeps) => ({
	fetch: deps.fetch,
	wait: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
});

/** A test, answered as the API shows one. */
function testView(test: BingTest | null) {
	if (!test) return null;
	return test.ok
		? { ok: true, sites: test.sites }
		: { ok: false, kind: test.kind, problem: test.problem };
}

/** A refusal for good, as a 400 saying what to give instead. */
function refused(test: BingTest): void {
	if (test.ok || !test.refuse) return;
	throw new ApiError(400, {
		type: "validation_error",
		code: test.problem.code,
		detail: `${test.problem.message}. ${test.problem.fix}`,
		attr: test.problem.code === "api_key_invalid" ? "credentials" : "sites",
	});
}

/** The tables SQL may read now: each by its name, and what it holds. */
function tablesView(made: readonly BingTableKind[]) {
	return BING_TABLE_KINDS.filter((kind) => made.includes(kind)).map((kind) => ({
		name: BING_TABLES[kind].name,
		description: BING_TABLES[kind].description,
	}));
}

/** A site another connection reads already: one site is read by one connection. */
async function taken(
	deps: BingDeps,
	sites: readonly string[],
	except?: string,
): Promise<{ site: string; by: string } | null> {
	const wanted = new Set(sites.map(siteKey));
	for (const other of await deps.store.list()) {
		if (other.id === except) continue;
		const theirs = [...other.read_sites, ...other.sites];
		const shared = theirs.find((one) => wanted.has(siteKey(one)));
		if (shared) return { site: shared, by: other.id };
	}
	return null;
}

// ---- The routes ---------------------------------------------------------------------

/** `GET /v0/bing_webmaster`. */
export async function listBingWebmaster(asked: BingAsked) {
	const deps = depsOf(asked);
	const [connections, made] = await Promise.all([deps.store.list(), deps.store.tables()]);
	return json({ results: connections, tables: tablesView(made) });
}

/** `POST /v0/bing_webmaster`: tested, sealed, kept; read at once where the test passed. */
export async function connectBingWebmaster(asked: BingAsked, body: unknown) {
	bingWriter(asked.caller);
	const deps = depsOf(asked);
	const box = boxOf(deps);
	const input = parsed(ConnectBingWebmaster, body);
	const key = input.credentials.api_key;
	const sites = siteListOf(input.sites);
	const test = input.test === false ? null : await testBing(key, sites, testDeps(deps));
	if (test) refused(test);
	const clash = await taken(deps, test?.ok ? test.sites : sites);
	if (clash) {
		throw conflict(
			`${clash.site} is read by the connection ${clash.by} already: change that one's sites or key with PATCH, or disconnect it first`,
		);
	}
	const id = newBingConnectionId(asked.newId());
	const credential: BingCredential = { api_key: key };
	const sealed = await box.seal(credential, bingSealedFor(asked.project, id));
	const connection = await deps.store.connect(
		{ id, sites, credential: { kind: "api_key", hint: bingKeyHint(key) }, by: asked.caller.id },
		sealed,
		test,
	);
	return json({ connection, test: testView(test) }, 201);
}

async function connectionOf(deps: BingDeps, id: string): Promise<BingConnection> {
	const connection = await deps.store.get(id);
	if (!connection) throw notFound(`there is no Bing Webmaster Tools connection ${id}`);
	return connection;
}

async function keyOf(asked: BingAsked, deps: BingDeps, id: string): Promise<string> {
	const sealed = await deps.store.sealed(id);
	if (!sealed) throw notFound(`there is no Bing Webmaster Tools connection ${id}`);
	try {
		return (await boxOf(deps).open<BingCredential>(sealed, bingSealedFor(asked.project, id)))
			.api_key;
	} catch (error) {
		if (error instanceof ApiError) throw error;
		throw new ApiError(409, {
			type: "invalid_request",
			code: "credential_unopened",
			detail:
				"the connection's key cannot be opened with this deployment's ENCRYPTION_KEY: give it again with PATCH",
		});
	}
}

/** `GET /v0/bing_webmaster/{id}`: the connection and its last runs. */
export async function bingWebmasterConnection(asked: BingAsked, id: string) {
	const deps = depsOf(asked);
	const connection = await connectionOf(deps, id);
	return json({ connection, runs: await deps.store.runs(id, 10) });
}

/** `PATCH /v0/bing_webmaster/{id}`: sites, paused, a new key; sites or a key changed are tested. */
export async function updateBingWebmaster(asked: BingAsked, id: string, body: unknown) {
	bingWriter(asked.caller);
	const deps = depsOf(asked);
	const input = parsed(ChangeBingWebmaster, body);
	const connection = await connectionOf(deps, id);
	const change: BingConnectionChange = {};
	if (input.sites) change.sites = siteListOf(input.sites);
	if (input.paused !== undefined) change.paused = input.paused;
	let sealed: string | undefined;
	let test: BingTest | null = null;
	if (input.credentials || input.sites) {
		const key = input.credentials?.api_key ?? (await keyOf(asked, deps, id));
		test = await testBing(key, change.sites ?? connection.sites, testDeps(deps));
		refused(test);
		if (test.ok) {
			const clash = await taken(deps, test.sites, id);
			if (clash) throw conflict(`${clash.site} is read by the connection ${clash.by} already`);
		}
		if (input.credentials) {
			change.credential = { kind: "api_key", hint: bingKeyHint(key) };
			sealed = await boxOf(deps).seal({ api_key: key }, bingSealedFor(asked.project, id));
		}
	}
	let updated = await deps.store.update(id, change, sealed);
	if (test) updated = await deps.store.recordTest(id, test);
	return json({ connection: updated, test: testView(test) });
}

/** `DELETE /v0/bing_webmaster/{id}`: gone, a read running stopped at its next step; its rows kept. */
export async function removeBingWebmaster(asked: BingAsked, id: string) {
	bingWriter(asked.caller);
	const deps = depsOf(asked);
	await connectionOf(deps, id);
	const connection = await deps.store.remove(id);
	return json({ connection });
}

/** `POST /v0/bing_webmaster/{id}/test`: `GetUserSites` again, its setup problem said as what to do. */
export async function testBingWebmasterRoute(asked: BingAsked, id: string) {
	bingWriter(asked.caller);
	const deps = depsOf(asked);
	const connection = await connectionOf(deps, id);
	const key = await keyOf(asked, deps, id);
	const tested = await testBing(key, connection.sites, testDeps(deps));
	// A refusal for good of a connection kept is its setup problem: it cannot be read as it is.
	const test: BingTest =
		!tested.ok && tested.refuse ? { ...tested, kind: "setup", refuse: false } : tested;
	const updated = await deps.store.recordTest(id, test);
	return json({ connection: updated, test: testView(test) });
}

/** `POST /v0/bing_webmaster/{id}/sync`: a read now, where none runs and the day's four by hand allow it. */
export async function syncBingWebmaster(asked: BingAsked, id: string) {
	bingWriter(asked.caller);
	const deps = depsOf(asked);
	await connectionOf(deps, id);
	const run = (await deps.store.syncNow(id, asked.caller.id)) as BingRun | BingNotStarted | null;
	if (!run) throw notFound(`there is no Bing Webmaster Tools connection ${id}`);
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

/** What `bing_performance` and the site audit read the project's Bing data with. */
export interface BingReader {
	connections(): Promise<readonly BingConnection[]>;
	tables(): Promise<readonly WarehouseTableRef[]>;
}

export function bingReaderOf(deps: BingDeps, project: string): BingReader {
	return {
		connections: () => deps.store.list(),
		tables: () => bingSqlTables(deps, project),
	};
}

/** The project's Bing tables SQL may read: those made. */
export async function bingSqlTables(
	deps: BingDeps | undefined,
	project: string,
): Promise<WarehouseTableRef[]> {
	if (!deps) return [];
	const made = await deps.store.tables().catch(() => [] as BingTableKind[]);
	return bingTableRefs(deps.namespace, project, new Set(made));
}
