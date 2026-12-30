/**
 * What each step of an install does in the account, through Cloudflare's
 * API alone. Every step can be run
 * again: it looks for what it makes before making it, and notes each thing
 * made as soon as it is, so a retry after a failure, or after Cloudflare was
 * busy, carries on from where the last try stopped.
 */

import { LOCATIONS, type Location } from "../journey.ts";
import { DEPLOYMENT_TAG, partsOf, releaseTag, type StepId, tablePartsOf } from "../install.ts";
import {
	type Fill,
	filled,
	pipelineSql,
	type Release,
	type ReleaseAsset,
	type ReleaseStore,
	type ReleaseTable,
	type WorkerBundle,
} from "./release.ts";
import { asideOf, catalogOf, notOurs } from "./history.ts";
import {
	addTags,
	bucketTagged,
	databaseTagged,
	queueTagged,
	TAG,
	type Tagged,
	workerTagged,
} from "./tags.ts";
import { API, ApiError, type Rest, rest } from "./rest.ts";
import type { Updating } from "./update.ts";

/** What an install has made, noted as it goes. */
export interface Made {
	bucket?: boolean;
	/**
	 * Its bucket or database, there before it as data kept from a deployment
	 * of this name, found so before anything was made (cloudflare-api.ts's
	 * preflight): removing the install leaves them.
	 */
	kept?: { bucket: boolean; database: boolean };
	expiry?: boolean;
	catalog?: boolean;
	/** The ingest queue, capture's batches on their way to ingest, and its dead-letter queue. */
	ingestQueueId?: string;
	/** The urgent queue, a batch's exceptions ahead of the rest (the urgent errors path's G4). */
	urgentQueueId?: string;
	evaluationsQueueId?: string;
	deadLettersId?: string;
	/** The destinations queue, and its dead-letter queue. */
	queueId?: string;
	destinationsDeadLettersId?: string;
	databaseId?: string;
	/** auth's migrations applied, by name. */
	migrated?: string[];
	/** A kept database's signing keys cleared, as its new sign-in couldn't open them (`queue`). */
	keysCleared?: boolean;
	/**
	 * The tokens it has begun making, by name: one of these found is its own,
	 * made by a try that stopped before keeping its value. Any other of the
	 * name it leaves, and stops.
	 */
	tokensBegun?: string[];
	/** The pieces it has tagged as its own (tags.ts): its Workers, bucket, queues and database. */
	tagged?: (
		| "worker"
		| "auth"
		| "bucket"
		| "ingest-queue"
		| "urgent-queue"
		| "evaluations-queue"
		| "dead-letters"
		| "queue"
		| "destinations-dead-letters"
		| "database"
	)[];
	/** Why it couldn't tag them, where it couldn't: it goes on without. */
	tagsNote?: string;
	tablesTokenId?: string;
	analyticsTokenId?: string;
	/** Why the analytics token wasn't made, where it wasn't: the install goes on without it. */
	analyticsNote?: string;
	/**
	 * Why the analytics token reads no zone's analytics, where Cloudflare
	 * refused it the zones': made with the account's alone, the AI bots
	 * report (API.md §5.49) is the visits sent back alone until it has them.
	 */
	analyticsZonesNote?: string;
	maintained?: boolean;
	/** Bindings whose kept table is aside while their sink is made (history.ts). */
	keeping?: string[];
	/** Tables kept from a deployment of this name before, carried on. */
	adopted?: string[];
	/** Each table's stream, sink and pipeline ids, by the stream's binding. */
	streams: Record<string, string>;
	sinks: Record<string, string>;
	pipelines: Record<string, string>;
	subdomain?: string;
	/** The edge Worker, first without its auth binding, as auth binds it back. */
	edge?: boolean;
	auth?: boolean;
	linked?: boolean;
	workflows: string[];
	/** The edge Worker registered as the ingest queue's consumer, its dead letters', and the destinations queue's. */
	ingestConsumer?: boolean;
	urgentConsumer?: boolean;
	deadLettersConsumer?: boolean;
	consumer?: boolean;
	routes?: boolean;
	namespaceId?: string;
	applicationId?: string;
	updateTokenId?: string;
	/** The update token set as the edge Worker's `UPDATE_TOKEN`: the step is done only then. */
	updateBound?: boolean;
	/** Why the update token wasn't made, where it wasn't. */
	updatesNote?: string;
	/** An update's own, beside what it found made (update.ts). */
	updating?: Updating;
	/** A removal's: whether the data goes too (uninstall.ts). */
	removal?: { data: boolean };
}

export const nothingMade = (): Made => ({
	streams: {},
	sinks: {},
	pipelines: {},
	workflows: [],
});

/** What an install holds that Cloudflare shows once or nobody else may read: kept sealed. */
export interface Kept {
	tablesToken?: string;
	analyticsToken?: string;
	/** The edge Worker's own secrets (README, the deployment's secrets). */
	secrets?: Record<string, string>;
	authSecret?: string;
	projectToken?: string;
	updateToken?: string;
}

export interface StepContext {
	api: Rest;
	/** Its id tags what it makes as its own (tags.ts). */
	install: { id: string; name: string; location: Location };
	release: Release;
	store: ReleaseStore;
	made: Made;
	kept: Kept;
	/** Whether the person has let Plovent make tokens in the account. */
	mayMakeTokens: boolean;
	/** Keeps what was made so far: called after each thing made. */
	save: () => Promise<void>;
	fetch: typeof fetch;
	/**
	 * Makes `kept.tablesToken` where it isn't, as a step about to make a sink
	 * asks: an update's, which never held the install's (update.ts).
	 */
	tablesToken?: () => Promise<void>;
	/** The engine's clock, for steps that wait (ms since the epoch). */
	now?: () => number;
}

/**
 * Tags a piece it made as its own, once (tags.ts). Tags are optional: where
 * they're out of reach, it says why, once, and goes on without them.
 */
