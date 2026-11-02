/**
 * Every example in Plovent's own skills (API.md §5.44), asked of the real
 * API: each request a skill shows, in the order a reader meets it, of one
 * project a skill. The project is `fixtures/views.ts`'s — its imports object
 * on `node:sqlite`, DuckDB answering — with its library object (endpoints),
 * a flags store (the project's settings), the rates seeded, a synced table
 * and made-up events beside it, and table manifests, so a dry run prices.
 *
 * The conventions are `@plovent/skills`' (`examples.ts`): ```json METHOD
 * /path``` a request and its body, ```http``` a request line, ```sql``` a
 * query, `{id}` the id the last 201 answered. A request is answered 2xx.
 * SQL — a block, `POST /v0/sql`'s, a view's, an SQL endpoint's — is first
 * priced (`dry_run`), which runs every check and rewrite the server makes,
 * and then run: where it reads only the virtual tables, compiled for Basin
 * SQL and run by DataFusion, Basin SQL's engine (`scripts/datafusion_sql.py`),
 * as `variables.test.ts` runs its queries; where it reads views, synced
 * tables or the revenue views, which DataFusion is not handed here, asked
 * of the API whole, DuckDB answering. A view's SQL and an endpoint's are
 * checked as the API keeps them, by the request that keeps them.
 */

import { SqlDestinations } from "@plovent/destinations";
import { memoryIssueStore } from "@plovent/error-tracking";
import { MemoryFlagStore } from "@plovent/flags";
import { LibraryDO, objectLibrary, savepoints } from "@plovent/library";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeFusionTables } from "@plovent/query/made";
import { SHIPPED_SKILLS, type SkillExample, skillExamples } from "@plovent/skills";
import { bindVariables, compileSql, type SqlValue } from "@plovent/sql";
import { RatesState, seedRates } from "@plovent/warehouse";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { datafusionWith, type FusionTable, hasUv } from "../../query/src/engines.fixture.ts";
import { HISTORICAL_CSV } from "../../warehouse/src/rates.fixture.ts";
import { hasDuckDbIceberg, type Project, viewsProject } from "./fixtures/views.ts";

type Json = Record<string, unknown>;

const NOW = Date.parse("2026-10-04T12:00:00Z");
const DAY = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

/** The window a ```sql``` block is asked with: a reader is told to send one. */
const SQL_WINDOW = { from: "-30d" };

/**
 * Made-up events of the names and properties the skills use, over the 90
 * days before now: page views, sign-ups, projects and purchases, by six
 * people in two companies.
 */
function events(): Made[] {
	const made: Made[] = [];
	const browsers = ["Chrome", "Safari"];
	const pages = ["/", "/pricing", "/docs/start"];
	for (let p = 0; p < 6; p++) {
		const person = `u${p}`;
		const company = p % 2 === 0 ? "acme" : "globex";
		const plan = p < 3 ? "pro" : "free";
		const first = NOW - (80 - p * 9) * DAY;
		const props = (more: Json = {}) => ({
			$browser: browsers[p % 2],
			$geoip_country_code: p % 3 === 0 ? "de" : "US",
			$geoip_country_name: p % 3 === 0 ? "Germany" : "United States",
			$groups: { company },
			...more,
		});
		const person_properties = { email: `${person}@example.com`, plan };
		for (let d = 0; d * 6 * DAY < NOW - first; d++) {
			const at = first + d * 6 * DAY + p * 3_600_000;
			made.push({
				person,
				event: "$pageview",
				at: isoDay(at),
				session: `s-${p}-${d}`,
				groups: { company },
				person_properties,
				properties: props({
					$pathname: pages[d % 3],
					$current_url: `https://example.com${pages[d % 3]}`,
				}),
			});
			if (d % 2 === 0)
				made.push({
					person,
					event: "project_created",
					at: isoDay(at + 60_000),
					session: `s-${p}-${d}`,
					groups: { company },
					person_properties,
					properties: props(),
				});
		}
		made.push({
			person,
			event: "signed_up",
			at: isoDay(first + 120_000),
			session: `s-${p}-0`,
			groups: { company },
			person_properties,
			properties: props({ utm_source: p % 2 === 0 ? "newsletter" : null, plan }),
		});
		if (p < 4)
			made.push({
				person,
				event: "purchase",
				at: isoDay(first + 3 * DAY),
				groups: { company },
				person_properties,
				properties: props({ price: 20 + p * 5, subscription_id: `sub_${p}` }),
			});
	}
	return made;
}

