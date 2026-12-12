/**
 * The router's answers to what the test worker cannot stage: a sink that fails
 * part way, and a project over quota.
 */

import { brotliCompressSync, zstdCompressSync } from "node:zlib";
import {
	type IngestDeps,
	keepsVisitor,
	type PersonOutcome,
	type PersonRef,
	type Tenant,
	type UsageRecord,
} from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import { type CapturedBatch, handleRequest, ingestCaptured } from "../src/index.ts";

/** A v1 answer's per-event results. */
async function resultsOf(response: Response): Promise<Record<string, unknown>> {
	return ((await response.json()) as { results: Record<string, unknown> }).results;
}

const TOKEN = "phc_router";

function deps(
	options: {
		tenant?: Partial<Tenant>;
		delivered?: number;
		emitted?: string[];
		/** Event ids the sink calls too big to ever store. */
		tooBig?: string[];
		/** What the meter is told. */
		metered?: UsageRecord[];
	} = {},
): IngestDeps {
	return {
		tenants: {
			byToken: async (token) =>
				token === TOKEN ? { project_id: "p", enabled: true, quota: null, ...options.tenant } : null,
		},
		people: {
			touches: 0,
			process: async (_project, distinctId, steps): Promise<PersonOutcome> => ({
				results: steps.map(() => ({
					person_id: `person_${distinctId}`,
					properties: {},
					created_at: 0,
				})),
				cached: false,
			}),
			lookup: async (): Promise<PersonRef | null> => null,
		},
		sink: {
			emit: async (events) => {
				options.emitted?.push(...events.map((e) => e.event));
				const too_big = new Set(options.tooBig);
				if (options.delivered !== undefined) {
					throw Object.assign(new Error("stream down"), { delivered: options.delivered, too_big });
				}
				return { too_big };
			},
		},
		meter: { record: (_project, usage) => void options.metered?.push(usage) },
		clock: { now: () => Date.now() },
	};
}

function v1Request(
	events: Array<{
		uuid: string;
		distinct_id: string;
		event?: string;
		properties?: Record<string, unknown>;
	}>,
	path = "/i/v1/analytics/events",
): Request {
	return new Request(`https://ingest.example.test/posthog${path}`, {
		method: "POST",
		body: JSON.stringify({
			created_at: new Date().toISOString(),
			batch: events.map((e) => ({ event: "e", timestamp: new Date().toISOString(), ...e })),
		}),
		headers: {
			authorization: `Bearer ${TOKEN}`,
			"content-type": "application/json",
			"user-agent": "t",
			"PostHog-Sdk-Info": "posthog-node/5.52.4",
			"PostHog-Attempt": "1",
			"PostHog-Request-Id": crypto.randomUUID(),
			"PostHog-Request-Timestamp": new Date().toISOString(),
		},
	});
}

/** `request` with `body` in place of its own, labelled `Content-Encoding: encoding`. */
function withEncodedBody(request: Request, encoding: string, body: Uint8Array): Request {
	const headers = new Headers(request.headers);
	headers.set("content-encoding", encoding);
	return new Request(request.url, { method: "POST", headers, body });
}

/**
 * A zstd frame of RLE blocks, each 128 KiB of one byte from four bytes of
 * body, built by hand, and ending in a block of the reserved type, which fails
 * whatever reads that far.
 */
function zstdRleBombWithCorruptEnd(blocks: number): Uint8Array {
	// The magic number, no content size, and a 128 KiB window.
	const header = [0x28, 0xb5, 0x2f, 0xfd, 0x00, (17 - 10) << 3];
	const out = new Uint8Array(header.length + blocks * 4 + 3);
	out.set(header);
	for (let i = 0; i < blocks; i++) {
		// Block type 1 (RLE), and the size it repeats to.
		const block = ((128 * 1024) << 3) | (1 << 1);
		out.set([block & 0xff, (block >> 8) & 0xff, block >> 16, 0], header.length + i * 4);
	}
	// Last-block bit, and block type 3, which is reserved.
	out.set([(3 << 1) | 1, 0, 0], header.length + blocks * 4);
	return out;
}

describe("v1, when the sink takes only some of the events", () => {
	it("asks for exactly the rest again", async () => {
		const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
		const response = await handleRequest(
			v1Request([
				{ uuid: a, distinct_id: "x" },
				{ uuid: b, distinct_id: "y" },
			]),
			{ deps: deps({ delivered: 1 }) },
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("retry-after")).toBe("1");
		expect(await resultsOf(response)).toEqual({
			[a]: { result: "ok" },
			[b]: { result: "retry", details: "not_persisted" },
		});
	});
});

// An identity event that asks for no person: PostHog's capture answers ok, and
// its ingestion drops the event (normalize-process-person-flag-step.ts).
describe("v1, for an event the pipeline refuses", () => {
	it("answers ok, as PostHog's capture does, and stores nothing", async () => {
		const uuid = crypto.randomUUID();
		const emitted: string[] = [];
		const request = v1Request([{ uuid, distinct_id: "x" }]);
		const body = JSON.parse(await request.clone().text());
		body.batch[0].event = "$identify";
		body.batch[0].options = { process_person_profile: false };
		const response = await handleRequest(
			// The method comes from the request being copied; naming it says so.
			new Request(request, { method: "POST", body: JSON.stringify(body) }),
			{ deps: deps({ emitted }) },
		);
		expect((await resultsOf(response))[uuid]).toEqual({ result: "ok" });
		expect(emitted).toEqual([]);
	});
});

