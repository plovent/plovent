/**
 * Uninstalling: what an install made, found by the names it gave it and
 * removed in about the reverse of the order it was made. Only exact names
 * are matched, never a prefix, so nothing else in the account is touched.
 * The data, the bucket with its tables and recordings and auth's database
 * with its accounts, goes only when asked. Each removal can be run again:
 * what is already gone is passed over. A piece's tags are cleared just
 * before it goes, as they'd outlive it (tags.ts).
 */

import { stopCapture, type ZoneCall } from "./capture.ts";
import { isTableStream, partsOf, tablePartsOf } from "../install.ts";
import { ApiError, type Rest } from "./rest.ts";
import { s3Call, s3Of } from "./s3.ts";
import { groupsNamed, idNamed, type StepContext, WaitUntil } from "./steps.ts";
import { bucketTagged, clearTags, databaseTagged, queueTagged, workerTagged } from "./tags.ts";

export interface Uninstall {
	name: string;
	/**
	 * The release's tables, whose streams, sinks and pipelines bear the
	 * deployment's name and their columns' mark (install.ts).
	 */
	tables: readonly {
		namespace: string;
		table: string;
		fields: readonly { name: string; type: string; required?: boolean }[];
	}[];
	/** Whether the bucket and the database go too. */
	data: boolean;
	/** Where not all of a deployment goes: only these parts of it (an install's, `Scope`). */
	only?: Scope;
	/**
	 * Where it runs a turn at a time, as an install's object does: the most of
	 * a bucket's objects one turn deletes, a call each. Past it, it says to go
	 * on in the next turn (`WaitUntil`), which begins again with what is left.
	 */
	aTurn?: number;
	fetch?: typeof fetch;
	/** Calls under `/zones`, where the grant may: the routes serving its capture from a domain go too. */
	zones?: ZoneCall;
}

/**
 * The parts of a deployment an install got to, which removing it takes:
 * each found by its name, as the install found the names free when it began,
 * but tokens only by the names it began making, as it couldn't look for
 * tokens then. The bucket and database go only where it made them.
 */
export interface Scope {
	bucket: boolean;
	queue: boolean;
	database: boolean;
	tokens: readonly string[];
	tables: boolean;
	workers: boolean;
	daily: boolean;
}

/**
 * The most of a bucket's objects a turn of a removal deletes: each is a call
 * to Cloudflare, and a turn may make only so many, so a bucket of any size is
 * emptied over as many turns as it takes, none of them a failed try.
 */
export const EMPTIED_A_TURN = 500;

