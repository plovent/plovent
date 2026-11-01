/**
 * What a lab run cost, from Cloudflare's own analytics for its window
 * (GraphQL Analytics API, its datasets' fields read by introspection on
 * 2026-10-29), priced at list price and split over the run's cells.
 *
 * - **Workers:** `workersInvocationsAdaptive`, `sum { requests cpuTimeUs }`
 *   by `scriptName`.
 * - **Durable Objects:** `durableObjectsInvocationsAdaptiveGroups`,
 *   `sum { requests }` by `namespaceId`; `durableObjectsPeriodicGroups`,
 *   `sum { duration rowsRead rowsWritten }` by `namespaceId`. `duration` is
 *   in GB-s, as billed: on 2026-10-29 it equalled `activeTime`
 *   (microseconds) at 128 MB an object, to the digit.
 * - **Queues:** `queueMessageOperationsAdaptiveGroups`,
 *   `sum { billableOperations }` by `queueId`.
 * - **Pipelines:** `pipelinesOperatorAdaptiveGroups` `sum { bytesIn }` and
 *   `pipelinesSinkAdaptiveGroups` `sum { uncompressedBytesWritten }`.
 * - **R2:** `r2OperationsAdaptiveGroups` `sum { requests }` by
 *   `actionType`, sorted into Class A and B by R2's pricing page.
 *
 * A run's arms share the lab Worker, its objects and its stream in one
 * window, so no figure names its arm. Each resource's cost is split over the
 * cells of the arms that use it (`LabResources`, every arm unless said),
 * by requests for what is metered per request and by events for what is
 * metered per byte. Every split figure is marked as split.
 */

import { atListPrice, type Use } from "../../bench/src/bill.ts";
import { PRICING } from "../../packages/schema/src/pricing.ts";

/** What of the account a run used, from its resources.json (all optional). */
export interface LabResources {
	/** The lab Worker's script names. Default: the target URL's first label. */
	scripts?: string[];
	/** Durable Object classes, or namespace ids, and the arms that use them. Unnamed: every arm. */
	objects?: Record<string, string[]>;
	/** Queues by id, and the arms that use them. Unnamed arms: every arm. */
	queues?: { id: string; arms?: string[] }[];
	/** The lab's pipelines, by id. Unset: every pipeline on the account in the window. */
	pipelines?: string[];
	/** The lab's buckets. Unset: every bucket on the account in the window. */
	buckets?: string[];
}

/** One resource's use in the window, and the arms it is split over. */
export interface ResourceUse {
	kind: "worker" | "objects" | "queue" | "pipelines" | "r2";
	/** Script name, namespace (class where known), queue id, or "account". */
	name: string;
	use: Use;
	/** Durable Object duration and SQLite rows, which bill.ts has no meters for. */
	extra: { gbSeconds: number; rowsRead: number; rowsWritten: number };
	/** Arms it is split over; empty means every arm. */
	arms: string[];
	/** Split by requests, or by events (what is metered per byte). */
	by: "requests" | "events";
	/** Whether it may hold other work than the lab's: account-wide figures. */
	accountWide: boolean;
}

const NO_EXTRA = { gbSeconds: 0, rowsRead: 0, rowsWritten: 0 };

/** R2 operations by pricing class (developers.cloudflare.com/r2/pricing, 2026-10-29); the rest are free. */
const CLASS_A = new Set([
	"ListBuckets",
	"PutBucket",
	"ListObjects",
	"PutObject",
	"CopyObject",
	"CompleteMultipartUpload",
	"CreateMultipartUpload",
	"LifecycleStorageTierTransition",
	"ListMultipartUploads",
	"UploadPart",
	"UploadPartCopy",
	"ListParts",
	"PutBucketEncryption",
	"PutBucketCors",
	"PutBucketLifecycleConfiguration",
]);
const CLASS_B = new Set([
	"HeadBucket",
	"HeadObject",
	"GetObject",
	"UsageSummary",
	"GetBucketEncryption",
	"GetBucketLocation",
	"GetBucketCors",
	"GetBucketLifecycleConfiguration",
]);

/** What a resource's use costs at list price: bill.ts's meters, and Durable Objects' duration and rows. */
export function priced(resource: Pick<ResourceUse, "use" | "extra">): number {
	const objects = PRICING.durableObjects;
	return (
		atListPrice(resource.use) +
		(resource.extra.gbSeconds / 1e6) * objects.perMillionGbSeconds.value +
		(resource.extra.rowsRead / 1e6) * objects.sqliteRowsReadPerMillion.value +
		(resource.extra.rowsWritten / 1e6) * objects.sqliteRowsWrittenPerMillion.value
	);
}

