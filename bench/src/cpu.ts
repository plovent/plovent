/**
 * What one event costs in CPU.
 *
 * Workers bill CPU time, not wall time, and cap it. So the question that
 * decides both the Workers line of the cost model and how many events an
 * isolate can take per second is: **how many microseconds of CPU does an event
 * spend between arriving and being handed to the sink?** `simulate.ts` answers
 * the Durable Object question; this answers the CPU one, and neither needs a
 * deployment.
 *
 * It measures the real code — `decodeRequest`, `readV1Batch`, `ingest`,
 * `toRecord` — on bodies built the way the SDKs build them, and breaks the
 * total into the three stages that can each be optimized separately:
 *
 *   decode     gunzip, JSON.parse, envelope and batch validation
 *   ingest     normalize, person resolution, AI costs, event construction
 *   serialize  the records as the Pipelines stream receives them
 *
 * ## What this is not
 *
 * Node, not workerd. Same V8 and the same JIT, a different host: workerd adds
 * its own per-request overhead, and this machine is not a Cloudflare edge
 * machine. Treat the **ratios** between stages and shapes as sound and the
 * absolute microseconds as an estimate whose error bar the deployed harness
 * has to close.
 *
 * Excluded, all of it I/O rather than CPU: TLS, HTTP parsing, the Durable
 * Object round trip (here the objects are in-memory, so the RPC's own
 * serialization is missed too), and the Pipelines send.
 *
 * Usage:
 *   node --experimental-strip-types bench/src/cpu.ts [--events 20000] [--trials 5]
 */

import { MemorySink, RecordingMeter, toRecord } from "@plovent/adapters";
import { type IngestDeps, ingest } from "@plovent/ingest";
import { MemoryPersonObjects, PersonLayer } from "@plovent/person/portable";
import { PRICING } from "@plovent/schema";
import {
	ANALYTICS_LIMITS,
	decodeRequest,
	readV1Batch,
	readV1Context,
	V1_AI_LIMITS,
	V1_LIMITS,
	type WireEvent,
	type WirePayload,
} from "@plovent/wire-posthog";
import { DEFAULT_PROFILE, generateBatches, type TrafficProfile } from "./generate.ts";
import { PerfectCache } from "./simulate.ts";

function arg(name: string, fallback: number): number {
	const index = process.argv.indexOf(`--${name}`);
	if (index < 0) return fallback;
	const value = Number(process.argv[index + 1]);
	return Number.isFinite(value) ? value : fallback;
}

const EVENTS = arg("events", 20_000);
const TRIALS = arg("trials", 5);
const TOKEN = "phc_bench";

// ---------------------------------------------------------------------------
// The shapes an event actually arrives in.
// ---------------------------------------------------------------------------

/** One request as an SDK would send it, and how to read it back. */
interface Shape {
	name: string;
	/** What the SDK is, so a reader can tell which line applies to them. */
	sdk: string;
	/** The bodies as sent, built once. Decoding consumes a Request, not these. */
	bodies: Array<string | Uint8Array>;
	/** Fresh every trial: a Request's body may be read only once. */
	request(body: string | Uint8Array): Request;
	decode(request: Request): Promise<WirePayload>;
}

const encoder = new TextEncoder();

async function gzip(text: string): Promise<Uint8Array> {
	const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The v0 envelope, as posthog-js and posthog-node send it. */
function v0Body(events: WireEvent[]): string {
	return JSON.stringify({ api_key: TOKEN, batch: events });
}

/**
 * The v1 envelope. Capture V1 lifts `distinct_id`, `uuid` and `timestamp` out
 * of the properties bag and onto the event, and fails the whole request if any
 * is missing — so the generator's v0-shaped events are reshaped here the way
 * posthog-node reshapes them.
 */
function v1Body(events: WireEvent[]): string {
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
				session_id: (properties.$session_id as string | undefined) ?? null,
				window_id: (properties.$window_id as string | undefined) ?? null,
				properties,
			};
		}),
	});
}

function v0Request(body: string | Uint8Array, compressed: boolean): Request {
	const url = compressed
		? "https://in.example.com/e/?compression=gzip-js"
		: "https://in.example.com/e/";
	return new Request(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: body as BodyInit,
	});
}