describe("v1, for a project over quota", () => {
	it("answers 402, which the SDK does not retry", async () => {
		const response = await handleRequest(
			v1Request([{ uuid: crypto.randomUUID(), distinct_id: "x" }]),
			{
				deps: deps({ tenant: { quota: { events_remaining: 0, over_limit: true } } }),
			},
		);
		expect(response.status).toBe(402);
		expect(response.headers.get("retry-after")).toBeNull();
		expect(await response.json()).toMatchObject({ error: "billing_limit_exceeded" });
	});

	// PostHog checks quota only once something is left to publish.
	it("answers 200 with the drops when every event was invalid anyway", async () => {
		const uuid = crypto.randomUUID();
		const response = await handleRequest(v1Request([{ uuid, distinct_id: "" }]), {
			deps: deps({ tenant: { quota: { events_remaining: 0, over_limit: true } } }),
		});
		expect(response.status).toBe(200);
		expect((await resultsOf(response))[uuid]).toEqual({
			result: "drop",
			details: "missing_distinct_id",
		});
	});
});

function v0Request(): Request {
	return new Request("https://ingest.example.test/posthog/batch/", {
		method: "POST",
		body: JSON.stringify({
			api_key: TOKEN,
			batch: [
				{
					event: "a",
					uuid: "0199a1b2-0000-7000-8000-00000000000a",
					distinct_id: "x",
					properties: {},
				},
				{
					event: "b",
					uuid: "0199a1b2-0000-7000-8000-00000000000b",
					distinct_id: "y",
					properties: {},
				},
			],
		}),
	});
}

describe("v0, when the sink takes only some of the events", () => {
	it("answers 503, so the SDK sends the batch again", async () => {
		const response = await handleRequest(v0Request(), { deps: deps({ delivered: 1 }) });
		expect(response.status).toBe(503);
	});
});

// PostHog's CaptureError::EventTooBig, rust/capture/src/api.rs: 413.
describe("v0, for an event too big to ever store", () => {
	it("answers 413, so server SDKs split the batch until they can drop it", async () => {
		const response = await handleRequest(v0Request(), {
			deps: deps({ tooBig: ["0199a1b2-0000-7000-8000-00000000000b"] }),
		});
		expect(response.status).toBe(413);
	});

	it("answers 503 first when the sink also failed, since a retry can still save the rest", async () => {
		const response = await handleRequest(v0Request(), {
			deps: deps({ delivered: 0, tooBig: ["0199a1b2-0000-7000-8000-00000000000b"] }),
		});
		expect(response.status).toBe(503);
	});
});

describe("v0, for an event of a shape no SDK sends", () => {
	/** JSON's own: an object whose `toString` is no function, which `String` and `Date.parse` throw on. */
	const unreadable = { toString: 1 };
	const event = (
		extra: Record<string, unknown> = {},
		properties: Record<string, unknown> = {},
	) => ({
		event: "a",
		uuid: crypto.randomUUID(),
		distinct_id: "x",
		...extra,
		properties,
	});
	const batch = (events: unknown[]) =>
		new Request("https://ingest.example.test/posthog/batch/", {
			method: "POST",
			body: JSON.stringify({ api_key: TOKEN, batch: events }),
		});
	const queued = (emitted: string[], taken: CapturedBatch[]) => ({
		deps: deps({ emitted }),
		handoff: async (captured: CapturedBatch) => void taken.push(captured),
	});

	it.each([
		["an event that is null", null],
		["an event that is a number", 7],
		["an event that is a list", [event()]],
		["a timestamp that is an object", event({ timestamp: {} })],
		["a timestamp no text can be made of", event({ timestamp: unreadable })],
		["a timestamp that is a list", event({ timestamp: ["2026-09-17T12:00:00Z"] })],
		["a timestamp that is true", event({ timestamp: true })],
	])("refuses the request, 400, inline and before the queue: %s", async (_name, malformed) => {
		const emitted: string[] = [];
		const taken: CapturedBatch[] = [];
		const inline = await handleRequest(batch([event(), malformed]), { deps: deps({ emitted }) });
		expect(inline.status).toBe(400);
		const before = await handleRequest(batch([event(), malformed]), queued(emitted, taken));
		expect(before.status).toBe(400);
		// Nothing of it stored, and nothing queued for ingest to fail on.
		expect(emitted).toEqual([]);
		expect(taken).toEqual([]);
	});

	it("takes one whose property cannot be read, and ingests it behind the queue as inline: nothing thrown", async () => {
		const shapes = [unreadable, [unreadable], [[unreadable]], { a: unreadable }];
		const eventsOf = (visitor: string) =>
			shapes.flatMap((shape) => [
				event({ distinct_id: visitor, event: "$identify" }, { $anon_distinct_id: shape }),
				event({ distinct_id: visitor, event: "$create_alias" }, { alias: shape }),
				event({ distinct_id: visitor, event: "$autocapture" }, { $elements_chain: shape }),
				event(
					{ distinct_id: visitor, event: "$autocapture" },
					{
						$elements: [{ tag_name: shape, attr__class: shape, attr__id: shape, nth_child: shape }],
					},
				),
				event({ distinct_id: visitor, event: shape }),
				event(
					{ distinct_id: visitor },
					{ $session_id: shape, $current_url: shape, $raw_user_agent: shape, $set: shape },
				),
				event({
					distinct_id: visitor,
					timestamp: null,
					$set: shape,
					$set_once: shape,
					$unset: shape,
				}),
			]);
		// A project that samples reads each event's name to keep its exceptions: one of its kept visitors.
		const kept = ["v0", "v1", "v2", "v3", "v4", "v5", "v6", "v7"].find((id) =>
			keepsVisitor("p", id, 4),
		) as string;
		const projects: Array<[Partial<Tenant>, string]> = [
			[{}, "x"],
			[{ sample: 4 }, kept],
			[{ heatmaps_opt_in: true }, "x"],
		];
		for (const [tenant, visitor] of projects) {
			const events = eventsOf(visitor);
			const emitted: string[] = [];
			const inline = await handleRequest(batch(events), { deps: deps({ emitted, tenant }) });
			expect(inline.status).toBe(200);
			expect(emitted).toHaveLength(events.length);

			const later: string[] = [];
			const taken: CapturedBatch[] = [];
			const options = {
				deps: deps({ emitted: later, tenant }),
				handoff: async (captured: CapturedBatch) => void taken.push(captured),
			};
			expect((await handleRequest(batch(events), options)).status).toBe(200);
			expect(later).toEqual([]);
			expect(taken).toHaveLength(1);
			// What capture took, ingest stores: a throw here was a retry, 20 of them, and a dead letter.
			const result = await ingestCaptured(taken[0] as CapturedBatch, options);
			expect(result.accepted).toBe(events.length);
			expect(later).toEqual(emitted);
		}
	});

	it("ingests a batch queued before capture refused such a timestamp, at the time it was taken", async () => {
		const emitted: string[] = [];
		const options = { deps: deps({ emitted }) };
		const captured = {
			payload: {
				token: TOKEN,
				events: [event({ timestamp: unreadable }), event({ timestamp: [unreadable] })],
				sent_at: unreadable,
				bytes: 100,
			} as unknown as CapturedBatch["payload"],
			origin: null,
			client: { ip: null, userAgent: null },
			received: Date.now(),
		} as CapturedBatch;
		const result = await ingestCaptured(captured, options);
		expect(result.accepted).toBe(2);
		expect(emitted).toEqual(["a", "a"]);
	});
});

