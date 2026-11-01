/**
 * The ingest lab's arms f and g (research/ingest-lab.md): a pool of objects
 * as ingest's buffer, as a Kafka partition is PostHog's. A visitor's batches
 * go to one object, by project and visitor hash, as the deduplicator's pool
 * names them; the object drops what it took in the last `MEMORY_MS`, writes
 * the rest to its SQLite and answers once written (the object's output gate
 * holds its answer until the write is durable), then ingests them in order,
 * on an alarm, at most about `FLUSH_MS` later.
 *
 * - **f**: a capture request's batch, handed off to `accept` over RPC.
 * - **g**: a WebSocket to the visitor's object, on `/lab/ws`.
 * - **i**: "save, reply, then finish": `accept` stores the batch as f's does
 *   and returns its rows; the Worker replies, then ingests the batch itself
 *   in `waitUntil` and tells the object `done` (the rows go) or `left` (only
 *   the unsent stay, for the object's flush to retry). The object's alarm
 *   takes over only rows older than `RECOVER_AFTER_MS` (the Worker died or
 *   failed after replying) and logs `lab-recovered arm=i rows=<n>
 *   events=<n>` for the report to count. h's speed with d's guarantee: a
 *   reply means the batch is stored. i's objects are their own pool (named
 *   `i:` before f's names), so neither arm's rows wait behind the other's.
 *
 * ## g's protocol
 *
 * The client opens `GET /lab/ws?token=<project token>&distinct_id=<id>` with
 * `Upgrade: websocket`, and sends text messages, each one JSON:
 *
 *     { "id": "<the client's id for the message>",
 *       "batch": { "api_key": "<token>", "batch": [<events, as v0's>], "sent_at": "<ISO>" } }
 *
 * The object takes it as `accept` takes a batch (no page origin; the
 * client's address and user agent, and its location, from the upgrade
 * request) and answers each message once stored, or not:
 *
 *     { "id": "<the same id>", "ok": true }
 *     { "id": "<the same id>", "ok": false, "retry": true }
 *
 * A message that is not this shape is answered `{ "id", "ok": false,
 * "retry": false }`, with `id` null where it had none.
 *
 * ## Bounds
 *
 * A flush ingests at most `FLUSH_ROWS` batches, oldest first, one at a
 * time, and stops at the first that fails, so a visitor's batches stay in
 * order: the object's whole queue waits behind it, retried at a backoff
 * doubling from `FLUSH_MS` to `MAX_BACKOFF_MS`. A batch the sink took only
 * part of keeps only what went unsent. While the stream is down, batches pile
 * up in the object, which holds 10 GB; nothing refuses them before that.
 * Each batch is its own ingest, and its own send to the stream: merging a
 * flush's batches into fewer sends is left for after the comparison.
 */

import { DurableObject } from "cloudflare:workers";
import { dedupeObjectName } from "@plovent/dedupe";
import { type CapturedBatch, type EdgeOptions, ingestCaptured, type LabArm } from "@plovent/edge";
import type { GeoContext, IngestResult } from "@plovent/ingest";
import { objectSql } from "@plovent/schema";
import { extractDistinctId, type WireEvent, type WirePayload } from "@plovent/wire-posthog";

/** How long a taken event is remembered, to drop its copies. */
export const MEMORY_MS = 10 * 60_000;

/** The longest a stored batch waits for its flush. */
export const FLUSH_MS = 1_000;

/** The most batches one flush ingests. */
export const FLUSH_ROWS = 100;

/** The longest a failing flush waits before trying again. */
export const MAX_BACKOFF_MS = 60_000;

/** The most a batch's row holds, under the 2 MB Cloudflare allows a value. */
const ROW_BYTES = 1_900_000;

/**
 * How old a row the Worker took on must be before the object ingests it
 * itself: past the 30 s a Worker's `waitUntil` may run after its reply, so a
 * Worker still working is never raced.
 */
