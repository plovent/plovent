/**
 * Ad accounts (API.md §5.64, the internal plan's F4): a project's
 * Google Ads, Meta and OpenAI ad accounts, connected with the customer's own
 * credentials, read daily into the `ad_*` tables SQL reads, and the join of
 * their spend to the sessions they sent (`POST /v0/ad_accounts/performance`).
 *
 * - **Connecting is a person's.** A credential is a project secret: its
 *   routes need `project:write`, which the agent template never holds, and
 *   a credential issued from it is refused whatever was added to it. The
 *   official MCP servers read ads in an agent's session (the
 *   `reading-ad-accounts` skill); an ad change stays an instruction to a
 *   person.
 * - **Credentials are sealed** with `ENCRYPTION_KEY`, bound to the project
 *   and the account (`adSealedFor`), as a destination's secret inputs and a
 *   batch export's keys are, and never said back: an account shows its
 *   service account's email, or a token's last four characters.
 * - **Each connection is tested** with the cheapest read that says whether
 *   the account can be read (`testAdAccount`), its setup problem said as
 *   what to do; an account that fails is kept, `needs_setup`, to be tested
 *   again once mended.
 */

import { type Answering, answerAll, outcomeMeta, settingOf } from "./question.ts";
import { windowOf } from "./time.ts";
import {
	adSessionsQuery,
	adSpendSql,
	type AdLevel,
	type BuildOptions,
	joinAdPerformance,
	type QueryPlan,
} from "@plovent/query";
import type { SecretBox } from "@plovent/secrets";
import {
	type AdAccount,
	type AdAccountChange,
	type AdAccountSettings,
	type AdCredential,
	type AdPlatform,
	type AdRun,
	type AdsClient,
	type AdTableKind,
	adSealedFor,
	adTableRefs,
	AD_PLATFORMS,
	customerIdOf,
	type CredentialHint,
	DEFAULT_BACKFILL_DAYS,
	DEFAULT_GOOGLE_DAILY_OPERATIONS,
	DEFAULT_LOOKBACK_DAYS,
	DEFAULT_META_CONVERSION_ACTIONS,
	dayOf,
	type Fetch,
	MAX_BACKFILL_DAYS,
	MAX_GOOGLE_DAILY_OPERATIONS,
	MAX_LOOKBACK_DAYS,
	metaAccountIdOf,
	newAdAccountId,
	type NotStarted,
	serviceAccountOf,
	testAdAccount,
	type AdTest,
	AD_TABLES,
} from "@plovent/warehouse/ads";
import * as v from "valibot";
import { ApiError, conflict, invalid, json, notConfigured, notFound } from "./errors.ts";
import type { WarehouseTableRef } from "@plovent/sql";

/** The project's ad accounts object, as the routes ask it. */
export type AdsStore = Pick<
	AdsClient,
	| "list"
	| "get"
	| "byPlatformId"
	| "sealed"
	| "runs"
	| "operationsUsed"
	| "tables"
	| "connect"
	| "recordTest"
	| "update"
	| "remove"
	| "syncNow"
>;

export interface AdsDeps {
	store: AdsStore;
	/** What seals credentials; null where `ENCRYPTION_KEY` is not set. */
	box: SecretBox | null;
	/** What reaches the platforms. */
	fetch: Fetch;
	/** The catalog's namespace the tables are in. */
	namespace: string;
}

export interface AdsAsked {
	deps: AdsDeps | undefined;
	project: string;
	caller: { id: string; template?: string };
	now: number;
	newId: () => string;
}

const NOT_BOUND =
	"ad accounts need the ADS Durable Object and the AD_READS Workflow, which this deployment has not bound";

function depsOf(asked: AdsAsked): AdsDeps {
	if (!asked.deps) throw notConfigured(NOT_BOUND);
	return asked.deps;
}