describe("a request whose events would carry more of their persons than one may", () => {
	// A megabyte of a person as stamped: eight events of theirs are the 8 MB a request's may carry.
	const big = { blob: "x".repeat(1_000_000 - 11) };
	const withBig = (emitted: string[]): IngestDeps => {
		const given = deps({ emitted });
		given.people.process = async (_project, distinctId, steps) => ({
			results: steps.map(() => ({
				person_id: `person_${distinctId}`,
				properties: big,
				created_at: 0,
			})),
			cached: false,
		});
		return given;
	};
	const uuid = (n: number) => `0199a1b2-0000-7000-8000-${String(n).padStart(12, "0")}`;
	const events = (count: number) =>
		Array.from({ length: count }, (_, n) => ({
			event: "e",
			uuid: uuid(n),
			distinct_id: "x",
			properties: {},
		}));
	const v0 = (count: number) =>
		new Request("https://ingest.example.test/posthog/batch/", {
			method: "POST",
			body: JSON.stringify({ api_key: TOKEN, batch: events(count) }),
		});

	/** A deduplicator that remembers: what one request stored is a copy in the next. */
	const remembering = (): IngestDeps["dedupe"] => {
		const taken = new Set<string>();
		return {
			claim: async (_tenant, wires) => {
				const copies = new Set<number>();
				for (const [index, wire] of wires.entries()) {
					if (taken.has(wire.uuid ?? "")) copies.add(index);
				}
				return {
					copies,
					settle: async (released) => {
						for (const [index, wire] of wires.entries()) {
							if (!copies.has(index) && !released.has(index)) taken.add(wire.uuid ?? "");
						}
					},
				};
			},
		};
	};

	it("v0: answers 503 where the deduplicator answered, so the same batch sent again stores the rest", async () => {
		const emitted: string[] = [];
		const given = { ...withBig(emitted), dedupe: remembering() };
		const over = await handleRequest(v0(10), { deps: given });
		expect(over.status).toBe(503);
		expect(emitted).toHaveLength(8);
		// As posthog-js sends it again: the eight stored are copies, the two past it are stamped and stored.
		expect((await handleRequest(v0(10), { deps: given })).status).toBe(200);
		expect(emitted).toHaveLength(10);
	});

	it("v0: without a deduplicator, stores the events within it and answers 413, as for an event too big, so a server SDK halves its batch", async () => {
		const emitted: string[] = [];
		expect((await handleRequest(v0(8), { deps: withBig(emitted) })).status).toBe(200);
		expect(emitted).toHaveLength(8);
		const over = await handleRequest(v0(10), { deps: withBig(emitted) });
		expect(over.status).toBe(413);
		expect(await over.text()).toBe("maximum person snapshot size exceeded");
		// The first eight of the ten stored; the two past it are the SDK's to send again.
		expect(emitted).toHaveLength(16);
		// Halved, as posthog-node sends it next, it is within it.
		expect((await handleRequest(v0(5), { deps: withBig(emitted) })).status).toBe(200);
	});

	it("v1: answers 200, the events past it asked for again by themselves", async () => {
		const emitted: string[] = [];
		const response = await handleRequest(v1Request(events(10)), { deps: withBig(emitted) });
		expect(response.status).toBe(200);
		const results = await resultsOf(response);
		expect(emitted).toHaveLength(8);
		expect(results[uuid(7)]).toEqual({ result: "ok" });
		expect(results[uuid(8)]).toEqual({ result: "retry", details: "not_persisted" });
		expect(results[uuid(9)]).toEqual({ result: "retry", details: "not_persisted" });
	});
});

