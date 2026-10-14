/**
 * What the biggest legal request costs in memory.
 *
 * A Worker has **128 MB**, and that — not CPU — is the limit the ingest path
 * can actually hit: a JSON body takes several times its own size once parsed,
 * and `AI_LIMITS` lets a request carry 14 MiB because posthog-python sends AI
 * batches that big. The decode ceilings in `packages/wire-posthog` exist to
 * keep the worst case under 128 MB, and until now the number behind them was a
 * one-off measurement written into a comment. This measures it, repeatably.
 *
 * ## How, and why it is done the long way
 *
 * Three processes per shape. One **builds** the body and writes it to a file.
 * One **measures**: it reads those bytes and does only what a Worker does —
 * decode, ingest, serialize. One measures **nothing**, to price the runtime
 * itself. Peak RSS is a process-lifetime high-water mark that never comes
 * down, so a harness that generates its payload in the same process as it
 * measures is mostly measuring its own generator. The first version of this
 * file did exactly that and reported 345 MB for an 8 MB payload.
 *
 * The last shape is not a size but an attack: a few kilobytes of gzip that
 * inflate to a gigabyte. It must be refused, and — the point of measuring
 * rather than asserting — refused without ever holding the gigabyte.
 *
 * Usage:
 *   node --experimental-strip-types bench/src/memory.ts
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySink, RecordingMeter, toRecord } from "@plovent/adapters";
import { type IngestDeps, ingest } from "@plovent/ingest";
import { MemoryPersonObjects, PersonLayer } from "@plovent/person/portable";
import {
	ANALYTICS_LIMITS,
	type DecodeLimits,
	decodeRequest,
	readV1Batch,
	readV1Context,
	V1_AI_LIMITS,
	V1_LIMITS,
	type WireEvent,
	type WirePayload,
} from "@plovent/wire-posthog";
import { PerfectCache } from "./simulate.ts";

/** What a Worker gets, and what every number here is measured against. */
const WORKER_MEMORY_BYTES = 128 * 1024 * 1024;

const TOKEN = "phc_bench";
const MIB = 1024 * 1024;

interface Shape {
	name: string;
	/** The ceilings this shape is built to sit just under. */
	limits: DecodeLimits;
	protocol: "v0" | "v1";
	/** Whether the body is sent gzipped, as posthog-js sends it. */
	gzip: boolean;
	/** AI events rather than pageviews: far larger, and priced at ingest. */
	ai: boolean;
}

const SHAPES: Record<string, Shape> = {
	"analytics-json": {
		name: "v0 analytics, plain JSON",
		limits: ANALYTICS_LIMITS,
		protocol: "v0",
		gzip: false,
		ai: false,
	},
	"analytics-gzip": {
		name: "v0 analytics, gzip",
		limits: ANALYTICS_LIMITS,
		protocol: "v0",
		gzip: true,
		ai: false,
	},
	"v1-json": {
		name: "v1 analytics, plain JSON",
		limits: V1_LIMITS,
		protocol: "v1",
		gzip: false,
		ai: false,
	},
	"v1-gzip": {
		name: "v1 analytics, gzip",
		limits: V1_LIMITS,
		protocol: "v1",
		gzip: true,
		ai: false,
	},
	"ai-json": {
		name: "v1 AI, plain JSON",
		limits: V1_AI_LIMITS,
		protocol: "v1",
		gzip: false,
		ai: true,
	},
	"gzip-bomb": {
		name: "gzip bomb, 1 GB from a few KB",
		limits: ANALYTICS_LIMITS,
		protocol: "v0",
		gzip: true,
		ai: false,
	},
};

// ---------------------------------------------------------------------------
// Building a body. Its own process, so its cost is not charged to the measure.
// ---------------------------------------------------------------------------

/** One event of the size the SDKs really send. */
function makeEvent(index: number, ai: boolean): WireEvent {
	if (ai) {
		return {
			event: "$ai_generation",
			properties: {
				distinct_id: `user_${index % 5_000}`,
				$ai_model: "gpt-4o-mini",
				$ai_provider: "openai",
				$ai_input_tokens: 1_200,
				$ai_output_tokens: 300,
				$ai_input: [{ role: "user", content: "Summarize this thread. ".repeat(40) }],
				$ai_output_choices: [
					{ role: "assistant", content: "The webhook delivery failed. ".repeat(30) },
				],
			},
			timestamp: new Date().toISOString(),
			uuid: crypto.randomUUID(),
		};
	}
	return {
		event: "$pageview",
		properties: {
			distinct_id: `anon_${index % 20_000}`,
			$session_id: `sess_${index % 4_000}`,
			$current_url: `https://example.com/docs/page-${index}`,
			$lib: "web",
			$lib_version: "1.200.0",
			$browser: "Chrome",
			blob: "x".repeat(400),
		},
		timestamp: new Date().toISOString(),
		uuid: crypto.randomUUID(),
	};
}

