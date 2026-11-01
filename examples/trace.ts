/**
 * Traces events through the real ingest code, printing every stage.
 *
 * This is the production code path — the same router, decoder, pipeline,
 * person resolver and sink adapter the Worker runs — with two substitutions so
 * it runs in Node, offline, with no Cloudflare account:
 *
 *   PersonDO    the same PersonRecord logic PersonDO runs, over maps instead of
 *               Durable Object SQLite (packages/person/src/memory.ts). The
 *               resolver, its merge protocol and its cache are the real ones.
 *   Pipelines   capturing sinks, then DuckDB writing the records to Parquet
 *               and querying them back — standing in for R2 and R2 SQL.
 *
 * The clock is fixed and ids are deterministic, so every run prints the same
 * thing and ARCHITECTURE.md can quote it.
 *
 * Run: pnpm trace
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
// From their own files: the package's index also exports UsageDO, which needs the Workers runtime.
import { NoopMeter } from "../packages/adapters/src/meter.ts";
import { MemorySink, toRecord } from "../packages/adapters/src/sink-pipelines.ts";
import { StaticTenantResolver } from "../packages/adapters/src/tenants.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import { type IngestDeps, PERSON_ID_NAMESPACE, personIdFor } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, type PersonObject } from "../packages/person/src/portable.ts";
import { DOPersonResolver, type DOPersonResolverOptions } from "../packages/person/src/resolver.ts";
import type { Event, PersonOverride, PersonVersion } from "../packages/schema/src/index.ts";
import { decodeRequest } from "../packages/wire-posthog/src/index.ts";

// ---------------------------------------------------------------------------
// The world the events happen in
// ---------------------------------------------------------------------------

const TOKEN = "phc_acme_demo";
const PROJECT = "acme";
/** Where the SDK is pointed: PostHog's protocol, under its prefix. */
const INGEST_URL = "https://plovent.acme.workers.dev/posthog";

/** Server time. Fixed so the trace is reproducible. */
let now = Date.parse("2026-09-18T14:03:07.120Z");

/**
 * The visitor's laptop clock runs three seconds fast. It happens constantly in
 * the wild, and it is why the SDK sends `sent_at` — watch it get corrected.
 */
const CLIENT_CLOCK_SKEW_MS = 3_000;
const clientNow = () => now + CLIENT_CLOCK_SKEW_MS;

/**
 * A UUIDv7: 48-bit millisecond timestamp, version nibble 7, RFC 4122 variant,
 * then randomness — here derived from a seed so every run prints the same ids.
 * posthog-js mints its anonymous, session and window ids this way.
 */
function uuidv7At(ms: number, seed: string): string {
	const t = ms.toString(16).padStart(12, "0");
	const r = createHash("sha256").update(seed).digest("hex");
	const variant = (8 + (Number.parseInt(r.charAt(3), 16) % 4)).toString(16);
	return `${t.slice(0, 8)}-${t.slice(8, 12)}-7${r.slice(0, 3)}-${variant}${r.slice(4, 7)}-${r.slice(7, 19)}`;
}

/** Minted by posthog-js when the page loaded, a minute before the first event. */
const pageLoad = clientNow() - 60_000;
const ANON_ID = uuidv7At(pageLoad, "device");
const SESSION_ID = uuidv7At(pageLoad, "session");
const WINDOW_ID = uuidv7At(pageLoad, "window");

// ---------------------------------------------------------------------------
// PersonDO's logic, in memory, with every call written down
// ---------------------------------------------------------------------------

const doLog: string[] = [];
/** What PersonDO's alarm would deliver to the person_overrides stream. */
const overrides: PersonOverride[] = [];
/** And to the persons stream: each person's latest version. */
const persons: PersonVersion[] = [];
const memory = new MemoryPersonObjects({
	overrides: (delivered) => overrides.push(...delivered),
	persons: (delivered) => persons.push(...delivered),
});