/** Connecting, changing, testing and reading an account are a person's: never the agent template's (§3.2). */
export function adsWriter(caller: { template?: string }): void {
	if (caller.template === "agent") {
		throw new ApiError(403, {
			type: "permission_denied",
			code: "agent_ad_accounts",
			detail:
				"`agent` is an agent's template, and an ad account's credential is a person's to give: connect it with a credential of full access or `project:write`. An agent reads ads through the official MCP servers, read-only (the `reading-ad-accounts` skill)",
		});
	}
}

function boxOf(deps: AdsDeps): SecretBox {
	if (!deps.box)
		throw notConfigured(
			"ad accounts' credentials are kept sealed with ENCRYPTION_KEY, which this deployment has not set: 32 random bytes in base64, `wrangler secret put ENCRYPTION_KEY`",
		);
	return deps.box;
}

// ---- What the routes take ----------------------------------------------------------

const Settings = v.strictObject({
	lookback_days: v.optional(
		v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_LOOKBACK_DAYS)),
	),
	backfill_days: v.optional(
		v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_BACKFILL_DAYS)),
	),
	meta_conversion_actions: v.optional(
		v.pipe(
			v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
			v.minLength(1),
			v.maxLength(20),
		),
	),
	google_daily_operations: v.optional(
		v.pipe(v.number(), v.integer(), v.minValue(11), v.maxValue(MAX_GOOGLE_DAILY_OPERATIONS)),
	),
});

const Credentials = v.union([
	v.strictObject({ service_account: v.union([v.string(), v.record(v.string(), v.unknown())]) }),
	v.strictObject({ access_token: v.pipe(v.string(), v.minLength(10), v.maxLength(1000)) }),
	v.strictObject({ api_key: v.pipe(v.string(), v.minLength(10), v.maxLength(1000)) }),
]);

export const ConnectAdAccount = v.strictObject({
	platform: v.picklist(AD_PLATFORMS),
	account_id: v.optional(v.union([v.string(), v.number()])),
	login_customer_id: v.optional(v.nullable(v.union([v.string(), v.number()]))),
	credentials: Credentials,
	settings: v.optional(Settings),
	/** Whether to test before keeping it: true unless said. */
	test: v.optional(v.boolean()),
});

export const ChangeAdAccount = v.strictObject({
	login_customer_id: v.optional(v.nullable(v.union([v.string(), v.number()]))),
	credentials: v.optional(Credentials),
	settings: v.optional(Settings),
	paused: v.optional(v.boolean()),
});

export const AdPerformanceRequest = v.strictObject({
	date_from: v.optional(v.string()),
	date_to: v.optional(v.string()),
	timezone: v.optional(v.string()),
	level: v.optional(v.picklist(["campaign", "ad_group"])),
	platform: v.optional(v.picklist(AD_PLATFORMS)),
	conversion_goal: v.optional(
		v.strictObject({ event: v.pipe(v.string(), v.minLength(1), v.maxLength(200)) }),
	),
	dry_run: v.optional(v.boolean()),
	max_bytes: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
	refresh: v.optional(v.boolean()),
});

function parsed<T extends v.GenericSchema>(schema: T, body: unknown): v.InferOutput<T> {
	const out = v.safeParse(schema, body ?? {});
	if (!out.success) {
		const issue = out.issues[0];
		throw invalid("invalid_input", issue.message, v.getDotPath(issue) ?? undefined);
	}
	return out.output;
}