function v0Envelope(events: WireEvent[]): string {
	return JSON.stringify({ api_key: TOKEN, batch: events });
}

function v1Envelope(events: WireEvent[]): string {
	return JSON.stringify({
		api_key: TOKEN,
		historical_migration: false,
		created_at: new Date().toISOString(),
		batch: events.map((event) => {
			const properties = (event.properties ?? {}) as Record<string, unknown>;
			return {
				event: event.event,
				uuid: event.uuid ?? crypto.randomUUID(),
				distinct_id: String(properties.distinct_id ?? "anon_unknown"),
				timestamp: event.timestamp ?? new Date().toISOString(),
				session_id: null,
				window_id: null,
				properties,
			};
		}),
	});
}

/**
 * The largest body the ceilings allow: events are added until the envelope
 * passes, then removed until it fits. Sizing by arithmetic instead is how the
 * first version of this file had three shapes silently refused rather than
 * measured — so the result is checked against both ceilings before it is used.
 */
function largestBody(shape: Shape): { body: string; events: number } {
	const envelope = shape.protocol === "v0" ? v0Envelope : v1Envelope;
	// The gzipped shapes are capped by what they inflate to, not by what is
	// sent; the plain ones by whichever ceiling is lower.
	const ceiling = shape.gzip
		? shape.limits.decoded
		: Math.min(shape.limits.body, shape.limits.decoded);

	const events: WireEvent[] = [];
	let index = 0;
	while (Buffer.byteLength(envelope(events)) < ceiling) {
		// Grow in blocks, or a 14 MB body costs a million re-serializations.
		const block = Math.max(1, Math.floor((ceiling - Buffer.byteLength(envelope(events))) / 2_000));
		for (let i = 0; i < block; i++) events.push(makeEvent(index++, shape.ai));
	}
	while (events.length > 1 && Buffer.byteLength(envelope(events)) > ceiling) events.pop();

	const body = envelope(events);
	if (Buffer.byteLength(body) > ceiling)
		throw new Error(`${shape.name}: could not fit the ceiling`);
	return { body, events: events.length };
}

/** A gigabyte of zeroes in a few kilobytes. gzip members concatenate. */
async function bombBody(): Promise<Uint8Array> {
	const stream = new Blob([new Uint8Array(4 * MIB)])
		.stream()
		.pipeThrough(new CompressionStream("gzip"));
	const once = new Uint8Array(await new Response(stream).arrayBuffer());
	const bomb = new Uint8Array(once.length * 256);
	for (let i = 0; i < 256; i++) bomb.set(once, i * once.length);
	return bomb;
}

async function gzipOf(text: string): Promise<Uint8Array> {
	const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function build(key: string, path: string): Promise<void> {
	const shape = SHAPES[key];
	if (!shape) throw new Error(`unknown shape: ${key}`);

	if (key === "gzip-bomb") {
		writeFileSync(path, await bombBody());
		writeFileSync(`${path}.meta`, JSON.stringify({ events: 0, decoded: 1024 * MIB }));
		return;
	}

	const { body, events } = largestBody(shape);
	const sent = shape.gzip ? await gzipOf(body) : Buffer.from(body, "utf8");
	writeFileSync(path, sent);
	writeFileSync(`${path}.meta`, JSON.stringify({ events, decoded: Buffer.byteLength(body) }));
}

// ---------------------------------------------------------------------------
// Measuring. Its own process, which reads bytes and does what a Worker does.
// ---------------------------------------------------------------------------

function deps(): IngestDeps {
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	return {
		tenants: {
			byToken: async (token) =>
				token === TOKEN ? { project_id: "bench", enabled: true, quota: null } : null,
		},
		people: new PersonLayer({ objects: objects.get, cache: new PerfectCache() }),
		sink: new MemorySink(),
		meter: new RecordingMeter(),
		clock: { now: () => Date.now() },
		geo: { country: "GB", region: "England", city: "London" },
	};
}

function v1Headers(gzip: boolean): Record<string, string> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		authorization: `Bearer ${TOKEN}`,
		"posthog-sdk-info": "posthog-node/5.9.4",
		"posthog-request-id": crypto.randomUUID(),
		"posthog-request-timestamp": new Date().toISOString(),
		"posthog-attempt": "1",
		"user-agent": "posthog-node/5.9.4",
	};
	if (gzip) headers["content-encoding"] = "gzip";
	return headers;
}

