/**
 * Routers (API.md §5.62, the internal plan's A2): what their routes
 * take and answer, for the OpenAPI document. The bodies are the routes' own
 * valibot schemas (`routers.ts`).
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";
import { RouterChange, RouterRequest, SimulateRequest } from "./routers.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Json = v.record(v.string(), v.unknown());

const RouteShown = describe(
	v.object({
		key: v.string(),
		name: v.optional(v.string()),
		rule_id: describe(
			v.string(),
			"Its flag's rule: what its exposures carry, `$feature_flag_rule_id`",
		),
		conditions: v.array(Json),
		variants: v.array(v.object({ key: v.string(), weight: v.number() })),
	}),
	"A route: its audience's conditions, and the variants it is shown",
);

export const Router = describe(
	v.object({
		id: describe(
			v.number(),
			"Its id, an experiment's: launched, paused and ended at `/v0/experiments/{id}/…`",
		),
		type: v.literal("router"),
		name: v.string(),
		description: v.nullable(v.string()),
		status: v.picklist(["draft", "running", "paused", "stopped"]),
		feature_flag_key: v.string(),
		slot: v.nullable(v.string()),
		targets: describe(v.array(v.string()), "Where a request tagged by an ad is expected to land"),
		holdout: v.nullable(v.object({ id: v.number(), percentage: v.nullable(v.number()) })),
		rollout_percentage: v.nullable(v.number()),
		cookieless: describe(
			v.picklist(["control", "links"]),
			"How it treats a visitor counted cookieless before they answer: its control, or their route carried in the site's own links (§5.62)",
		),
		routes: describe(v.array(RouteShown), "In order: the first whose conditions hold decides"),
		metrics: v.array(Json),
		start_date: v.nullable(v.string()),
		end_date: v.nullable(v.string()),
		version: v.number(),
		created_at: v.string(),
		updated_at: v.string(),
	}),
	"A router",
);

export const Routers = describe(v.object({ results: v.array(Router) }), "The project's routers");

export const RouterSimulation = describe(
	v.object({
		router: v.number(),
		request: describe(Json, "The request properties the request gives, each `$request.<name>`"),
		url_expanded: describe(
			v.boolean(),
			"Tagged by an ad and landed off every page the router routes: no route decides",
		),
		routes: v.array(
			v.object({
				key: v.string(),
				rule_id: v.string(),
				matches: describe(
					v.union([v.boolean(), v.literal("error")]),
					"Whether its conditions hold; `error` where one cannot be read",
				),
			}),
		),
		route: describe(v.nullable(v.string()), "The route that decides: the first that holds"),
		shares: v.nullable(
			v.object({
				not_enrolled: v.number(),
				holdout: v.number(),
				variants: v.record(v.string(), v.number()),
			}),
		),
		visitor: v.optional(
			v.object({ reason: v.string(), variant: v.nullable(v.string()), value: v.unknown() }),
		),
	}),
	"What a router makes of a request",
);

export const RouterResults = describe(
	v.object({
		router: v.object({ id: v.number(), status: v.string() }),
		metric: Json,
		minimum_detectable_effect: v.number(),
		holdout_percentage: v.number(),
		pooled: describe(
			Json,
			"Every route's routed variants as one arm, `routed`, against the holdout's `control`: an `experiment` answer, or its error",
		),
		routes: v.array(
			describe(
				v.object({
					key: v.string(),
					rule_id: v.string(),
					directional: describe(
						v.boolean(),
						"Read it as a direction, not a verdict: its interval too wide to tell the minimum detectable effect at 80% power, an arm under half matured, or the first week",
					),
					why: describe(
						v.array(v.string()),
						"`power`, `maturing`, `first_week`, or `error`: why it is directional",
					),
					cluster: v.optional(describe(v.string(), "The cluster it is read in, too small alone")),
					detectable: describe(
						v.nullable(v.number()),
						"The lift, in percent, it could tell from none at 80% power now",
					),
					answer: v.optional(Json),
					error: v.optional(Json),
				}),
				"One route's own exposures, by its rule",
			),
		),
		analysis: describe(
			Json,
			"The window read: whole weeks from launch unless `weeks=all`, and how many",
		),
		clusters: describe(
			v.array(Json),
			"Routes too small to read alone, pooled by campaign (`campaign:<id>`) or as `rest`, each read as one routed arm against the holdout",
		),
		clustering: Json,
		ads: describe(
			v.nullable(Json),
			"Where its routes name ads: each route's arms (`holdout`, `routed`, `url_expanded`, `none`) with sessions, conversions, revenue, and the spend each arm's share bought, cost per conversion and ROAS",
		),
	}),
	"A router's lift: pooled, and by route",
);

export const COMPONENTS = {
	Router,
	Routers,
	RouterSimulation,
	RouterResults,
	RouterRequest: describe(
		RouterRequest,
		"A router: its routes, in order, each `$request.*` conditions and the variant (or split) its audience is shown; its slot, targets, holdout and metrics",
	),
	RouterChange: describe(RouterChange, "A router's routes, targets, name or metrics"),
	SimulateRouterRequest: describe(SimulateRequest, "A landing request described"),
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string, schema?: Record<string, unknown>) => Doc;
	id: Doc;
}

type RouterOperation = Extract<
	OperationId,
	"listRouters" | "createRouter" | "router" | "updateRouter" | "simulateRouter" | "routerResults"
>;

/** What each of the routers' operations does, takes and answers. */
export function routerDocs(h: DocHelpers): Record<RouterOperation, Doc> {
	const { answer, body, failures, query, id } = h;
	return {
		listRouters: {
			summary: "The project's routers (§5.62), newest first",
			responses: { "200": answer("The routers", "Routers"), ...failures(401, 403, 429) },
		},
		createRouter: {
			summary:
				'A router (§5.62): an experiment of `type: "router"` whose flag shows each audience a request names (`$request.*`) its own variant, routers deciding before experiments, against a holdout of its own (20% where a route names an ad, else 10%, unless said) that sees the control; a draft unless `launch`, held to the agent policy as an experiment',
			requestBody: { required: true, ...body("RouterRequest") },
			responses: {
				"201": answer("The router", "Router"),
				...failures(400, 401, 403, 409, 429),
			},
		},
		router: {
			summary: "A router by its id (§5.62)",
			parameters: [id],
			responses: { "200": answer("The router", "Router"), ...failures(401, 403, 404, 429) },
		},
		updateRouter: {
			summary:
				"A router's routes (every one, in order, a route keeping its rule and results by its key), targets, name or metrics (§5.62); a launched router's routes with full access",
			parameters: [id],
			requestBody: { required: true, ...body("RouterChange") },
			responses: {
				"200": answer("The router", "Router"),
				...failures(400, 401, 403, 404, 409, 429),
			},
		},
		simulateRouter: {
			summary:
				"What a router makes of a described request (§5.62): which routes hold, the one that decides, its shares, whether it landed off its pages (`url_expanded`), and a visitor's own answer; nothing kept",
			parameters: [id],
			requestBody: { required: true, ...body("SimulateRouterRequest") },
			responses: {
				"200": answer("The simulation", "RouterSimulation"),
				...failures(400, 401, 403, 404, 429),
			},
		},
		routerResults: {
			summary:
				"A router's lift (§5.62, §5.66): one metric asked of its routed variants pooled against its holdout, and of each route's own exposures by its rule, over whole weeks, a windowed metric's outcomes to its window's end; a route `directional` under the power its minimum detectable effect needs, while maturing, or in the first week; small routes clustered by campaign; and each route's arms beside its ads' spend and ROAS",
			parameters: [
				id,
				query("metric", "A metric's uuid: its first primary unless said"),
				query("to", "The results' end, an instant: its end, else now, unless said"),
				query("weeks", "`whole` (the default): whole weeks from launch; `all`: to the end"),
			],
			responses: {
				"200": answer("Its lift", "RouterResults"),
				...failures(400, 401, 403, 404, 409, 429),
			},
		},
	};
}