/** The platform's credential from what was sent, and how it is shown. */
function credentialOf(
	platform: AdPlatform,
	given: v.InferOutput<typeof Credentials>,
): { credential: AdCredential; hint: CredentialHint } {
	const wrong = (what: string) => invalid("invalid_credentials", what, "credentials");
	const last4 = (text: string) => `…${text.slice(-4)}`;
	if (platform === "google") {
		if (!("service_account" in given))
			throw wrong(
				"a Google account takes `credentials.service_account`: the service account's JSON key file",
			);
		const key = serviceAccountOf(given.service_account);
		if (typeof key === "string") throw wrong(key);
		return {
			credential: { platform, service_account: key },
			hint: {
				kind: "service_account",
				hint: key.client_email,
				cloud_project: key.project_id ?? null,
			},
		};
	}
	if (platform === "meta") {
		if (!("access_token" in given))
			throw wrong(
				"a Meta account takes `credentials.access_token`: its system user's token with `ads_read`",
			);
		return {
			credential: { platform, access_token: given.access_token.trim() },
			hint: { kind: "system_user_token", hint: last4(given.access_token.trim()) },
		};
	}
	if (!("api_key" in given))
		throw wrong(
			"an OpenAI account takes `credentials.api_key`: an Advertiser API key from Ads Manager's Settings page",
		);
	return {
		credential: { platform, api_key: given.api_key.trim() },
		hint: { kind: "api_key", hint: last4(given.api_key.trim()) },
	};
}

function accountIdOf(platform: AdPlatform, value: unknown): string {
	if (platform === "google") {
		const id = customerIdOf(value);
		if (!id)
			throw invalid(
				"invalid_value",
				"`account_id` is the Google Ads customer id: ten digits, `123-456-7890` taken too",
				"account_id",
			);
		return id;
	}
	if (platform === "meta") {
		const id = metaAccountIdOf(value);
		if (!id)
			throw invalid(
				"invalid_value",
				"`account_id` is the Meta ad account's id: its digits, `act_` taken too",
				"account_id",
			);
		return id;
	}
	// OpenAI's key names its one account, which the test reads.
	return value === undefined || value === null || value === ""
		? "pending"
		: String(value).slice(0, 100);
}

function loginOf(platform: AdPlatform, value: unknown): string | null {
	if (value === undefined || value === null || value === "") return null;
	if (platform !== "google")
		throw invalid(
			"invalid_value",
			"`login_customer_id` is Google's alone: the manager account a service account reads through",
			"login_customer_id",
		);
	const id = customerIdOf(value);
	if (!id)
		throw invalid(
			"invalid_value",
			"`login_customer_id` is the manager account's ten digits",
			"login_customer_id",
		);
	return id;
}

const testDeps = (deps: AdsDeps) => ({
	fetch: deps.fetch,
	now: Date.now,
	wait: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
});

/** A test, answered as the API shows one. */
function testView(test: AdTest | null) {
	if (!test) return null;
	return test.ok
		? { ok: true, account: test.account, notes: test.notes }
		: { ok: false, kind: test.kind, problem: test.problem };
}

/** The tables SQL may read now: each by its name, and what it holds. */
function tablesView(made: readonly AdTableKind[]) {
	return Object.entries(AD_TABLES)
		.filter(([kind]) => made.includes(kind as AdTableKind))
		.map(([, spec]) => ({ name: spec.name, description: spec.description }));
}

// ---- The routes ---------------------------------------------------------------------

/** `GET /v0/ad_accounts`. */
export async function listAdAccounts(asked: AdsAsked) {
	const deps = depsOf(asked);
	const [accounts, made] = await Promise.all([deps.store.list(), deps.store.tables()]);
	return json({ results: accounts, tables: tablesView(made) });
}