interface Measured {
	key: string;
	events: number;
	body_bytes: number;
	decoded_bytes: number;
	heap_after_decode: number;
	heap_after_ingest: number;
	heap_after_serialize: number;
	peak_rss: number;
	refused: string | null;
}

const heap = () => process.memoryUsage().heapUsed;

async function measure(key: string, path: string): Promise<Measured> {
	const shape = SHAPES[key];
	if (!shape) throw new Error(`unknown shape: ${key}`);

	const sent = readFileSync(path);
	const meta = JSON.parse(readFileSync(`${path}.meta`, "utf8")) as {
		events: number;
		decoded: number;
	};

	const url =
		shape.protocol === "v0"
			? `https://in.example.com/e/${shape.gzip ? "?compression=gzip-js" : ""}`
			: `https://in.example.com/i/v1/${shape.ai ? "ai" : "analytics"}/events`;
	const request = new Request(url, {
		method: "POST",
		headers:
			shape.protocol === "v0" ? { "content-type": "application/json" } : v1Headers(shape.gzip),
		body: sent as unknown as BodyInit,
	});

	const baseline = heap();

	let payload: WirePayload | null = null;
	let refused: string | null = null;
	try {
		if (shape.protocol === "v0") {
			payload = await decodeRequest(request, shape.limits);
		} else {
			const context = readV1Context(request.headers);
			const batch = await readV1Batch(request, context, shape.limits);
			payload = {
				token: context.token ?? TOKEN,
				events: batch.events.flatMap((event) => (event.wire ? [event.wire] : [])),
				sent_at: context.sentAt,
				bytes: batch.bytes,
				force_personless: batch.personless,
			};
		}
	} catch (error) {
		refused = error instanceof Error ? error.message : String(error);
	}
	const afterDecode = heap() - baseline;

	let sink: MemorySink | null = null;
	if (payload) {
		const ingestDeps = deps();
		await ingest(payload, ingestDeps);
		sink = ingestDeps.sink as MemorySink;
	}
	const afterIngest = heap() - baseline;

	// What the Pipelines sink holds while it chunks: the records, serialized.
	// A Worker pays for this at the same moment it still holds everything above.
	let serializedBytes = 0;
	if (sink) {
		const lines = sink.events.map((event) => JSON.stringify(toRecord(event)));
		serializedBytes = lines.reduce((sum, line) => sum + line.length + 1, 0);
		if (serializedBytes === 0 && sink.events.length > 0) throw new Error("serialized nothing");
	}
	const afterSerialize = heap() - baseline;

	return {
		key,
		events: payload?.events.length ?? meta.events,
		body_bytes: sent.byteLength,
		decoded_bytes: meta.decoded,
		heap_after_decode: afterDecode,
		heap_after_ingest: afterIngest,
		heap_after_serialize: afterSerialize,
		peak_rss: process.resourceUsage().maxRSS * 1024,
		refused,
	};
}

// ---------------------------------------------------------------------------
// The three roles, and the parent that drives them.
// ---------------------------------------------------------------------------

const here = new URL(import.meta.url).pathname;
const flag = (name: string): string | null => {
	const index = process.argv.indexOf(`--${name}`);
	return index >= 0 ? (process.argv[index + 1] ?? null) : null;
};

const buildKey = flag("build");
const measureKey = flag("measure");