export const RECOVER_AFTER_MS = 35_000;

/** How many objects a project's pool has: arm c's, so the two compare. */
export const BUFFER_POOL = 64;

export interface LabBufferEnv {
	SQL_LIMITS_STRICT?: string;
}

/**
 * `owner`: `object` for a row its alarm flushes (f, g, and what i's Worker
 * left unsent); `worker` for one i's Worker took on, which the alarm takes
 * over only past `RECOVER_AFTER_MS` from `stored`.
 */
const SCHEMA = `
	CREATE TABLE IF NOT EXISTS batches (
		id       INTEGER PRIMARY KEY AUTOINCREMENT,
		batch    TEXT    NOT NULL,
		owner    TEXT    NOT NULL DEFAULT 'object',
		stored   INTEGER NOT NULL DEFAULT 0
	);
`;

/** Who ingests a stored row: the object's alarm, or the Worker that stored it (arm i). */
export type Owner = "object" | "worker";

/** A batch as a row holds it, and K2 a record (lab-k2.ts): `force_personless` is a Set, which JSON drops. */
export interface Stored extends Omit<CapturedBatch, "payload"> {
	payload: Omit<WirePayload, "force_personless"> & { force_personless?: string[] };
}

export function stored(batch: CapturedBatch): Stored {
	const { force_personless, ...payload } = batch.payload;
	return {
		...batch,
		payload: {
			...payload,
			...(force_personless ? { force_personless: [...force_personless] } : {}),
		},
	};
}

export function captured(row: Stored): CapturedBatch {
	const { force_personless, ...payload } = row.payload;
	return {
		...row,
		payload: {
			...payload,
			...(force_personless ? { force_personless: new Set(force_personless) } : {}),
		},
	};
}

/** The object a project's visitor's batches go to. */
export function bufferObjectName(token: string, distinctId: string, arm = "f"): string {
	const name = dedupeObjectName({ by: "pool", objects: BUFFER_POOL }, token, distinctId);
	return arm === "f" ? name : `${arm}:${name}`;
}

/** An event's own id, lowercase; null where it has none. */
function uuidOf(event: WireEvent): string | null {
	return typeof event.uuid === "string" && event.uuid !== "" ? event.uuid.toLowerCase() : null;
}

/** `batch` cut into rows each under `ROW_BYTES`, in order. */
function rowsOf(batch: CapturedBatch): string[] {
	const text = JSON.stringify(stored(batch));
	const events = batch.payload.events;
	if (text.length <= ROW_BYTES || events.length <= 1) return [text];
	const half = Math.ceil(events.length / 2);
	return [events.slice(0, half), events.slice(half)].flatMap((part) =>
		rowsOf({ ...batch, payload: { ...batch.payload, events: part } }),
	);
}

/**
 * The buffer's object. `ingest` is the deployment's: index.ts gives it the
 * real pipeline, without a deduplicator, as the object is one already.
 */
export abstract class LabBufferObject<
	E extends LabBufferEnv = LabBufferEnv,
