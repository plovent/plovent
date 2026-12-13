/**
 * Products a deployment parks (API.md §3.12): every route and question of
 * one refused, before anything of it is read, as an unbound product is,
 * saying how to offer it; the loop's answered as before; and `GET /v0`
 * honest about which are offered.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { MemoryFlagStore } from "@plovent/flags";
import { PRODUCTS, type Product } from "@plovent/schema";
import { useParser } from "@plovent/sql";
import { describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { OPERATIONS } from "./operations.ts";
import {
	KIND_PRODUCTS,
	offeredScopes,
	PARKED_SCOPES,
	PATH_PRODUCTS,
	pathProduct,
} from "./products.ts";
import { OAUTH_SCOPES, type Scope } from "./scopes.ts";
import { MemoryTokenStore } from "./tokens.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-10-08T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test", PROJECT_TOKEN: "phc_test" };
const WINDOW = { from: "2026-10-08T09:00:00Z", to: "2026-10-08T11:00:00Z" };

/** The loop's paths, by their first segment under `/v0`: every other is a parked product's. */
const LOOP_SEGMENTS = new Set<string | undefined>([
	undefined,
	"openapi.json",
	"events",
	"properties",
	"schema",
	"query",
	"paths",
	"sql",
	"exports",
	"persons",
	"erasures",
	"flags",
	"cohorts",
	"actions",
	"insights",
	"dashboards",
	// Share links of insights and dashboards (§5.47).
	"shared",
	"alerts",
	"annotations",
	"session_recording_playlists",
	"skills",
	"recordings",
	"web_experiments",
	"experiments",
	"experiment_saved_metrics",
	"experiment_holdouts",
	"global_holdout",
	// Routers (§5.62): experiments of their own type, the loop's.
	"routers",
	// Generative Slots' catalogue (§5.52): the experiments' own.
	"slots",
	// A site's readiness for agents (§5.49): the loop's site, fetched as the SEO check fetches it.
	"agent_readiness",
	// Opportunities (§5.56): evidence for the loop's changes, read from its events.
	"opportunities",
	// Findings (§5.58): what changed last week, read from its events, for the loop's next change.
	"findings",
	// Conversions from a server (§5.61): the outcomes the loop's experiments and findings count.
	"conversions",
	// Landing pages made without a merge (§5.68): the loop's acquisition pages, of its slots.
	"pages",
	// Forms (§5.65): the loop's landing pages' leads, a conversion its experiments count.
	"forms",
	// Ad accounts (§5.64): the warehouse's ad tables, unparked for the loop's acquisition pages.
	"ad_accounts",
	// Search Console (§5.72): kept in the ad accounts' object, read for the loop's pages.
	"search_console",
	// Bing Webmaster Tools (§5.72): kept in the same object, read for the loop's pages.
	"bing_webmaster",
	// IndexNow (§5.72): the site audit's posts of the loop's pages, kept in the same object.
	"indexnow",
	// AI visibility (§5.72): whether answer engines cite the loop's pages, kept in the same object.
	"ai_visibility",
	// Campaign links (§5.71): where the loop's pages' visitors come by, read in attribution.
	"links",
	// The brand pack slot variants are held to (§5.53): the slots' own.
	"brand",
	// A flag's graduation's code references and stale flags (§5.54): the flags' own.
	"code_references",
	"stale_flags",
	"error_tracking",
	"project",
	// The project's privacy notice (§5.46).
	"privacy",
	"group_types",
	"ingestion_warnings",
	// What capture left out as bots' (§4.9): ingestion's, as its warnings are.
	"bots",
	"tokens",
	// The deployment's own health (§4.8): no product's.
	"health",
	"hog_functions",
	"hog_function_templates",
	// The activity record of flags, experiments and cohorts (§5.45): the loop's, as they are.
	"activity",
	// Agents' tool calls and reported gaps (§5.48): MCP's, which is the loop's.
	"agent_calls",
	"agent_gaps",
	// Who made what (§5.51): every product's makers, so none's.
	"principals",
	// Their change requests and whom a condition reaches (§5.45), likewise.
	"approvals",
	"blast_radius",
]);

