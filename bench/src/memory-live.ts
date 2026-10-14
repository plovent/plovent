/**
 * Does the largest request we accept fit in a Worker's 128 MB?
 *
 * `bench/src/memory.ts` answers this in Node and says clearly that it cannot
 * answer it for real: 10 MB of decoded JSON came to ~99 MB of live heap there,
 * which is close enough to 128 MB to matter and far enough from workerd's
 * allocator to prove nothing. This sends the same bodies at a deployed Worker,
 * which is the only thing that can settle it.
 *
 * It is the one open question whose failure mode is an outage rather than a
 * number, so it is worth the five minutes.
 *
 * **What a failure looks like.** Not necessarily an error: a Worker over its
 * memory limit is killed, so the symptom is a 5xx, a dropped connection, or
 * `Worker exceeded memory limit` in the logs — run `wrangler tail` beside this.
 * A 413 is *not* a failure; it means a decode ceiling refused the body, which
 * is the system working.
 *
 * Usage:
 *   node --experimental-strip-types bench/src/memory-live.ts \
 *     --url https://your-worker.workers.dev --token phc_...
 */

import { AI_LIMITS, ANALYTICS_LIMITS, V1_LIMITS } from "@plovent/wire-posthog";

function arg(name: string, fallback = ""): string {
	const index = process.argv.indexOf(`--${name}`);
	return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const URL_ARG = arg("url");
const TOKEN = arg("token");
if (!URL_ARG || !TOKEN) {
	console.error("Needs --url and --token.");
	process.exit(2);
}
// PostHog's protocol, under its prefix.
const base = `${URL_ARG.replace(/\/$/, "")}/posthog`;

const MIB = 1024 * 1024;

/**
 * How many distinct visitors the maximal batch is spread across. One by
 * default: a new visitor costs a Durable Object round trip, and 12,000 of them
 * in one request takes minutes — which is worth knowing, and is not what this
 * file is measuring.
 */
const VISITORS = Math.max(1, Number(arg("visitors", "1")));

/** One event of the size the SDKs really send. */
function makeEvent(index: number, ai: boolean): Record<string, unknown> {
	// One visitor by default. The point of this file is the *decode* path's
	// memory, and spreading a maximal batch over thousands of new distinct ids
	// measures Durable Object round trips instead — which is a real limit, and
	// a different one (see `--visitors`).
	const visitor = index % VISITORS;
	const properties: Record<string, unknown> = ai
		? {
				distinct_id: `mem_${visitor}`,
				$ai_model: "gpt-4o-mini",
				$ai_provider: "openai",
				$ai_input_tokens: 1_200,
				$ai_output_tokens: 300,
				$ai_input: [{ role: "user", content: "Summarize this thread. ".repeat(40) }],
				$ai_output_choices: [
					{ role: "assistant", content: "The webhook delivery failed. ".repeat(30) },
				],
			}
		: {
				distinct_id: `mem_${visitor}`,
				$session_id: `sess_${index % 4_000}`,
				$current_url: `https://example.com/docs/page-${index}`,
				$lib: "web",
				$lib_version: "1.200.0",
				blob: "x".repeat(400),
			};
	return {
		event: ai ? "$ai_generation" : "$pageview",
		properties,
		timestamp: new Date().toISOString(),
		uuid: crypto.randomUUID(),
	};
}

/** The largest body a ceiling allows: grow until it passes, then step back. */
function largestBody(ceiling: number, ai: boolean, envelope: (e: unknown[]) => string): string {
	const events: unknown[] = [];
	let index = 0;
	while (Buffer.byteLength(envelope(events)) < ceiling) {
		const block = Math.max(1, Math.floor((ceiling - Buffer.byteLength(envelope(events))) / 2_000));
		for (let i = 0; i < block; i++) events.push(makeEvent(index++, ai));
	}
	while (events.length > 1 && Buffer.byteLength(envelope(events)) > ceiling) events.pop();
	return envelope(events);
}

const v0 = (events: unknown[]) => JSON.stringify({ api_key: TOKEN, batch: events });
const v1 = (events: unknown[]) =>
	JSON.stringify({
		api_key: TOKEN,
		historical_migration: false,
		created_at: new Date().toISOString(),
		batch: (events as Array<Record<string, unknown>>).map((event) => {
			const properties = (event.properties ?? {}) as Record<string, unknown>;
			return {
				event: event.event,
				uuid: event.uuid,
				distinct_id: String(properties.distinct_id ?? "anon"),
				timestamp: event.timestamp,
				session_id: null,
				window_id: null,
				properties,
			};
		}),
	});

async function gzip(text: string): Promise<Uint8Array> {
	const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

const v1Headers = (compressed: boolean): Record<string, string> => ({
	"content-type": "application/json",
	authorization: `Bearer ${TOKEN}`,
	"posthog-sdk-info": "posthog-node/5.9.4",
	"posthog-request-id": crypto.randomUUID(),
	"posthog-request-timestamp": new Date().toISOString(),
	"posthog-attempt": "1",
	"user-agent": "posthog-node/5.9.4",
	...(compressed ? { "content-encoding": "gzip" } : {}),
});

interface Shape {
	name: string;
	path: string;
	decoded: number;
	build: () => Promise<{ body: string | Uint8Array; headers: Record<string, string> }>;
}

const SHAPES: Shape[] = [
	{
		name: "v0 analytics, plain, at the decoded ceiling",
		path: "/e/",
		decoded: ANALYTICS_LIMITS.decoded,
		build: async () => ({
			body: largestBody(ANALYTICS_LIMITS.decoded - 4096, false, v0),
			headers: { "content-type": "application/json" },
		}),
	},
	{
		name: "v0 analytics, gzip inflating to the ceiling",
		path: "/e/?compression=gzip-js",
		decoded: ANALYTICS_LIMITS.decoded,
		build: async () => ({
			body: await gzip(largestBody(ANALYTICS_LIMITS.decoded - 4096, false, v0)),
			headers: { "content-type": "application/json" },
		}),
	},
	{
		name: "v1 analytics, plain, at the ceiling",
		path: "/i/v1/analytics/events",
		decoded: V1_LIMITS.decoded,
		build: async () => ({
			body: largestBody(V1_LIMITS.decoded - 64 * 1024, false, v1),
			headers: v1Headers(false),
		}),
	},
	{
		name: "v1 AI, plain, at the ceiling (the worst legal case)",
		path: "/i/v1/ai/events",
		decoded: AI_LIMITS.decoded,
		build: async () => ({
			body: largestBody(AI_LIMITS.decoded - 64 * 1024, true, v1),
			headers: v1Headers(false),
		}),
	},
	{
		name: "v1 AI, gzip inflating to the ceiling",
		path: "/i/v1/ai/events",
		decoded: AI_LIMITS.decoded,
		build: async () => ({
			body: await gzip(largestBody(AI_LIMITS.decoded - 64 * 1024, true, v1)),
			headers: v1Headers(true),
		}),
	},
];

console.log(`\n# The largest legal request, against a real Worker\n`);
console.log(`Target: ${base}`);
console.log(`A Worker has 128 MB. A 413 is the decode ceiling working, not a failure;`);
console.log(`a 5xx or a dropped connection is what running out of memory looks like.\n`);
console.log("| Shape | Sent | Decoded | Status | Wall | |");
console.log("|---|---|---|---|---|---|");

for (const shape of SHAPES) {
	const { body, headers } = await shape.build();
	const sent = typeof body === "string" ? Buffer.byteLength(body) : body.length;
	const at = Date.now();
	let status = "—";
	let note = "";
	try {
		const response = await fetch(`${base}${shape.path}`, {
			method: "POST",
			headers,
			body: body as BodyInit,
		});
		const text = await response.text();
		status = String(response.status);
		note =
			response.status === 413
				? "refused by the decode ceiling — working as designed"
				: response.ok
					? "**accepted**"
					: text.slice(0, 80);
	} catch (error) {
		note = `**connection failed** — ${(error as Error).message.slice(0, 60)}`;
	}
	console.log(
		`| ${shape.name} | ${(sent / MIB).toFixed(1)} MiB | ${(shape.decoded / MIB).toFixed(1)} MiB | ` +
			`${status} | ${Date.now() - at} ms | ${note} |`,
	);
}

console.log(`
Every row accepted means the ceilings in \`packages/wire-posthog\` are safe
where they are. A 5xx or a dropped connection on the AI rows means the decode
path has to stream rather than parse whole — and the fix is not a lower
ceiling, because an SDK that sends 14 MiB would then lose events.
`);
