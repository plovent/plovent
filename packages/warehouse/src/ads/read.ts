/**
 * One read of one ad account, in steps a Workflow keeps (`workflow.ts`):
 *
 * 1. **start**: the run is the account's object's to make, with the account;
 * 2. **parts**, each a step that reads what it writes and writes it: the
 *    account's own (its name, currency and zone), its objects (campaigns,
 *    ad groups, ads and their text), keywords, search terms, and metrics by
 *    day; Meta's insights a job started, polled with the Workflow asleep
 *    between, then read. A part's tables are each committed once by the run
 *    and the table, so a part retried after a commit writes nothing again;
 * 3. **finish**: the run's outcome told to the object.
 *
 * A platform's refusal is never thrown out of a step, which the Workflow
 * would retry: a setup problem ends the run (`failed`, the account marked
 * `needs_setup` with what to do); a rate limit sleeps the Workflow for as
 * long as the platform says and tries the part again, four times, then
 * ends the run `deferred`; a day's quota used up ends it `deferred` at
 * once. Anything else is thrown, and retried as the Workflow retries steps.
 *
 * Credentials are opened inside each step and never returned from one, as
 * a step's result is kept by the Workflow; a Google token is asked in each
 * step that reads.
 */

import {
	GOOGLE_QUERIES,
	type Fetch,
	googleAds,
	googleCampaigns,
	googleCustomer,
	googleGroups,
	googleKeywords,
	googleMetrics,
	googleSearchTerms,
	googleToken,
	searchStream,
	type GoogleAccount,
} from "./google.ts";
import {
	META_FIELDS,
	META_JOB_FAILED,
	MetaClient,
	metaAccount,
	metaAds,
	metaCampaigns,
	metaGroups,
	metaMetrics,
} from "./meta.ts";
import {
	OpenAiAdsClient,
	openaiAccount,
	openaiAds,
	openaiCampaigns,
	openaiGroups,
	openaiInsightsQuery,
	openaiMetrics,
} from "./openai.ts";
import { AD_TABLE_KINDS, type AdTableKind } from "./tables.ts";
import {
	type AdAccount,
	type AdCredential,
	AdReadError,
	type AdReadParams,
	type AdRun,
	type AdRunOutcome,
	daysBetween,
	plainText,
	type SetupProblem,
} from "./types.ts";
import { type AdTarget, replaceAccountRows } from "./write.ts";

/** A step a Workflow keeps: run once, its result kept; and a sleep it keeps. */
export interface AdSteps {
	do<T>(name: string, run: () => Promise<T>): Promise<T>;
	sleep(name: string, ms: number): Promise<void>;
}

/** What a run is given once it has begun. */
export interface AdRunContext {
	run: AdRun;
	account: AdAccount;
	sealed: string;
}

/** What the account's own read said of it: kept on the account. */
export interface AccountRead {
	account_id?: string | null;
	name: string | null;
	currency: string | null;
	time_zone: string | null;
}

export interface AdReadObject {
	startRun(run: string): Promise<AdRunContext | null>;
	finishRun(run: string, outcome: AdRunOutcome, read?: AccountRead | null): Promise<unknown>;
	/** Tables the run made or wrote: SQL may read them from now on. */
	tablesMade(kinds: AdTableKind[]): Promise<unknown>;
}

export interface AdReadDeps {
	object: AdReadObject;
	/** The account's credential, opened. */
	credential(context: AdRunContext): Promise<AdCredential>;
	fetch: Fetch;
	now: () => number;
	/** Waits within a step, between paced calls. */
	wait: (ms: number) => Promise<void>;
	target(): AdTarget;
}

/** How a part ended, as a step returns it: never the rows, never a credential. */
type PartResult =
	| {
			ok: true;
			rows: Partial<Record<AdTableKind, number>>;
			requests: number;
			read?: AccountRead;
			value?: string;
			/** How long the platform said to stop for before another call, with its last answer. */
			pause_ms?: number;
	  }
	| {
			ok: false;
			kind: AdReadError["kind"];
			problem: SetupProblem;
			retry_after_ms: number;
			daily: boolean;
			requests: number;
	  };

