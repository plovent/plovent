/**
 * The ingest lab's arm e (research/ingest-lab.md): K2 in front. Capture
 * produces the request's batch to a K2 stream and answers once K2 has it;
 * consumers pull it back and run the real ingest, as PostHog's ingestion
 * reads capture's Kafka topic.
 *
 * K2 as documented on 2026-10-29 (developers.cloudflare.com/k2/, its
 * produce, consume and limits pages; blog.cloudflare.com/cloudflare-k2-streams/),
 * a public beta on Workers Paid:
 * - **Producing** has a Workers binding, `[[k2]]` with `binding` and
 *   `stream`: `send([{ content, headers? }])`, content bytes only, a record
 *   at most 1,000,000 bytes with its headers, a batch atomic. `send` does not
 *   throw: it answers `{ success }`, or an error that says whether it is
 *   `retryable`.
 * - **Consuming has no binding**, only HTTP, with a token holding K2
 *   Consume (`LAB_K2_TOKEN`): a subscription's `consume` leases a batch for
 *   five minutes (`max_records` up to 10,000, 128 leases a subscription),
 *   then `ack` or `nack` it. Records come back base64, without ids. There
 *   are no push consumers yet, so `LabK2Consumer` objects pull, each on its
 *   alarm, sharing one subscription as a consumer group.
 * - K2 does not deduplicate, and an unknown outcome (`10212`) or a nacked
 *   batch comes back again: the consumers ingest with arm c's pool
 *   deduplicator, which drops what was already taken.
 *
 * **Retention.** The beta stores 10 GB an account, and keeps a record at
 * least an hour (3,600 s), however soon it is read. Make the lab's stream
 * with that minimum: a request's batch is ~1.5 KB an event serialized, so an
 * hour holds ~6.7M events, and arm e's eighth of a 2,000-a-second scenario
 * (~0.4 MB/s) fills ~1.4 GB an hour. A whole run through arm e alone at
 * 2,000 a second would fill the 10 GB in about an hour: ask for more first.
 * Produce is capped at 30 MB/s a stream, ~20,000 events a second.
 */

import { DurableObject } from "cloudflare:workers";
import { type CapturedBatch, type EdgeOptions, ingestCaptured, type LabArm } from "@plovent/edge";
import { IngestError } from "@plovent/ingest";
import { authorized } from "@plovent/query";
import { extractDistinctId } from "@plovent/wire-posthog";
import { captured, type Stored, stored } from "./ingest-queue.ts";

/** K2's largest record, content and headers together, less room to spare. */
export const K2_RECORD_BYTES = 900_000;

/** The most a `send` carries, under K2's 5 MB request. */
export const K2_SEND_BYTES = 4_500_000;

/** How many records a consumer leases at a time: each is one request's batch. */
export const K2_BATCH_RECORDS = 100;

/** How many batches of different visitors a consumer ingests at once. */
export const K2_INGEST_PARALLEL = 16;

/** How long a consumer waits before asking again when there was nothing, at most. */
export const K2_IDLE_MS = 10_000;

/** How many consumer objects share the subscription unless asked for another number. */
export const K2_CONSUMERS = 8;

/** One record, as K2's binding takes it. */
export interface K2Record {
	content: Uint8Array;
	headers?: Record<string, string>;
}

/** What K2's binding answers a `send`. */
export type K2SendResult =
	| { success: true }
	| { success: false; error: { code: number | string; message: string; retryable: boolean } };

/** K2's producer binding. */
export interface K2Producer {
	send(records: K2Record[]): Promise<K2SendResult>;
}

/** A leased batch: none where the subscription had nothing. */
export interface K2Batch {
	batchId: string | null;
	records: Uint8Array[];
}

/** A subscription, as a consumer uses it. */
export interface K2Subscription {
	consume(workerId: string, maxRecords: number): Promise<K2Batch>;
	ack(batchId: string, workerId: string): Promise<void>;
	nack(batchId: string, workerId: string): Promise<void>;
}

