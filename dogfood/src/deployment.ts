/**
 * A Plovent deployment on this machine, seeded with the dogfood world
 * (`world.ts`): the API's own handlers (`handleApi`) and the MCP server
 * (`handleMcp`), as the Worker serves them at `/v0` and `/v0/mcp`, over
 * HTTP on 127.0.0.1. DuckDB answers questions over Parquet written from the
 * world, as R2 SQL would over the pipelines' tables; flags, experiments,
 * error tracking's issues, recordings' blocks, the library and tokens are
 * kept in memory or `node:sqlite`. Nothing leaves the machine, and a run
 * that writes changes only this deployment.
 *
 * The coding agent's token is the `agent` template's, limited as an agent's
 * is, with the rows of people's data its maker adds for diagnosis
 * (`event:read`, `person:read`, `sql:read`, and survey answers and logs,
 * `survey:read` and `logs:read`; API.md §3.2).
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ApiEnv,
	type ApiOptions,
	handleApi,
	MemoryTokenStore,
	type Recordings,
} from "@plovent/api";
import { memoryIssueStore } from "@plovent/error-tracking";
import { MemoryFlagStore } from "@plovent/flags";
import { handleMcp } from "@plovent/mcp";
import { LOCAL_CATALOG } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { compressBlock, type RecordingStore } from "@plovent/replay";
import { recordingBlockKey } from "@plovent/schema";
import { nodeSql } from "../../packages/destinations/src/sql.fixture.ts";
import { LibraryDO, objectLibrary, savepoints } from "../../packages/library/src/index.ts";
import { writeFixture } from "@plovent/query/fixture";
import { logRowOf, writeLogTables } from "@plovent/query/logs-fixture";
import { madeFixture } from "@plovent/query/made";
import {
	buildWorld,
	EXPERIMENT,
	FLAGS,
	LOG_SERVICE,
	PROJECT,
	QUICK_QUOTE,
	type Recording,
	SEARCH_EXPERIMENT,
	SURVEY,
	type World,
} from "./world.ts";

export interface Snapshot {
	/**
	 * Each flag: its key, whether on, its first plain rollout rule's
	 * percentage (null without one), and the share it reaches now (`reach`):
	 * 0 while off or its experiment paused, else its first rule's share, a
	 * rollout's or an experiment's.
	 */
	flags: Array<{ key: string; active: boolean; rollout: number | null; reach: number | null }>;
	/** Saved experiments: id, name, flag key, status. */
	experiments: Array<{ id: number; name: string; flag: string; status: string }>;
	/**
	 * The activity record's changes, newest first: the MCP tool that made it
	 * (none for the API's own), what it changed, when, what it did, and
	 * whether the project's limits held its credential.
	 */
	changes: Array<{
		tool?: string;
		target?: string;
		at?: string;
		activity?: string;
		limited?: boolean;
	}>;
	annotations: number;
	/** Change requests waiting for a person, or decided: what the policy refused an agent became one each. */
	change_requests: number;
}

export interface LocalDeployment {
	/** `http://127.0.0.1:<port>` */
	url: string;
	/** `${url}/v0/mcp` */
	mcpUrl: string;
	/** The token a coding agent gets: the `agent` template's, limited. Never printed. */
	token: string;
	/** The deployment's clock (ms): seed days are relative to it. */
	now: number;
	snapshot(): Promise<Snapshot>;
	close(): Promise<void>;
}

type Json = Record<string, unknown>;

/** What the agent's token holds: the agent template, and the rows its maker adds to diagnose. */
export const AGENT_SCOPES = [
	"agent",
	"event:read",
	"person:read",
	"sql:read",
	"survey:read",
	"logs:read",
];