if (buildKey) {
	await build(buildKey, flag("path") as string);
} else if (measureKey === "baseline") {
	// The runtime alone, so every other row can be read net of it.
	console.log(`__RESULT__${JSON.stringify({ peak_rss: process.resourceUsage().maxRSS * 1024 })}`);
} else if (measureKey) {
	console.log(`__RESULT__${JSON.stringify(await measure(measureKey, flag("path") as string))}`);
} else {
	const dir = mkdtempSync(join(tmpdir(), "plovent-memory-"));
	try {
		const run = (args: string[]): string => {
			const child = spawnSync(process.execPath, ["--experimental-strip-types", here, ...args], {
				encoding: "utf8",
				maxBuffer: 64 * MIB,
			});
			if (child.status !== 0) {
				console.error(`${args.join(" ")} failed:\n${child.stderr}`);
				process.exit(1);
			}
			return child.stdout;
		};

		const resultOf = (stdout: string, what: string): Record<string, number> => {
			const line = stdout.split("\n").find((each) => each.startsWith("__RESULT__"));
			if (!line) {
				console.error(`${what} produced no result:\n${stdout}`);
				process.exit(1);
			}
			return JSON.parse(line.slice("__RESULT__".length)) as Record<string, number>;
		};

		const baselineRss = resultOf(run(["--measure", "baseline"]), "baseline").peak_rss as number;

		const results: Measured[] = [];
		for (const key of Object.keys(SHAPES)) {
			const path = join(dir, `${key}.body`);
			run(["--build", key, "--path", path]);
			results.push(resultOf(run(["--measure", key, "--path", path]), key) as unknown as Measured);
		}

		const mb = (bytes: number) => (bytes / MIB).toFixed(1);

		console.log(`\n# Memory at the decode ceilings\n`);
		console.log(
			`Node ${process.versions.node}. Each body is built in one process and measured in\n` +
				`another, so a peak is the measurement's and not the generator's. The runtime\n` +
				`alone peaks at ${mb(baselineRss)} MB, and **Payload** is each row net of that.\n` +
				`A Worker has **${WORKER_MEMORY_BYTES / MIB} MB**. Node is not workerd and its heap is not\n` +
				`workerd's: read the amplification, not the absolute megabytes.\n`,
		);
		console.log(
			"| Shape | Events | Sent | Decoded | Heap: decode | + ingest | + serialize | Peak RSS | Payload | ×|",
		);
		console.log("|---|---|---|---|---|---|---|---|---|---|");

		for (const result of results) {
			const shape = SHAPES[result.key] as Shape;
			const payloadRss = result.peak_rss - baselineRss;
			const amplification = result.decoded_bytes > 0 ? payloadRss / result.decoded_bytes : 0;
			console.log(
				`| ${shape.name} | ${result.refused ? "—" : result.events.toLocaleString("en-US")} | ` +
					`${mb(result.body_bytes)} MB | ${mb(result.decoded_bytes)} MB | ` +
					`${mb(result.heap_after_decode)} MB | ${mb(result.heap_after_ingest)} MB | ` +
					`${mb(result.heap_after_serialize)} MB | ${mb(result.peak_rss)} MB | ` +
					`${mb(payloadRss)} MB | ${amplification.toFixed(1)}× |`,
			);
		}

		const bomb = results.find((result) => result.key === "gzip-bomb");
		if (bomb) {
			console.log(
				`\nThe bomb was ${bomb.refused ? `refused — \`${bomb.refused}\`` : "**NOT REFUSED**"}, ` +
					`having held\n${mb(bomb.peak_rss - baselineRss)} MB of the ${mb(bomb.decoded_bytes)} MB it claimed: ` +
					`the streaming cap in \`limits.ts\`\nabandons the payload at the ceiling rather than inflating it and then measuring.`,
			);
		}

		const legal = results.filter((result) => result.key !== "gzip-bomb" && !result.refused);
		if (legal.length === 0) {
			console.error(
				"\nEvery legal shape was refused — the harness is not measuring what it claims.",
			);
			process.exit(1);
		}
		const worst = legal.reduce((a, b) => (a.peak_rss > b.peak_rss ? a : b));
		const worstPayload = worst.peak_rss - baselineRss;

		const worstHeap = legal.reduce((a, b) =>
			a.heap_after_serialize > b.heap_after_serialize ? a : b,
		);

		console.log(`
## What this means

**A decoded body costs many times its own size to hold.** At the worst legal
shape — ${(SHAPES[worstHeap.key] as Shape).name}, ${worstHeap.events.toLocaleString("en-US")} events — ${mb(worstHeap.decoded_bytes)} MB of JSON
is ${mb(worstHeap.heap_after_serialize)} MB of live heap by the time the records are serialized,
about ${(worstHeap.heap_after_serialize / worstHeap.decoded_bytes).toFixed(0)}×, and the process's peak RSS runs to
${(worstPayload / worst.decoded_bytes).toFixed(0)}× once uncollected garbage is counted. Parsing a
megabyte of JSON into thousands of objects with property bags is simply
expensive, and every stage — the parsed envelope, the normalized events, the
serialized records — is live at once.

**Against a Worker's ${WORKER_MEMORY_BYTES / MIB} MB, that is the number to worry about**, not CPU.
The live-heap figure says one such request fits with little to spare, and an
isolate serves requests concurrently. But this is Node: workerd's allocator,
GC and accounting are its own, and none of it can be measured from here.

So this is a flag, not a verdict. **It is the first thing the deployment should
settle**, and it settles cheaply: send the largest body each ceiling allows to
a deployed Worker and see whether it answers or logs "Worker exceeded memory
limit". If it breaches, the fix is not a lower ceiling — an SDK that sends
14 MiB would then lose events — but decoding the batch as a stream rather than
parsing it whole.

Caveats:
- Node's heap accounting is not workerd's, and RSS includes a Node runtime a
  Worker does not pay for. Subtracting the baseline approximates that; it does
  not replace measuring on the platform.
- Peak RSS is a high-water mark, so it counts garbage not yet collected. That
  is the right pessimism: a Worker is killed on its peak, not its average.
`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