/** Removes a deployment; what it removed, in words. */
export async function uninstall(
	api: Rest,
	{ name, tables, data, only, aTurn, fetch: fetcher = fetch, zones }: Uninstall,
): Promise<string[]> {
	const parts = partsOf(name);
	const takes = (part: Exclude<keyof Scope, "tokens">) => !only || only[part];
	const removed: string[] = [];
	const remove = async (what: string, path: string, method: "DELETE" | "POST" = "DELETE") => {
		try {
			await (method === "DELETE" ? api.delete(path) : api.post(path));
			removed.push(what);
		} catch (error) {
			if (!(error instanceof ApiError && error.missing)) throw error;
		}
	};

	// The streams its Worker writes to, whatever release's columns named them: found while it's there.
	const bound = takes("tables") ? await boundStreams(api, name) : [];

	// What runs first: the daily job, the Workflows, the queues' consumers, then
	// the Workers, whose Durable Objects and routes go with them. Cloudflare
	// won't delete a consuming Worker, even forced, nor a queue a Worker binds,
	// nor a dead-letter queue a consumer names: the queues go last, the ingest
	// queue before its dead letters.
	if (takes("daily")) {
		const applications = await api.get<{ id: string; name: string }[]>("/containers/applications");
		for (const application of applications.filter((one) => one.name === parts.application))
			await remove(
				`container application ${application.name}`,
				`/containers/applications/${application.id}`,
			);
	}
	if (takes("workers")) {
		const workflows =
			await api.get<{ name: string; script_name?: string }[]>("/workflows?per_page=100");
		for (const workflow of workflows.filter((one) => one.script_name === parts.worker))
			await remove(`workflow ${workflow.name}`, `/workflows/${workflow.name}`);
	}
	// A consumer is its Worker's, and goes with it even from a queue that stays.
	const queues: { queue_id: string; queue_name: string }[] = [];
	const queueNames = [
		parts.ingestQueue,
		parts.urgentQueue,
		parts.ingestDeadLetters,
		parts.queue,
		parts.destinationsDeadLetters,
	];
	for (const named of takes("queue") || takes("workers") ? queueNames : []) {
		const found = await api.get<{ queue_id: string; queue_name: string }[]>(
			`/queues?name=${encodeURIComponent(named)}`,
		);
		queues.push(...found.filter((one) => one.queue_name === named));
	}
	for (const queue of takes("workers") ? queues : []) {
		const consumers = await api.get<{ consumer_id: string; script?: string }[]>(
			`/queues/${queue.queue_id}/consumers`,
		);
		for (const consumer of consumers.filter((one) => one.script === parts.worker))
			await remove(
				`queue consumer ${consumer.script} of ${queue.queue_name}`,
				`/queues/${queue.queue_id}/consumers/${consumer.consumer_id}`,
			);
	}
	// What serves its capture from a domain, bound to it: a whole deployment's only, as no install makes it.
	if (!only) removed.push(...(await stopCapture({ api, zones }, name)));
	if (takes("workers"))
		for (const script of [parts.auth, parts.worker]) {
			await clearTags(api, workerTagged(script));
			await remove(`Worker ${script}`, `/workers/scripts/${script}?force=true`);
		}
	for (const queue of takes("queue") ? queues : []) {
		await clearTags(api, queueTagged(queue.queue_id));
		await remove(`queue ${queue.queue_name}`, `/queues/${queue.queue_id}`);
	}

	// The tables' pipelines, then what they read and write.
	const streams = new Set([...tables.map((table) => tablePartsOf(name, table).stream), ...bound]);
	for (const kind of takes("tables") ? (["pipelines", "sinks", "streams"] as const) : [])
		for (const stream of streams) {
			const thing =
				kind === "pipelines" ? `${stream}_pipeline` : kind === "sinks" ? `${stream}_sink` : stream;
			const id = await idNamed(api, kind, thing);
			if (id) await remove(`${kind.slice(0, -1)} ${thing}`, `/pipelines/v1/${kind}/${id}`);
		}

	const named = new Set(only?.tokens ?? [parts.tablesToken, parts.analyticsToken, parts.token]);
	if (named.size > 0) {
		const tokens = await api.all<{ id: string; name: string }>("/tokens");
		for (const token of tokens.filter((one) => named.has(one.name)))
			await remove(`token ${token.name}`, `/tokens/${token.id}`);
	}

	if (!data) return removed;

	if (takes("database")) {
		const databases = await api.get<{ uuid: string; name: string }[]>(
			`/d1/database?name=${encodeURIComponent(parts.database)}`,
		);
		for (const database of databases.filter((one) => one.name === parts.database)) {
			await clearTags(api, databaseTagged(database.uuid));
			await remove(`database ${database.name}`, `/d1/database/${database.uuid}`);
		}
	}
	if (!takes("bucket")) return removed;

	// A bucket goes only empty, and its catalog before it: its tables first, as a
	// disabled catalog keeps them, and a bucket of the same name made later would
	// find them there, pointing at nothing, and no sink could write to them.
	// Cloudflare keeps a disabled catalog's record, inactive, and says yes to disabling it again.
	const catalog = await api.find<{ status: string }>(`/basin-catalog/${parts.bucket}`);
	if (catalog?.status === "active") {
		await dropTables(api, parts.bucket, tables);
		await remove(`catalog of ${parts.bucket}`, `/basin-catalog/${parts.bucket}/disable`, "POST");
	}
	let emptied = 0;
	for (;;) {
		let objects: { key: string }[];
		try {
			objects = await api.get(`/r2/buckets/${parts.bucket}/objects?per_page=1000`);
		} catch (error) {
			if (error instanceof ApiError && error.missing) break;
			throw error;
		}
		if (objects.length === 0) break;
		for (const { key } of objects) {
			if (aTurn !== undefined && emptied >= aTurn)
				// At once: the next turn is as soon as the engine has one.
				throw new WaitUntil(`${parts.bucket} is being emptied`, 0);
			await remove(
				`object ${key}`,
				`/r2/buckets/${parts.bucket}/objects/${key.split("/").map(encodeURIComponent).join("/")}`,
			);
			emptied += 1;
		}
	}
	if (await api.find(`/r2/buckets/${parts.bucket}`)) {
		await abortUploads(api, parts.bucket, fetcher);
		await clearTags(api, bucketTagged(parts.bucket));
		await remove(`bucket ${parts.bucket}`, `/r2/buckets/${parts.bucket}`);
	}
	return removed.filter((what) => !what.startsWith("object "));
}

/**
 * The streams a deployment's Worker is bound to, by name, those named as an
 * install names its tables': a deployment on an older release has streams
 * of other columns than this one's.
 */