// PostHog's v1 takes gzip, deflate, brotli and zstd (rust/capture/src/v1/util.rs).
// A Worker's DecompressionStream takes only the first two, so these run the
// other two through workerd's `node:zlib`, as a deployed Worker does.
describe("v1, with a brotli or zstd body", () => {
	const compress = { br: brotliCompressSync, zstd: zstdCompressSync };

	it.each(["br", "zstd"] as const)("inflates %s, and stores the events", async (encoding) => {
		const uuid = crypto.randomUUID();
		const emitted: string[] = [];
		const request = v1Request([{ uuid, distinct_id: "x" }]);
		const body = compress[encoding](await request.clone().text());
		const response = await handleRequest(withEncodedBody(request, encoding, body), {
			deps: deps({ emitted }),
		});
		expect(response.status).toBe(200);
		expect(await resultsOf(response)).toEqual({ [uuid]: { result: "ok" } });
		expect(emitted).toEqual(["e"]);
	});

	// workerd's brotli decoder hands back its output without leaving the call
	// that asked for it; read as it came, a big body would nest a call for
	// every chunk and overflow the stack.
	it.each(["br", "zstd"] as const)(
		"inflates a %s body just under the ceiling",
		async (encoding) => {
			const uuid = crypto.randomUUID();
			const request = v1Request([
				{ uuid, distinct_id: "x", properties: { pad: "x".repeat(9 * 1024 * 1024) } },
			]);
			const body = compress[encoding](await request.clone().text());
			const response = await handleRequest(withEncodedBody(request, encoding, body), {
				deps: deps(),
			});
			expect(response.status).toBe(200);
			expect(await resultsOf(response)).toEqual({ [uuid]: { result: "ok" } });
		},
	);

	// The zstd one is 32 MiB from 1 KiB, and its last block is corrupt: read
	// to its end it would be a 400, so a 413 means the decoder stopped at the
	// ceiling, in workerd as in Node.
	it.each([
		["br", () => brotliCompressSync(new Uint8Array(11 * 1024 * 1024))],
		["zstd", () => zstdRleBombWithCorruptEnd(256)],
	] as const)(
		"refuses a %s bomb with 413, which SDKs split rather than drop",
		async (encoding, bomb) => {
			const response = await handleRequest(withEncodedBody(v1Request([]), encoding, bomb()), {
				deps: deps(),
			});
			expect(response.status).toBe(413);
			expect(await response.json()).toMatchObject({ error: "payload_too_large" });
		},
	);

	// Not PostHog's, whose decoder allows 128 MiB: six bytes of header would
	// have the Worker set that much aside.
	it("refuses a zstd frame that asks for a window over 16 MiB", async () => {
		const uuid = crypto.randomUUID();
		const request = v1Request([{ uuid, distinct_id: "x" }]);
		const json = new TextEncoder().encode(await request.clone().text());
		/** The body as one raw block, in a frame asking for a window of 2^log bytes. */
		const frame = (log: number) => {
			const block = (json.length << 3) | 1;
			const header = [0x28, 0xb5, 0x2f, 0xfd, 0x00, (log - 10) << 3];
			return new Uint8Array([...header, block & 0xff, (block >> 8) & 0xff, block >> 16, ...json]);
		};
		const refused = await handleRequest(withEncodedBody(request, "zstd", frame(27)), {
			deps: deps(),
		});
		expect(await refused.json()).toMatchObject({ error: "request_decoding_error" });
		const taken = await handleRequest(withEncodedBody(request, "zstd", frame(24)), {
			deps: deps(),
		});
		expect(await resultsOf(taken)).toEqual({ [uuid]: { result: "ok" } });
	});

	// PostHog's RequestDecodingError, as decompress_invalid_br_data and
	// decompress_invalid_zstd_data have it.
	it.each(["br", "zstd"] as const)(
		"answers a body that is not %s with 400, as PostHog does",
		async (encoding) => {
			const garbage = new TextEncoder().encode(`this is not ${encoding}`);
			const response = await handleRequest(withEncodedBody(v1Request([]), encoding, garbage), {
				deps: deps(),
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: "request_decoding_error" });
		},
	);
});

// merge_single_outcome in PostHog's rust/capture/src/v1/analytics/process.rs.
describe("v1, for an event too big to ever store", () => {
	it("fatal_event_too_big: drops that one event, and takes the rest", async () => {
		const [fits, big] = [crypto.randomUUID(), crypto.randomUUID()];
		const response = await handleRequest(
			v1Request([
				{ uuid: fits, distinct_id: "x" },
				{ uuid: big, distinct_id: "y" },
			]),
			{ deps: deps({ tooBig: [big] }) },
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("retry-after")).toBeNull();
		expect(await resultsOf(response)).toEqual({
			[fits]: { result: "ok" },
			[big]: { result: "drop", details: "event_too_big" },
		});
	});
});