const EVENTS = events();

/** The made-up events as DataFusion takes them: every column the virtual tables read, and people. */
function fusionTables(): Record<string, FusionTable> {
	const made = madeFusionTables(EVENTS);
	const table = made.events as FusionTable;
	const more: Record<string, "string" | "timestamp"> = {
		project_id: "string",
		ingested_at: "timestamp",
		person_mode: "string",
		window_id: "string",
		elements_chain: "string",
		decision_id: "string",
		sample_interval: "string",
		lib: "string",
		lib_version: "string",
		referrer: "string",
	};
	const columns = { ...table.columns };
	for (const [name, type] of Object.entries(more)) if (!(name in columns)) columns[name] = type;
	const people = [...new Set(EVENTS.map((event) => event.person))];
	return {
		...made,
		events: {
			columns,
			rows: table.rows.map((row) => ({
				...row,
				ingested_at: row.__ingest_ts,
				person_mode: "full",
			})),
		},
		persons: {
			columns: {
				project_id: "string",
				id: "string",
				key: "string",
				created_at: "timestamp",
				properties: "string",
				is_identified: "bool",
				last_seen_at: "timestamp",
				is_deleted: "bool",
				version: "int",
			},
			rows: people.map((person, i) => ({
				project_id: "test",
				id: `p-${person}`,
				key: person,
				created_at: "2026-07-01 00:00:00",
				properties: JSON.stringify({
					email: `${person}@example.com`,
					plan: i < 3 ? "pro" : "free",
				}),
				is_identified: true,
				last_seen_at: null,
				is_deleted: false,
				version: 0,
			})),
		},
	};
}

/** A project for a skill's examples, as `viewsProject` makes one, and what its examples need beside it. */
async function project(): Promise<Project> {
	const p = await viewsProject({ events: EVENTS });
	const shelf = nodeSql();
	const object = new LibraryDO(
		{ storage: { sql: shelf, transactionSync: savepoints(shelf) } } as never,
		{} as never,
	);
	p.api.library = objectLibrary({ getByName: () => object } as never, p.id);
	p.api.flags = new MemoryFlagStore();
	// Error tracking's releases and symbol sets, which `installing-plovent` reads; no file is uploaded.
	p.api.issues = memoryIssueStore();
	p.api.symbolSets = {} as R2Bucket;
	// Destinations, which `querying-plovent-data` makes a coding agent's of; none of its examples seals a secret.
	p.api.destinations = {
		object: new SqlDestinations(nodeSql(), () => NOW),
		box: null,
		fetch: async () => new Response("{}"),
	};
	// No files, so a dry run prices at the engine's minimum: what is checked is that it prices.
	p.api.tableFiles = async () => ({ snapshot_id: null, files: [] });
	const rates = new RatesState(p.sql);
	await seedRates(
		{ catalog: p.catalog, store: p.objects, namespace: "warehouse" },
		rates,
		HISTORICAL_CSV,
	);
	rates.setMeta({ through: "2024-12-31" });
	// `dimensions.md` keeps each plan's newest row of a synced lookup.
	await p.synced("plans", [
		{ plan_id: "free", plan_name: "Free", monthly_price: 0, updated_at: "2026-08-01T00:00:00Z" },
		{ plan_id: "pro", plan_name: "Pro", monthly_price: 20, updated_at: "2026-08-01T00:00:00Z" },
		{ plan_id: "pro", plan_name: "Pro", monthly_price: 25, updated_at: "2026-09-01T00:00:00Z" },
	]);
	return p;
}

/** The SQL a request holds, with its window and variables: what is run beside the request. */
function sqlOf(example: SkillExample): Array<{ query: string; window: unknown; values: Json }> {
	if (example.kind === "sql") return [{ query: example.query, window: SQL_WINDOW, values: {} }];
	const body = (example.body ?? {}) as Json;
	const path = example.path.split("?")[0] as string;
	if (example.method === "POST" && path === "/v0/sql")
		return [
			{ query: String(body.query), window: body.window, values: (body.variables ?? {}) as Json },
		];
	if (path === "/v0/warehouse_saved_queries/check_incremental")
		return [{ query: String(body.query), window: body.window, values: {} }];
	const query = body.query as Json | undefined;
	if (
		query?.kind === "sql" &&
		((example.method === "POST" && path === "/v0/warehouse_saved_queries") ||
			path.startsWith("/v0/endpoints"))
	) {
		const declared = (query.variables ?? {}) as Record<string, Json>;
		const values = Object.fromEntries(
			Object.entries(declared).map(([name, declaration]) => [name, declaration.default]),
		);
		return [{ query: String(query.query), window: query.window, values }];
	}
	return [];
}