async function tag(
	{ api, install, release, made, save }: StepContext,
	piece: NonNullable<Made["tagged"]>[number],
	tagged: Tagged,
) {
	if (made.tagged?.includes(piece) || made.tagsNote !== undefined) return;
	try {
		await addTags(api, tagged, {
			[TAG.install]: install.id,
			[TAG.deployment]: install.name,
			[TAG.release]: release.version,
		});
		made.tagged = [...(made.tagged ?? []), piece];
	} catch (error) {
		// Rate limited: tried again. Anything else, the beta's errors among them, it goes on without.
		if (error instanceof ApiError && error.status === 429) throw error;
		made.tagsNote = error instanceof Error ? error.message : String(error);
	}
	await save();
}

/** The install stops for the person: a consent to give, or a sign-in that lapsed. */
export class NeedsYou extends Error {}

/** Not there yet, as a Worker just deployed: asked again in a while. */
export class NotYet extends Error {}

/** Something to put right in the account before the install can go on. */
export class FixFirst extends Error {}

/** Not yet, and asked again at `at`, however long that is: a wait a step keeps the clock on. */
export class WaitUntil extends Error {
	readonly at: number;
	constructor(message: string, at: number) {
		super(message);
		this.at = at;
	}
}

const placing = (location: Location) => LOCATIONS.find((one) => one.id === location);

// The steps.

export async function bucket(context: StepContext) {
	const { api, install, release, made, save } = context;
	const { bucket: name } = partsOf(install.name);
	if (!made.bucket) {
		if (!(await api.find(`/r2/buckets/${name}`))) {
			const hint = placing(install.location)?.hint;
			await api.post("/r2/buckets", { name, ...(hint ? { locationHint: hint } : {}) });
		}
		made.bucket = true;
		await save();
	}
	if (!made.expiry) {
		// Setting rules replaces them all: Cloudflare's own, and any the person added, stay.
		const current = await api.find<{ rules?: { id: string }[] }>(`/r2/buckets/${name}/lifecycle`);
		const ours = new Set(release.expiry.map((rule) => rule.id));
		await api.put(`/r2/buckets/${name}/lifecycle`, {
			rules: [
				...(current?.rules ?? []).filter((rule) => !ours.has(rule.id)),
				...release.expiry.map((rule) => ({
					id: rule.id,
					enabled: true,
					conditions: { prefix: rule.prefix },
					deleteObjectsTransition: { condition: { type: "Age", maxAge: rule.days * 86_400 } },
				})),
			],
		});
		made.expiry = true;
		await save();
	}
	if (!made.catalog) {
		const catalog = await api.find<{ status?: string }>(`/basin-catalog/${name}`);
		if (catalog?.status !== "active") await api.post(`/basin-catalog/${name}/enable`);
		made.catalog = true;
		await save();
	}
	// Kept data keeps the tags of the deployment it came from.
	if (!made.kept?.bucket) await tag(context, "bucket", bucketTagged(name));
}

/** Fourteen days, the longest Queues keeps a message: how long ingest's dead letters wait. */
const DEAD_LETTERS_KEPT_S = 1_209_600;

/**
 * A queue's id, by its name, made where there is none. Its messages are
 * kept where the objects are, which a queue is given only when it is made;
 * a dead-letter queue must share its queue's, so every queue is made so.
 */
async function queueNamed(
	api: Rest,
	name: string,
	location: Location,
	settings?: { message_retention_period: number },
) {
	const found = await api.get<{ queue_id: string; queue_name: string }[]>(
		`/queues?name=${encodeURIComponent(name)}`,
	);
	const where = placing(location);
	return (
		found.find((one) => one.queue_name === name)?.queue_id ??
		(
			await api.post<{ queue_id: string }>("/queues", {
				queue_name: name,
				...(where?.jurisdiction ? { jurisdiction: where.jurisdiction } : {}),
				...(settings ? { settings } : {}),
			})
		).queue_id
	);
}