// PostHog's AI lane, from rust/capture/src/v1/analytics/process.rs at commit
// 32e0679b710122a757add9471be29002d32b993c: the same protocol, AI events only,
// an AI event being any whose name starts with `$ai_`.
describe("v1's AI endpoint", () => {
	const AI = "/i/v1/ai/events";

	/** One event of each name, sent to `path`: the answer by name, and what reached the sink. */
	async function send(path: string, names: string[], tenant?: Partial<Tenant>) {
		const events = names.map((event) => ({ uuid: crypto.randomUUID(), distinct_id: "x", event }));
		const emitted: string[] = [];
		const response = await handleRequest(v1Request(events, path), {
			deps: deps({ tenant, emitted }),
		});
		const results = await resultsOf(response);
		return {
			status: response.status,
			retry: response.headers.get("retry-after"),
			results: Object.fromEntries(events.map((e) => [e.event, results[e.uuid]])),
			emitted,
		};
	}

	const MISROUTED = { result: "drop", details: "misrouted_event" };

	it("ai_mode_drops_non_ai_events_and_publishes_the_rest", async () => {
		const sent = await send(AI, ["$ai_generation", "$pageview", "$exception"]);
		expect(sent.status).toBe(200);
		expect(sent.results).toEqual({
			$ai_generation: { result: "ok" },
			$pageview: MISROUTED,
			$exception: MISROUTED,
		});
		expect(sent.retry).toBeNull();
		expect(sent.emitted).toEqual(["$ai_generation"]);
	});

	// ai_mode_gates_on_the_ai_lane_predicate, under the prefix predicate.
	it("ai_mode_gates_on_the_ai_lane_predicate", async () => {
		const sent = await send(AI, [
			"$ai_generation",
			"$ai_span",
			"$ai_not_a_real_event",
			"$pageview",
			"$exception",
			"$$heatmap",
			"$aigeneration",
		]);
		expect(sent.results).toEqual({
			$ai_generation: { result: "ok" },
			$ai_span: { result: "ok" },
			$ai_not_a_real_event: { result: "ok" },
			$pageview: MISROUTED,
			$exception: MISROUTED,
			$$heatmap: MISROUTED,
			$aigeneration: MISROUTED,
		});
		expect(sent.emitted).toEqual(["$ai_generation", "$ai_span", "$ai_not_a_real_event"]);
	});

	it("takes a batch at /i/v1/b, where @plovent/browser sends, as at PostHog's path", async () => {
		for (const path of ["/i/v1/b", "/i/v1/b/"]) {
			const sent = await send(path, ["$pageview", "$exception"]);
			expect(sent.status).toBe(200);
			expect(sent.results).toEqual({ $pageview: { result: "ok" }, $exception: { result: "ok" } });
			expect(sent.emitted).toEqual(["$pageview", "$exception"]);
		}
	});

	it("events_mode_leaves_non_ai_events_alone", async () => {
		const sent = await send("/i/v1/analytics/events", [
			"$ai_generation",
			"$pageview",
			"$exception",
		]);
		expect(sent.results).toEqual({
			$ai_generation: { result: "ok" },
			$pageview: { result: "ok" },
			$exception: { result: "ok" },
		});
		expect(sent.emitted).toEqual(["$ai_generation", "$pageview", "$exception"]);
	});

	// PostHog's third name is `$ai_not_a_real_event`, off its old list; under
	// the prefix it is an AI event, so a name without the underscore stands in.
	it("ai_mode_batch_of_only_non_ai_events_returns_200_with_every_event_dropped", async () => {
		const sent = await send(AI, ["$pageview", "$exception", "$aigeneration"]);
		expect(sent.status).toBe(200);
		expect(sent.results).toEqual({
			$pageview: MISROUTED,
			$exception: MISROUTED,
			$aigeneration: MISROUTED,
		});
		expect(sent.retry).toBeNull();
		expect(sent.emitted).toEqual([]);
	});

	it("does not ask the quota when nothing is left to send", async () => {
		const sent = await send(AI, ["$pageview"], {
			quota: { events_remaining: 0, over_limit: true },
		});
		expect(sent.status).toBe(200);
		expect(sent.results).toEqual({ $pageview: MISROUTED });
	});
});

// posthog-python's AI batches reach 13 MiB — it sends once a batch passes
// 5 MiB, and an AI event may be 8 MiB — and it drops a batch refused with 413
// (consumer.py). The AI endpoints take them; the analytics ones need not.
describe("an AI-sized batch", () => {
	const events = () => [
		...Array.from({ length: 40 }, () => ({
			uuid: crypto.randomUUID(),
			distinct_id: "x",
			event: "$ai_generation",
			properties: { $ai_input: "x".repeat(128 * 1024) },
		})),
		{
			uuid: crypto.randomUUID(),
			distinct_id: "x",
			event: "$ai_generation",
			properties: { $ai_input: "x".repeat(8 * 1024 * 1024) },
		},
	];

	it("is taken at /i/v0/ai/batch/, and refused at /batch/", async () => {
		const body = JSON.stringify({ api_key: TOKEN, batch: events() });
		const post = (path: string) =>
			handleRequest(
				new Request(`https://ingest.example.test/posthog${path}`, { method: "POST", body }),
				{
					deps: deps(),
				},
			);
		expect((await post("/i/v0/ai/batch/")).status).toBe(200);
		expect((await post("/batch/")).status).toBe(413);
	});

	it("is taken at /i/v1/ai/events, and refused at /i/v1/analytics/events", async () => {
		const batch = events();
		const ai = await handleRequest(v1Request(batch, "/i/v1/ai/events"), { deps: deps() });
		expect(ai.status).toBe(200);
		const analytics = await handleRequest(v1Request(batch), { deps: deps() });
		expect(analytics.status).toBe(413);
	});
});

