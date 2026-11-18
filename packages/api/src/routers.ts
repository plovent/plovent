/**
 * Routers (API.md §5.62, the internal plan's A2): a variant for each
 * audience a request names (`$request.*`), against a holdout. A router is
 * an experiment of `type: "router"` (`@plovent/flags`' `routers.ts`), so its
 * launch, pause, resume, rollout and end are an experiment's
 * (`/v0/experiments/{id}/…`) and the agent policy holds it to an
 * experiment's limits; these routes make and change its routes, simulate a
 * request, and read its lift.
 *
 * - **Made:** its routes checked, each routed variant one of its slot's live
 *   variants (their values copied, so the build's fragments serve them), its
 *   target routes the deployed catalogue's for its slot unless named, and a
 *   holdout of its own made (`holdout_percentage`, 10 unless said) unless it
 *   names one to share.
 * - **Its results:** each metric asked of its routed variants pooled against
 *   its holdout (`merged`), and of each route's own exposures (`rule_ids`),
 *   a route's marked `directional` where its interval is too wide to tell
 *   the experiment's minimum detectable effect at 80% power.
 */

import {
	type ExperimentFields,
	type ExperimentRead,
	experimentQuestion,
	experimentStatus,
	type FlagValue,
	liveSlotVariants,
	type ResolvedMetric,
	readRoutes,
	resolvedMetrics,
	ROUTER_CONTROL,
	ROUTER_HOLDOUT_DEFAULT,
	ROUTER_HOLDOUT_MAX,
	ROUTER_HOLDOUT_MIN,
	routedKeys,
	routerRules,
	routesOf,
	type SimulatedRequest,
	type StoredExperiment,
	simulateRouter,
	targetsOf,
} from "@plovent/flags";
import * as v from "valibot";
import { noteBody } from "./apicalls.ts";
import { ApiError, conflict, invalid, json, notFound } from "./errors.ts";
import { effectOf } from "./experimentestimate.ts";
import { problemOf } from "./issues.ts";
import { one, readParams } from "./params.ts";
import { readQuestion, type WholeQuestion } from "./question.ts";
import {
	checkRouterMetrics,
	type ExperimentsAsked,
	METRICS_AT_ONCE,
	metricErrorOf,
	writtenOf,
} from "./savedexperiments.ts";
import { settingsOf } from "./settings.ts";
import { deployedCatalogue } from "./slots.ts";

type Json = Record<string, unknown>;

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Condition = describe(
	v.object({
		key: describe(v.string(), "A request property, `$request.<name>`"),
		operator: v.optional(v.string()),
		value: v.optional(v.unknown()),
		negation: v.optional(v.boolean()),
	}),
	"A condition on the request, as a flag's person property filter",
);

const RouteSent = describe(
	v.object({
		key: describe(v.string(), "The route's key: letters, digits, `_` and `-`"),
		name: v.optional(v.string()),
		conditions: describe(v.array(Condition), "Every one must hold: at least one"),
		variant: v.optional(describe(v.string(), "The variant this audience is shown")),
		variants: v.optional(
			describe(
				v.array(v.object({ key: v.string(), weight: v.number() })),
				"Or a split among a few, to 100: an experiment inside the routed audience",
			),
		),
	}),
	"A route: an audience, and what it is shown",
);

const Metrics = v.optional(v.nullable(v.array(v.record(v.string(), v.unknown()))));

export const RouterRequest = v.strictObject({
	name: describe(v.pipe(v.string(), v.minLength(1), v.maxLength(400)), "The router's name"),
	description: v.optional(v.nullable(v.string())),
	feature_flag_key: v.optional(
		describe(v.string(), "Its flag's key: `router-<name>` unless said; a new flag"),
	),
	slot: v.optional(
		describe(
			v.string(),
			"The slot it routes: each route's variant one of the slot experiment's live variants. Without, its variants are keys the site's code branches on",
		),
	),
	routes: describe(v.array(RouteSent), "In order: the first whose conditions hold decides"),
	targets: v.optional(
		describe(
			v.array(v.string()),
			"Where a request tagged by an ad is expected to land, as catalogue routes: the slot's routes unless said; none never says `url_expanded`",
		),
	),
	holdout_percentage: v.optional(
		describe(
			v.pipe(v.number(), v.minValue(ROUTER_HOLDOUT_MIN), v.maxValue(ROUTER_HOLDOUT_MAX)),
			"Its own holdout's share of whom each route enrols, 10 unless said",
		),
	),
	holdout_id: v.optional(
		describe(
			v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
			"An experiment holdout to share with other routers, in place of its own",
		),
	),
	rollout_percentage: v.optional(
		describe(
			v.pipe(v.number(), v.minValue(0), v.maxValue(100)),
			"The share of each route's audience it enrols; an agent's starts at the ladder's first rung",
		),
	),
	cookieless: v.optional(v.picklist(["control", "visit_days"])),
	metrics: Metrics,
	metrics_secondary: Metrics,
	launch: v.optional(describe(v.boolean(), "Launched as made, held to the agent policy")),
});