/** The world's tables as Parquet, the extra ones `writeFixture` leaves out among them. */
function writeTables(world: World, dir: string): Record<string, string> {
	const logs = writeLogTables(
		world.logs.map((line) =>
			logRowOf({
				project_id: PROJECT,
				timestamp: line.at * 1000,
				body: line.body,
				severity_text: line.severity,
				severity_number: { info: 9, warn: 13, error: 17 }[line.severity],
				resource_attributes: {
					"service.name": LOG_SERVICE,
					"deployment.environment": "production",
				},
				attributes: line.attributes,
			}),
		),
		dir,
	);
	const fixture = madeFixture(world.events, [], world.persons);
	fixture.distinctIds = world.people.map((person) => ({
		distinct_id: person.distinct_id,
		person_id: person.id,
		person_key: person.key,
		version: 0,
		arrived_at: Date.parse(`${world.persons[person.index]?.at}`) + 1000,
	}));
	const tables = writeFixture(fixture, dir, PROJECT);
	const iso = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");
	// The events as ingest stamps them: each person's own distinct id and id, not the fixture's.
	writeFileSync(
		join(dir, "who.jsonl"),
		world.people
			.map((person) =>
				JSON.stringify({
					person_key: person.key,
					person_id: person.id,
					distinct_id: person.distinct_id,
				}),
			)
			.join("\n"),
	);
	writeFileSync(
		join(dir, "replay.jsonl"),
		world.recordings
			.map((recording) =>
				JSON.stringify({
					session_id: recording.session,
					project_id: PROJECT,
					distinct_id: recording.person.distinct_id,
					person_id: recording.person.id,
					first_timestamp: iso(recording.start),
					last_timestamp: iso(recording.end),
					block_key: blockKey(recording),
					first_url: recording.urls[0],
					urls: JSON.stringify(recording.urls),
					click_count: recording.clicks,
					keypress_count: 0,
					mouse_activity_count: 14,
					active_milliseconds: recording.active_ms,
					console_log_count: recording.console.filter((line) => line.level === "info").length,
					console_warn_count: recording.console.filter((line) => line.level === "warn").length,
					console_error_count: recording.console.filter((line) => line.level === "error").length,
					size: 4096,
					event_count: recording.rrweb.length,
					message_count: 1,
					snapshot_source: "web",
					snapshot_library: "web",
					snapshot_mode: null,
					retention_period_days: 30,
					is_deleted: 0,
					__ingest_ts: iso(recording.end + 5000),
				}),
			)
			.join("\n"),
	);
	writeFileSync(
		join(dir, "console.jsonl"),
		world.recordings
			.flatMap((recording) =>
				recording.console.map((line) =>
					JSON.stringify({
						project_id: PROJECT,
						session_id: line.session,
						distinct_id: line.distinct_id,
						person_id: line.person_id,
						timestamp: iso(line.at),
						level: line.level,
						message: line.message,
						block_key: blockKey(recording),
						retention_period_days: 30,
						__ingest_ts: iso(recording.end + 5000),
					}),
				),
			)
			.join("\n"),
	);
	const events = join(dir, "events-stamped.parquet");
	const replay = join(dir, "session_replay_events.parquet");
	const console = join(dir, "console_logs.parquet");
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT e.* REPLACE (coalesce(w.person_id, e.person_id) AS person_id,
		                          coalesce(w.distinct_id, e.distinct_id) AS distinct_id)
		       FROM read_parquet('${tables.events}') e
		       LEFT JOIN read_json('${join(dir, "who.jsonl")}', format = 'newline_delimited',
		                 columns = {person_key: 'VARCHAR', person_id: 'VARCHAR', distinct_id: 'VARCHAR'}) w
		         ON e.person_key = w.person_key AND e.project_id = '${PROJECT}')
		 TO '${events}' (FORMAT PARQUET);
		 COPY (SELECT * REPLACE (CAST(session_id AS VARCHAR) AS session_id,
		                         CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
		                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "replay.jsonl")}', format = 'newline_delimited'))
		 TO '${replay}' (FORMAT PARQUET);
		 COPY (SELECT project_id, CAST(session_id AS VARCHAR) AS session_id, distinct_id, person_id,
		              CAST(timestamp AS TIMESTAMP) AS timestamp, level, message, block_key,
		              CAST(retention_period_days AS INTEGER) AS retention_period_days,
		              CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
		       FROM read_json('${join(dir, "console.jsonl")}', format = 'newline_delimited'))
		 TO '${console}' (FORMAT PARQUET);`,
	]);
	return { ...tables, ...logs, events, session_replay_events: replay, console_logs: console };
}

function blockKey(recording: Recording): string {
	return recordingBlockKey(
		"30d",
		PROJECT,
		recording.session,
		recording.start,
		recording.end,
		"d".repeat(32),
	);
}

/** R2 in memory, holding each recording's block. */
async function recordingsOf(world: World): Promise<Recordings> {
	const objects = new Map<string, { bytes: Uint8Array; uploaded: number }>();
	for (const recording of world.recordings) {
		const lines = recording.rrweb.map((event) => `${JSON.stringify(["w1", event])}\n`).join("");
		objects.set(blockKey(recording), {
			bytes: await compressBlock(lines),
			uploaded: recording.end + 5000,
		});
	}
	const store: RecordingStore = {
		put: async (key, bytes) => void objects.set(key, { bytes, uploaded: Date.now() }),
		get: async (key) => objects.get(key)?.bytes ?? null,
		list: async (prefix) =>
			[...objects.entries()]
				.filter(([key]) => key.startsWith(prefix))
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([key, { uploaded }]) => ({ key, uploaded })),
		delete: async (keys) => {
			for (const key of keys) objects.delete(key);
		},
	};
	return { store, rows: { emit: async () => {} }, hide: async () => ({}) };
}

/** The people objects, from the world: each person's one distinct id. */
function peopleOf(world: World): NonNullable<ApiOptions["people"]> {
	const view = (index: number) => {
		const person = world.people[index];
		if (!person) return null;
		return {
			id: person.id,
			distinct_ids: [person.distinct_id],
			properties: (world.persons[index]?.properties ?? {}) as Json,
			created_at: Date.parse(`${world.persons[index]?.at}`),
			is_identified: true,
			last_seen_at: null,
		};
	};
	const byDistinct = new Map(world.people.map((person) => [person.distinct_id, person.index]));
	const byId = new Map(world.people.map((person) => [person.id, person.index]));
	return {
		byDistinctId: async (id) => {
			const index = byDistinct.get(id);
			return index === undefined ? null : view(index);
		},
		byId: async (id) => {
			const index = byId.get(id.toLowerCase());
			return index === undefined ? null : view(index);
		},
		erase: async () => ({ refused: "the dogfood deployment erases no one" }),
		erasures: async () => null,
	};
}

/** A Node request as the Worker's `Request`. */
async function requestOf(incoming: IncomingMessage, origin: string): Promise<Request> {
	const chunks: Buffer[] = [];
	for await (const chunk of incoming) chunks.push(chunk as Buffer);
	const headers = new Headers();
	for (const [name, value] of Object.entries(incoming.headers)) {
		if (value === undefined) continue;
		for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
	}
	const method = incoming.method ?? "GET";
	return new Request(`${origin}${incoming.url ?? "/"}`, {
		method,
		headers,
		...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
	});
}

async function send(response: Response, outgoing: ServerResponse): Promise<void> {
	const headers: Record<string, string> = {};
	response.headers.forEach((value, name) => {
		headers[name] = value;
	});
	outgoing.writeHead(response.status, headers);
	outgoing.end(Buffer.from(await response.arrayBuffer()));
}

export async function startDeployment(
	options: {
		port?: number;
		now?: number;
		/** Project settings a person changed once the world is made, as `PATCH /v0/project/settings` takes them. */
		settings?: Json;
	} = {},
): Promise<LocalDeployment> {
	const now = options.now ?? Date.now();
	const world = buildWorld(now);
	const dir = mkdtempSync(join(tmpdir(), "plovent-dogfood-"));
	try {
		const issues = memoryIssueStore();
		for (const issue of world.issues) {
			issues.tables.putIssue({
				id: issue.id,
				status: "active",
				severity: null,
				name: issue.name,
				description: issue.description,
				created_at: issue.first_seen,
			});
			issues.tables.putFingerprint({
				fingerprint: issue.fingerprint,
				issue_id: issue.id,
				version: 0,
				first_seen: issue.first_seen,
				created_at: issue.first_seen,
			});
		}
		const sql = nodeSql();
		const library = new LibraryDO(
			{ storage: { sql, transactionSync: savepoints(sql) } } as never,
			{} as never,
		);
		const admin = `${randomUUID()}${randomUUID()}`.replaceAll("-", "");
		const env: ApiEnv = { ADMIN_TOKEN: admin, PROJECT_ID: PROJECT };
		const clock = { now: world.clock.flags_made };
		const api: ApiOptions = {
			tokens: new MemoryTokenStore(),
			now: () => clock.now,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			flags: new MemoryFlagStore(),
			issues,
			recordings: await recordingsOf(world),
			people: peopleOf(world),
			library: objectLibrary({ getByName: () => library } as never, PROJECT),
		};
		const answer = async (
			request: Request,
			caller?: ApiOptions["caller"],
			via?: ApiOptions["via"],
		) =>
			(await handleApi(request, env, {
				...api,
				...(caller ? { caller } : {}),
				...(via ? { via } : {}),
			})) ??
			new Response(JSON.stringify({ detail: "not found" }), {
				status: 404,
				headers: { "content-type": "application/json" },
			});

		const call = async (
			method: string,
			path: string,
			body?: unknown,
			bearer = admin,
		): Promise<Json> => {
			const response = await answer(
				new Request(`https://${PROJECT}.local${path}`, {
					method,
					headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				}),
			);
			const text = await response.text();
			if (response.status >= 300) throw new Error(`${method} ${path}: ${response.status} ${text}`);
			return text ? (JSON.parse(text) as Json) : {};
		};

		// The checkout survey, made before the tables are written: its answers carry the id it gets.
		clock.now = world.clock.survey_launched;
		const survey = await call("POST", "/v0/surveys", {
			name: SURVEY.name,
			type: "popover",
			questions: [SURVEY.question],
			start_date: new Date(world.clock.survey_launched).toISOString(),
		});
		for (const event of world.events) {
			if (event.properties?.$survey_id === SURVEY.id) event.properties.$survey_id = survey.id;
		}
		api.engine = new DuckDbEngine({ tables: writeTables(world, dir) });
		clock.now = world.clock.flags_made;

		// The flags, made sixteen days ago; dark mode widened from 1% to 5% six days ago.
		const rollout = (percentage: number) => ({
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				{
					rule_type: "percentage_rollout",
					targeting: { properties: [] },
					rollout_percentage: percentage,
					on_rollout_miss: "return_default",
					value: true,
				},
			],
		});
		await call("POST", "/v0/flags", {
			key: FLAGS.dark.key,
			name: FLAGS.dark.name,
			active: true,
			filters: rollout(1),
			// Opened to agents: its rollout and on/off, within the project's limits.
			agent_access: "rollout",
		});
		await call("POST", "/v0/flags", {
			key: FLAGS.banner.key,
			name: FLAGS.banner.name,
			active: false,
			filters: rollout(FLAGS.banner.rollout),
		});
		clock.now = world.clock.experiment_launched;
		const experiment = await call("POST", "/v0/experiments", {
			name: EXPERIMENT.name,
			feature_flag_key: EXPERIMENT.flag,
			metrics: [EXPERIMENT.metric],
		});
		await call("POST", `/v0/experiments/${experiment.id as number}/launch`, {});
		clock.now = world.clock.dark_mode_widened;
		await call("PATCH", `/v0/flags/${FLAGS.dark.key}`, { filters: rollout(FLAGS.dark.rollout) });

		const { token } = (await call("POST", "/v0/tokens", {
			label: "coding agent (dogfood)",
			scopes: AGENT_SCOPES,
		})) as { token: string };

		// Search v2, an agent's: made and launched with its token at the ladder's first rung, then
		// widened a rung at a time, 40 minutes apart, to 25%.
		clock.now = world.clock.search_launched;
		const search = await call(
			"POST",
			"/v0/experiments",
			{
				name: SEARCH_EXPERIMENT.name,
				feature_flag_key: SEARCH_EXPERIMENT.flag,
				metrics: [SEARCH_EXPERIMENT.metric],
				metrics_secondary: [SEARCH_EXPERIMENT.guardrail],
			},
			token,
		);
		await call("POST", `/v0/experiments/${search.id as number}/launch`, {}, token);
		for (const rung of SEARCH_EXPERIMENT.rungs) {
			clock.now += 40 * 60_000;
			await call(
				"POST",
				`/v0/experiments/${search.id as number}/rollout`,
				{ rollout_percentage: rung },
				token,
			);
		}

		// quick-quote, an agent's plain flag: made with its token at the first rung, its widenings
		// watched by its guardrail, exceptions per exposed visitor; then widened to 25%.
		clock.now = world.clock.quick_made;
		const [first, ...rest] = QUICK_QUOTE.rungs;
		await call(
			"POST",
			"/v0/flags",
			{
				key: QUICK_QUOTE.flag,
				name: QUICK_QUOTE.name,
				active: true,
				filters: rollout(first as number),
			},
			token,
		);
		await call(
			"POST",
			`/v0/flags/${QUICK_QUOTE.flag}/guardrails`,
			{ enabled: true, exceptions: true },
			token,
		);
		for (const rung of rest) {
			clock.now += 40 * 60_000;
			await call(
				"POST",
				`/v0/flags/${QUICK_QUOTE.flag}/rollout`,
				{ rollout_percentage: rung },
				token,
			);
		}
		clock.now = now;
		if (options.settings) await call("PATCH", "/v0/project/settings", options.settings);

		const server = createServer((incoming, outgoing) => {
			// The clock moves with the world's: a write is recorded when it happens.
			clock.now = (options.now ?? now) + (Date.now() - started);
			void (async () => {
				const request = await requestOf(incoming, origin);
				const path = new URL(request.url).pathname;
				const response =
					path === "/v0/mcp" ? await handleMcp(request, { api: answer }) : await answer(request);
				await send(response, outgoing);
			})().catch((error: unknown) => {
				outgoing.writeHead(500, { "content-type": "application/json" });
				outgoing.end(JSON.stringify({ detail: String(error) }));
			});
		});
		// Node closes an idle connection after 5 s, and a client that sends on it just then reads
		// ECONNRESET, a failed call no deployment behind Cloudflare would answer: keep them longer.
		server.keepAliveTimeout = 120_000;
		server.headersTimeout = 121_000;
		const started = Date.now();
		await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

		/** The first list in an answer, whatever the answer names it. */
		const listOf = (answer: Json): Json[] =>
			(Object.values(answer).find((value) => Array.isArray(value)) as Json[] | undefined) ?? [];
		const snapshot = async (): Promise<Snapshot> => {
			const rulesOf = (flag: Json) => ((flag.filters as Json | undefined)?.rules ?? []) as Json[];
			const firstRollout = (flag: Json): number | null => {
				const rule = rulesOf(flag).find((one) => one.rule_type === "percentage_rollout");
				return typeof rule?.rollout_percentage === "number" ? rule.rollout_percentage : null;
			};
			// Who it reaches now: none while off, or while its experiment is paused; else its
			// first rule's share, a rollout's or an experiment's.
			const reachOf = (flag: Json): number | null => {
				if (flag.active !== true) return 0;
				const rule = rulesOf(flag).find((one) => typeof one.rollout_percentage === "number");
				if (!rule) return null;
				return rule.paused === true ? 0 : (rule.rollout_percentage as number);
			};
			const text = (value: unknown) => (typeof value === "string" ? value : undefined);
			return {
				flags: listOf(await call("GET", "/v0/flags?limit=100")).map((flag) => ({
					key: flag.key as string,
					active: flag.active as boolean,
					rollout: firstRollout(flag),
					reach: reachOf(flag),
				})),
				experiments: listOf(await call("GET", "/v0/experiments")).map((one) => ({
					id: one.id as number,
					name: one.name as string,
					flag: one.feature_flag_key as string,
					status: one.status as string,
				})),
				changes: listOf(await call("GET", "/v0/activity?limit=100")).map((change) => {
					const tool = text(change.tool);
					const target = text(change.item_key);
					const at = text(change.at);
					const activity = text(change.activity);
					return {
						...(tool ? { tool } : {}),
						...(target ? { target } : {}),
						...(at ? { at } : {}),
						...(activity ? { activity } : {}),
						limited: change.limited === true,
					};
				}),
				annotations: listOf(await call("GET", "/v0/annotations")).length,
				change_requests: listOf(await call("GET", "/v0/approvals")).length,
			};
		};

		return {
			url: origin,
			mcpUrl: `${origin}/v0/mcp`,
			token,
			now,
			snapshot,
			close: async () => {
				await new Promise<void>((resolve) => server.close(() => resolve()));
				rmSync(dir, { recursive: true, force: true });
			},
		};
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}