/** A cell's weights for splitting. */
export interface CellWeight {
	arm: string;
	scenario: string;
	requests: number;
	events: number;
}

/**
 * Each cell's share of each resource's cost: over the cells of the arms the
 * resource is split over, by requests or by events. A resource no cell of
 * its arms used is left unsplit, and reported as such.
 */
export function split(
	resources: readonly ResourceUse[],
	cells: readonly CellWeight[],
): { byCell: Map<string, Record<string, number>>; unsplit: number } {
	const byCell = new Map<string, Record<string, number>>();
	let unsplit = 0;
	for (const resource of resources) {
		const usd = priced(resource);
		const sharing = cells.filter(
			(cell) => resource.arms.length === 0 || resource.arms.includes(cell.arm),
		);
		const total = sharing.reduce((n, cell) => n + cell[resource.by], 0);
		if (total <= 0) {
			unsplit += usd;
			continue;
		}
		for (const cell of sharing) {
			const key = `${cell.arm}/${cell.scenario}`;
			const lines = byCell.get(key) ?? {};
			const line = `${resource.kind}:${resource.name}`;
			lines[line] = (lines[line] ?? 0) + (usd * cell[resource.by]) / total;
			byCell.set(key, lines);
		}
	}
	return { byCell, unsplit };
}

/** What `usd` comes to a million events. */
export function perMillion(usd: number, events: number): number | null {
	return events > 0 ? (usd / events) * 1e6 : null;
}

/** Where the GraphQL API is, and what it takes. */
export interface GraphqlTarget {
	account: string;
	token: string;
	window: { from: string; to: string };
}

async function graphql(target: GraphqlTarget, query: string): Promise<Record<string, unknown[]>> {
	const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
		method: "POST",
		headers: { authorization: `Bearer ${target.token}`, "content-type": "application/json" },
		body: JSON.stringify({
			query,
			variables: { account: target.account, from: target.window.from, to: target.window.to },
		}),
	});
	const body = (await response.json()) as {
		data?: { viewer?: { accounts?: Record<string, unknown[]>[] } };
		errors?: { message: string }[] | null;
	};
	if (body.errors?.length)
		throw new Error(`GraphQL: ${body.errors.map((e) => e.message).join("; ")}`);
	return body.data?.viewer?.accounts?.[0] ?? {};
}

const wrap = (inner: string) =>
	`query Lab($account: string!, $from: Time!, $to: Time!) { viewer { accounts(filter: { accountTag: $account }) { ${inner} } } }`;

const window = "datetime_geq: $from, datetime_leq: $to";

type Row = { sum?: Record<string, number>; dimensions?: Record<string, string> };

const rowsOf = (data: Record<string, unknown[]>, key: string): Row[] => (data[key] ?? []) as Row[];