export async function queue(context: StepContext) {
	const { api, install, release, made, save } = context;
	const parts = partsOf(install.name);
	// Capture's: each request's batch, sent on to ingest, and what ingest gave up on, kept for its 14 days.
	if (!made.ingestQueueId) {
		made.ingestQueueId = await queueNamed(api, parts.ingestQueue, install.location);
		await save();
	}
	if (!made.urgentQueueId) {
		made.urgentQueueId = await queueNamed(api, parts.urgentQueue, install.location);
		await save();
	}
	const bindings = (release.edge.metadata as Metadata).bindings;
	if (!made.evaluationsQueueId && bindings?.some((b) => b.name === "EVALUATIONS_QUEUE")) {
		made.evaluationsQueueId = await queueNamed(api, parts.evaluationsQueue, install.location);
		await save();
	}
	if (!made.deadLettersId) {
		made.deadLettersId = await queueNamed(api, parts.ingestDeadLetters, install.location, {
			message_retention_period: DEAD_LETTERS_KEPT_S,
		});
		await save();
	}
	if (!made.queueId) {
		made.queueId = await queueNamed(api, parts.queue, install.location);
		await save();
	}
	// What the destinations queue gave up on, kept its 14 days as ingest's are, where its queue is.
	if (!made.destinationsDeadLettersId) {
		made.destinationsDeadLettersId = await queueNamed(
			api,
			parts.destinationsDeadLetters,
			install.location,
			{ message_retention_period: DEAD_LETTERS_KEPT_S },
		);
		await save();
	}
	if (!made.databaseId) {
		const found = await api.get<{ uuid: string; name: string }[]>(
			`/d1/database?name=${encodeURIComponent(parts.database)}`,
		);
		const where = placing(install.location);
		made.databaseId =
			found.find((one) => one.name === parts.database)?.uuid ??
			(
				await api.post<{ uuid: string }>("/d1/database", {
					name: parts.database,
					...(where?.hint ? { primary_location_hint: where.hint } : {}),
					...(where?.jurisdiction ? { jurisdiction: where.jurisdiction } : {}),
				})
			).uuid;
		await save();
	}
	// As `wrangler d1 migrations apply` keeps them, so a later apply agrees.
	const query = (sql: string) =>
		api.post<{ results?: { name?: string }[] }[]>(`/d1/database/${made.databaseId}/query`, { sql });
	await query(
		'CREATE TABLE IF NOT EXISTS "d1_migrations"(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);',
	);
	const applied = new Set(
		(await query('SELECT name FROM "d1_migrations" ORDER BY id'))[0]?.results?.map(
			(row) => row.name,
		),
	);
	for (const migration of release.migrations) {
		if (applied.has(migration.name)) continue;
		await query(
			`${migration.sql}\nINSERT INTO "d1_migrations" (name) values ('${migration.name.replaceAll("'", "''")}');`,
		);
	}
	made.migrated = release.migrations.map((migration) => migration.name);
	await save();
	// A database kept from a deployment of this name holds the key its sign-in signed tokens
	// with, sealed under that deployment's secret, which went with its Worker. This install's
	// Worker has a secret of its own and couldn't open it, so every token it signs would fail:
	// the key goes, before that Worker is there, which makes its own at its first use. Only an
	// install over kept data does this: an update's database is its deployment's own.
	if (made.kept?.database && !made.keysCleared) {
		try {
			await query('DELETE FROM "jwks"');
		} catch (error) {
			// No such table, as before sign-in kept keys there: nothing to clear.
			if (!(error instanceof ApiError) || error.status !== 400) throw error;
		}
		made.keysCleared = true;
		await save();
	}
	if (made.ingestQueueId) await tag(context, "ingest-queue", queueTagged(made.ingestQueueId));
	if (made.urgentQueueId) await tag(context, "urgent-queue", queueTagged(made.urgentQueueId));
	if (made.evaluationsQueueId)
		await tag(context, "evaluations-queue", queueTagged(made.evaluationsQueueId));
	if (made.deadLettersId) await tag(context, "dead-letters", queueTagged(made.deadLettersId));
	if (made.queueId) await tag(context, "queue", queueTagged(made.queueId));
	if (made.destinationsDeadLettersId)
		await tag(context, "destinations-dead-letters", queueTagged(made.destinationsDeadLettersId));
	if (made.databaseId && !made.kept?.database)
		await tag(context, "database", databaseTagged(made.databaseId));
}

/**
 * A permission group's id, by its name: Cloudflare says names may change,
 * ids don't, so it looks. A group renamed is given as its names, newest
 * first: R2's catalog and SQL groups became Basin's (2026-10).
 */
export async function groupsNamed(api: Rest, names: readonly (string | readonly string[])[]) {
	const groups = await api.get<{ id: string; name: string }[]>("/tokens/permission_groups");
	return names.map((name) => {
		const either = typeof name === "string" ? [name] : name;
		const group = either.map((one) => groups.find((it) => it.name === one)).find(Boolean);
		if (!group)
			throw new FixFirst(`Cloudflare offers no "${either[0]}" permission in this account`);
		return { id: group.id };
	});
}

/**
 * A token of this name, made anew: one an earlier try made, whose value was
 * never kept, goes first, so no token is left that nothing holds. One it
 * didn't make, it leaves, and stops: it may be another deployment's.
 */
export async function freshToken(
	{ api, made, save }: Pick<StepContext, "api" | "made" | "save">,
	name: string,
	policies: unknown[],
) {
	const tokens = await api.all<{ id: string; name: string }>("/tokens");
	const found = tokens.filter((one) => one.name === name);
	if (found.length > 0 && !made.tokensBegun?.includes(name))
		throw new FixFirst(
			`This account already has a token named ${name}, which Plovent didn't make here: delete or rename it, then try again`,
		);
	for (const token of found) await api.delete(`/tokens/${token.id}`);
	if (!made.tokensBegun?.includes(name)) {
		made.tokensBegun = [...(made.tokensBegun ?? []), name];
		await save();
	}
	return api.post<{ id: string; value: string }>("/tokens", { name, policies });
}

/**
 * The tables token's policies: it writes the tables (the sinks, compaction)
 * and reads them (Basin SQL), as the dashboard's R2 Admin Read & Write does.
 */
export const tablesPolicies = async (api: Rest) => [
	{
		effect: "allow",
		resources: { [`com.cloudflare.api.account.${api.accountId}`]: "*" },
		permission_groups: await groupsNamed(api, [
			["Basin Catalog Write", "Workers R2 Data Catalog Write"],
			"Workers R2 Storage Write",
			["Basin SQL Read", "Workers R2 SQL Read"],
		]),
	},
];

async function tokens({ api, install, made, kept, mayMakeTokens, save }: StepContext) {
	if (!mayMakeTokens)
		throw new NeedsYou("Cloudflare asks you to let Plovent make the deployment's tokens");
	const parts = partsOf(install.name);
	if (!kept.tablesToken) {
		const token = await freshToken(
			{ api, made, save },
			parts.tablesToken,
			await tablesPolicies(api),
		);
		kept.tablesToken = token.value;
		made.tablesTokenId = token.id;
		await save();
	}
	if (!kept.analyticsToken && !made.analyticsNote) {
		// The health check's count of rows Pipelines dropped, and the AI bots
		// report's read of the account's zones: without it, both go on without.
		try {
			const policies = await analyticsPolicies(api);
			let token: { id: string; value: string };
			try {
				token = await freshToken({ api, made, save }, parts.analyticsToken, policies);
			} catch (error) {
				// The zones' refused (an OAuth grant caps a token at its scopes): the account's alone.
				if (policies.length === 1 || (error instanceof ApiError && error.passing)) throw error;
				made.analyticsZonesNote = error instanceof Error ? error.message : String(error);
				token = await freshToken({ api, made, save }, parts.analyticsToken, policies.slice(0, 1));
			}
			kept.analyticsToken = token.value;
			made.analyticsTokenId = token.id;
		} catch (error) {
			if (error instanceof ApiError && error.passing) throw error;
			made.analyticsNote = error instanceof Error ? error.message : String(error);
		}
		await save();
	}
}