> extends DurableObject<E> {
	/** Taken event ids, oldest first, with when each is forgotten. */
	private readonly taken = new Map<string, number>();
	private failures = 0;
	/** `RECOVER_AFTER_MS`, shortened by tests. */
	protected recoverAfterMs = RECOVER_AFTER_MS;

	/**
	 * `batch` ingested: f's and g's rows without a deduplicator, the object
	 * being one; i's (`owner` "worker") with arm c's pool, as its Worker
	 * ingests them, so a row the Worker stored but never let go is a copy.
	 */
	protected abstract ingest(batch: CapturedBatch, owner: Owner): Promise<IngestResult>;

	/**
	 * Stores what of `batch` is new, and answers once stored, with the rows it
	 * went into (none where all of it was copies). `worker`: the caller
	 * ingests them itself (arm i), the alarm only recovering them.
	 */
	async accept(batch: CapturedBatch, owner: Owner = "object"): Promise<number[]> {
		const now = Date.now();
		this.forget(now);
		const fresh: WireEvent[] = [];
		const seen = new Set<string>();
		for (const event of batch.payload.events) {
			const uuid = uuidOf(event);
			if (uuid && (this.taken.has(uuid) || seen.has(uuid))) continue;
			if (uuid) seen.add(uuid);
			fresh.push(event);
		}
		if (fresh.length === 0) return [];
		const sql = objectSql(this.ctx.storage.sql, this.env);
		sql.exec(SCHEMA);
		const ids: number[] = [];
		for (const row of rowsOf({ ...batch, payload: { ...batch.payload, events: fresh } })) {
			ids.push(
				sql
					.exec<{ id: number }>(
						"INSERT INTO batches (batch, owner, stored) VALUES (?, ?, ?) RETURNING id",
						row,
						owner,
						now,
					)
					.one().id,
			);
		}
		for (const uuid of seen) this.taken.set(uuid, now + MEMORY_MS);
		if ((await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(now + (owner === "worker" ? this.recoverAfterMs : FLUSH_MS));
		}
		return ids;
	}

	/** Arm i: the Worker ingested these rows; they go. */
	async done(ids: readonly number[]): Promise<void> {
		const sql = objectSql(this.ctx.storage.sql, this.env);
		sql.exec(SCHEMA);
		for (const id of ids) sql.exec("DELETE FROM batches WHERE id = ?", id);
	}

	/**
	 * Arm i: the Worker's ingest of these rows left `events` unsent. The first
	 * row keeps only them, the object's now, for its flush to retry; the rest
	 * go.
	 */
	async left(ids: readonly number[], events: WireEvent[]): Promise<void> {
		const [first, ...rest] = ids;
		if (first === undefined) return;
		const sql = objectSql(this.ctx.storage.sql, this.env);
		sql.exec(SCHEMA);
		const row = sql
			.exec<{ batch: string }>("SELECT batch FROM batches WHERE id = ?", first)
			.toArray()[0];
		if (row) {
			const batch = captured(JSON.parse(row.batch) as Stored);
			sql.exec(
				"UPDATE batches SET batch = ?, owner = 'object' WHERE id = ?",
				JSON.stringify(stored({ ...batch, payload: { ...batch.payload, events } })),
				first,
			);
		}
		for (const id of rest) sql.exec("DELETE FROM batches WHERE id = ?", id);
		await this.ctx.storage.setAlarm(Date.now() + FLUSH_MS);
	}

	override async alarm(): Promise<void> {
		const sql = objectSql(this.ctx.storage.sql, this.env);
		sql.exec(SCHEMA);
		const rows = sql
			.exec<{ id: number; batch: string; owner: Owner; stored: number }>(
				"SELECT id, batch, owner, stored FROM batches ORDER BY id LIMIT ?",
				FLUSH_ROWS,
			)
			.toArray();
		const now = Date.now();
		let failed = false;
		/** When the first row a Worker is still within its time for may be taken over. */
		let waiting: number | null = null;
		const recovered = { rows: 0, events: 0 };
		for (const row of rows) {
			// A row its Worker may still be ingesting, and every row after it, wait: order holds.
			if (row.owner === "worker" && row.stored + this.recoverAfterMs > now) {
				waiting = row.stored + this.recoverAfterMs;
				break;
			}
			const batch = captured(JSON.parse(row.batch) as Stored);
			if (row.owner === "worker") {
				recovered.rows++;
				recovered.events += batch.payload.events.length;
			}
			let left: WireEvent[];
			try {
				left = unsentOf(batch, await this.ingest(batch, row.owner));
			} catch (error) {
				// Refused for good (an unknown or disabled project): never worth sending again.
				if (isRefusal(error)) {
					console.error("lab buffer: batch refused, dropped", error);
					left = [];
				} else {
					console.error("lab buffer: flush failed, kept", error);
					failed = true;
					break;
				}
			}
			if (left.length === 0) {
				sql.exec("DELETE FROM batches WHERE id = ?", row.id);
				continue;
			}
			sql.exec(
				"UPDATE batches SET batch = ? WHERE id = ?",
				JSON.stringify(stored({ ...batch, payload: { ...batch.payload, events: left } })),
				row.id,
			);
			failed = true;
			break;
		}
		if (recovered.rows > 0) {
			console.log(`lab-recovered arm=i rows=${recovered.rows} events=${recovered.events}`);
		}
		this.failures = failed ? this.failures + 1 : 0;
		const remaining = sql.exec<{ n: number }>("SELECT count(*) AS n FROM batches").one().n;
		if (remaining === 0) return;
		const wait = failed
			? Math.min(MAX_BACKOFF_MS, FLUSH_MS * 2 ** (this.failures - 1))
			: waiting !== null
				? Math.max(0, waiting - Date.now())
				: 0;
		await this.ctx.storage.setAlarm(Date.now() + wait);
	}

	/** Arm g: a visitor's socket, kept through hibernation. */
	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
			return new Response("expected a WebSocket", { status: 426 });
		}
		const pair = new WebSocketPair();
		const [client, server] = [pair[0], pair[1]];
		this.ctx.acceptWebSocket(server);
		const cf = request.cf as Record<string, unknown> | undefined;
		const geo: GeoContext = {
			country: (cf?.country as string | undefined) ?? null,
			region: (cf?.region as string | undefined) ?? null,
			city: (cf?.city as string | undefined) ?? null,
		};
		server.serializeAttachment({
			client: {
				ip: request.headers.get("cf-connecting-ip"),
				userAgent: request.headers.get("user-agent"),
			},
			geo,
		} satisfies Pick<CapturedBatch, "client" | "geo">);
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const text = typeof message === "string" ? message : new TextDecoder().decode(message);
		let id: unknown = null;
		let body: { api_key?: unknown; batch?: unknown; sent_at?: unknown } | undefined;
		try {
			const parsed = JSON.parse(text) as { id?: unknown; batch?: typeof body };
			id = parsed.id ?? null;
			body = parsed.batch;
		} catch {
			body = undefined;
		}
		if (!body || typeof body.api_key !== "string" || !Array.isArray(body.batch)) {
			socket.send(JSON.stringify({ id, ok: false, retry: false }));
			return;
		}
		const context = socket.deserializeAttachment() as Pick<CapturedBatch, "client" | "geo">;
		try {
			await this.accept({
				payload: {
					token: body.api_key,
					events: body.batch as WireEvent[],
					sent_at:
						typeof body.sent_at === "string" || typeof body.sent_at === "number"
							? body.sent_at
							: null,
					bytes: text.length,
				},
				origin: null,
				client: context.client,
				geo: context.geo,
				received: Date.now(),
			});
			socket.send(JSON.stringify({ id, ok: true }));
		} catch (error) {
			console.error("lab buffer: message not stored", error);
			socket.send(JSON.stringify({ id, ok: false, retry: true }));
		}
	}

	override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
		// Closed without a status (1005) or abnormally (1006): neither may be sent back.
		socket.close(code === 1000 || (code >= 3000 && code < 5000) ? code : 1000, reason);
	}

	private forget(now: number): void {
		for (const [uuid, until] of this.taken) {
			if (until > now) break;
			this.taken.delete(uuid);
		}
	}
}