/** A Durable Object namespace's class, from Cloudflare's REST API. */
async function namespaceClasses(target: GraphqlTarget): Promise<Map<string, string>> {
	const response = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${target.account}/workers/durable_objects/namespaces?per_page=1000`,
		{ headers: { authorization: `Bearer ${target.token}` } },
	);
	const body = (await response.json()) as {
		result?: { id: string; class?: string; name?: string }[];
	};
	return new Map((body.result ?? []).map((ns) => [ns.id, ns.class ?? ns.name ?? ns.id]));
}

/** The run's use of each resource, from Cloudflare's analytics. */
export async function collect(
	target: GraphqlTarget,
	resources: LabResources & { scripts: string[] },
): Promise<ResourceUse[]> {
	const scripts = JSON.stringify(resources.scripts);
	const data = await graphql(
		target,
		wrap(`
		workers: workersInvocationsAdaptive(limit: 10000, filter: { ${window}, scriptName_in: ${scripts} }) {
			sum { requests cpuTimeUs } dimensions { scriptName }
		}
		objects: durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: { ${window}, scriptName_in: ${scripts} }) {
			sum { requests } dimensions { namespaceId }
		}
		queues: queueMessageOperationsAdaptiveGroups(limit: 10000, filter: { ${window} }) {
			sum { billableOperations } dimensions { queueId }
		}
		streams: pipelinesOperatorAdaptiveGroups(limit: 10000, filter: { ${window}, streamId_neq: "" }) {
			sum { bytesIn } dimensions { pipelineId }
		}
		sinks: pipelinesSinkAdaptiveGroups(limit: 10000, filter: { ${window} }) {
			sum { uncompressedBytesWritten } dimensions { pipelineId }
		}
		r2: r2OperationsAdaptiveGroups(limit: 10000, filter: { ${window} }) {
			sum { requests } dimensions { actionType bucketName }
		}`),
	);
	const out: ResourceUse[] = [];

	const workers = new Map<string, { requests: number; cpu: number }>();
	for (const row of rowsOf(data, "workers")) {
		const name = row.dimensions?.scriptName ?? "?";
		const one = workers.get(name) ?? { requests: 0, cpu: 0 };
		one.requests += row.sum?.requests ?? 0;
		one.cpu += (row.sum?.cpuTimeUs ?? 0) / 1000;
		workers.set(name, one);
	}
	for (const [name, one] of workers) {
		out.push({
			kind: "worker",
			name,
			use: { workerRequests: one.requests, workerCpuMs: one.cpu },
			extra: NO_EXTRA,
			arms: [],
			by: "requests",
			accountWide: false,
		});
	}

	const requestsByNamespace = new Map<string, number>();
	for (const row of rowsOf(data, "objects")) {
		const id = row.dimensions?.namespaceId ?? "?";
		requestsByNamespace.set(id, (requestsByNamespace.get(id) ?? 0) + (row.sum?.requests ?? 0));
	}
	if (requestsByNamespace.size > 0) {
		const ids = JSON.stringify([...requestsByNamespace.keys()]);
		const periodic = await graphql(
			target,
			wrap(`periodic: durableObjectsPeriodicGroups(limit: 10000, filter: { ${window}, namespaceId_in: ${ids} }) {
				sum { duration rowsRead rowsWritten } dimensions { namespaceId }
			}`),
		);
		const classes = await namespaceClasses(target).catch(() => new Map<string, string>());
		const extras = new Map<string, ResourceUse["extra"]>();
		for (const row of rowsOf(periodic, "periodic")) {
			const id = row.dimensions?.namespaceId ?? "?";
			const one = extras.get(id) ?? { ...NO_EXTRA };
			one.gbSeconds += row.sum?.duration ?? 0;
			one.rowsRead += row.sum?.rowsRead ?? 0;
			one.rowsWritten += row.sum?.rowsWritten ?? 0;
			extras.set(id, one);
		}
		for (const [id, requests] of requestsByNamespace) {
			const name = classes.get(id) ?? id;
			out.push({
				kind: "objects",
				name,
				use: { objectRequests: requests },
				extra: extras.get(id) ?? NO_EXTRA,
				arms: resources.objects?.[name] ?? resources.objects?.[id] ?? [],
				by: "requests",
				accountWide: false,
			});
		}
	}

	const named = new Map((resources.queues ?? []).map((queue) => [queue.id, queue.arms ?? []]));
	for (const row of rowsOf(data, "queues")) {
		const id = row.dimensions?.queueId ?? "?";
		if (!named.has(id)) continue;
		out.push({
			kind: "queue",
			name: id,
			use: { queueOperations: row.sum?.billableOperations ?? 0 },
			extra: NO_EXTRA,
			arms: named.get(id) ?? [],
			by: "requests",
			accountWide: false,
		});
	}

	const ours = (pipeline: string | undefined) =>
		!resources.pipelines || (pipeline !== undefined && resources.pipelines.includes(pipeline));
	const bytesIn = rowsOf(data, "streams")
		.filter((row) => ours(row.dimensions?.pipelineId))
		.reduce((n, row) => n + (row.sum?.bytesIn ?? 0), 0);
	const bytesOut = rowsOf(data, "sinks")
		.filter((row) => ours(row.dimensions?.pipelineId))
		.reduce((n, row) => n + (row.sum?.uncompressedBytesWritten ?? 0), 0);
	if (bytesIn + bytesOut > 0) {
		out.push({
			kind: "pipelines",
			name: resources.pipelines ? resources.pipelines.join(",") : "account",
			use: { pipelineTransformGb: bytesIn / 1e9, pipelineSinkGb: bytesOut / 1e9 },
			extra: NO_EXTRA,
			arms: [],
			by: "events",
			accountWide: !resources.pipelines,
		});
	}

	let classA = 0;
	let classB = 0;
	for (const row of rowsOf(data, "r2")) {
		const bucket = row.dimensions?.bucketName;
		if (resources.buckets && (!bucket || !resources.buckets.includes(bucket))) continue;
		const action = row.dimensions?.actionType ?? "";
		if (CLASS_A.has(action)) classA += row.sum?.requests ?? 0;
		else if (CLASS_B.has(action)) classB += row.sum?.requests ?? 0;
	}
	if (classA + classB > 0) {
		out.push({
			kind: "r2",
			name: resources.buckets ? resources.buckets.join(",") : "account",
			use: { classA, classB },
			extra: NO_EXTRA,
			arms: [],
			by: "events",
			accountWide: !resources.buckets,
		});
	}
	return out;
}