/** What a part's work is given. */
interface Session {
	context: AdRunContext;
	credential: AdCredential;
	/** Rows into a table, the account's replaced. */
	write(kind: AdTableKind, rows: Record<string, unknown>[]): Promise<number>;
	/** What the account's own part read, once read: its currency and zone. */
	read: AccountRead | null;
	/** What an earlier part returned as its value: Meta's insights job. */
	values: Map<string, string>;
	counted: (n: number) => void;
	/** The platform said, with an answer it gave, to stop this long before another call. */
	paused: (ms: number) => void;
}

interface Part {
	name: string;
	/** Rows by table; a string where the part hands a later one a value. */
	run(session: Session): Promise<AccountRead | string | undefined>;
	/** Polls until the value it waits on is ready: Meta's insights job. */
	poll?: boolean;
}

/** The most times a rate-limited part is tried again in one run. */
export const RATE_LIMIT_TRIES = 4;
/** The most polls of Meta's insights job, the Workflow asleep between. */
export const META_POLLS = 20;
/** The time between polls of Meta's insights job, growing to a minute. */
const pollWait = (n: number) => Math.min(60_000, 10_000 * n);

function googleAccountOf(context: AdRunContext, credential: AdCredential): GoogleAccount {
	if (credential.platform !== "google") throw new Error("not a Google credential");
	return {
		customer_id: context.account.account_id,
		login_customer_id: context.account.login_customer_id,
		key: credential.service_account,
	};
}

/** A Google part: a token asked, then its queries, each an operation counted. */
const googlePart =
	(
		run: (
			query: (gaql: string) => Promise<Array<Record<string, unknown>>>,
			session: Session,
			deps: AdReadDeps,
		) => Promise<AccountRead | undefined>,
	) =>
	(deps: AdReadDeps) =>
	async (session: Session) => {
		const account = googleAccountOf(session.context, session.credential);
		const token = await googleToken(account.key, deps);
		return run(
			async (gaql) => {
				session.counted(1);
				return searchStream(account, token, gaql, deps.fetch);
			},
			session,
			deps,
		);
	};

function googleParts(deps: AdReadDeps): Part[] {
	return [
		{
			name: "account",
			run: googlePart(async (query) => googleCustomer(await query(GOOGLE_QUERIES.customer)))(deps),
		},
		{
			name: "objects",
			run: googlePart(async (query, session) => {
				const currency = session.read?.currency ?? session.context.account.currency;
				const [campaigns, adGroups, assetGroups, ads] = [
					await query(GOOGLE_QUERIES.campaigns),
					await query(GOOGLE_QUERIES.adGroups),
					await query(GOOGLE_QUERIES.assetGroups),
					await query(GOOGLE_QUERIES.ads),
				];
				const made = googleAds(ads, assetGroups);
				await session.write("campaigns", googleCampaigns(campaigns, currency));
				await session.write("groups", googleGroups(adGroups, assetGroups));
				await session.write("ads", made.ads);
				await session.write("assets", made.assets);
			})(deps),
		},
		{
			name: "keywords",
			run: googlePart(async (query, session) => {
				await session.write("keywords", googleKeywords(await query(GOOGLE_QUERIES.keywords)));
			})(deps),
		},
		{
			name: "search terms",
			run: googlePart(async (query, session) => {
				const { from, to } = session.context.run;
				const currency = session.read?.currency ?? session.context.account.currency;
				const search = await query(GOOGLE_QUERIES.searchTerms(from, to));
				const pmax = await query(GOOGLE_QUERIES.pmaxSearchTerms(from, to));
				await session.write("search_terms", googleSearchTerms(search, pmax, currency));
			})(deps),
		},
		{
			name: "metrics",
			run: googlePart(async (query, session) => {
				const { from, to } = session.context.run;
				const currency = session.read?.currency ?? session.context.account.currency;
				const campaigns = await query(GOOGLE_QUERIES.campaignMetrics(from, to));
				const adGroups = await query(GOOGLE_QUERIES.adGroupMetrics(from, to));
				const assetGroups = await query(GOOGLE_QUERIES.assetGroupMetrics(from, to));
				await session.write("metrics", googleMetrics(campaigns, adGroups, assetGroups, currency));
			})(deps),
		},
	];
}

function metaClient(session: Session, deps: AdReadDeps): MetaClient {
	if (session.credential.platform !== "meta") throw new Error("not a Meta credential");
	const client = new MetaClient(
		session.context.account.account_id,
		session.credential.access_token,
		deps.fetch,
		deps.wait,
		deps.now,
	);
	const call = client.call.bind(client);
	client.call = async (...args) => {
		// A call the client refuses unmade, its last answer having said to stop, is none.
		if (client.pauseMs === 0) session.counted(1);
		const answer = await call(...args);
		if (client.pauseMs > 0) session.paused(client.pauseMs);
		return answer;
	};
	return client;
}