/** Names objects by the distinct id they belong to, for the log. */
const names = new Map<string, string>();
async function nameObject(distinctId: string, label: string) {
	names.set(await personIdFor(PROJECT, distinctId), label);
}

/** A pool as the resolver reaches it: each call names the cell it is for first. */
function logged(_pool: string): unknown {
	return new Proxy(
		{},
		{
			get(_target, method: string) {
				return async (cell: string, ...args: unknown[]) => {
					const object = memory.get(PROJECT, cell);
					const fn = object[method as keyof PersonObject] as (
						...args: unknown[]
					) => Promise<{ kind?: string }>;
					const result = await fn(...args);
					const what =
						result && typeof result === "object" && "kind" in result ? ` → ${result.kind}` : "";
					const label = `${names.get(cell) ?? cell.slice(0, 8)}'s cell`;
					doLog.push(`${label.padEnd(24)} ${method}${what}`);
					return result;
				};
			},
		},
	);
}

// The Durable Object namespace, as far as the resolver can tell.
const namespace = { getByName: logged } as unknown as DOPersonResolverOptions["namespace"];
await nameObject(ANON_ID, "anonymous id");
await nameObject("user_42", "user_42");

// ---------------------------------------------------------------------------
// The Worker, assembled exactly as apps/edge-self/src/index.ts assembles it
// ---------------------------------------------------------------------------

const sink = new MemorySink();

function depsForOneRequest(): { deps: IngestDeps; people: DOPersonResolver } {
	// One resolver per request, as in the Worker: its `touches` counter is how
	// the pipeline measures Durable Object cost per batch.
	const people = new DOPersonResolver({
		namespace,
		waitUntil: () => {},
		now: () => now,
		// No Cache API outside workerd. The isolate-level cache still works,
		// which is what a warm Worker isolate would give you.
	});
	return {
		people,
		deps: {
			tenants: new StaticTenantResolver(TOKEN, PROJECT),
			people,
			sink,
			meter: new NoopMeter(),
			clock: { now: () => now },
			// In the Worker this comes from request.cf, which Cloudflare fills in.
			geo: { country: "GB", region: "England", city: "London" },
		},
	};
}

// ---------------------------------------------------------------------------
// What posthog-js 1.434 actually sends
// ---------------------------------------------------------------------------

type Props = Record<string, unknown>;

function sdkEvent(event: string, distinctId: string, props: Props, extra: Props = {}) {
	return {
		uuid: uuidv7(),
		event,
		properties: {
			token: TOKEN,
			distinct_id: distinctId,
			$device_id: ANON_ID,
			$session_id: SESSION_ID,
			$window_id: WINDOW_ID,
			$current_url: "https://acme.dev/pricing?utm_source=hn",
			$host: "acme.dev",
			$pathname: "/pricing",
			$referrer: "https://news.ycombinator.com/",
			$referring_domain: "news.ycombinator.com",
			$browser: "Chrome",
			$browser_version: 140,
			$os: "Mac OS X",
			$device_type: "Desktop",
			$screen_width: 1512,
			$screen_height: 982,
			$lib: "web",
			$lib_version: "1.434.0",
			...props,
		},
		timestamp: new Date(clientNow() - 250).toISOString(),
		...extra,
	};
}

let uuidSeq = 0;
function uuidv7(): string {
	return uuidv7At(clientNow(), `event-${++uuidSeq}`);
}

function page(pathname: string): Props {
	return { $current_url: `https://acme.dev${pathname}`, $pathname: pathname };
}

/** Envelope + gzip + headers, exactly as posthog-js puts them on the wire. */
function wireRequest(events: unknown[]): { request: Request; json: string; body: Uint8Array } {
	const json = JSON.stringify({
		api_key: TOKEN,
		batch: events,
		sent_at: new Date(clientNow()).toISOString(),
	});
	const body = new Uint8Array(gzipSync(json));
	const request = new Request(`${INGEST_URL}/e/`, {
		method: "POST",
		body,
		// No Content-Encoding and no ?compression= param. This is the detail
		// that makes gzip detection a matter of sniffing the magic bytes.
		headers: { "content-type": "text/plain", origin: "https://acme.dev" },
	});
	return { request, json, body };
}