function setup(products: ReadonlySet<Product> | undefined, extra: Partial<ApiOptions> = {}) {
	const options: ApiOptions = {
		tokens: new MemoryTokenStore(),
		now: () => NOW,
		engine: { run: async () => ({ rows: [], scanned_bytes: 0, files_scanned: 0 }) },
		flags: new MemoryFlagStore(),
		...(products ? { products } : {}),
		...extra,
	};
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		token: string | null = ADMIN,
	) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: {
					...(token === null ? {} : { authorization: `Bearer ${token}` }),
					"content-type": "application/json",
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			options,
		);
		if (!response) throw new Error(`${path} is not the API's`);
		const text = await response.text();
		return {
			status: response.status,
			body: (text ? JSON.parse(text) : null) as Record<string, unknown>,
		};
	};
	return { call };
}

/** An operation's path with every parameter filled in. */
const filled = (path: string) => path.replace(/\{[^}]+\}/g, "x");

const isParked = (body: Record<string, unknown> | null, product: Product) =>
	body?.code === "not_configured" &&
	String(body.detail).includes(`\`${product}\` is parked`) &&
	String(body.detail).includes("PRODUCTS");

describe("a parked product's routes", () => {
	it("are every operation whose path is not the loop's: each path says which it is", () => {
		const segments = new Set(OPERATIONS.map((operation) => operation.path.split("/")[2]));
		for (const segment of segments) {
			const known =
				LOOP_SEGMENTS.has(segment) || (segment !== undefined && segment in PATH_PRODUCTS);
			expect(known, `/v0/${segment ?? ""} is neither the loop's nor a parked product's`).toBe(true);
		}
		expect(new Set(Object.values(PATH_PRODUCTS))).toEqual(
			new Set(PRODUCTS.filter((p) => !["ai_observability", "revenue_analytics"].includes(p))),
		);
	});

	it("are each refused, `not_configured`, saying how to offer it, before anything of it is read", async () => {
		const { call } = setup(new Set());
		const parked = OPERATIONS.filter((operation) => pathProduct(operation.path) !== undefined);
		expect(parked.length).toBeGreaterThan(100);
		for (const operation of parked) {
			const product = pathProduct(operation.path) as Product;
			const body = ["GET", "DELETE"].includes(operation.method) ? undefined : {};
			const token = operation.needs === "nothing" ? null : ADMIN;
			const answer = await call(operation.method, filled(operation.path), body, token);
			expect(answer.status, `${operation.method} ${operation.path}`).toBe(404);
			expect(isParked(answer.body, product), `${operation.method} ${operation.path}`).toBe(true);
		}
	});

	it("are answered as before where the deployment offers them, or names none", async () => {
		for (const products of [undefined, new Set<Product>(PRODUCTS)]) {
			const { call } = setup(products);
			// Unbound here, so refused for that: not for being parked.
			const surveys = await call("GET", "/v0/surveys");
			expect(isParked(surveys.body, "surveys")).toBe(false);
			const notebooks = await call("GET", "/v0/notebooks");
			expect(notebooks.body?.code).toBe("not_configured");
			expect(isParked(notebooks.body, "notebooks")).toBe(false);
		}
		// A product named is offered; the others stay parked.
		const { call } = setup(new Set<Product>(["notebooks"]));
		expect(isParked((await call("GET", "/v0/notebooks")).body, "notebooks")).toBe(false);
		expect(isParked((await call("GET", "/v0/endpoints")).body, "endpoints")).toBe(true);
	});

	it("include PostHog's prompt fetch, a 404 the SDKs read as no such prompt", async () => {
		const { call } = setup(new Set());
		const fetched = await call(
			"GET",
			"/posthog/api/environments/@current/llm_prompts/name/greeting/?token=phc_test",
		);
		expect(fetched.status).toBe(404);
		expect(isParked(fetched.body, "prompts")).toBe(true);
	});
});