export const RouterChange = v.strictObject({
	name: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(400))),
	description: v.optional(v.nullable(v.string())),
	routes: v.optional(
		describe(v.array(RouteSent), "Every route, in order: a route keeps its rule by its key"),
	),
	targets: v.optional(v.nullable(v.array(v.string()))),
	metrics: Metrics,
	metrics_secondary: Metrics,
	version: v.optional(describe(v.number(), "The version read: another is a conflict")),
});

export const SimulateRequest = v.strictObject({
	request: describe(
		v.object({
			page: v.optional(describe(v.string(), "The landing page's URL")),
			referrer: v.optional(v.string()),
			returning: v.optional(v.boolean()),
			country: v.optional(v.string()),
			region: v.optional(v.string()),
			accept_language: v.optional(v.string()),
			user_agent: v.optional(v.string()),
			bot: v.optional(v.boolean()),
			properties: v.optional(v.record(v.string(), v.unknown())),
		}),
		"The landing request: its page's URL (with `utm_*` and `plv_*`), referrer, and where and on what its visitor is",
	),
	distinct_id: v.optional(describe(v.string(), "A visitor whose own answer to show too")),
});

async function bodyOf(request: Request): Promise<unknown> {
	const text = await request.text();
	if (text.length > 256 * 1024) {
		throw new ApiError(413, {
			type: "invalid_request",
			code: "too_large",
			detail: "the body is over 256 KB",
		});
	}
	if (text.trim() === "") return {};
	try {
		const body: unknown = JSON.parse(text);
		if (typeof body === "object" && body !== null) noteBody(request, body as Json);
		return body;
	} catch {
		throw invalid("invalid_json", "the body is not JSON");
	}
}

const noRouter = (id: string) => notFound(`there is no router with the id ${id}`);

/** The router the path names. */
async function readRouter(a: ExperimentsAsked): Promise<ExperimentRead> {
	if (!/^[1-9][0-9]{0,14}$/.test(a.id)) throw noRouter(a.id);
	const found = await a.store.experiments({ op: "get", id: Number(a.id) });
	if (!found || found.experiment.type !== "router") throw noRouter(a.id);
	return found;
}

/** A key made of a name: lower case, letters, digits and `-`. */
const keyOf = (name: string) =>
	`router-${
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/gu, "-")
			.replace(/^-+|-+$/gu, "")
			.slice(0, 80) || "routes"
	}`;

/**
 * Each routed variant's value, where the router routes a slot: the slot
 * experiment's own live variant's (never another router's), refused where
 * the slot has none of that key.
 */