// ---------------------------------------------------------------------------
// Printing
// ---------------------------------------------------------------------------

const rule = (title: string) => console.log(`\n${"─".repeat(78)}\n${title}\n${"─".repeat(78)}`);
const show = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function send(label: string, events: unknown[]) {
	const { request } = wireRequest(events);
	const { deps, people } = depsForOneRequest();
	const before = sink.events.length;
	const overridesBefore = overrides.length;
	const personsBefore = persons.length;
	doLog.length = 0;

	const response = await handleRequest(request, { deps });
	const landed = sink.events.slice(before);

	console.log(`\n▸ ${label}`);
	console.log(`  HTTP ${response.status} ${await response.text()}`);
	console.log(`  Durable Object touches: ${people.touches}`);
	for (const line of doLog) console.log(`    · ${line}`);
	for (const event of landed) {
		console.log(`  stored: ${event.event.padEnd(18)} distinct_id=${event.distinct_id}`);
		console.log(`          ${"".padEnd(18)} person_id=${event.person_id}`);
	}
	for (const o of overrides.slice(overridesBefore)) {
		console.log(`  override: ${o.distinct_id} → person ${o.person_id} (version ${o.version})`);
	}
	for (const p of persons.slice(personsBefore)) {
		console.log(
			`  person:   ${p.id} version ${p.version}${p.is_deleted ? " (deleted)" : ""}, ${Object.keys(JSON.parse(p.properties)).length} properties`,
		);
	}
	now += 60_000;
	return landed;
}

// ===========================================================================
// Part 1 — one event, every stage
// ===========================================================================

rule("PART 1 — A new visitor lands on /pricing. One event, every stage.");

console.log(`
On acme.dev, the only plovent-specific line is api_host:

  posthog.init('${TOKEN}', { api_host: '${INGEST_URL}' })

posthog-js then captures a $pageview on its own.`);

const firstEvent = sdkEvent("$pageview", ANON_ID, {
	$is_identified: false,
	// posthog-js defaults to person_profiles: 'identified_only', so an
	// anonymous visitor's events say "do not build a person for me".
	$process_person_profile: false,
});

const wire = wireRequest([firstEvent]);

rule("Stage 1 · What leaves the browser");
console.log(`POST ${INGEST_URL}/e/`);
console.log(`Content-Type: text/plain        ← no Content-Encoding header, no ?compression=`);
console.log(
	`Body: ${wire.body.length} bytes of gzip, first two bytes 0x${wire.body[0]?.toString(16)} 0x${wire.body[1]?.toString(16)}`,
);
console.log(`\nThe body, before gzip:`);
show(JSON.parse(wire.json));

rule("Stage 2 · decodeRequest()   packages/wire-posthog/src/decode.ts");
const decoded = await decodeRequest(wire.request.clone());
console.log(`Sniffed 0x1f 0x8b → gunzipped → parsed the batch envelope.\n`);
show({
	token: decoded.token,
	sent_at: decoded.sent_at,
	events: `${decoded.events.length} event(s)`,
	bytes: decoded.bytes,
});

rule("Stage 3 · ingest()   packages/ingest/src/pipeline.ts");
const { deps, people } = depsForOneRequest();
doLog.length = 0;
const response = await handleRequest(wire.request, { deps });
const stored = sink.events.at(-1) as Event;