function v1Request(body: string | Uint8Array, path: string, compressed: boolean): Request {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		authorization: `Bearer ${TOKEN}`,
		"posthog-sdk-info": "posthog-node/5.9.4",
		"posthog-request-id": crypto.randomUUID(),
		"posthog-request-timestamp": new Date().toISOString(),
		"posthog-attempt": "1",
		"user-agent": "posthog-node/5.9.4",
	};
	if (compressed) headers["content-encoding"] = "gzip";
	return new Request(`https://in.example.com${path}`, {
		method: "POST",
		headers,
		body: body as BodyInit,
	});
}

/**
 * A `$ai_generation` as the LLM SDKs send it: a real model name so the cost
 * lane does its lookup rather than bailing, and a prompt and completion big
 * enough that the JSON is the size such events really are. These are the
 * expensive events to ingest — an AI payload is orders of magnitude larger
 * than a `$pageview`.
 */
function aiEvents(count: number, seed: number): WireEvent[] {
	const prompt = "Summarize the following support thread. ".repeat(40);
	const completion = "The customer reported a failed webhook delivery. ".repeat(30);
	return Array.from({ length: count }, (_, index) => ({
		event: "$ai_generation",
		properties: {
			distinct_id: `user_${(seed + index) % 5_000}`,
			$ai_trace_id: crypto.randomUUID(),
			$ai_model: "gpt-4o-mini",
			$ai_provider: "openai",
			$ai_input_tokens: 1_200 + (index % 400),
			$ai_output_tokens: 300 + (index % 120),
			$ai_cache_read_input_tokens: index % 3 === 0 ? 512 : 0,
			$ai_latency: 1.8,
			$ai_http_status: 200,
			$ai_input: [{ role: "user", content: prompt }],
			$ai_output_choices: [{ role: "assistant", content: completion }],
			$lib: "posthog-node",
			$lib_version: "5.9.4",
		},
		timestamp: new Date().toISOString(),
		uuid: crypto.randomUUID(),
	}));
}

function batchesOf(profile: Partial<TrafficProfile>, events: number): WireEvent[][] {
	const full: TrafficProfile = { ...DEFAULT_PROFILE, events, ...profile };
	return [...generateBatches(full)].map((batch) => batch.events);
}

async function shapes(): Promise<Shape[]> {
	const web = batchesOf({ batch_size: 10 }, EVENTS);
	const single = batchesOf({ batch_size: 1, mean_events_per_session: 1 }, Math.min(EVENTS, 5_000));
	const server = batchesOf({ batch_size: 100, person_profiles: "always" }, EVENTS);
	const ai: WireEvent[][] = Array.from(
		{ length: Math.ceil(Math.min(EVENTS, 2_000) / 20) },
		(_, i) => aiEvents(20, i * 20),
	);

	// Bodies are built once, outside the measurement: an SDK's compression is
	// the SDK's cost, not ours. Inflating it is ours, and is measured.
	const webGzip = await Promise.all(web.map((batch) => gzip(v0Body(batch))));
	const serverV1Gzip = await Promise.all(server.map((batch) => gzip(v1Body(batch))));
	const webJson = web.map((batch) => v0Body(batch));
	const singleJson = single.map((batch) => v0Body(batch));
	const serverV1Json = server.map((batch) => v1Body(batch));
	const aiV1Json = ai.map((batch) => v1Body(batch));

	const v1Decode = (limits = V1_LIMITS) =>
		async function decodeV1(request: Request): Promise<WirePayload> {
			const context = readV1Context(request.headers);
			const batch = await readV1Batch(request, context, limits);
			return {
				token: context.token ?? TOKEN,
				events: batch.events.flatMap((event) => (event.wire ? [event.wire] : [])),
				sent_at: context.sentAt,
				bytes: batch.bytes,
				force_personless: batch.personless,
			};
		};

	return [
		{
			name: "Web, gzip, 10/batch",
			sdk: "posthog-js",
			bodies: webGzip,
			request: (body) => v0Request(body, true),
			decode: (request) => decodeRequest(request, ANALYTICS_LIMITS),
		},
		{
			name: "Web, plain JSON, 10/batch",
			sdk: "posthog-js (uncompressed)",
			bodies: webJson,
			request: (body) => v0Request(body, false),
			decode: (request) => decodeRequest(request, ANALYTICS_LIMITS),
		},
		{
			name: "Web, one event per request",
			sdk: "posthog-js (worst case)",
			bodies: singleJson,
			request: (body) => v0Request(body, false),
			decode: (request) => decodeRequest(request, ANALYTICS_LIMITS),
		},
		{
			name: "Server, v1, JSON, 100/batch",
			sdk: "posthog-node",
			bodies: serverV1Json,
			request: (body) => v1Request(body, "/i/v1/analytics/events", false),
			decode: v1Decode(),
		},
		{
			name: "Server, v1, gzip, 100/batch",
			sdk: "posthog-node",
			bodies: serverV1Gzip,
			request: (body) => v1Request(body, "/i/v1/analytics/events", true),
			decode: v1Decode(),
		},
		{
			name: "AI, v1, 20/batch",
			sdk: "posthog-node AI",
			bodies: aiV1Json,
			request: (body) => v1Request(body, "/i/v1/ai/events", false),
			decode: v1Decode(V1_AI_LIMITS),
		},
	];
}