async function routeValues(
	a: ExperimentsAsked,
	slot: string,
	routes: unknown,
): Promise<Record<string, FlagValue>> {
	const read = readRoutes(routes);
	if ("problem" in read) throw invalid("invalid_value", read.problem.detail, read.problem.attr);
	const [listed, { flags }] = await Promise.all([
		a.store.experiments({ op: "list" }),
		a.store.list(),
	]);
	const live = liveSlotVariants(listed.experiments, flags).filter(
		(one) => one.slot === slot && one.router !== true,
	);
	if (live.length === 0) {
		throw conflict(
			`The slot \`${slot}\` has no experiment not ended: a router routes to its live variants. Propose them (\`POST /v0/slots/${slot}/proposals\`) first.`,
		);
	}
	const values: Record<string, FlagValue> = {};
	for (const key of routedKeys(read.routes)) {
		const found = live.find((one) => one.variant === key);
		if (!found) {
			throw invalid(
				"invalid_value",
				`The slot \`${slot}\` has no live variant \`${key}\`: one of ${live.map((one) => `\`${one.variant}\``).join(", ")}.`,
				"routes",
			);
		}
		values[key] = found.value;
	}
	return values;
}

/** The deployed catalogue's routes that render `slot`: none where one is every route. */
async function catalogueTargets(a: ExperimentsAsked, slot: string): Promise<string[]> {
	const catalogue = await deployedCatalogue(a.store);
	const routes = Object.entries(catalogue?.routes ?? {})
		.filter(([, slots]) => slots.includes(slot))
		.map(([route]) => route);
	return routes.includes("*") ? [] : routes.slice(0, 20);
}

/** A router as its routes answer it. */
export function routerJson(read: ExperimentRead): Json {
	const { experiment: e, flag } = read;
	const rules = flag ? routerRules(flag.filters) : [];
	const first = rules[0];
	return {
		id: e.id,
		type: "router",
		name: e.name,
		description: e.description,
		status: experimentStatus(e, first),
		feature_flag_key: e.feature_flag_key,
		slot: e.router?.slot ?? null,
		targets: e.router?.targets ?? (flag ? targetsOf(flag.filters) : []),
		holdout: first?.holdout
			? { id: first.holdout.id, percentage: first.holdout.exclusion_percentage }
			: e.holdout_id === null
				? null
				: { id: e.holdout_id, percentage: null },
		rollout_percentage: first?.rollout_percentage ?? null,
		cookieless: e.cookieless ?? "control",
		routes: flag
			? routesOf(flag.filters).map((route) => ({
					key: route.key,
					...(route.name ? { name: route.name } : {}),
					rule_id: route.rule_id,
					conditions: route.conditions.map(({ type: _type, ...rest }) => rest),
					variants: route.variants,
				}))
			: [],
		metrics: [...e.metrics, ...e.metrics_secondary].map((metric) => ({
			uuid: metric.uuid,
			name: metric.name ?? null,
			role: e.metrics.includes(metric) ? "primary" : "secondary",
		})),
		start_date: e.start_date === null ? null : new Date(e.start_date).toISOString(),
		end_date: e.end_date === null ? null : new Date(e.end_date).toISOString(),
		version: e.version,
		created_at: new Date(e.created_at).toISOString(),
		updated_at: new Date(e.updated_at).toISOString(),
	};
}

/**
 * `POST /v0/routers`: a router made, a draft unless `launch`, its holdout
 * made beside it unless it names one. 201.
 */
export async function createRouter(a: ExperimentsAsked): Promise<Response> {
	const parsed = v.safeParse(RouterRequest, await bodyOf(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "a router");
	const body = parsed.output;
	const slot = body.slot ?? null;
	const route_values = slot === null ? undefined : await routeValues(a, slot, body.routes);
	const targets = body.targets ?? (slot === null ? [] : await catalogueTargets(a, slot));
	await checkRouterMetrics(a, body.metrics ?? undefined, body.metrics_secondary ?? undefined);
	let made: number | null = null;
	let holdout = body.holdout_id ?? null;
	if (holdout === null) {
		const created = await a.store.experiments({
			op: "holdout_create",
			fields: {
				name: `Router: ${body.name}`.slice(0, 400),
				description: "The holdout of a router (§5.62): shown the control, its lift's baseline.",
				exclusion_percentage: body.holdout_percentage ?? ROUTER_HOLDOUT_DEFAULT,
			},
			by: a.by,
			now: a.now(),
		});
		if ("refused" in created) {
			throw invalid("invalid_value", "its holdout could not be made", "holdout_percentage");
		}
		made = created.holdout.id;
		holdout = made;
	}
	const fields: ExperimentFields = {
		type: "router",
		name: body.name,
		...(body.description === undefined ? {} : { description: body.description }),
		feature_flag_key: body.feature_flag_key ?? keyOf(body.name),
		...(slot === null ? {} : { slot }),
		routes: body.routes as Json[],
		...(route_values ? { route_values } : {}),
		targets,
		holdout_id: holdout,
		...(body.rollout_percentage === undefined
			? {}
			: { rollout_percentage: body.rollout_percentage }),
		...(body.cookieless ? { cookieless: body.cookieless } : {}),
		...(body.metrics ? { metrics: body.metrics } : {}),
		...(body.metrics_secondary ? { metrics_secondary: body.metrics_secondary } : {}),
		...(body.launch ? { start_date: a.now() } : {}),
		filter_test_accounts: settingsOf(await a.store.projectSettings())
			.test_account_filters_default_checked,
	};
	try {
		const guarded = a.guard ? await a.guard.create(fields) : fields;
		const written = await a.store.experiments({
			op: "create",
			fields: guarded,
			by: a.by,
			now: a.now(),
			...(a.guard ? { note: a.guard.note() } : {}),
		});
		return json(routerJson(await writtenOf(a, written)), 201);
	} catch (error) {
		// Its own holdout, made for it, goes with it.
		if (made !== null) await a.store.experiments({ op: "holdout_delete", id: made, now: a.now() });
		throw error;
	}
}

/** `GET /v0/routers`: the project's routers, newest first. */
export async function listRouters(a: ExperimentsAsked): Promise<Response> {
	const [listed, { flags }] = await Promise.all([
		a.store.experiments({ op: "list" }),
		a.store.list(),
	]);
	const byId = new Map(flags.map((flag) => [flag.id, flag]));
	const routers = listed.experiments
		.filter((one) => one.type === "router" && !one.deleted)
		.sort((x, y) => y.created_at - x.created_at)
		.map((experiment) =>
			routerJson({
				experiment,
				flag:
					experiment.feature_flag_id === null
						? null
						: (byId.get(experiment.feature_flag_id) ?? null),
				saved: [],
				holdout: null,
			}),
		);
	return json({ results: routers });
}

/** `GET /v0/routers/{id}`. */
export async function routerAt(a: ExperimentsAsked): Promise<Response> {
	return json(routerJson(await readRouter(a)));
}

/**
 * `PATCH /v0/routers/{id}`: its routes (every one, in order, a route keeping
 * its rule by its key), targets, name or metrics. Held to the agent policy
 * as an experiment's split is: a launched router's routes are full access's.
 */
export async function updateRouter(a: ExperimentsAsked): Promise<Response> {
	const parsed = v.safeParse(RouterChange, await bodyOf(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "a change to a router");
	const body = parsed.output;
	const current = await readRouter(a);
	const slot = current.experiment.router?.slot ?? null;
	if (body.metrics !== undefined || body.metrics_secondary !== undefined) {
		await checkRouterMetrics(a, body.metrics ?? undefined, body.metrics_secondary ?? undefined);
	}
	const fields: ExperimentFields = {
		...(body.name === undefined ? {} : { name: body.name }),
		...(body.description === undefined ? {} : { description: body.description }),
		...(body.routes === undefined ? {} : { routes: body.routes as Json[] }),
		...(body.routes !== undefined && slot !== null
			? { route_values: await routeValues(a, slot, body.routes) }
			: {}),
		...(body.targets === undefined ? {} : { targets: body.targets ?? [] }),
		...(body.metrics === undefined ? {} : { metrics: body.metrics }),
		...(body.metrics_secondary === undefined ? {} : { metrics_secondary: body.metrics_secondary }),
		...(body.version === undefined ? {} : { version: body.version }),
	};
	const id = current.experiment.id;
	await a.guard?.update(id, fields);
	const written = await a.store.experiments({
		op: "update",
		id,
		fields,
		now: a.now(),
		...(a.guard ? { note: a.guard.note() } : {}),
	});
	return json(routerJson(await writtenOf(a, written)));
}

/**
 * `POST /v0/routers/{id}/simulate`: which routes a described request's
 * conditions hold for, the one that decides, its shares, and a visitor's own
 * answer where named. Nothing is kept.
 */
export async function simulate(a: ExperimentsAsked): Promise<Response> {
	const parsed = v.safeParse(SimulateRequest, await bodyOf(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "a simulated request");
	const read = await readRouter(a);
	if (!read.flag) throw conflict("This router's flag is gone: make it again.");
	const simulated = await simulateRouter(
		read.flag.filters,
		parsed.output.request as SimulatedRequest,
		{
			...(parsed.output.distinct_id === undefined ? {} : { distinctId: parsed.output.distinct_id }),
			timezone: a.zone,
			now: a.now(),
		},
	);
	return json({ router: read.experiment.id, ...simulated });
}

/** The z of a two-sided 95% interval, and of 80% power. */
const Z_95 = 1.959963984540054;
const Z_POWER = 0.8416212335729143;

/**
 * A route's comparison as it can be read: directional where any variant's
 * interval is missing, or too wide to tell the minimum detectable effect
 * (in percent) at 80% power: its half-width, as standard errors, times
 * 1.96 + 0.84.
 */
export function powerOf(
	answer: unknown,
	mde: number,
): { directional: boolean; detectable: number | null } {
	const variants = (answer as { results?: { variant_results?: Json[] } } | null)?.results
		?.variant_results;
	if (!Array.isArray(variants) || variants.length === 0)
		return { directional: true, detectable: null };
	let widest = 0;
	for (const variant of variants) {
		const interval = (variant.credible_interval ?? variant.confidence_interval) as
			| [number, number]
			| null
			| undefined;
		if (!Array.isArray(interval)) return { directional: true, detectable: null };
		const half = Math.abs(interval[1] - interval[0]) / 2;
		widest = Math.max(widest, (half / Z_95) * (Z_95 + Z_POWER) * 100);
	}
	const detectable = Math.round(widest * 100) / 100;
	return { directional: detectable > mde, detectable };
}

/**
 * `GET /v0/routers/{id}/results`: one metric (its first primary unless
 * `metric` names one) asked of every route pooled, its routed variants one
 * arm against its holdout, and of each route alone by its rule, each a
 * question as `/v0/query` asks one; a route's marked directional under the
 * power its minimum detectable effect needs.
 */
export async function routerResults(a: ExperimentsAsked): Promise<Response> {
	const params = readParams(a.url, ["metric", "to"]);
	const read = await readRouter(a);
	const e: StoredExperiment = read.experiment;
	if (e.start_date === null)
		throw invalid("invalid_value", "The router has not been launched", "start_date");
	if (!read.flag) throw conflict("This router's flag is gone.");
	const asked = one(params, "metric", 200);
	const metrics = resolvedMetrics(e, read.saved);
	const metric: ResolvedMetric | undefined =
		asked === undefined
			? (metrics.find((m) => m.role === "primary") ?? metrics[0])
			: metrics.find((m) => m.uuid === asked);
	if (!metric) {
		throw invalid(
			"invalid_value",
			asked === undefined
				? "A router's lift is read of a metric: give it one (`PATCH /v0/routers/{id}` with `metrics`)"
				: `the router has no metric with the uuid ${asked}`,
			"metric",
		);
	}
	const to = (() => {
		const sent = one(params, "to", 64);
		const at = sent === undefined ? Number.NaN : Date.parse(sent);
		const end = e.end_date ?? a.now();
		return Number.isFinite(at) ? Math.min(at, end) : end;
	})();
	const routes = routesOf(read.flag.filters);
	const first = routerRules(read.flag.filters)[0];
	const held = first?.holdout?.exclusion_percentage ?? ROUTER_HOLDOUT_DEFAULT;
	const experimentId = first?.experiment_id ?? e.id;
	const window = { from: e.start_date, to };
	const question = (keys: string[], split: number[], more: Json): Json => ({
		...experimentQuestion(
			e,
			metric,
			{ experiment_id: experimentId, keys, weights: split, split, group: null },
			window,
			a.zone,
		),
		...more,
	});
	const routed = routedKeys(routes);
	const asks: Array<{ name: string | null; question: Json }> = [
		{
			name: null,
			question: question([ROUTER_CONTROL, "routed"], [held, 100 - held], {
				merged: { routed },
			}),
		},
		...routes.map((route) => ({
			name: route.key,
			question: question(
				[ROUTER_CONTROL, ...route.variants.map((one) => one.key)],
				[held, ...route.variants.map((one) => (one.weight * (100 - held)) / 100)],
				{ rule_ids: [route.rule_id] },
			),
		})),
	];
	const answers: Json[] = Array.from({ length: asks.length });
	let next = 0;
	const worker = async () => {
		for (let i = next++; i < asks.length; i = next++) {
			try {
				answers[i] = {
					answer: await a.ask(
						readQuestion((asks[i] as { question: Json }).question) as WholeQuestion,
					),
				};
			} catch (error) {
				answers[i] = { error: metricErrorOf(error) };
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(METRICS_AT_ONCE, asks.length) }, worker));
	const mde = effectOf(e);
	return json({
		router: { id: e.id, status: experimentStatus(e, first) },
		metric: { uuid: metric.uuid, name: metric.name, role: metric.role },
		minimum_detectable_effect: mde,
		holdout_percentage: held,
		pooled: answers[0],
		routes: routes.map((route, i) => {
			const answer = answers[i + 1] as Json;
			return {
				key: route.key,
				rule_id: route.rule_id,
				...("answer" in answer
					? powerOf(answer.answer, mde)
					: { directional: true, detectable: null }),
				...answer,
			};
		}),
	});
}