/** The SQL compiled for Basin SQL, if it reads only the virtual tables, which DataFusion is handed. */
function forFusion(query: string, values: Json): string | null {
	const text =
		Object.keys(values).length > 0
			? bindVariables(query, values as Record<string, SqlValue>).text
			: query;
	let compiled: ReturnType<typeof compileSql>;
	try {
		compiled = compileSql(
			{
				query: text,
				project_id: "test",
				window: { from: new Date(NOW - 400 * DAY), to: new Date(NOW) },
				limit: 1000,
			},
			{ catalog: LOCAL_CATALOG, dialect: "r2sql" },
		);
	} catch {
		// A view's, a synced table's or a revenue view's name, which this compile is not given:
		// the API, which has them, has already checked and priced it.
		return null;
	}
	const { warehouse, views } = compiled.reads;
	return warehouse.length === 0 && views.length === 0 ? compiled.sql : null;
}

const where = (example: SkillExample) =>
	`${example.file}:${example.line} ${example.kind === "sql" ? "sql" : `${example.method} ${example.path}`}`;

describe.skipIf(!hasDuckDbIceberg() || !hasUv())(
	"Plovent's skills: every example, as written",
	() => {
		beforeAll(() => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(NOW);
		});
		afterAll(() => vi.useRealTimers());

		it("each skill shows requests to check", () => {
			for (const skill of SHIPPED_SKILLS)
				expect(skillExamples(skill).length, skill.name).toBeGreaterThanOrEqual(5);
		});

		const tables = fusionTables();

		for (const skill of SHIPPED_SKILLS) {
			describe(skill.name, () => {
				let p: Project;
				/** The id the last 201 answered: what `{id}` stands for. */
				let made: string | null = null;
				beforeAll(async () => {
					p = await project();
				});
				afterAll(() => p?.done());

				for (const example of skillExamples(skill)) {
					it(where(example), async () => {
						const label = where(example);
						// SQL of its own, priced first: every check and rewrite the server makes, and nothing
						// read. A view's and an endpoint's are checked as they are kept, by the request itself.
						const asked =
							example.kind === "sql" ||
							(example.method === "POST" && example.path.split("?")[0] === "/v0/sql");
						for (const sql of asked ? sqlOf(example) : []) {
							const priced = await p.call("POST", "/v0/sql", {
								query: sql.query,
								...(sql.window === undefined ? {} : { window: sql.window }),
								...(Object.keys(sql.values).length > 0 ? { variables: sql.values } : {}),
								dry_run: true,
							});
							expect(priced.status, `${label}: ${JSON.stringify(priced.body)}`).toBe(200);
							expect(priced.body.results, label).toBeNull();
						}
						if (example.kind === "request") {
							if (example.path.includes("{id}"))
								expect(made, `${label}: nothing made before it`).not.toBeNull();
							const path = example.path.replaceAll("{id}", made ?? "");
							const answered = await p.call(example.method, path, example.body);
							expect(
								answered.status,
								`${label}: ${JSON.stringify(answered.body)}`,
							).toBeGreaterThanOrEqual(200);
							expect(answered.status, `${label}: ${JSON.stringify(answered.body)}`).toBeLessThan(
								300,
							);
							if (answered.status === 201 && typeof answered.body.id === "string")
								made = answered.body.id;
							// A view's rows come from the engine: read them back, as a reader would.
							if (example.method === "POST" && path === "/v0/warehouse_saved_queries") {
								const read = await p.call("POST", "/v0/sql", {
									query: `SELECT * FROM ${String((example.body as Json).name)} LIMIT 5`,
								});
								expect(read.status, `${label}: ${JSON.stringify(read.body)}`).toBe(200);
							}
						}
						// Then run: by Basin SQL's engine where it can be handed the tables, else by the API.
						for (const sql of sqlOf(example)) {
							const fusion = forFusion(sql.query, sql.values);
							if (fusion !== null) {
								expect(() => datafusionWith(fusion, tables), label).not.toThrow();
							} else if (example.kind === "sql") {
								const ran = await p.call("POST", "/v0/sql", {
									query: sql.query,
									window: SQL_WINDOW,
								});
								expect(ran.status, `${label}: ${JSON.stringify(ran.body)}`).toBe(200);
							}
						}
					});
				}
			});
		}
	},
);