// ---------------------------------------------------------------------------
// Measuring.
// ---------------------------------------------------------------------------

/** User + system CPU microseconds spent in `body`, and the wall it took. */
async function cpu(body: () => Promise<void>): Promise<{ cpu_us: number; wall_ms: number }> {
	const startCpu = process.cpuUsage();
	const startWall = performance.now();
	await body();
	const used = process.cpuUsage(startCpu);
	return { cpu_us: used.user + used.system, wall_ms: performance.now() - startWall };
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0
		? ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
		: (sorted[middle] as number);
}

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

interface Measurement {
	shape: Shape;
	events: number;
	body_bytes: number;
	decode_us: number;
	ingest_us: number;
	serialize_us: number;
	wall_ms: number;
}

async function measure(shape: Shape): Promise<Measurement> {
	const decodeTrials: number[] = [];
	const ingestTrials: number[] = [];
	const serializeTrials: number[] = [];
	const wallTrials: number[] = [];
	let events = 0;
	let bodyBytes = 0;

	// One unmeasured pass so the JIT has seen every path before the clock runs.
	await runOnce(shape);

	for (let trial = 0; trial < TRIALS; trial++) {
		const run = await runOnce(shape);
		decodeTrials.push(run.decode_us);
		ingestTrials.push(run.ingest_us);
		serializeTrials.push(run.serialize_us);
		wallTrials.push(run.wall_ms);
		events = run.events;
		bodyBytes = run.body_bytes;
	}

	return {
		shape,
		events,
		body_bytes: bodyBytes,
		decode_us: median(decodeTrials),
		ingest_us: median(ingestTrials),
		serialize_us: median(serializeTrials),
		wall_ms: median(wallTrials),
	};
}

async function runOnce(shape: Shape): Promise<Measurement & { events: number }> {
	// Requests are built outside the measurement: constructing one is the
	// runtime's job in production, not ours.
	const requests = shape.bodies.map((body) => shape.request(body));
	const bodyBytes = shape.bodies.reduce(
		(sum, body) => sum + (typeof body === "string" ? encoder.encode(body).length : body.length),
		0,
	);

	const payloads: WirePayload[] = [];
	const decode = await cpu(async () => {
		for (const request of requests) payloads.push(await shape.decode(request));
	});

	const ingestDeps = deps();
	const sink = ingestDeps.sink as MemorySink;
	const ingestRun = await cpu(async () => {
		for (const payload of payloads) await ingest(payload, ingestDeps);
	});

	let serialized = 0;
	const serialize = await cpu(async () => {
		for (const event of sink.events) {
			serialized += encoder.encode(JSON.stringify(toRecord(event))).length;
		}
	});
	if (serialized === 0) throw new Error(`${shape.name}: nothing reached the sink`);

	const events = payloads.reduce((sum, payload) => sum + payload.events.length, 0);
	return {
		shape,
		events,
		body_bytes: bodyBytes,
		decode_us: decode.cpu_us,
		ingest_us: ingestRun.cpu_us,
		serialize_us: serialize.cpu_us,
		wall_ms: decode.wall_ms + ingestRun.wall_ms + serialize.wall_ms,
	};
}