function metaParts(deps: AdReadDeps): Part[] {
	const act = (session: Session) => `act_${session.context.account.account_id}`;
	return [
		{
			name: "account",
			run: async (session) =>
				metaAccount(
					await metaClient(session, deps).call(act(session), { fields: META_FIELDS.account }),
				),
		},
		{
			name: "objects",
			run: async (session) => {
				const client = metaClient(session, deps);
				const currency = session.read?.currency ?? session.context.account.currency;
				const campaigns = await client.all(`${act(session)}/campaigns`, {
					fields: META_FIELDS.campaigns,
					limit: "200",
				});
				const adsets = await client.all(`${act(session)}/adsets`, {
					fields: META_FIELDS.adsets,
					limit: "200",
				});
				const ads = await client.all(`${act(session)}/ads`, {
					fields: META_FIELDS.ads,
					limit: "100",
				});
				const made = metaAds(ads);
				await session.write("campaigns", metaCampaigns(campaigns, currency));
				await session.write("groups", metaGroups(adsets));
				await session.write("ads", made.ads);
				await session.write("assets", made.assets);
			},
		},
		{
			name: "insights job",
			run: async (session) => {
				const { from, to } = session.context.run;
				const started = await metaClient(session, deps).call(
					`${act(session)}/insights`,
					{
						level: "ad",
						fields: META_FIELDS.insights,
						time_range: JSON.stringify({ since: from, until: to }),
						time_increment: "1",
						limit: "500",
					},
					"POST",
				);
				const id = started.report_run_id;
				if (typeof id !== "string" && typeof id !== "number")
					throw new Error("Meta started no insights job");
				return String(id);
			},
		},
		{
			name: "insights wait",
			poll: true,
			run: async (session) => {
				const id = session.values.get("insights job") as string;
				const job = await metaClient(session, deps).call(id, {
					fields: "async_status,async_percent_completion",
				});
				const status = plainText(job.async_status) ?? "";
				if (META_JOB_FAILED.has(status)) {
					throw new AdReadError("invalid", {
						code: "insights_job_failed",
						message: `Meta's insights job ended "${status}"`,
						fix: "Nothing: the next read starts another.",
					});
				}
				return status === "Job Completed" && Number(job.async_percent_completion ?? 100) >= 100
					? "done"
					: "waiting";
			},
		},
		{
			name: "insights",
			run: async (session) => {
				const id = session.values.get("insights job") as string;
				const rows = await metaClient(session, deps).all(`${id}/insights`, { limit: "500" });
				await session.write(
					"metrics",
					metaMetrics(rows, session.context.account.settings.meta_conversion_actions),
				);
			},
		},
	];
}

function openaiClient(session: Session, deps: AdReadDeps): OpenAiAdsClient {
	if (session.credential.platform !== "openai") throw new Error("not an OpenAI credential");
	const client = new OpenAiAdsClient(session.credential.api_key, deps.fetch, deps.wait, deps.now);
	const get = client.get.bind(client);
	client.get = async (...args) => {
		session.counted(1);
		return get(...args);
	};
	return client;
}