describe("measuring capture", () => {
	/** A deduplicator that says every event is a copy, so whether it was asked shows. */
	const everyCopy: IngestDeps["dedupe"] = {
		claim: async (_tenant, events) => ({
			copies: new Set(events.map((_, index) => index)),
			settle: async () => {},
		}),
	};

	it("says where a batch's time went, where the deployment measures it", async () => {
		const response = await handleRequest(v0Request(), { deps: deps(), serverTiming: true });
		expect(response.headers.get("server-timing")).toMatch(
			/^dedupe;dur=[\d.]+, sink;dur=[\d.]+, ingest;dur=[\d.]+$/,
		);
		const plain = await handleRequest(v0Request(), { deps: deps() });
		expect(plain.headers.get("server-timing")).toBeNull();
	});

	it("skips the deduplicator for a request that asks, only where the deployment allows it", async () => {
		const asking = () => {
			const request = v0Request();
			request.headers.set("x-plovent-dedupe", "off");
			return request;
		};
		const allowed: string[] = [];
		await handleRequest(asking(), {
			deps: { ...deps({ emitted: allowed }), dedupe: everyCopy },
			dedupeBypass: true,
		});
		expect(allowed.length).toBeGreaterThan(0);
		const refused: string[] = [];
		await handleRequest(asking(), { deps: { ...deps({ emitted: refused }), dedupe: everyCopy } });
		expect(refused).toEqual([]);
	});
});

describe("the ingest lab's arms", () => {
	const armed = (name: string) => {
		const request = v0Request();
		request.headers.set("x-plovent-lab-arm", name);
		request.headers.set("origin", "https://site.test");
		return request;
	};

	it("ingests inline with an arm's own deps", async () => {
		const swapped: string[] = [];
		const response = await handleRequest(armed("b"), {
			deps: deps(),
			lab: { b: { inline: () => deps({ emitted: swapped }) } },
		});
		expect(response.status).toBe(200);
		expect(swapped.length).toBeGreaterThan(0);
	});

	it("hands a batch off with what ingest reads of its request, and answers once taken", async () => {
		const emitted: string[] = [];
		const taken: CapturedBatch[] = [];
		const options = {
			deps: deps({ emitted }),
			lab: { d: { handoff: async (batch: CapturedBatch) => void taken.push(batch) } },
		};
		const response = await handleRequest(armed("d"), options);
		expect(response.status).toBe(200);
		expect(emitted).toEqual([]);
		expect(taken[0]?.origin).toBe("https://site.test");
		// Ingested later, elsewhere, as the request would have been.
		const result = await ingestCaptured(taken[0] as CapturedBatch, options);
		expect(result.accepted).toBeGreaterThan(0);
		expect(emitted.length).toBe(result.accepted);
	});

	it("gives exception processing a consumer's batch, so its issues are linked together", async () => {
		const contexts: Array<{ origin: string | null; batch?: object }> = [];
		const batch = {};
		const captured: CapturedBatch = {
			payload: {
				token: TOKEN,
				events: [
					{
						event: "$exception",
						uuid: "0199a1b2-0000-7000-8000-00000000000e",
						distinct_id: "x",
						properties: { $exception_list: [{ type: "TypeError", value: "x" }] },
					},
				],
				sent_at: null,
				bytes: 100,
			} as unknown as CapturedBatch["payload"],
			origin: "https://site.test",
			client: { ip: null, userAgent: null },
			received: Date.now(),
		} as CapturedBatch;
		const exceptions = {
			process: async (_project: string, events: readonly unknown[], context?: never) => {
				contexts.push(context ?? { origin: null });
				return events.map(() => ({ kind: "failed" as const, properties: {} }));
			},
		};
		await ingestCaptured(captured, { deps: { ...deps(), exceptions }, batch });
		expect(contexts).toHaveLength(1);
		expect(contexts[0]?.batch).toBe(batch);
		expect(contexts[0]?.origin).toBe("https://site.test");
	});

	it("answers 5xx where the handoff fails, so the SDK sends it again", async () => {
		const response = await handleRequest(armed("d"), {
			deps: deps(),
			lab: {
				d: {
					handoff: async () => {
						throw new Error("queue down");
					},
				},
			},
		});
		expect(response.status).toBeGreaterThanOrEqual(500);
	});

	it("says how long a handoff took, v0 and v1, where the deployment measures it", async () => {
		const lab = { d: { handoff: async () => {} } };
		const v0 = await handleRequest(armed("d"), { deps: deps(), lab, serverTiming: true });
		expect(v0.headers.get("server-timing")).toMatch(/^handoff;dur=[\d.]+$/);
		const request = v1Request([{ uuid: "0199a1b2-0000-7000-8000-0000000000aa", distinct_id: "v" }]);
		request.headers.set("x-plovent-lab-arm", "d");
		const v1 = await handleRequest(request, { deps: deps(), lab, serverTiming: true });
		expect(v1.status).toBe(200);
		expect(v1.headers.get("server-timing")).toMatch(/^handoff;dur=[\d.]+$/);
		const quiet = await handleRequest(armed("d"), { deps: deps(), lab });
		expect(quiet.headers.get("server-timing")).toBeNull();
	});

	it("tells an over-quota project so at capture, and hands nothing off", async () => {
		const taken: CapturedBatch[] = [];
		const over = { quota: { events_remaining: 0, over_limit: true } };
		const handoff = { d: { handoff: async (batch: CapturedBatch) => void taken.push(batch) } };
		const v0 = await handleRequest(armed("d"), { deps: deps({ tenant: over }), lab: handoff });
		const request = v1Request([{ uuid: "0199a1b2-0000-7000-8000-000000000001", distinct_id: "v" }]);
		request.headers.set("x-plovent-lab-arm", "d");
		const v1 = await handleRequest(request, { deps: deps({ tenant: over }), lab: handoff });
		expect(taken).toEqual([]);
		expect(v1.status).toBe(402);
		// v0 answers as PostHog's capture answers a billing limit: Ok, dropped, not retried.
		expect(v0.status).toBe(200);
	});

	it("refuses an unknown project at capture, before handing it off", async () => {
		const taken: CapturedBatch[] = [];
		const request = armed("d");
		const body = JSON.parse(await request.clone().text()) as Record<string, unknown>;
		const unknown = new Request(request, {
			method: "POST",
			body: JSON.stringify({ ...body, api_key: "phc_nobody" }),
		});
		const response = await handleRequest(unknown, {
			deps: deps(),
			lab: { d: { handoff: async (batch: CapturedBatch) => void taken.push(batch) } },
		});
		expect(response.status).toBe(401);
		expect(taken).toEqual([]);
	});

	it("ingests inline where the deployment runs no lab, whatever the request names", async () => {
		const emitted: string[] = [];
		await handleRequest(armed("d"), { deps: deps({ emitted }) });
		expect(emitted.length).toBeGreaterThan(0);
	});
});