// ---------------------------------------------------------------------------
// Reporting.
// ---------------------------------------------------------------------------

const all = await shapes();
const results: Measurement[] = [];
for (const shape of all) results.push(await measure(shape));

const version = process.versions.node;
console.log(`\n# CPU per event, by payload shape\n`);
console.log(
	`Node ${version}, median of ${TRIALS} trials. Microseconds of process CPU (user + system)\n` +
		`per event, through the real decode, ingest and serialize path. **Not workerd**: see\n` +
		`the header of \`bench/src/cpu.ts\` for what that costs in accuracy.\n`,
);
console.log("| Shape | SDK | Events | Decode | Ingest | Serialize | **Total** | Events/s/core |");
console.log("|---|---|---|---|---|---|---|---|");

for (const result of results) {
	const per = (us: number) => us / result.events;
	const total = per(result.decode_us + result.ingest_us + result.serialize_us);
	console.log(
		`| ${result.shape.name} | ${result.shape.sdk} | ` +
			`${result.events.toLocaleString("en-US")} | ${per(result.decode_us).toFixed(2)} µs | ` +
			`${per(result.ingest_us).toFixed(2)} µs | ${per(result.serialize_us).toFixed(2)} µs | ` +
			`**${total.toFixed(2)} µs** | ${Math.round(1e6 / total).toLocaleString("en-US")} |`,
	);
}

const gzipped = results.find((r) => r.shape.name === "Web, gzip, 10/batch");
const plain = results.find((r) => r.shape.name === "Web, plain JSON, 10/batch");
if (gzipped && plain) {
	const inflate = gzipped.decode_us / gzipped.events - plain.decode_us / plain.events;
	console.log(
		`\nInflating a gzip body costs ${inflate.toFixed(2)} µs/event — the difference between the\n` +
			`first two rows, which carry the same events. posthog-js compresses by default.`,
	);
}

/**
 * What the CPU line costs. Workers bill CPU time against a monthly included
 * allowance, so the interesting figure is not the price but how far the
 * allowance goes.
 */
console.log(`\n## What the Workers CPU line costs\n`);
console.log("| Shape | CPU-ms/1M events | $/1M events | Events on the included 30M CPU-ms |");
console.log("|---|---|---|---|");

for (const result of results) {
	const perEventUs = (result.decode_us + result.ingest_us + result.serialize_us) / result.events;
	const msPerMillion = (perEventUs * 1e6) / 1000;
	const usd = (msPerMillion / 1e6) * PRICING.workers.perMillionCpuMs.value;
	const included = (PRICING.workers.includedCpuMs.value / msPerMillion) * 1e6;
	console.log(
		`| ${result.shape.name} | ${Math.round(msPerMillion).toLocaleString("en-US")} | ` +
			`$${usd.toFixed(4)} | ${(included / 1e6).toFixed(0)}M |`,
	);
}

const worst = results.reduce((a, b) => {
	const cost = (m: Measurement) => (m.decode_us + m.ingest_us + m.serialize_us) / m.events;
	return cost(a) > cost(b) ? a : b;
});
const worstUs = (worst.decode_us + worst.ingest_us + worst.serialize_us) / worst.events;

console.log(`
## What this means

At the most expensive shape measured — ${worst.shape.name} — an event costs
${worstUs.toFixed(2)} µs of CPU, so a single request may carry
${Math.floor((30_000 * 1000) / worstUs).toLocaleString("en-US")} events before it reaches the
Workers 30-second CPU ceiling. The decode limits (\`ANALYTICS_LIMITS\`, \`V1_LIMITS\`)
bite long before that, which is the right way round: we refuse on size, not on time.

The Workers CPU line is not where the money goes. Even at the worst shape, a
million events cost a fraction of a cent of CPU, against
$${PRICING.workers.perMillionRequests.value.toFixed(2)} per million requests — so
**batch size matters more than per-event efficiency**, because requests are billed
and CPU effectively is not.

Caveats, and they are the same ones \`simulate.ts\` carries:
- Node, not workerd. The ratios hold; the absolute numbers want a deployed check.
- No Durable Object RPC, no Pipelines send, no TLS. All I/O, none of it CPU here,
  but the RPC does cost CPU to serialize, and that is missed.
- The cache is perfect, so person resolution is measured at its cheapest.
`);