async function boundStreams(api: Rest, name: string) {
	const settings = await api.find<{
		bindings?: { type: string; pipeline?: string; stream?: string }[];
	}>(`/workers/scripts/${partsOf(name).worker}/settings`);
	const ids = new Set(
		(settings?.bindings ?? [])
			.filter((binding) => binding.type === "pipelines")
			.map((binding) => binding.pipeline ?? binding.stream),
	);
	if (ids.size === 0) return [];
	const streams = await api.get<{ id: string; name: string }[]>(
		"/pipelines/v1/streams?per_page=100",
	);
	return streams
		.filter((one) => ids.has(one.id) && isTableStream(one.name, name))
		.map((one) => one.name);
}

/**
 * Removing a whole deployment, as the person asks from its account: every
 * part of it by its names, its data too where they said. Run as an
 * install's steps are (engine.ts), so it's tried again where Cloudflare was
 * busy and waits on the person where their sign-in lapsed.
 */
export const REMOVE_STEPS = {
	remove: async ({ api, install, release, made, fetch }: StepContext) => {
		await uninstall(api, {
			name: install.name,
			tables: release.tables,
			data: made.removal?.data === true,
			aTurn: EMPTIED_A_TURN,
			fetch,
			// The routes serving its capture from a domain, where the removal's consent let it read them.
			zones: api.zone,
		});
	},
} satisfies Record<string, (context: StepContext) => Promise<void>>;

/**
 * Aborts the uploads a sink left half done: no listing of objects shows them,
 * but the bucket can't be deleted while they wait, and only R2's S3 API ends
 * them. Done with a token of its own, for this bucket alone, gone after.
 */
async function abortUploads(api: Rest, bucket: string, fetcher: typeof fetch) {
	const uploads = await api.get<{ key: string; uploadId: string }[]>(
		`/r2/buckets/${bucket}/uploads`,
	);
	if (uploads.length === 0) return;
	const token = await api.post<{ id: string; value: string }>("/tokens", {
		name: `${bucket}-uninstall`,
		expires_on: new Date(Date.now() + 15 * 60_000).toISOString().replace(/\.\d{3}/u, ""),
		policies: [
			{
				effect: "allow",
				resources: { [`com.cloudflare.edge.r2.bucket.${api.accountId}_default_${bucket}`]: "*" },
				permission_groups: await groupsNamed(api, ["Workers R2 Storage Bucket Item Write"]),
			},
		],
	});
	try {
		const s3 = await s3Of(token);
		for (const { key, uploadId } of uploads)
			// A token just made takes a few seconds to be taken.
			for (let tries = 0; ; tries++) {
				const response = await s3Call(
					s3,
					api.accountId,
					"DELETE",
					bucket,
					key,
					{ uploadId },
					fetcher,
				);
				if (response.ok || response.status === 404) break;
				if (response.status !== 401 || tries >= 10)
					throw new Error(`Aborting an upload in ${bucket} answered ${response.status}`);
				await new Promise((resolve) => setTimeout(resolve, 3000));
			}
	} finally {
		await api.delete(`/tokens/${token.id}`);
	}
}

/** Drops the release's tables from a bucket's catalog, and each namespace they leave empty. */
async function dropTables(api: Rest, bucket: string, tables: Uninstall["tables"]) {
	let config: { overrides?: { prefix?: string }; defaults?: { prefix?: string } };
	try {
		config = await api.catalog("GET", `/${bucket}/v1/config?warehouse=${api.accountId}_${bucket}`);
	} catch (error) {
		// No catalog, or none enabled: no tables to drop.
		if (error instanceof ApiError && !error.passing) return;
		throw error;
	}
	const prefix = config.overrides?.prefix ?? config.defaults?.prefix;
	const root = `/${bucket}/v1${prefix ? `/${prefix}` : ""}/namespaces`;
	const drop = async (path: string) => {
		try {
			await api.catalog("DELETE", path);
		} catch (error) {
			if (!(error instanceof ApiError && error.missing)) throw error;
		}
	};
	// Only tables it lists: dropping one that isn't there, the catalog refuses (403), not "not found".
	const listed = async (path: string) => {
		try {
			const left = await api.catalog<{ identifiers?: { name: string }[] }>("GET", `${path}/tables`);
			return new Set((left.identifiers ?? []).map((one) => one.name));
		} catch (error) {
			if (error instanceof ApiError && error.missing) return null;
			throw error;
		}
	};
	for (const namespace of new Set(tables.map((one) => one.namespace))) {
		const path = `${root}/${encodeURIComponent(namespace)}`;
		const present = await listed(path);
		if (!present) continue;
		for (const { table } of tables.filter((one) => one.namespace === namespace))
			if (present.has(table))
				// The catalog leaves the files whatever purgeRequested says; emptying the bucket takes them.
				await drop(`${path}/tables/${encodeURIComponent(table)}?purgeRequested=true`);
		if ((await listed(path))?.size === 0) await drop(path);
	}
}