/** What arm e and its consumers need of the deployment. */
export interface LabK2Env {
	LAB_ARMS?: string;
	/** The lab stream's producer binding. */
	LAB_K2?: K2Producer;
	/** `https://<stream id>.k2.cloudflarestorage.com`. */
	LAB_K2_ENDPOINT?: string;
	/** The subscription's id, as `POST /subscriptions` answered it. */
	LAB_K2_SUBSCRIPTION?: string;
	/** A Cloudflare API token with K2 Consume, as a secret. */
	LAB_K2_TOKEN?: string;
	/** Who may start and stop the consumers. */
	ADMIN_TOKEN?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * A batch as K2 records: the whole of it where it fits a record, else its
 * events split in halves until each part does. Refused where one event alone
 * is too big, which no capture limit lets through.
 */
export function recordsOf(batch: CapturedBatch): K2Record[] {
	const content = encoder.encode(JSON.stringify(stored(batch)));
	if (content.byteLength <= K2_RECORD_BYTES) return [{ content }];
	const { events } = batch.payload;
	if (events.length < 2) {
		throw new IngestError(`an event of ${content.byteLength} bytes is more than K2 holds`, 413);
	}
	const half = Math.ceil(events.length / 2);
	return [events.slice(0, half), events.slice(half)].flatMap((part) =>
		recordsOf({ ...batch, payload: { ...batch.payload, events: part } }),
	);
}

/** Records in sends of at most `K2_SEND_BYTES`. */
export function sendsOf(records: K2Record[]): K2Record[][] {
	const sends: K2Record[][] = [];
	let current: K2Record[] = [];
	let bytes = 0;
	for (const record of records) {
		if (current.length > 0 && bytes + record.content.byteLength > K2_SEND_BYTES) {
			sends.push(current);
			current = [];
			bytes = 0;
		}
		current.push(record);
		bytes += record.content.byteLength;
	}
	if (current.length > 0) sends.push(current);
	return sends;
}

/**
 * Arm e: the batch produced to K2, the request answered once K2 has it. A
 * refusal K2 calls retryable is a 503, which the SDK sends again; any other
 * a 500. A batch split over sends is not atomic: one that fails part way is
 * sent again whole, and the consumers' deduplicator drops what already landed.
 */
export function k2Arm(producer: K2Producer): LabArm {
	return {
		handoff: async (batch) => {
			for (const records of sendsOf(recordsOf(batch))) {
				const sent = await producer.send(records);
				if (sent.success) continue;
				const { code, message, retryable } = sent.error;
				if (retryable) throw new Error(`K2 refused, for now (${code}): ${message}`);
				throw new IngestError(`K2 refused (${code}): ${message}`, 500);
			}
		},
	};
}

function base64Bytes(text: string): Uint8Array {
	const binary = atob(text);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** A subscription over K2's HTTP API, as its consume page gives it. */
export function httpSubscription(
	endpoint: string,
	subscription: string,
	token: string,
	fetcher: typeof fetch = fetch,
): K2Subscription {
	const base = `${endpoint.replace(/\/$/, "")}/subscriptions/${encodeURIComponent(subscription)}`;
	const post = async (path: string, body: unknown): Promise<unknown> => {
		const response = await fetcher(`${base}${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		const answer = (await response.json().catch(() => null)) as {
			result?: unknown;
			error?: { code?: unknown; message?: unknown };
			errors?: { code?: unknown; message?: unknown }[];
		} | null;
		if (!response.ok) {
			const error = answer?.error ?? answer?.errors?.[0];
			throw new Error(
				`K2 ${path} answered ${response.status}${error ? ` (${String(error.code)}): ${String(error.message)}` : ""}`,
			);
		}
		return answer?.result;
	};
	return {
		async consume(workerId, maxRecords) {
			const result = (await post("/consume", { worker_id: workerId, max_records: maxRecords })) as {
				batch_id?: string | null;
				records?: { content: string }[];
			} | null;
			return {
				batchId: result?.batch_id ?? null,
				records: (result?.records ?? []).map((record) => base64Bytes(record.content)),
			};
		},
		async ack(batchId, workerId) {
			await post(`/batches/${encodeURIComponent(batchId)}/ack`, { worker_id: workerId });
		},
		async nack(batchId, workerId) {
			await post(`/batches/${encodeURIComponent(batchId)}/nack`, { worker_id: workerId });
		},
	};
}

/** The deployment's subscription, where the lab has one. */
export function subscriptionOf(env: LabK2Env): K2Subscription | null {
	const { LAB_K2_ENDPOINT, LAB_K2_SUBSCRIPTION, LAB_K2_TOKEN } = env;
	if (!LAB_K2_ENDPOINT || !LAB_K2_SUBSCRIPTION || !LAB_K2_TOKEN) return null;
	return httpSubscription(LAB_K2_ENDPOINT, LAB_K2_SUBSCRIPTION, LAB_K2_TOKEN);
}

/** Runs `run` over `items`, at most `limit` at once. */
async function inParallel<T>(items: T[], limit: number, run: (item: T) => Promise<void>) {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) await run(items[next++] as T);
		}),
	);
}

/**
 * Whether a leased batch can be acked: every record ingested, none of its
 * events left unsent. A visitor's records are ingested in the order K2 gave
 * them, one after another, and different visitors' side by side. A record
 * ingest refuses for good (an unknown project, say) is let go, logged: sent
 * back, it would be refused again forever.
 */
export async function ingestRecords(
	records: Uint8Array[],
	options: EdgeOptions,
	parallel = K2_INGEST_PARALLEL,
): Promise<boolean> {
	const visitors = new Map<string, CapturedBatch[]>();
	for (const record of records) {
		const batch = captured(JSON.parse(decoder.decode(record)) as Stored);
		const first = batch.payload.events[0];
		const visitor = first ? extractDistinctId(first) : "";
		const theirs = visitors.get(visitor);
		if (theirs) theirs.push(batch);
		else visitors.set(visitor, [batch]);
	}
	let landed = true;
	await inParallel([...visitors.values()], parallel, async (batches) => {
		for (const batch of batches) {
			try {
				const result = await ingestCaptured(batch, options);
				if (result.unsent > 0) landed = false;
			} catch (error) {
				if (error instanceof IngestError && error.status < 500) {
					console.error("lab k2: a record refused for good, let go", error.message);
				} else {
					landed = false;
				}
			}
		}
	});
	return landed;
}

/** What a consumer object keeps: whether it runs, and how long it last waited idle. */
interface ConsumerState {
	storage: {
		get<T>(key: string): Promise<T | undefined>;
		put(key: string, value: unknown): Promise<void>;
		setAlarm(at: number): Promise<void>;
		deleteAlarm(): Promise<void>;
	};
	id: { toString(): string };
}

/**
 * One of the consumers sharing the lab's subscription: on its alarm it
 * leases a batch, ingests it, acks what landed and nacks what did not, then
 * asks again at once while there is work, and backs off, doubling to
 * `K2_IDLE_MS`, while there is none. It runs from `start` until `stop`.
 * The deployment's subclass says what ingest runs with (`ingestOptions`).
 */
export abstract class LabK2Consumer<Env extends LabK2Env = LabK2Env> extends DurableObject<Env> {
	/** The options ingest runs with: the deployment's, with arm c's pool deduplicator. */
	protected abstract ingestOptions(): EdgeOptions;

	/** The subscription, from the deployment's settings; replaced in tests. */
	protected subscription(): K2Subscription | null {
		return subscriptionOf(this.env);
	}

	private get state(): ConsumerState {
		return this.ctx as unknown as ConsumerState;
	}

	async start(): Promise<void> {
		await this.state.storage.put("running", true);
		await this.state.storage.put("idle", 0);
		await this.state.storage.setAlarm(Date.now());
	}

	async stop(): Promise<void> {
		// One never started is left as it was: nothing written to it.
		if (!(await this.state.storage.get<boolean>("running"))) return;
		await this.state.storage.put("running", false);
		await this.state.storage.deleteAlarm();
	}

	override async alarm(): Promise<void> {
		if (!(await this.state.storage.get<boolean>("running"))) return;
		let worked = false;
		try {
			worked = await this.pull();
		} catch (error) {
			console.error("lab k2: a pull failed", error);
		}
		const idle = worked
			? 0
			: Math.min(
					K2_IDLE_MS,
					Math.max(250, ((await this.state.storage.get<number>("idle")) ?? 0) * 2),
				);
		await this.state.storage.put("idle", idle);
		await this.state.storage.setAlarm(Date.now() + idle);
	}

	/** One lease: whether there was a batch to work on. */
	async pull(): Promise<boolean> {
		const subscription = this.subscription();
		if (!subscription) throw new Error("the lab has no K2 subscription configured");
		const worker = this.state.id.toString();
		const batch = await subscription.consume(worker, K2_BATCH_RECORDS);
		if (!batch.batchId) return false;
		let landed = false;
		try {
			landed = await ingestRecords(batch.records, this.ingestOptions());
		} finally {
			if (landed) await subscription.ack(batch.batchId, worker);
			else await subscription.nack(batch.batchId, worker);
		}
		return true;
	}
}

/** A consumer object's methods, as the route calls them. */
interface ConsumerStub {
	start(): Promise<void>;
	stop(): Promise<void>;
}

/**
 * `POST /lab/k2/start?consumers=<n>` and `POST /lab/k2/stop?consumers=<n>`,
 * under the deployment's ADMIN_TOKEN, where it runs the lab: starts or stops
 * consumers `k2-consumer-0` to `n - 1` (`K2_CONSUMERS` unless said, at most
 * 128, K2's leases a subscription). Null for any other request.
 */
export async function handleLabK2(
	request: Request,
	env: LabK2Env,
	consumers: (name: string) => ConsumerStub,
): Promise<Response | null> {
	const { pathname, searchParams } = new URL(request.url);
	if (env.LAB_ARMS !== "1" || !pathname.startsWith("/lab/k2/")) return null;
	// Compared as every route's bearer token is, without telling where the two first differ.
	if (!env.ADMIN_TOKEN || !authorized(request, env.ADMIN_TOKEN)) {
		return new Response("unauthorized", { status: 401 });
	}
	if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
	const count = Math.min(
		128,
		Math.max(1, Number(searchParams.get("consumers") ?? K2_CONSUMERS) || K2_CONSUMERS),
	);
	const names = Array.from({ length: count }, (_, i) => `k2-consumer-${i}`);
	if (pathname === "/lab/k2/start") {
		await Promise.all(names.map((name) => consumers(name).start()));
		return Response.json({ started: count });
	}
	if (pathname === "/lab/k2/stop") {
		await Promise.all(names.map((name) => consumers(name).stop()));
		return Response.json({ stopped: count });
	}
	return new Response("not found", { status: 404 });
}