describe("a parked product's questions", () => {
	const question = (kind: string): Record<string, unknown> => ({ kind, window: WINDOW });

	it("are refused wherever they are asked, by kind", async () => {
		const { call } = setup(new Set());
		let refused = 0;
		for (const [kind, product] of Object.entries(KIND_PRODUCTS)) {
			const answer = await call("POST", "/v0/query", question(kind));
			// A question its schema refuses is refused for that first: either way, never answered.
			if (answer.status === 400) continue;
			expect(answer.status, kind).toBe(404);
			expect(isParked(answer.body, product), kind).toBe(true);
			refused += 1;
		}
		expect(refused).toBeGreaterThanOrEqual(Object.keys(KIND_PRODUCTS).length - 3);
		const traces = await call("POST", "/v0/query", { kind: "ai_traces", window: WINDOW });
		expect(isParked(traces.body, "ai_observability")).toBe(true);
	});

	it("leave the loop's questions alone", async () => {
		const { call } = setup(new Set());
		const trend = await call("POST", "/v0/query", {
			kind: "trend",
			window: WINDOW,
			series: [{ event: "$pageview" }],
		});
		expect(trend.status).toBe(200);
	});

	it("include revenue analytics: a converted amount, and a person's revenue now", async () => {
		const { call } = setup(new Set());
		const converted = await call("POST", "/v0/query", {
			kind: "trend",
			window: WINDOW,
			series: [
				{
					event: "purchase",
					math: "sum",
					math_property: "amount",
					math_property_type: "event_properties",
					math_property_revenue_currency: { static: "USD" },
				},
			],
		});
		expect(isParked(converted.body, "revenue_analytics")).toBe(true);
		const revenue = await call("POST", "/v0/query", {
			kind: "trend",
			window: WINDOW,
			series: [{ event: "$pageview" }],
			filters: [{ type: "person", key: "$virt_revenue", operator: "gt", value: 0 }],
		});
		expect(isParked(revenue.body, "revenue_analytics")).toBe(true);
		const sql = await call("POST", "/v0/sql", {
			query: "SELECT id, revenue FROM persons",
			window: WINDOW,
		});
		expect(sql.status).toBeGreaterThanOrEqual(400);
		expect(String(sql.body?.detail)).toContain("`revenue_analytics` is parked");
	});
});

describe("GET /v0", () => {
	it("says which parked products are offered, and keeps every feature of a parked one false", async () => {
		const bound: Partial<ApiOptions> = { library: {} as never };
		const parked = await setup(new Set(), bound).call("GET", "/v0");
		expect(parked.status).toBe(200);
		expect(parked.body.parked).toEqual([...PRODUCTS]);
		expect(parked.body.features).toMatchObject({
			query: true,
			flags: true,
			insights: true,
			library: true,
			notebooks: false,
			endpoints: false,
			prompts: false,
			surveys: false,
			early_access_features: false,
			ai_observability: false,
			revenue_analytics: false,
		});

		const offered = await setup(new Set<Product>(["notebooks", "ai_observability"]), bound).call(
			"GET",
			"/v0",
		);
		expect(offered.body.parked).not.toContain("notebooks");
		expect(offered.body.features).toMatchObject({
			notebooks: true,
			ai_observability: true,
			endpoints: false,
		});

		const unsaid = await setup(undefined, bound).call("GET", "/v0");
		expect(unsaid.body.parked).toEqual([]);
		expect(unsaid.body.features).toMatchObject({
			notebooks: true,
			surveys: true,
			ai_observability: true,
		});
	});

	it("says what the caller's own flag and experiment changes are held to", async () => {
		const { call } = setup(new Set());
		// Full access: no ladder of its own, and its widenings watched, as every credential's are (2026-11-14).
		const admin = await call("GET", "/v0");
		expect(admin.body.writes).toEqual({
			limited: false,
			on: true,
			guardrails: {
				watched: true,
				alpha: 0.05,
				min_exposures: 100,
				check_minutes: 15,
				watch_hours: 24,
				exceptions: true,
				// Every experiment's whole run, every test variant against its control (§5.45).
				whole_run: true,
				primary: true,
				primary_margin: 0.1,
				web_vitals: false,
				srm: true,
				ab_action: "pause",
				// The browsers capture uncaught errors unless the project says not (§5.16).
				exceptions_captured: true,
			},
		});
		// An agent's token: the project's ladder, as `project_settings` holds it, and watched.
		const issued = await call("POST", "/v0/tokens", { label: "agent" });
		expect(issued.status).toBe(201);
		const agent = await call("GET", "/v0", undefined, issued.body.token as string);
		expect(agent.body.writes).toMatchObject({
			limited: true,
			on: true,
			rollout: { ladder: [1, 5, 10, 25, 50, 100], ceiling: 50, dwell_minutes: 30 },
			approvals: true,
			guardrails: { watched: true, min_exposures: 100 },
		});
		// The project's own changes show through.
		await call("PATCH", "/v0/project/settings", {
			agent_writes: { ladder: [5, 50], dwell_minutes: 60 },
		});
		const changed = await call("GET", "/v0", undefined, issued.body.token as string);
		expect(changed.body.writes).toMatchObject({
			rollout: { ladder: [5, 50], dwell_minutes: 60 },
		});
		expect(
			(changed.body.writes as { guardrails: Record<string, unknown> }).guardrails.warning,
		).toBeUndefined();
		// Exception capture turned off: the exceptions guardrail would count nothing a page
		// throws, and the agent is told so before it relies on it.
		await call("PATCH", "/v0/project/settings", { autocapture_exceptions_opt_in: false });
		const blind = await call("GET", "/v0", undefined, issued.body.token as string);
		expect((blind.body.writes as { guardrails: Record<string, unknown> }).guardrails).toMatchObject(
			{
				exceptions: true,
				exceptions_captured: false,
				warning: expect.stringContaining("uncaught browser errors are not counted"),
			},
		);
	});
});