/** What of a batch the sink did not take: the events it said were unsent, by id. */
function unsentOf(batch: CapturedBatch, result: IngestResult): WireEvent[] {
	if (result.unsent === 0) return [];
	return batch.payload.events.filter((event) => {
		const uuid = typeof event.uuid === "string" ? event.uuid : null;
		const outcome = uuid
			? (result.outcomes.get(uuid) ?? result.outcomes.get(uuid.toLowerCase()))
			: undefined;
		// An event with no id of its own is kept only where nothing of the batch was stored.
		return outcome === "unsent" || (outcome === undefined && result.accepted === 0);
	});
}

/** An unknown or disabled project: ingest's 4xx. */
function isRefusal(error: unknown): boolean {
	const status = (error as { status?: unknown } | null)?.status;
	return typeof status === "number" && status >= 400 && status < 500;
}

/** A batch cut by the object each of its events goes to, each part its share of the bytes. */
function byObject(batch: CapturedBatch, arm: string): Map<string, CapturedBatch> {
	const token = batch.payload.token ?? "";
	const events = new Map<string, WireEvent[]>();
	for (const event of batch.payload.events) {
		const name = bufferObjectName(token, extractDistinctId(event), arm);
		const same = events.get(name) ?? [];
		same.push(event);
		events.set(name, same);
	}
	const total = batch.payload.events.length || 1;
	return new Map(
		[...events].map(([name, part]) => [
			name,
			{
				...batch,
				payload: {
					...batch.payload,
					events: part,
					bytes: Math.round((batch.payload.bytes * part.length) / total),
				},
			},
		]),
	);
}

