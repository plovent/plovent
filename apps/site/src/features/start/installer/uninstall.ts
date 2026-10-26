/**
 * Uninstalling: what an install made, found by the names it gave it and
 * removed in about the reverse of the order it was made. Only exact names
 * are matched, never a prefix, so nothing else in the account is touched.
 * The data, the bucket with its tables and recordings and auth's database
 * with its accounts, goes only when asked. Each removal can be run again:
 * what is already gone is passed over.
 */

import { partsOf, tablePartsOf } from "../install.ts";
import { ApiError, type Rest } from "./rest.ts";
import { s3Call, s3Of } from "./s3.ts";
import { groupsNamed, idNamed } from "./steps.ts";

export interface Uninstall {
	name: string;
	/** The release's tables, whose streams, sinks and pipelines bear the deployment's name. */
	tables: readonly { namespace: string; table: string }[];
	/** Whether the bucket and the database go too. */
	data: boolean;
	fetch?: typeof fetch;
}

/** Removes a deployment; what it removed, in words. */
export async function uninstall(
	api: Rest,
	{ name, tables, data, fetch: fetcher = fetch }: Uninstall,
): Promise<string[]> {
	const parts = partsOf(name);
	const removed: string[] = [];
	const remove = async (what: string, path: string, method: "DELETE" | "POST" = "DELETE") => {
		try {
			await (method === "DELETE" ? api.delete(path) : api.post(path));
			removed.push(what);
		} catch (error) {
			if (!(error instanceof ApiError && error.missing)) throw error;
		}
	};

	// What runs first: the daily job, the Workflows, the queue's consumer, then
	// the Workers, whose Durable Objects and routes go with them. Cloudflare
	// won't delete a consuming Worker, even forced, nor a queue a Worker binds.
	const applications = await api.get<{ id: string; name: string }[]>("/containers/applications");
	for (const application of applications.filter((one) => one.name === parts.application))
		await remove(
			`container application ${application.name}`,
			`/containers/applications/${application.id}`,
		);
	const workflows =
		await api.get<{ name: string; script_name?: string }[]>("/workflows?per_page=100");
	for (const workflow of workflows.filter((one) => one.script_name === parts.worker))
		await remove(`workflow ${workflow.name}`, `/workflows/${workflow.name}`);
	const queues = await api.get<{ queue_id: string; queue_name: string }[]>(
		`/queues?name=${encodeURIComponent(parts.queue)}`,
	);
	const queue = queues.find((one) => one.queue_name === parts.queue);
	if (queue) {
		const consumers = await api.get<{ consumer_id: string; script?: string }[]>(
			`/queues/${queue.queue_id}/consumers`,
		);
		for (const consumer of consumers.filter((one) => one.script === parts.worker))
			await remove(
				`queue consumer ${consumer.script}`,
				`/queues/${queue.queue_id}/consumers/${consumer.consumer_id}`,
			);
	}
	for (const script of [parts.auth, parts.worker])
		await remove(`Worker ${script}`, `/workers/scripts/${script}?force=true`);
	if (queue) await remove(`queue ${queue.queue_name}`, `/queues/${queue.queue_id}`);

	// The tables' pipelines, then what they read and write.
	for (const kind of ["pipelines", "sinks", "streams"] as const)
		for (const { table } of tables) {
			const named = tablePartsOf(name, table);
			const thing =
				kind === "pipelines" ? named.pipeline : kind === "sinks" ? named.sink : named.stream;
			const id = await idNamed(api, kind, thing);
			if (id) await remove(`${kind.slice(0, -1)} ${thing}`, `/pipelines/v1/${kind}/${id}`);
		}

	const named = new Set([parts.tablesToken, parts.analyticsToken, parts.token]);
	const tokens = await api.get<{ id: string; name: string }[]>("/tokens?per_page=50");
	for (const token of tokens.filter((one) => named.has(one.name)))
		await remove(`token ${token.name}`, `/tokens/${token.id}`);

	if (!data) return removed;

	const databases = await api.get<{ uuid: string; name: string }[]>(
		`/d1/database?name=${encodeURIComponent(parts.database)}`,
	);
	for (const database of databases.filter((one) => one.name === parts.database))
		await remove(`database ${database.name}`, `/d1/database/${database.uuid}`);

	// A bucket goes only empty, and its catalog before it: its tables first, as a
	// disabled catalog keeps them, and a bucket of the same name made later would
	// find them there, pointing at nothing, and no sink could write to them.
	// Cloudflare keeps a disabled catalog's record, inactive, and says yes to disabling it again.
	const catalog = await api.find<{ status: string }>(`/basin-catalog/${parts.bucket}`);
	if (catalog?.status === "active") {
		await dropTables(api, parts.bucket, tables);
		await remove(`catalog of ${parts.bucket}`, `/basin-catalog/${parts.bucket}/disable`, "POST");
	}
	for (;;) {
		let objects: { key: string }[];
		try {
			objects = await api.get(`/r2/buckets/${parts.bucket}/objects?per_page=1000`);
		} catch (error) {
			if (error instanceof ApiError && error.missing) break;
			throw error;
		}
		if (objects.length === 0) break;
		for (const { key } of objects)
			await remove(
				`object ${key}`,
				`/r2/buckets/${parts.bucket}/objects/${key.split("/").map(encodeURIComponent).join("/")}`,
			);
	}
	if (await api.find(`/r2/buckets/${parts.bucket}`)) {
		await abortUploads(api, parts.bucket, fetcher);
		await remove(`bucket ${parts.bucket}`, `/r2/buckets/${parts.bucket}`);
	}
	return removed.filter((what) => !what.startsWith("object "));
}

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
	const namespaces = new Set(tables.map((one) => one.namespace));
	for (const { namespace, table } of tables)
		// The catalog leaves the files whatever purgeRequested says; emptying the bucket takes them.
		await drop(
			`${root}/${encodeURIComponent(namespace)}/tables/${encodeURIComponent(table)}?purgeRequested=true`,
		);
	for (const namespace of namespaces) {
		const path = `${root}/${encodeURIComponent(namespace)}`;
		const left = await api
			.catalog<{ identifiers?: unknown[] }>("GET", `${path}/tables`)
			.catch((error: unknown) => {
				if (error instanceof ApiError && error.missing) return null;
				throw error;
			});
		if (left && !left.identifiers?.length) await drop(path);
	}
}