console.log(`Token ${TOKEN} → project "${PROJECT}"   (StaticTenantResolver, self-deploy)`);
console.log(`Person resolution for distinct_id ${ANON_ID}:`);
console.log(`  every event says $process_person_profile: false → personless`);
console.log(`  nothing is created or written. As PostHog does, the visitor is looked up:`);
console.log(`  no person yet — an answer the cache now remembers — so the id is derived:`);
console.log(`    personIdFor("${PROJECT}", distinct_id)`);
console.log(`    = UUIDv5(${PERSON_ID_NAMESPACE}, "${PROJECT}:${ANON_ID}")`);
console.log(`    = ${await personIdFor(PROJECT, ANON_ID)}`);
console.log(`  PostHog's own derivation, byte for byte (packages/ingest/src/identity.ts).`);
for (const line of doLog) console.log(`  Durable Object: ${line}`);
console.log(`  Durable Object touches this request: ${people.touches}`);

console.log(`\nClock skew, corrected (packages/wire-posthog/src/clock.ts):`);
console.log(`  event timestamp (client clock)  ${firstEvent.timestamp}`);
console.log(`  sent_at         (client clock)  ${JSON.parse(wire.json).sent_at}`);
console.log(`  server received                 ${new Date(now).toISOString()}`);
console.log(
	`  client was ${CLIENT_CLOCK_SKEW_MS / 1000}s fast, so stored as      ${new Date(stored.timestamp).toISOString()}`,
);

console.log(`\nThe canonical event (packages/schema/src/event.ts):`);
show(stored);

rule("Stage 4 · toRecord()   packages/adapters/src/sink-pipelines.ts");
console.log(`Timestamps become RFC 3339 so Pipelines never guesses seconds vs ms.`);
console.log(`This object is what env.STREAM.send([...]) receives:\n`);
show(toRecord(stored));

rule("Stage 5 · The response the SDK sees");
console.log(`HTTP ${response.status}  ${await response.text()}`);
console.log(`Access-Control-Allow-Origin: ${response.headers.get("access-control-allow-origin")}`);
console.log(`\n200 stops posthog-js's retry queue. A 4xx would make it drop the event.`);

now += 60_000;

// ===========================================================================
// Part 2 — the visitor becomes a user
// ===========================================================================

rule("PART 2 — The same visitor signs up and logs in");

console.log(`
The site calls:

  posthog.capture('signup_started', { plan: 'pro' })
  posthog.identify('user_42', { email: 'ada@acme.dev', plan: 'pro' })
  posthog.capture('signup_completed')
`);

const journey: Event[] = [stored];

journey.push(
	...(await send("capture('signup_started') — still anonymous, same visitor", [
		sdkEvent("signup_started", ANON_ID, {
			...page("/signup"),
			plan: "pro",
			$is_identified: false,
			$process_person_profile: false,
		}),
	])),
);

journey.push(
	...(await send(
		"identify('user_42') — a person is born on user_42, and the anonymous id joins it",
		[
			sdkEvent(
				"$identify",
				"user_42",
				{
					...page("/signup"),
					$anon_distinct_id: ANON_ID,
					$user_id: "user_42",
					$is_identified: true,
					$process_person_profile: true,
				},
				{
					// posthog-js puts these at the top level of the event, not in
					// properties, and always includes initial props in $set_once.
					$set: { email: "ada@acme.dev", plan: "pro" },
					$set_once: { $initial_referrer: "https://news.ycombinator.com/" },
				},
			),
		],
	)),
);

journey.push(
	...(await send("capture('signup_completed') — now as user_42", [
		sdkEvent("signup_completed", "user_42", {
			...page("/welcome"),
			$is_identified: true,
			$process_person_profile: true,
		}),
	])),
);

journey.push(
	...(await send("a late beacon from the old anonymous tab arrives", [
		sdkEvent("$pageleave", ANON_ID, {
			$is_identified: false,
			$process_person_profile: false,
		}),
	])),
);

// ===========================================================================
// Part 3 — land it, read it back
// ===========================================================================

rule("PART 3 — Landing in the table and reading it back");