/**
 * Arm i: stored in the visitors' objects, replied to, then ingested here in
 * `waitUntil` with `ingestOptions`' deduplicator (arm c's pool, as h's and
 * d's: the objects remember an event only `MEMORY_MS`), and the rows let go
 * or cut to what went unsent. Where the ingest fails, or the Worker ends
 * first, the rows stay, and the objects' alarms recover them through the
 * same pool, which drops what the Worker stored.
 */
export function savedArm(
	namespace: DurableObjectNamespace<LabBufferObject>,
	waitUntil: (promise: Promise<unknown>) => void,
	ingestOptions: () => EdgeOptions,
): LabArm {
	return {
		handoff: async (batch) => {
			const parts = [...byObject(batch, "i")];
			const rows = await Promise.all(
				parts.map(([name, part]) => namespace.getByName(name).accept(part, "worker")),
			);
			const options = ingestOptions();
			waitUntil(
				Promise.all(
					parts.map(async ([name, part], index) => {
						const ids = rows[index] ?? [];
						if (ids.length === 0) return;
						const object = namespace.getByName(name);
						try {
							const result = await ingestCaptured(part, options);
							const left = unsentOf(part, result);
							await (left.length === 0 ? object.done(ids) : object.left(ids, left));
						} catch (error) {
							if (isRefusal(error)) await object.done(ids);
							else console.error("lab i: ingest failed, left to the object", error);
						}
					}),
				),
			);
		},
	};
}

/** Arm f: a batch handed to its visitors' objects, each its own visitors' events. */
export function bufferArm(namespace: DurableObjectNamespace<LabBufferObject>): LabArm {
	return {
		handoff: async (batch) => {
			await Promise.all(
				[...byObject(batch, "f")].map(([name, part]) => namespace.getByName(name).accept(part)),
			);
		},
	};
}

/**
 * Arm g's route, `/lab/ws`: a WebSocket handed to the visitor's object.
 * Null for any other request.
 */
export function labSocket(
	request: Request,
	namespace: DurableObjectNamespace<LabBufferObject> | undefined,
): Promise<Response> | null {
	const url = new URL(request.url);
	if (url.pathname !== "/lab/ws" || !namespace) return null;
	if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
		return Promise.resolve(new Response("expected a WebSocket", { status: 426 }));
	}
	const token = url.searchParams.get("token");
	const distinctId = url.searchParams.get("distinct_id");
	if (!token || distinctId === null) {
		return Promise.resolve(new Response("token and distinct_id required", { status: 400 }));
	}
	return namespace.getByName(bufferObjectName(token, distinctId)).fetch(request);
}