/** `POST /v0/ad_accounts`: tested, sealed, kept; read at once where the test passed. */
export async function connectAdAccount(asked: AdsAsked, body: unknown) {
	adsWriter(asked.caller);
	const deps = depsOf(asked);
	const box = boxOf(deps);
	const input = parsed(ConnectAdAccount, body);
	const platform = input.platform;
	const { credential, hint } = credentialOf(platform, input.credentials);
	let accountId = accountIdOf(platform, input.account_id);
	const login = loginOf(platform, input.login_customer_id);
	const test =
		input.test === false
			? null
			: await testAdAccount(
					{ platform, account_id: accountId, login_customer_id: login },
					credential,
					testDeps(deps),
				);
	if (platform === "openai" && test?.ok && test.account.account_id)
		accountId = test.account.account_id;
	if (await deps.store.byPlatformId(platform, accountId)) {
		throw conflict(
			`the ${platform} account ${accountId} is connected already: change it with PATCH, or remove it first`,
		);
	}
	const id = newAdAccountId(asked.newId());
	const sealed = await box.seal(credential, adSealedFor(asked.project, id));
	const settings: AdAccountSettings = {
		lookback_days: input.settings?.lookback_days ?? DEFAULT_LOOKBACK_DAYS,
		backfill_days: input.settings?.backfill_days ?? DEFAULT_BACKFILL_DAYS,
		meta_conversion_actions:
			input.settings?.meta_conversion_actions ?? DEFAULT_META_CONVERSION_ACTIONS,
		google_daily_operations:
			input.settings?.google_daily_operations ?? DEFAULT_GOOGLE_DAILY_OPERATIONS,
	};
	const account = await deps.store.connect(
		{
			id,
			platform,
			account_id: accountId,
			login_customer_id: login,
			credential: hint,
			settings,
			by: asked.caller.id,
		},
		sealed,
		test,
	);
	return json({ account, test: testView(test) }, 201);
}

async function accountOf(deps: AdsDeps, id: string): Promise<AdAccount> {
	const account = await deps.store.get(id);
	if (!account) throw notFound(`there is no ad account ${id}`);
	return account;
}

/** `GET /v0/ad_accounts/{id}`: the account, its last runs, Google's operations today. */
export async function adAccount(asked: AdsAsked, id: string) {
	const deps = depsOf(asked);
	const account = await accountOf(deps, id);
	const runs = await deps.store.runs(id, 10);
	const today = dayOf(asked.now);
	const operations =
		account.platform === "google"
			? {
					day: today,
					used: await deps.store.operationsUsed(
						account.credential.cloud_project ?? account.credential.hint,
						today,
					),
					limit: account.settings.google_daily_operations,
				}
			: null;
	return json({ account, runs, operations });
}

/** `PATCH /v0/ad_accounts/{id}`: settings, paused, a new credential (tested). */
export async function updateAdAccount(asked: AdsAsked, id: string, body: unknown) {
	adsWriter(asked.caller);
	const deps = depsOf(asked);
	const input = parsed(ChangeAdAccount, body);
	const account = await accountOf(deps, id);
	const change: AdAccountChange = {};
	if (input.login_customer_id !== undefined)
		change.login_customer_id = loginOf(account.platform, input.login_customer_id);
	if (input.settings) change.settings = input.settings;
	if (input.paused !== undefined) change.paused = input.paused;
	let sealed: string | undefined;
	let test: AdTest | null = null;
	if (input.credentials) {
		const { credential, hint } = credentialOf(account.platform, input.credentials);
		change.credential = hint;
		sealed = await boxOf(deps).seal(credential, adSealedFor(asked.project, id));
		test = await testAdAccount(
			{ ...account, login_customer_id: change.login_customer_id ?? account.login_customer_id },
			credential,
			testDeps(deps),
		);
	}
	let updated = await deps.store.update(id, change, sealed);
	if (test) updated = await deps.store.recordTest(id, test);
	return json({ account: updated, test: testView(test) });
}

/** `DELETE /v0/ad_accounts/{id}`: its rows deleted from every table, then it is gone. */
export async function removeAdAccount(asked: AdsAsked, id: string) {
	adsWriter(asked.caller);
	const deps = depsOf(asked);
	await accountOf(deps, id);
	const account = await deps.store.remove(id, asked.caller.id);
	return json({ account }, 202);
}