function openaiParts(deps: AdReadDeps): Part[] {
	return [
		{
			name: "account",
			run: async (session) => openaiAccount(await openaiClient(session, deps).get("/ad_account")),
		},
		{
			name: "objects",
			run: async (session) => {
				const client = openaiClient(session, deps);
				const currency = session.read?.currency ?? session.context.account.currency;
				const campaigns = await client.list("/campaigns", []);
				const byCampaign: Array<[string, Array<Record<string, unknown>>]> = [];
				for (const campaign of campaigns) {
					const id = String(campaign.id);
					byCampaign.push([id, await client.list("/ad_groups", [["campaign_id", id]])]);
				}
				const { groups, keywords } = openaiGroups(byCampaign);
				const byGroup: Array<
					[{ campaign: string; group: string }, Array<Record<string, unknown>>]
				> = [];
				for (const group of groups) {
					const id = String(group.ad_group_id);
					byGroup.push([
						{ campaign: String(group.campaign_id), group: id },
						await client.list("/ads", [["ad_group_id", id]]),
					]);
				}
				const made = openaiAds(byGroup);
				await session.write("campaigns", openaiCampaigns(campaigns, currency));
				await session.write("groups", groups);
				await session.write("ads", made.ads);
				await session.write("assets", made.assets);
				await session.write("keywords", keywords);
			},
		},
		{
			name: "metrics",
			run: async (session) => {
				const client = openaiClient(session, deps);
				const { from, to } = session.context.run;
				const zone = session.read?.time_zone ?? session.context.account.time_zone;
				const currency = session.read?.currency ?? session.context.account.currency;
				// Each ad's group, from the ads as the objects part read them: listed again, cheaply.
				const groupOf = new Map<string, string>();
				for (const campaign of await client.list("/campaigns", [])) {
					for (const group of await client.list("/ad_groups", [
						["campaign_id", String(campaign.id)],
					])) {
						for (const ad of await client.list("/ads", [["ad_group_id", String(group.id)]]))
							groupOf.set(String(ad.id), String(group.id));
					}
				}
				const rows = await client.list(
					"/ad_account/insights",
					openaiInsightsQuery(from, to, zone),
					2000,
				);
				await session.write("metrics", openaiMetrics(rows, groupOf, currency, zone));
			},
		},
	];
}

export function partsFor(platform: AdAccount["platform"], deps: AdReadDeps): Part[] {
	if (platform === "google") return googleParts(deps);
	if (platform === "meta") return metaParts(deps);
	return openaiParts(deps);
}

const failedOf = (error: AdReadError, requests: number): PartResult => ({
	ok: false,
	kind: error.kind,
	problem: error.problem,
	retry_after_ms: error.retryAfterMs,
	daily: error.daily,
	requests,
});

/** One account's read, in steps. */
export async function runAdRead(
	steps: AdSteps,
	deps: AdReadDeps,
	params: AdReadParams,
): Promise<void> {
	const context = await steps.do("start", () => deps.object.startRun(params.run));
	if (!context) return;
	const { account, run } = context;
	const rows: Record<string, number> = {};
	let requests = 0;
	let read: AccountRead | null = null;
	const values = new Map<string, string>();
	const made = new Set<AdTableKind>();

	const step = (name: string, part: Part): Promise<PartResult> =>
		steps.do(name, async () => {
			let counted = 0;
			let paused = 0;
			const written: Partial<Record<AdTableKind, number>> = {};
			try {
				const credential = await deps.credential(context);
				const session: Session = {
					context,
					credential,
					read,
					values,
					counted: (n) => void (counted += n),
					paused: (ms) => void (paused = Math.max(paused, ms)),
					write: async (kind, list) => {
						const done = await replaceAccountRows(
							deps.target(),
							kind,
							{
								platform: account.platform,
								account_id: account.account_id,
								days: daysBetween(run.from, run.to),
							},
							list,
							`ads:${run.id}:${kind}`,
						);
						written[kind] = done.rows;
						return done.rows;
					},
				};
				const out = await part.run(session);
				const pause = paused > 0 ? { pause_ms: paused } : {};
				return typeof out === "string"
					? { ok: true, rows: written, requests: counted, value: out, ...pause }
					: { ok: true, rows: written, requests: counted, ...(out ? { read: out } : {}), ...pause };
			} catch (error) {
				if (error instanceof AdReadError) return failedOf(error, counted);
				throw error;
			}
		});

	const finish = (outcome: AdRunOutcome) =>
		steps.do("finish", async () => {
			if (made.size > 0) await deps.object.tablesMade([...made]);
			await deps.object.finishRun(run.id, outcome, read);
			return true;
		});

	if (params.purge) {
		await steps.do("purge", async () => {
			for (const kind of AD_TABLE_KINDS) {
				await replaceAccountRows(
					deps.target(),
					kind,
					{
						platform: account.platform,
						account_id: account.account_id,
						days: daysBetween(run.from, run.to),
					},
					[],
					`ads:${run.id}:${kind}`,
				);
			}
			return true;
		});
		await finish({ status: "completed", rows: {}, requests: 0 });
		return;
	}

	for (const part of partsFor(account.platform, deps)) {
		let outcome: PartResult | null = null;
		for (let attempt = 1; attempt <= (part.poll ? META_POLLS : RATE_LIMIT_TRIES + 1); attempt++) {
			if (part.poll) await steps.sleep(`${part.name} ${attempt}`, pollWait(attempt));
			outcome = await step(attempt === 1 ? part.name : `${part.name} #${attempt}`, part);
			requests += outcome.requests;
			if (outcome.ok) {
				// The part's last answer came with the account nearly used up: it is kept, and the
				// read stops for as long as the platform said before it asks anything more.
				if (outcome.pause_ms) {
					await steps.sleep(
						attempt === 1 ? `${part.name} pause` : `${part.name} pause ${attempt}`,
						outcome.pause_ms,
					);
				}
				if (part.poll && outcome.value === "waiting") continue;
				break;
			}
			if (outcome.kind !== "rate_limited" || outcome.daily || attempt > RATE_LIMIT_TRIES) break;
			await steps.sleep(`${part.name} wait ${attempt}`, outcome.retry_after_ms);
		}
		if (!outcome) continue;
		if (!outcome.ok) {
			await finish(
				outcome.kind === "rate_limited"
					? {
							status: "deferred",
							error: outcome.problem,
							retry_after_ms: outcome.daily ? 0 : outcome.retry_after_ms,
							rows,
							requests,
						}
					: {
							status: "failed",
							error: outcome.problem,
							setup: outcome.kind === "setup",
							rows,
							requests,
						},
			);
			return;
		}
		if (part.poll && outcome.value !== "done") {
			await finish({
				status: "deferred",
				error: {
					code: "insights_job_slow",
					message: `Meta's insights job had not finished after ${META_POLLS} polls`,
					fix: "Nothing: the next read starts another.",
				},
				retry_after_ms: 3_600_000,
				rows,
				requests,
			});
			return;
		}
		if (outcome.read) read = outcome.read;
		if (outcome.value) values.set(part.name, outcome.value);
		for (const [kind, n] of Object.entries(outcome.rows) as Array<[AdTableKind, number]>) {
			rows[kind] = (rows[kind] ?? 0) + n;
			made.add(kind);
		}
	}
	await finish({ status: "completed", rows, requests });
}