describe("a project sampling its visitors past its budget, at capture", () => {
	const SAMPLE = 4;
	const ids = Array.from({ length: 64 }, (_, i) => `visitor-${i}`);
	// Visitors it keeps and leaves out at one in 4, by ingest's own rule.
	const KEPT = ids.find((id) => keepsVisitor("p", id, SAMPLE)) as string;
	const [OUT, OUT_TOO] = ids.filter((id) => !keepsVisitor("p", id, SAMPLE)) as [string, string];

	const event = (distinct_id: string, name = "$pageview", properties = {}) => ({
		event: name,
		uuid: crypto.randomUUID(),
		distinct_id,
		properties,
	});
	type Sent = ReturnType<typeof event>;
	const v0 = (events: Sent[], path = "/batch/") =>
		new Request(`https://ingest.example.test/posthog${path}`, {
			method: "POST",
			body: JSON.stringify({ api_key: TOKEN, batch: events }),
		});

	/** Capture behind a handoff, for a project keeping one visitor in `sample`. */
	function queued(sample?: number, tenant: Partial<Tenant> = {}) {
		const taken: CapturedBatch[] = [];
		const metered: UsageRecord[] = [];
		const emitted: string[] = [];
		const options = {
			deps: deps({
				tenant: { ...(sample === undefined ? {} : { sample }), ...tenant },
				metered,
				emitted,
			}),
			handoff: async (batch: CapturedBatch) => void taken.push(batch),
		};
		const queuedIds = () =>
			taken.flatMap((batch) =>
				batch.payload.events.map((wire) => `${wire.event} ${wire.distinct_id}`),
			);
		const sampledOut = () => metered.reduce((n, usage) => n + (usage.sampled_out ?? 0), 0);
		return { options, taken, metered, emitted, queuedIds, sampledOut };
	}

	it("queues the visitors it keeps and an exception from any, and counts the rest once", async () => {
		const capture = queued(SAMPLE);
		const response = await handleRequest(
			v0([event(KEPT), event(OUT), event(OUT, "$exception"), event(OUT_TOO)]),
			capture.options,
		);
		expect(response.status).toBe(200);
		expect(capture.queuedIds()).toEqual([`$pageview ${KEPT}`, `$exception ${OUT}`]);
		expect(capture.metered).toEqual([{ events: 0, bytes_in: 0, do_touches: 0, sampled_out: 2 }]);
		// The consumer stores what was queued, and counts none of it sampled out again.
		const result = await ingestCaptured(capture.taken[0] as CapturedBatch, capture.options);
		expect(result.accepted).toBe(2);
		expect(capture.emitted).toEqual(["$pageview", "$exception"]);
		expect(capture.sampledOut()).toBe(2);
	});

	it("answers a batch it leaves out whole as one it took, and queues nothing", async () => {
		const taken = await handleRequest(v0([event(KEPT)]), queued(SAMPLE).options);
		const capture = queued(SAMPLE);
		const request = v0([event(OUT), event(OUT_TOO)]);
		const bytes = (await request.clone().text()).length;
		const response = await handleRequest(request, capture.options);
		expect(response.status).toBe(taken.status);
		expect(await response.text()).toBe(await taken.text());
		expect(capture.taken).toEqual([]);
		// Its bytes counted here, as ingest would have.
		expect(capture.metered).toEqual([
			{ events: 0, bytes_in: bytes, do_touches: 0, sampled_out: 2 },
		]);

		const v1 = queued(SAMPLE);
		const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
		const answer = await handleRequest(
			v1Request([
				{ uuid: a, distinct_id: OUT },
				{ uuid: b, distinct_id: OUT_TOO },
			]),
			v1.options,
		);
		expect(answer.status).toBe(200);
		expect(await resultsOf(answer)).toEqual({ [a]: { result: "ok" }, [b]: { result: "ok" } });
		expect(v1.taken).toEqual([]);
		expect(v1.sampledOut()).toBe(2);
	});

	it("leaves them out on every path that carries events", async () => {
		for (const path of ["/e/", "/i/v0/e/", "/batch/", "/i/v0/ai/batch/"]) {
			const capture = queued(SAMPLE);
			const name = path.includes("ai") ? "$ai_generation" : "$pageview";
			const response = await handleRequest(
				v0([event(KEPT, name), event(OUT, name)], path),
				capture.options,
			);
			expect(response.status, path).toBe(200);
			expect(capture.queuedIds(), path).toEqual([`${name} ${KEPT}`]);
			expect(capture.sampledOut(), path).toBe(1);
		}
		for (const [path, name] of [
			["/i/v1/analytics/events", "$pageview"],
			["/i/v1/ai/events", "$ai_generation"],
		] as const) {
			const capture = queued(SAMPLE);
			const [kept, out] = [crypto.randomUUID(), crypto.randomUUID()];
			const response = await handleRequest(
				v1Request(
					[
						{ uuid: kept, distinct_id: KEPT, event: name },
						{ uuid: out, distinct_id: OUT, event: name },
					],
					path,
				),
				capture.options,
			);
			expect(await resultsOf(response), path).toEqual({
				[kept]: { result: "ok" },
				[out]: { result: "ok" },
			});
			expect(capture.queuedIds(), path).toEqual([`${name} ${KEPT}`]);
			expect(capture.sampledOut(), path).toBe(1);
		}
	});

	it("leaves them out inline too, counted once", async () => {
		const capture = queued(SAMPLE);
		const inline = { deps: capture.options.deps };
		expect((await handleRequest(v0([event(KEPT), event(OUT)]), inline)).status).toBe(200);
		expect(capture.emitted).toEqual(["$pageview"]);
		expect(capture.sampledOut()).toBe(1);
		// Left out before ingest, which counted only what it stored.
		expect(capture.metered.find((usage) => usage.events > 0)?.sampled_out).toBeUndefined();
		// None left: nothing ingested, and the SDK told it was taken.
		const response = await handleRequest(v0([event(OUT_TOO)]), inline);
		expect(response.status).toBe(200);
		expect(capture.emitted).toEqual(["$pageview"]);
		expect(capture.sampledOut()).toBe(2);
		const uuid = crypto.randomUUID();
		const v1 = await handleRequest(v1Request([{ uuid, distinct_id: OUT }]), inline);
		expect(await resultsOf(v1)).toEqual({ [uuid]: { result: "ok" } });
		expect(capture.emitted).toEqual(["$pageview"]);
		expect(capture.sampledOut()).toBe(3);
	});

	it("decides an identify by the id it identifies as, as ingest stores it", async () => {
		const capture = queued(SAMPLE);
		await handleRequest(
			v0([
				event(KEPT, "$identify", { $anon_distinct_id: OUT }),
				event(OUT, "$identify", { $anon_distinct_id: KEPT }),
			]),
			capture.options,
		);
		expect(capture.queuedIds()).toEqual([`$identify ${KEPT}`]);
		expect(capture.sampledOut()).toBe(1);
	});

	it("leaves a cookieless event to ingest, which knows its visitor by their daily hash", async () => {
		const capture = queued(SAMPLE);
		await handleRequest(v0([event(OUT, "$pageview", { $cookieless_mode: true })]), capture.options);
		expect(capture.queuedIds()).toEqual([`$pageview ${OUT}`]);
		expect(capture.metered).toEqual([]);
	});

	it("keeps every visitor of a project that samples none, as it always did", async () => {
		for (const sample of [undefined, 1]) {
			const capture = queued(sample);
			await handleRequest(v0([event(KEPT), event(OUT)]), capture.options);
			expect(capture.queuedIds()).toEqual([`$pageview ${KEPT}`, `$pageview ${OUT}`]);
			expect(capture.metered).toEqual([]);
		}
	});

	it("still leaves out at ingest a batch queued before the rate rose", async () => {
		const before = queued(1);
		await handleRequest(v0([event(KEPT), event(OUT)]), before.options);
		const after = queued(SAMPLE);
		await ingestCaptured(before.taken[0] as CapturedBatch, after.options);
		expect(after.emitted).toEqual(["$pageview"]);
		expect(after.sampledOut()).toBe(1);
	});

	it("counts nothing sampled out for a project over its quota, refused as before", async () => {
		const capture = queued(SAMPLE, { quota: { events_remaining: 0, over_limit: true } });
		await handleRequest(v0([event(OUT)]), capture.options);
		await handleRequest(v0([event(OUT)]), { deps: capture.options.deps });
		expect(capture.taken).toEqual([]);
		expect(capture.metered).toEqual([]);
	});
});