/** `POST /v0/ad_accounts/{id}/test`: the cheapest read, its setup problem said as what to do. */
export async function testAdAccountRoute(asked: AdsAsked, id: string) {
	adsWriter(asked.caller);
	const deps = depsOf(asked);
	const account = await accountOf(deps, id);
	const sealed = await deps.store.sealed(id);
	if (!sealed) throw notFound(`there is no ad account ${id}`);
	let credential: AdCredential;
	try {
		credential = await boxOf(deps).open<AdCredential>(sealed, adSealedFor(asked.project, id));
	} catch (error) {
		if (error instanceof ApiError) throw error;
		throw new ApiError(409, {
			type: "invalid_request",
			code: "credential_unopened",
			detail:
				"the account's credential cannot be opened with this deployment's ENCRYPTION_KEY: give it again with PATCH",
		});
	}
	const test = await testAdAccount(account, credential, testDeps(deps));
	const updated = await deps.store.recordTest(id, test);
	return json({ account: updated, test: testView(test) });
}

/** `POST /v0/ad_accounts/{id}/sync`: a read now, where none runs and the day's four allow it. */
export async function syncAdAccount(asked: AdsAsked, id: string) {
	adsWriter(asked.caller);
	const deps = depsOf(asked);
	await accountOf(deps, id);
	const run = (await deps.store.syncNow(id, asked.caller.id)) as AdRun | NotStarted | null;
	if (!run) throw notFound(`there is no ad account ${id}`);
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

/** The project's ad tables SQL may read: those made. */
export async function adSqlTables(
	deps: AdsDeps | undefined,
	project: string,
): Promise<WarehouseTableRef[]> {
	if (!deps) return [];
	const made = await deps.store.tables().catch(() => [] as AdTableKind[]);
	return adTableRefs(deps.namespace, project, new Set(made));
}

// ---- Spend against sessions -------------------------------------------------------------

export interface AdPerformanceExtras {
	/** The project's goal where the request names none: a findings digest's (§5.58). */
	goal?: () => Promise<{ event: string; source: string } | null>;
	/** The location of `ad_metrics`, where it has been made. */
	metrics: () => Promise<string | null>;
}

/** `POST /v0/ad_accounts/performance`: each campaign's or ad group's spend beside the sessions it sent, their conversions and revenue. */
export async function askAdPerformance(
	body: unknown,
	answering: Answering,
	extras: AdPerformanceExtras,
) {
	const input = parsed(AdPerformanceRequest, body);
	const setting = settingOf({ timezone: input.timezone, max_bytes: input.max_bytes }, answering);
	const window = windowOf(
		{ from: input.date_from ?? "-7d", to: input.date_to },
		"-7d",
		setting.clock,
	);
	const level: AdLevel = input.level ?? "ad_group";
	const goal = input.conversion_goal
		? { event: input.conversion_goal.event, source: "question" }
		: ((await extras.goal?.().catch(() => null)) ?? null);
	const asks = [
		{
			build: (given: BuildOptions) =>
				adSessionsQuery({ window, goal: goal ? { event: goal.event } : null }, given),
			window,
		},
	];
	const [outcome] = await answerAll(asks, input, setting, answering);
	if (!outcome) throw new Error("no outcome");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "ad_performance", results: null, meta };
	// The platforms' days, in the asker's zone: the window's first and last.
	const from = dayIn(window.from.getTime(), setting.zone.name);
	const to = dayIn(window.to.getTime() - 1, setting.zone.name);
	const location = await extras.metrics();
	const spend = location
		? (
				await answering.engine.run({
					sql: adSpendSql(location, from, to),
					reads: [],
					tables: [],
					source: "raw",
				} as QueryPlan)
			).rows
		: [];
	const keep = (row: Record<string, unknown>) => !input.platform || row.platform === input.platform;
	const rows = joinAdPerformance(
		outcome.answered.result.rows.filter(keep),
		spend.filter(keep),
		level,
	);
	return {
		kind: "ad_performance",
		results: {
			level,
			goal,
			from,
			to,
			spend_read: location !== null,
			rows,
		},
		meta,
	};
}

/** An instant's day in a zone, `YYYY-MM-DD`. */
function dayIn(ms: number, zone: string): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date(ms));
}