// ---- A test of an account's credential -------------------------------------------

/** What a test of an account says: what it read of it, or what to do first. */
export type AdTest =
	| { ok: true; account: AccountRead; requests: number; notes: string[] }
	| { ok: false; problem: SetupProblem; kind: AdReadError["kind"]; requests: number };

/**
 * The cheapest read that says whether the account can be read: Google's
 * customer (one operation), Meta's account and a day's spend (two calls,
 * the second as `ads_read` reads insights), OpenAI's ad account.
 */
export async function testAdAccount(
	account: Pick<AdAccount, "platform" | "account_id" | "login_customer_id">,
	credential: AdCredential,
	deps: Pick<AdReadDeps, "fetch" | "now" | "wait">,
): Promise<AdTest> {
	let requests = 0;
	try {
		if (credential.platform === "google") {
			const google: GoogleAccount = {
				customer_id: account.account_id,
				login_customer_id: account.login_customer_id,
				key: credential.service_account,
			};
			const token = await googleToken(google.key, deps);
			requests++;
			const read = googleCustomer(
				await searchStream(google, token, GOOGLE_QUERIES.customer, deps.fetch),
			);
			return { ok: true, account: read, requests, notes: [] };
		}
		if (credential.platform === "meta") {
			const client = new MetaClient(
				account.account_id,
				credential.access_token,
				deps.fetch,
				deps.wait,
				deps.now,
			);
			const own = metaAccount(
				await client.call(`act_${account.account_id}`, { fields: META_FIELDS.account }),
			);
			await client.call(`act_${account.account_id}/insights`, {
				fields: "spend",
				date_preset: "yesterday",
			});
			requests = client.calls;
			const notes =
				own.account_status === 1
					? []
					: [
							`Meta says the ad account's status is ${own.account_status}, not active (1): it may have nothing to read`,
						];
			return {
				ok: true,
				account: { name: own.name, currency: own.currency, time_zone: own.time_zone },
				requests,
				notes,
			};
		}
		const client = new OpenAiAdsClient(credential.api_key, deps.fetch, deps.wait, deps.now);
		const own = openaiAccount(await client.get("/ad_account"));
		return { ok: true, account: own, requests: client.calls, notes: [] };
	} catch (error) {
		if (error instanceof AdReadError)
			return {
				ok: false,
				problem: error.problem,
				kind: error.kind,
				requests: Math.max(requests, 1),
			};
		throw error;
	}
}