describe("a parked product's scopes", () => {
	/** What deciding a change request needs: the write scope of what the request changes (§5.45). */
	const DECIDING = new Set(["approveApproval", "denyApproval"]);

	it("are asked for by its own routes alone, or to decide its own change requests", () => {
		for (const operation of OPERATIONS) {
			const needs = operation.needs as unknown;
			const named: string[] =
				typeof needs === "string"
					? [needs]
					: Array.isArray(needs)
						? needs
						: needs && typeof needs === "object"
							? [
									(needs as { scope: string }).scope,
									...((needs as { also?: string[] }).also ?? []),
									...((needs as { and?: string[] }).and ?? []),
								]
							: [];
			for (const scope of named) {
				if (!Object.hasOwn(PARKED_SCOPES, scope)) continue;
				if (DECIDING.has(operation.id)) continue;
				expect(pathProduct(operation.path), `${operation.id} asks ${scope}`).toBe(
					PARKED_SCOPES[scope as Scope],
				);
			}
		}
		// Deciding a request asks only writes, and a product's only of its own requests.
		for (const operation of OPERATIONS.filter((one) => DECIDING.has(one.id))) {
			for (const scope of operation.needs as readonly string[]) {
				if (Object.hasOwn(PARKED_SCOPES, scope)) expect(scope).toMatch(/:write$/);
			}
		}
	});

	it("are offered by OAuth only where the deployment offers the product, or names none", () => {
		const parkedAll = new Set<Product>();
		const offered = offeredScopes(OAUTH_SCOPES, parkedAll);
		expect(offered).not.toContain("survey:write");
		expect(offered).not.toContain("survey:read");
		expect(offered).not.toContain("early_access_feature:write");
		expect(offered).not.toContain("notebook:read");
		// The loop's, cohorts' among them, are offered whatever is parked.
		expect(offered).toContain("cohort:write");
		expect(offered).toContain("feature_flag:write");
		expect(offered).toContain("query:read");
		expect(offeredScopes(["full_access", "offline_access", "constructor"], parkedAll)).toEqual([
			"full_access",
			"offline_access",
			"constructor",
		]);
		const surveys = offeredScopes(OAUTH_SCOPES, new Set<Product>(["surveys"]));
		expect(surveys).toContain("survey:write");
		expect(surveys).not.toContain("early_access_feature:write");
		expect(offeredScopes(OAUTH_SCOPES, undefined)).toEqual([...OAUTH_SCOPES]);
	});
});