const hasDuckdb = (() => {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

if (!hasDuckdb) {
	console.log("\nduckdb is not on PATH, so skipping the local stand-in for R2 + R2 SQL.");
} else {
	const out = join(import.meta.dirname, ".out");
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });

	// What Pipelines lands: the record, plus the __ingest_ts column it appends
	// and partitions the Iceberg table on.
	const rows = journey.map((e) => ({
		...toRecord(e),
		__ingest_ts: new Date(e.ingested_at).toISOString(),
	}));
	writeFileSync(join(out, "records.ndjson"), rows.map((r) => JSON.stringify(r)).join("\n"));

	const sql = (query: string) =>
		execFileSync("duckdb", ["-c", query], { cwd: out, encoding: "utf8" });

	// Read with the stream's declared types — strings and timestamps, as
	// infra/stream-schema.json declares them — rather than letting DuckDB infer
	// UUID columns that the real table would never have.
	sql(`COPY (SELECT * REPLACE (
	       CAST(timestamp AS TIMESTAMP) AS timestamp,
	       CAST(ingested_at AS TIMESTAMP) AS ingested_at,
	       CAST(person_created_at AS TIMESTAMP) AS person_created_at,
	       CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
	     FROM read_json('records.ndjson', auto_detect=true, sample_size=-1,
	                    columns={${Object.keys(rows[0] ?? {})
												.map((k) => `'${k}': 'VARCHAR'`)
												.join(", ")}}))
	     TO 'events.parquet' (FORMAT PARQUET, COMPRESSION ZSTD)`);

	console.log(`\nWrote ${rows.length} rows to examples/.out/events.parquet — zstd Parquet, the`);
	console.log(`format Pipelines writes into R2. Querying it the way R2 SQL would:\n`);

	const q1 = `SELECT event, left(person_id, 8) AS person, person_mode, person_created_at, pathname
FROM 'events.parquet' ORDER BY timestamp;`;
	console.log(q1);
	console.log(sql(q1));

	const q2 = `-- "Everything user_42 did", by the person_id stored on each event:
SELECT count(*) AS events FROM 'events.parquet'
WHERE person_id = (SELECT person_id FROM 'events.parquet' WHERE distinct_id = 'user_42' LIMIT 1);`;
	console.log(q2);
	console.log(sql(q2));

	console.log(`Only 3 of the 5. The two anonymous events sent before the identify carry the`);
	console.log(`id derived from the anonymous distinct_id, because when they were ingested`);
	console.log(`that visitor had no person. (The late $pageleave was looked up after the`);
	console.log(`identify, found the person, and is marked force_upgrade, as PostHog marks it.)`);
	console.log(`The identify wrote an override saying where that distinct_id's events belong —`);
	console.log(`PostHog's person_distinct_id_overrides — which lands in its own table:\n`);

	const overrideRows = overrides.map((o) => ({
		...o,
		created_at: new Date(o.created_at).toISOString(),
		__ingest_ts: new Date(o.created_at).toISOString(),
	}));
	writeFileSync(
		join(out, "overrides.ndjson"),
		overrideRows.map((r) => JSON.stringify(r)).join("\n"),
	);
	sql(`COPY (SELECT distinct_id, from_person_id, person_id, CAST(version AS BIGINT) AS version, project_id,
	       CAST(created_at AS TIMESTAMP) AS created_at, CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
	     FROM read_json('overrides.ndjson', auto_detect=true,
	                    columns={'project_id': 'VARCHAR', 'distinct_id': 'VARCHAR',
	                             'from_person_id': 'VARCHAR', 'person_id': 'VARCHAR',
	                             'version': 'BIGINT', 'created_at': 'VARCHAR', '__ingest_ts': 'VARCHAR'}))
	     TO 'person_overrides.parquet' (FORMAT PARQUET)`);
	const q3a = `SELECT distinct_id, left(from_person_id, 8) AS from_person, left(person_id, 8) AS person, version
FROM 'person_overrides.parquet';`;
	console.log(q3a);
	console.log(sql(q3a));

	const q3 = `-- The same question, through the overrides. Joined on person_id, which the
-- query reads anyway: from_person_id is the id the anonymous events were stamped with.
WITH overrides AS (
  SELECT from_person_id, arg_max(person_id, version) AS person_id
  FROM 'person_overrides.parquet' GROUP BY from_person_id
)
SELECT count(*) AS events
FROM 'events.parquet' e
LEFT JOIN overrides o ON e.person_id = o.from_person_id
WHERE coalesce(o.person_id, e.person_id) =
      (SELECT person_id FROM 'events.parquet' WHERE distinct_id = 'user_42' LIMIT 1);`;
	console.log(q3);
	console.log(sql(q3));

	console.log(`All 5. This is DuckDB standing in for R2 SQL, whose aggregate names differ.`);
	console.log(`The overrides are exactly the mappings the person layer changed, so a merge`);
	console.log(`it refused writes none, and a merge that moved several distinct ids writes one`);
	console.log(`per id.`);

	console.log(`\nEach event carries its person's properties as they were at that event. The`);
	console.log(`person as they are now is in a third table, persons — PostHog's person table —`);
	console.log(`which gets a row for every version of a person PersonDO delivers:\n`);

	const personRows = persons.map((p) => ({
		...p,
		created_at: new Date(p.created_at).toISOString(),
		last_seen_at: p.last_seen_at === null ? null : new Date(p.last_seen_at).toISOString(),
		__ingest_ts: new Date(now).toISOString(),
	}));
	writeFileSync(join(out, "persons.ndjson"), personRows.map((r) => JSON.stringify(r)).join("\n"));
	sql(`COPY (SELECT project_id, id, CAST(created_at AS TIMESTAMP) AS created_at, properties,
	       is_identified, is_deleted, CAST(version AS BIGINT) AS version,
	       CAST(last_seen_at AS TIMESTAMP) AS last_seen_at, CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
	     FROM read_json('persons.ndjson', auto_detect=true,
	                    columns={'project_id': 'VARCHAR', 'id': 'VARCHAR', 'created_at': 'VARCHAR',
	                             'properties': 'VARCHAR', 'is_identified': 'BOOLEAN',
	                             'is_deleted': 'BOOLEAN', 'version': 'BIGINT',
	                             'last_seen_at': 'VARCHAR', '__ingest_ts': 'VARCHAR'}))
	     TO 'persons.parquet' (FORMAT PARQUET)`);

	const q4 = `-- People as they are now: each id's highest version, unless it was merged away.
SELECT left(id, 8) AS person, properties->>'email' AS email, properties->>'plan' AS plan,
       is_identified, version, created_at, last_seen_at
FROM 'persons.parquet'
QUALIFY row_number() OVER (PARTITION BY id ORDER BY version DESC) = 1 AND NOT is_deleted;`;
	console.log(q4);
	console.log(sql(q4));

	const q5 = `-- Every event with its person's current plan: through the overrides, then persons.
WITH overrides AS (
  SELECT from_person_id, arg_max(person_id, version) AS person_id
  FROM 'person_overrides.parquet' GROUP BY from_person_id
), people AS (
  SELECT id, properties FROM 'persons.parquet'
  QUALIFY row_number() OVER (PARTITION BY id ORDER BY version DESC) = 1 AND NOT is_deleted
)
SELECT e.event, e.person_properties->>'plan' AS plan_then, p.properties->>'plan' AS plan_now
FROM 'events.parquet' e
LEFT JOIN overrides o ON e.person_id = o.from_person_id
LEFT JOIN people p ON p.id = coalesce(o.person_id, e.person_id)
ORDER BY e.timestamp;`;
	console.log(q5);
	console.log(sql(q5));
	console.log(`plan_then is the snapshot each event was stamped with, which a personless event`);
	console.log(`never gets. plan_now reaches them all.`);
}