/**
 * The analytics token's policies: Account Analytics Read on the account,
 * which the health check reads Pipelines' drops with; and Analytics Read on
 * every zone of the account (developers.cloudflare.com/fundamentals/api/
 * how-to/create-via-api, the account's zones nested under it), which the AI
 * bots report reads its projects' zones with (API.md §5.49). The zones'
 * alone are left off where Cloudflare offers no zone Analytics Read group.
 */
export async function analyticsPolicies(api: Rest) {
	const accountId = `com.cloudflare.api.account.${api.accountId}`;
	const [account] = await groupsNamed(api, ["Account Analytics Read"]);
	const policies: Array<{
		effect: "allow";
		resources: Record<string, unknown>;
		permission_groups: { id: string }[];
	}> = [
		{
			effect: "allow",
			resources: { [accountId]: "*" },
			permission_groups: [account as { id: string }],
		},
	];
	try {
		const zones = await groupsNamed(api, [["Analytics Read", "Zone Analytics Read"]]);
		policies.push({
			effect: "allow",
			resources: { [accountId]: { "com.cloudflare.api.account.zone.*": "*" } },
			permission_groups: zones,
		});
	} catch (error) {
		if (!(error instanceof FixFirst)) throw error;
	}
	return policies;
}

const ROLL_SECONDS = 300;
const ROW_GROUP_BYTES = 256 * 1024 * 1024;

/** The id of what a Pipelines list holds by this name, or null. */
export async function idNamed(api: Rest, kind: "streams" | "sinks" | "pipelines", name: string) {
	const found = await api.get<{ id: string; name: string }[]>(
		`/pipelines/v1/${kind}?name=${encodeURIComponent(name)}&per_page=100`,
	);
	return found.find((one) => one.name === name)?.id ?? null;
}

/** A table's sink, which makes its table at its first write. */
async function makeSink(
	api: Rest,
	table: ReleaseTable,
	name: string,
	bucket: string,
	token: string,
) {
	try {
		const sink = await api.post<{ id: string }>("/pipelines/v1/sinks", {
			name,
			type: "r2_data_catalog",
			format: { type: "parquet", compression: "zstd", row_group_bytes: ROW_GROUP_BYTES },
			config: {
				account_id: api.accountId,
				bucket,
				namespace: table.namespace,
				table_name: table.table,
				token,
				rolling_policy: { interval_seconds: ROLL_SECONDS },
			},
		});
		return sink.id;
	} catch (error) {
		// A table made since it looked: looked at again on the next try.
		if (error instanceof ApiError && error.codes.includes(EXISTING_TABLE))
			throw new NotYet(`${bucket} has just been given a table ${table.table}`);
		throw error;
	}
}

/** Pipelines' code for a sink to a catalog table that is there already. */
const EXISTING_TABLE = 1012;

export async function tables(context: StepContext) {
	const { api, install, release, made, save, fetch } = context;
	const parts = partsOf(install.name);
	// Asked for only where a sink is made: an update whose tables are all there makes none.
	const tablesToken = async () => {
		await context.tablesToken?.();
		if (!context.kept.tablesToken) throw new NeedsYou("The tables' token isn't made yet");
		return context.kept.tablesToken;
	};
	if (!made.maintained) {
		const token = await tablesToken();
		// Before any table exists, so each is made compacted, its old snapshots expiring
		// (scripts/provision.ts says why for both).
		await api.post(`/basin-catalog/${parts.bucket}/credential`, { token });
		await api.post(`/basin-catalog/${parts.bucket}/maintenance-configs`, {
			compaction: { state: "enabled", target_size_mb: "128" },
			snapshot_expiration: { state: "enabled", max_snapshot_age: "7d", min_snapshots_to_keep: 1 },
		});
		made.maintained = true;
		await save();
	}
	let catalog: Awaited<ReturnType<typeof catalogOf>> | undefined;
	for (const table of release.tables) {
		const names = tablePartsOf(install.name, table);
		if (!made.streams[table.binding]) {
			made.streams[table.binding] =
				(await idNamed(api, "streams", names.stream)) ??
				(
					await api.post<{ id: string }>("/pipelines/v1/streams", {
						name: names.stream,
						format: { type: "json" },
						// Records arrive through the Worker's binding alone.
						http: { enabled: false, authentication: true },
						worker_binding: { enabled: true },
						schema: { fields: table.fields },
					})
				).id;
			await save();
		}
		if (!made.sinks[table.binding]) {
			let sink = await idNamed(api, "sinks", names.sink);
			if (!sink) {
				const token = await tablesToken();
				catalog ??= await catalogOf(rest(token, api.accountId, fetch), parts.bucket);
				const found = await catalog.find(table.namespace, table.table);
				// Set aside and never moved back: by this install's own try that stopped before its
				// sink was made, or by an install before it that stopped there and was removed or
				// forgotten, which noted it nowhere this one reads. Either way the kept table still.
				const aside = await catalog.find(table.namespace, asideOf(table.table));
				// Both: the one can't be moved aside over the other, and which to keep is no one's to
				// choose but theirs, said before anything moves.
				if (found && aside)
					throw new FixFirst(
						`${parts.bucket} holds both ${table.table} and ${asideOf(table.table)}: delete the one you don't want, then try again`,
					);
				// One of that name Pipelines didn't make, or of other columns' types, is not it: left alone.
				const waiting =
					aside !== null &&
					(made.keeping?.includes(table.binding) === true || notOurs(table, aside) === null);
				if (found) {
					const why = notOurs(table, found);
					if (why)
						throw new FixFirst(
							`${parts.bucket} already holds a table ${table.namespace}.${table.table} Plovent can't take over (${why}): move or delete it, then try again`,
						);
					await catalog.widen(table, found);
					if (!made.keeping?.includes(table.binding))
						made.keeping = [...(made.keeping ?? []), table.binding];
					await save();
					await catalog.rename(table.namespace, table.table, asideOf(table.table));
				} else if (aside && waiting) {
					// Where it waits: given the release's columns, and moved back once its sink is made.
					await catalog.widen({ ...table, table: asideOf(table.table) }, aside);
					if (!made.keeping?.includes(table.binding))
						made.keeping = [...(made.keeping ?? []), table.binding];
					await save();
				}
				sink = await makeSink(api, table, names.sink, parts.bucket, token);
			}
			made.sinks[table.binding] = sink;
			await save();
		}
		// Back before the sink's first write, which waits on its pipeline and the Workers.
		if (made.keeping?.includes(table.binding)) {
			catalog ??= await catalogOf(rest(await tablesToken(), api.accountId, fetch), parts.bucket);
			if (await catalog.find(table.namespace, asideOf(table.table))) {
				if (await catalog.find(table.namespace, table.table))
					throw new FixFirst(
						`${parts.bucket} holds both ${table.table} and ${asideOf(table.table)}: delete the one you don't want, then try again`,
					);
				await catalog.rename(table.namespace, asideOf(table.table), table.table);
			}
			made.keeping = made.keeping.filter((one) => one !== table.binding);
			made.adopted = [...(made.adopted ?? []), table.table];
			await save();
		}
		if (!made.pipelines[table.binding]) {
			made.pipelines[table.binding] =
				(await idNamed(api, "pipelines", names.pipeline)) ??
				(
					await api.post<{ id: string }>("/pipelines/v1/pipelines", {
						name: names.pipeline,
						sql: pipelineSql(table, names.stream, names.sink),
					})
				).id;
			await save();
		}
	}
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const randomBytes = (count: number) => crypto.getRandomValues(new Uint8Array(count));
const hex = (count: number) =>
	Array.from(randomBytes(count), (byte) => byte.toString(16).padStart(2, "0")).join("");
const base64 = (count: number) => btoa(String.fromCharCode(...randomBytes(count)));

/** A project token: `phc_` and 32 letters and digits, as scripts/configure.ts writes one. */
export function projectToken() {
	// 248 is the largest multiple of 62 a byte holds: above it, a byte is drawn again.
	let token = "phc_";
	while (token.length < 36)
		for (const byte of randomBytes(32))
			if (byte < 248 && token.length < 36) token += LETTERS[byte % LETTERS.length];
	return token;
}

/** The edge Worker's own secrets (README, the deployment's secrets), each as it's made. */
export const EDGE_SECRETS: Readonly<Record<string, () => string>> = {
	ADMIN_TOKEN: () => hex(32),
	ERASURE_TOKEN: () => hex(32),
	ENCRYPTION_KEY: () => base64(32),
	MCP_STATE_SECRET: () => base64(32),
};
/** The edge Worker's secrets that are the tables token, which is made, not drawn. */
export const TABLES_SECRETS = ["R2_SQL_TOKEN", "R2_CATALOG_TOKEN"] as const;
/** The auth Worker's. */
export const AUTH_SECRETS: Readonly<Record<string, () => string>> = {
	BETTER_AUTH_SECRET: () => base64(32),
};

async function secrets({ kept, save }: StepContext) {
	kept.secrets ??= Object.fromEntries(
		Object.entries(EDGE_SECRETS).map(([name, make]) => [name, make()]),
	);
	kept.authSecret ??= AUTH_SECRETS.BETTER_AUTH_SECRET?.();
	kept.projectToken ??= projectToken();
	await save();
}

export interface Binding {
	type: string;
	name: string;
	[key: string]: unknown;
}

export interface Metadata {
	bindings?: Binding[];
	[key: string]: unknown;
}

/** What fills a release's placeholders for this install. */
export function fillOf(context: StepContext): Fill {
	const { api, install, made, kept } = context;
	const parts = partsOf(install.name);
	const where = placing(install.location);
	const subdomain = made.subdomain ?? "";
	return {
		name: parts.worker,
		authName: parts.auth,
		account: api.accountId,
		subdomain,
		url: `https://${parts.worker}.${subdomain}.workers.dev`,
		// The auth Worker answers at the deployment's own address, through its binding.
		authUrl: `https://${parts.worker}.${subdomain}.workers.dev`,
		bucket: parts.bucket,
		queue: parts.queue,
		datasetPrefix: parts.datasets,
		database: made.databaseId ?? "",
		databaseName: parts.database,
		projectToken: kept.projectToken ?? "",
		image: context.release.image,
		jurisdiction: where?.jurisdiction ?? "",
		locationHint: where?.hint ?? "",
		...Object.fromEntries(
			Object.entries(made.streams).map(([binding, id]) => [`stream:${binding}`, id]),
		),
	};
}

/** Each location hint as the privacy notice names its region (scripts/provision.ts). */
const REGIONS: Record<string, string> = {
	weur: "Western Europe",
	enam: "Eastern North America",
	apac: "Asia-Pacific",
	oc: "Oceania",
};

/**
 * Where the deployment keeps its data, as scripts/configure.ts sets it:
 * `JURISDICTION`, which keeps every Durable Object there, and
 * `DATA_LOCATION`, which the privacy notice says. Nothing where the person
 * chose Anywhere.
 */
export function whereKept(location: Location): Record<string, string> {
	const where = placing(location);
	const tables = where?.hint
		? `${REGIONS[where.hint] ?? where.hint} for the tables (R2 location hint ${where.hint}, best effort)`
		: null;
	const objects = where?.jurisdiction
		? `the ${where.jurisdiction.toUpperCase()} for everything else (Cloudflare's ${where.jurisdiction} jurisdiction for Durable Objects)`
		: null;
	const said =
		tables && objects
			? `${tables}, and ${objects}`
			: tables
				? `${tables}, and wherever Cloudflare places everything else`
				: null;
	return {
		...(where?.jurisdiction ? { JURISDICTION: where.jurisdiction } : {}),
		...(said ? { DATA_LOCATION: said } : {}),
	};
}

/** Cloudflare's content type for an asset, by its extension. */
const TYPES: Record<string, string> = {
	html: "text/html",
	css: "text/css",
	js: "application/javascript",
	mjs: "application/javascript",
	json: "application/json",
	svg: "image/svg+xml",
	png: "image/png",
	jpg: "image/jpeg",
	webp: "image/webp",
	ico: "image/x-icon",
	woff2: "font/woff2",
	txt: "text/plain",
	wasm: "application/wasm",
};
const typeOf = (path: string) =>
	TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";

/** A file's bytes in base64, a slice at a time, as one large spread would overflow the stack. */
async function base64Of(blob: Blob) {
	const bytes = new Uint8Array(await blob.arrayBuffer());
	let binary = "";
	for (let at = 0; at < bytes.length; at += 0x8000)
		binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	return btoa(binary);
}

/** A Worker's static files, sent as Cloudflare asks for those it hasn't: the upload's token. */
async function uploadAssets(
	{ api, store }: StepContext,
	script: string,
	files: readonly ReleaseAsset[],
) {
	const session = await api.post<{ jwt: string; buckets?: string[][] }>(
		`/workers/scripts/${script}/assets-upload-session`,
		{
			manifest: Object.fromEntries(
				files.map((file) => [file.name, { hash: file.hash, size: file.size }]),
			),
		},
	);
	let jwt = session.jwt;
	for (const bucket of session.buckets ?? []) {
		const form = new FormData();
		for (const hash of bucket) {
			const file = files.find((one) => one.hash === hash);
			if (!file) continue;
			const content = await base64Of(await store.file(file.key));
			form.append(hash, new File([content], hash, { type: typeOf(file.name) }));
		}
		const answer = await api.raw<{ jwt?: string } | null>(
			`${API}/accounts/${api.accountId}/workers/assets/upload?base64=true`,
			{ method: "POST", headers: { Authorization: `Bearer ${session.jwt}` }, body: form },
		);
		if (answer?.jwt) jwt = answer.jwt;
	}
	return jwt;
}

export interface UploadOptions {
	secrets: Record<string, string>;
	/** Plain values it is given besides its release's. */
	vars?: Record<string, string>;
	/** Bindings that stand in place of the release's of their names, or beside them: an update's kept values. */
	keep?: readonly Binding[];
	leave?: (binding: Binding) => boolean;
	tags?: string[];
}

/** One Worker's upload, as a form: its metadata filled, its secrets bound, `leave` bindings left out. */
export async function uploadOf(
	context: StepContext,
	bundle: WorkerBundle,
	script: string,
	options: UploadOptions & { annotations?: Record<string, string> },
) {
	const metadata = filled(bundle.metadata, fillOf(context)) as Metadata;
	const added = { ...options.vars, ...options.secrets };
	const kept = new Set((options.keep ?? []).map((binding) => binding.name));
	metadata.bindings = [
		...(metadata.bindings ?? []).filter(
			(binding) => !options.leave?.(binding) && !(binding.name in added) && !kept.has(binding.name),
		),
		...(options.keep ?? []).filter((binding) => !(binding.name in added)),
		...Object.entries(options.vars ?? {}).map(([name, text]) => ({
			type: "plain_text",
			name,
			text,
		})),
		...Object.entries(options.secrets).map(([name, text]) => ({
			type: "secret_text",
			name,
			text,
		})),
	];
	if (options.tags) metadata.tags = options.tags;
	if (options.annotations) metadata.annotations = options.annotations;
	if (bundle.assets)
		metadata.assets = {
			jwt: await uploadAssets(context, script, bundle.assets.files),
			...(bundle.assets.config ? { config: bundle.assets.config } : {}),
		};
	const form = new FormData();
	form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
	for (const module of bundle.modules)
		form.append(
			module.name,
			new File([await context.store.file(module.key)], module.name, {
				type: module.type ?? "application/javascript+module",
			}),
		);
	return { metadata, form };
}

/** Sends a Worker's upload, which streams made a minute ago may not take yet. */
export async function sent<T>(send: () => Promise<T>) {
	try {
		return await send();
	} catch (error) {
		// Streams made a minute ago can't be bound yet: Cloudflare says so, then takes them.
		if (error instanceof ApiError && /pipeline binding error/iu.test(error.message))
			throw new NotYet("Cloudflare is still setting up the tables' streams");
		throw error;
	}
}

/** Uploads one Worker whole, deployed at once. */
export async function upload(
	context: StepContext,
	bundle: WorkerBundle,
	script: string,
	options: UploadOptions,
) {
	const { metadata, form } = await uploadOf(context, bundle, script, options);
	await sent(() =>
		context.api.form(
			"PUT",
			`/workers/scripts/${script}?excludeScript=true&bindings_inherit=strict`,
			form,
		),
	);
	return metadata;
}

/** Sets the edge Worker's schedules to its release's, where it has any to set. */
export async function schedule({ api, install, release }: StepContext) {
	if (!release.crons) return;
	await api.put(
		`/workers/scripts/${partsOf(install.name).worker}/schedules`,
		release.crons.map((cron) => ({ cron })),
	);
}

/**
 * The urgent queue's consumer, as its wrangler config says: 25 at a time,
 * delivered without waiting to fill, retried as the ingest queue's are, into
 * the same dead letters.
 */
export const URGENT_CONSUMER = (parts: { ingestDeadLetters: string }) => ({
	dead_letter_queue: parts.ingestDeadLetters,
	settings: { batch_size: 25, max_retries: 20, max_wait_time_ms: 0 },
});

/**
 * A dead-letter queue's consumer, ingest's and the destinations' alike, as
 * the wrangler config says: what it takes is kept in the bucket and sent
 * again by the hourly cron, retried where the bucket won't take one; and an
 * hour on (`retry_delay`) where the Worker never answered for a batch at
 * all, as at once its hundred retries would be spent in minutes and the
 * batch gone, there being no queue behind this one.
 */
export const DEAD_LETTERS_CONSUMER = {
	dead_letter_queue: null,
	settings: { batch_size: 100, max_retries: 100, max_wait_time_ms: 5000, retry_delay: 3600 },
};

/**
 * Registers a Worker as a queue's consumer, where it isn't already. One
 * there is left as it was set, unless `reset`: then one whose dead letters
 * or retries differ from `options` is set as they say, as a deployment made
 * before a release changed them needs.
 */
export async function consume(
	api: Rest,
	queueId: string | undefined,
	script: string,
	options: {
		dead_letter_queue: string | null;
		settings: {
			batch_size: number;
			max_retries: number;
			max_wait_time_ms: number;
			/** Seconds before a batch the Worker never answered for is sent again. */
			retry_delay?: number;
		};
	},
	reset = false,
) {
	if (!queueId) throw new Error("Its queues aren't made yet");
	const consumers = await api.get<
		{
			consumer_id: string;
			script?: string;
			script_name?: string;
			dead_letter_queue?: string | null;
			settings?: Partial<Record<keyof typeof options.settings, number>>;
		}[]
	>(`/queues/${queueId}/consumers`);
	const body = { type: "worker", script_name: script, ...options };
	const mine = consumers.find((one) => (one.script ?? one.script_name) === script);
	if (!mine) await api.post(`/queues/${queueId}/consumers`, body);
	else if (
		reset &&
		((mine.dead_letter_queue ?? null) !== options.dead_letter_queue ||
			Object.entries(options.settings).some(
				([setting, value]) => mine.settings?.[setting as keyof typeof options.settings] !== value,
			))
	)
		await api.put(`/queues/${queueId}/consumers/${mine.consumer_id}`, body);
}

export async function consumeEvaluations({ api, install, made }: StepContext) {
	if (made.evaluationsQueueId)
		await consume(
			api,
			made.evaluationsQueueId,
			partsOf(install.name).worker,
			{
				dead_letter_queue: null,
				settings: { batch_size: 100, max_retries: 3, max_wait_time_ms: 2000 },
			},
			true,
		);
}

/**
 * The destinations queue's consumers, as its wrangler config says: its dead
 * letters' first, which the Worker keeps in the bucket and the hourly cron
 * queues again (destination-dead-letters.ts), then its own, retried five
 * times and naming them, so it never names a queue that takes nothing, or
 * isn't there: Cloudflare refuses a consumer one that isn't. The dead-letter
 * queue is `queue`'s to make; where the queues were made before it was, it
 * is made here. A deployment's consumer from before it, retried three times
 * with no dead letters, is set again, as is a dead letters' consumer from
 * before it waited an hour between tries.
 */
export async function consumeDestinations({ api, install, made, save }: StepContext) {
	const parts = partsOf(install.name);
	if (!made.destinationsDeadLettersId) {
		made.destinationsDeadLettersId = await queueNamed(
			api,
			parts.destinationsDeadLetters,
			install.location,
			{ message_retention_period: DEAD_LETTERS_KEPT_S },
		);
		await save();
	}
	await consume(api, made.destinationsDeadLettersId, parts.worker, DEAD_LETTERS_CONSUMER, true);
	await consume(
		api,
		made.queueId,
		parts.worker,
		{
			dead_letter_queue: parts.destinationsDeadLetters,
			settings: { batch_size: 100, max_retries: 5, max_wait_time_ms: 2000 },
		},
		true,
	);
}

async function workers(context: StepContext) {
	const { api, install, release, made, kept, save } = context;
	const parts = partsOf(install.name);
	if (!made.subdomain) {
		const subdomain = await api.find<{ subdomain: string }>("/workers/subdomain");
		if (!subdomain)
			throw new FixFirst(
				"This account has no workers.dev subdomain yet: choose one in the dashboard (Workers & Pages), then try again",
			);
		made.subdomain = subdomain.subdomain;
		await save();
	}
	const own = kept.secrets;
	if (!own || !kept.authSecret || !kept.tablesToken) throw new Error("Its secrets aren't made yet");
	const secretsOfEdge = {
		...own,
		R2_SQL_TOKEN: kept.tablesToken,
		R2_CATALOG_TOKEN: kept.tablesToken,
		...(kept.analyticsToken ? { ACCOUNT_ANALYTICS_TOKEN: kept.analyticsToken } : {}),
	};
	const vars = whereKept(install.location);
	const bindsAuth = (binding: Binding) =>
		binding.type === "service" && binding.service === parts.auth;
	// The two bind each other: the edge Worker first without auth, then auth, then the edge again.
	if (!made.edge && !made.auth) {
		await upload(context, release.edge, parts.worker, {
			secrets: secretsOfEdge,
			vars,
			leave: bindsAuth,
			tags: [DEPLOYMENT_TAG, releaseTag(release.version)],
		});
		made.edge = true;
		await save();
	}
	if (!made.auth) {
		await upload(context, release.auth, parts.auth, {
			secrets: { BETTER_AUTH_SECRET: kept.authSecret },
		});
		made.auth = true;
		await save();
	}
	let metadata: Metadata | null = null;
	if (!made.linked) {
		metadata = await upload(context, release.edge, parts.worker, {
			secrets: secretsOfEdge,
			vars,
			tags: [DEPLOYMENT_TAG, releaseTag(release.version)],
		});
		made.linked = true;
		await save();
	}
	metadata ??= filled(release.edge.metadata, fillOf(context)) as Metadata;
	for (const binding of metadata.bindings ?? []) {
		if (binding.type !== "workflow" || typeof binding.workflow_name !== "string") continue;
		if (made.workflows.includes(binding.workflow_name)) continue;
		await api.put(`/workflows/${binding.workflow_name}`, {
			script_name: parts.worker,
			class_name: binding.class_name,
		});
		made.workflows.push(binding.workflow_name);
		await save();
	}
	// The edge Worker consumes the queues, as its wrangler config says: ingest's
	// waiting a second to fill a batch, retried 20 times, then kept as a dead letter.
	if (!made.ingestConsumer) {
		await consume(api, made.ingestQueueId, parts.worker, {
			dead_letter_queue: parts.ingestDeadLetters,
			settings: { batch_size: 100, max_retries: 20, max_wait_time_ms: 1000 },
		});
		made.ingestConsumer = true;
		await save();
	}
	// Its exceptions', 25 at a time and delivered without waiting, into the same dead letters.
	if (!made.urgentConsumer && made.urgentQueueId) {
		await consume(api, made.urgentQueueId, parts.worker, URGENT_CONSUMER(parts));
		made.urgentConsumer = true;
		await save();
	}
	// Its dead letters kept in the bucket and sent again by the hourly cron (dead-letters.ts).
	if (!made.deadLettersConsumer) {
		await consume(api, made.deadLettersId, parts.worker, DEAD_LETTERS_CONSUMER, true);
		made.deadLettersConsumer = true;
		await save();
	}
	if (!made.consumer) {
		await consumeEvaluations(context);
		await consumeDestinations(context);
		made.consumer = true;
		await save();
	}
	if (!made.routes) {
		for (const script of [parts.worker, parts.auth])
			await api.post(`/workers/scripts/${script}/subdomain`, {
				enabled: true,
				previews_enabled: false,
			});
		made.routes = true;
		await save();
	}
	// The hourly sweep: dead letters sent again, health and usage kept (apps/edge-self's cron).
	await schedule(context);
	await tag(context, "worker", workerTagged(parts.worker));
	await tag(context, "auth", workerTagged(parts.auth));
}

export async function daily({ api, install, release, made, save }: StepContext) {
	const parts = partsOf(install.name);
	if (!made.namespaceId) {
		const namespaces = await api.get<{ id: string; script?: string; class?: string }[]>(
			"/workers/durable_objects/namespaces?per_page=1000",
		);
		const namespace = namespaces.find(
			(one) => one.script === parts.worker && one.class === release.daily.className,
		);
		if (!namespace) throw new NotYet("The daily job's Durable Object isn't there yet");
		made.namespaceId = namespace.id;
		await save();
	}
	if (!made.applicationId) {
		const applications = await api.get<{ id: string; name: string }[]>("/containers/applications");
		made.applicationId =
			applications.find((one) => one.name === parts.application)?.id ??
			(
				await api.post<{ id: string }>("/containers/applications", {
					name: parts.application,
					scheduling_policy: "default",
					configuration: { image: release.image, instance_type: release.daily.instanceType },
					instances: 0,
					max_instances: 1,
					constraints: { tiers: [1, 2] },
					durable_objects: { namespace_id: made.namespaceId },
					rollout_active_grace_period: 0,
				})
			).id;
		await save();
	}
}

/**
 * The one token the deployment keeps, for its own updates: it can redeploy
 * its two Workers and nothing else (Individual Workers Editor). Cloudflare
 * doesn't say how a token names one Worker; this is the form its R2 tokens
 * take, untried. Where it is refused, the install goes on without it, and
 * updates are deployed with a token of the person's own.
 */
async function updates({ api, install, made, kept, save }: StepContext) {
	if (made.updatesNote || (made.updateTokenId && made.updateBound)) return;
	const parts = partsOf(install.name);
	try {
		// Made once: a try that stopped with it made and not yet the Worker's goes on to hand it over.
		if (!made.updateTokenId || !kept.updateToken) {
			// A Worker is named in a policy by its tag, under the account: flat, or by
			// name, Cloudflare answers with a server error or a token that opens nothing.
			const scripts = await api.get<{ id: string; tag: string }[]>("/workers/scripts");
			const tags = scripts
				.filter((one) => one.id === parts.worker || one.id === parts.auth)
				.map((one) => [`com.cloudflare.edge.worker.script.${one.tag}`, "*"]);
			const token = await freshToken({ api, made, save }, parts.token, [
				{
					effect: "allow",
					resources: {
						[`com.cloudflare.api.account.${api.accountId}`]: Object.fromEntries(tags),
					},
					permission_groups: await groupsNamed(api, ["Individual Workers Editor"]),
				},
			]);
			kept.updateToken = token.value;
			made.updateTokenId = token.id;
			await save();
		}
		await api.patch(`/workers/scripts/${parts.worker}/secrets-bulk`, {
			secrets: {
				UPDATE_TOKEN: { name: "UPDATE_TOKEN", type: "secret_text", text: kept.updateToken },
			},
		});
		// Noted only once the Worker has it: Cloudflare busy just then, the step is tried again,
		// and a token noted as made would have ended it there, made and never the Worker's.
		made.updateBound = true;
	} catch (error) {
		if (error instanceof ApiError && error.passing) throw error;
		made.updatesNote = error instanceof Error ? error.message : String(error);
	}
	await save();
}

/** The quick checks of scripts/smoke.ts, those a new deployment can pass. */
export async function checks(context: StepContext) {
	const fill = fillOf(context);
	// Called on its own: Workers' fetch refuses to be called as another object's method.
	const { fetch } = context;
	const ask = async (url: string) => {
		try {
			return await fetch(url, { redirect: "manual" });
		} catch {
			return null;
		}
	};
	const openapi = await ask(`${fill.url}/v0/openapi.json`);
	if (openapi?.status !== 200) throw new NotYet("It doesn't answer yet");
	const api = await ask(`${fill.url}/v0`);
	if (api?.status !== 401) throw new NotYet("Its API doesn't ask for a token yet");
	const keys = await ask(`${fill.authUrl}/api/auth/jwks`);
	if (keys?.status !== 200) throw new NotYet("Its sign-in doesn't answer yet");
}

export const STEPS: Record<StepId, (context: StepContext) => Promise<void>> = {
	bucket,
	queue,
	tokens,
	tables,
	secrets,
	workers,
	daily,
	updates,
	checks,
};
