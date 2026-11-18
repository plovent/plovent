/**
 * Routers (API.md §5.62, the internal plan's A2): an experiment of
 * `type: "router"` whose flag picks a variant for each audience the request
 * names (`$request.*`), measured against a holdout. Pure: the rules a
 * router's flag carries, read back, checked, and simulated.
 *
 * - **Its flag** has one `experiment` rule a route, in order, the first
 *   whose conditions hold deciding: each carries the router's experiment id,
 *   `metadata.router: true` and the route's key, its conditions on
 *   `$request.*` alone, its routed variants (one, or a split among a few:
 *   an experiment inside the routed audience), and the control at a weight
 *   of none, which only the holdout is shown.
 * - **Its holdout** is an experiment holdout every route's rule names
 *   (`rule.holdout`, its seed the project's for that holdout), so a visitor
 *   held out is held out of every route of it, whichever they match, on
 *   every visit: drawn by their distinct id, of those its rollout enrols.
 *   Shown the control, and counted: their exposures, like the routed ones',
 *   carry the reason `router` (`evaluate.ts`).
 * - **Its slot.** A router naming a slot routes to the slot's live
 *   variants, their values the slot experiment's own (the API copies them),
 *   so the build's fragments serve it; the control is `{slot}`. One without
 *   routes to variant keys a site's code branches on, each worth its key.
 * - **Its target routes** (`metadata.targets`): the catalogue routes its
 *   slot renders on, or those it names. A request carrying one of the ad
 *   ids (`$request.ad_group` and its kin) on a page none of them matches is
 *   `url_expanded` (Google's final URL expansion, a mistyped final URL):
 *   no route decides, and the flag's answer says so.
 */

import { REQUEST_PREFIX, requestPropertyProblem } from "./request.ts";
import { routeMatches } from "./routes.ts";
import type { Config, Experiment as ExperimentRule, FlagValue, PersonPredicate } from "./types.ts";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The variant a router's holdout is shown: the slot's own `Default`, or the code's. */
export const ROUTER_CONTROL = "control";

/** A router's holdout unless set: a tenth of whom each route enrols. */
export const ROUTER_HOLDOUT_DEFAULT = 10;
/**
 * An ad router's unless set (F5): a fifth, where a route names an ad
 * (`AD_PROPERTIES`), as the plan's ad routing asks. Its per-ad-group results
 * are small, so the holdout is the larger share: 20% gives the holdout a
 * quarter of the routed arm's visitors, against a ninth at 10%, and narrows
 * every lift's interval by a quarter (√(1/0.2 + 1/0.8) against
 * √(1/0.1 + 1/0.9)), for a tenth more visitors not shown their route.
 */
export const ROUTER_AD_HOLDOUT_DEFAULT = 20;

/** Whether any route's conditions name an ad's own id: its holdout is then the ad router's. */
export function routesNameAds(routes: unknown): boolean {
	return (
		Array.isArray(routes) &&
		routes.some(
			(route) =>
				isObject(route) &&
				Array.isArray(route.conditions) &&
				route.conditions.some(
					(one) => isObject(one) && typeof one.key === "string" && AD_PROPERTIES.includes(one.key),
				),
		)
	);
}
/** The least and most a router's holdout may be: every router keeps one. */
export const ROUTER_HOLDOUT_MIN = 1;
export const ROUTER_HOLDOUT_MAX = 50;

/** At most this many routes a router, variants a route, and target routes. */
export const MAX_ROUTES = 50;
export const MAX_ROUTE_VARIANTS = 10;
export const MAX_TARGETS = 20;
const TARGET_CHARS = 100;

/** The request properties an ad's own suffix gives (`AD_PARAMETERS`): what `url_expanded` looks for. */
export const AD_PROPERTIES = ["ad_group", "campaign", "asset_group", "ad", "ad_set"].map(
	(name) => `${REQUEST_PREFIX}${name}`,
);

const ROUTE_KEY = /^[A-Za-z0-9_-]{1,64}$/u;
const VARIANT_KEY = /^[A-Za-z0-9_-]{1,64}$/u;

/** A route as a router keeps it: the audience its conditions name, and the variants it is shown. */
export interface Route {
	key: string;
	name?: string;
	/** `$request.*` conditions, every one holding: person predicates naming request properties. */
	conditions: PersonPredicate[];
	/** Its variants, each a share of the routed, to 100. */
	variants: { key: string; weight: number }[];
}

/** What a router's rule carries in its `metadata`. */
interface RouteMetadata {
	router: true;
	route: string;
	name?: string;
	slot?: string;
	targets?: string[];
}

/** Whether a rule is a router's route. */
export function isRouterRule(rule: { rule_type: string; metadata?: Json }): boolean {
	return rule.rule_type === "experiment" && rule.metadata?.router === true;
}

/** A config's routes' rules, in order. */
export const routerRules = (config: Pick<Config, "rules">): ExperimentRule[] =>
	config.rules.filter((rule): rule is ExperimentRule => isRouterRule(rule));

/** Whether a flag's config is a router's: every rule a route. */
export function isRouterConfig(config: Pick<Config, "rules">): boolean {
	return config.rules.length > 0 && config.rules.every((rule) => isRouterRule(rule));
}

/** The slot a router's flag routes, where it names one. */
export function routerSlotOf(config: Pick<Config, "rules">): string | null {
	const first = config.rules.find((rule) => isRouterRule(rule));
	const slot = first?.metadata?.slot;
	return typeof slot === "string" ? slot : null;
}

/** A router's target routes, as its rules carry them; none for none. */
export function targetsOf(config: Pick<Config, "rules">): string[] {
	const first = config.rules.find((rule) => isRouterRule(rule));
	const targets = first?.metadata?.targets;
	return Array.isArray(targets) ? targets.filter((one) => typeof one === "string") : [];
}

/** A router's routes, read back from its rules, in order. */
export function routesOf(config: Pick<Config, "rules">): (Route & { rule_id: string })[] {
	return routerRules(config).map((rule) => {
		const meta = rule.metadata as unknown as RouteMetadata;
		return {
			key: meta.route,
			...(typeof meta.name === "string" ? { name: meta.name } : {}),
			rule_id: rule.id,
			conditions: rule.targeting.properties.filter(
				(one): one is PersonPredicate => one.type === "person",
			),
			variants: rule.variants
				.filter((variant) => variant.key !== ROUTER_CONTROL)
				.map((variant) => ({ key: variant.key, weight: variant.weight })),
		};
	});
}

/**
 * Whether a request tagged by an ad landed off the router's pages: it
 * carries one of the ad ids and a path, and none of the router's target
 * routes is that page. False where the router names no targets.
 */
export function urlExpanded(
	config: Pick<Config, "rules">,
	request: Readonly<Record<string, unknown>>,
): boolean {
	const targets = targetsOf(config);
	if (targets.length === 0) return false;
	if (!AD_PROPERTIES.some((key) => typeof request[key] === "string")) return false;
	const path = request[`${REQUEST_PREFIX}path`];
	if (typeof path !== "string") return false;
	return !targets.some((route) => routeMatches(route, path));
}

/** A problem with what was sent, at one field, as a flag's are said. */
export interface RouteProblem {
	attr: string;
	detail: string;
}

/**
 * Routes as sent, checked: 1 to 50, each a unique key, at least one
 * condition, each on a request property it can be compared by, and 1 to 10
 * variants, none the control, each a share to 100 (one alone is all of
 * them). A variant named in two routes is the same variant.
 */
export function readRoutes(sent: unknown): { routes: Route[] } | { problem: RouteProblem } {
	const problem = (attr: string, detail: string) => ({ problem: { attr, detail } });
	if (!Array.isArray(sent) || sent.length === 0) {
		return problem("routes", "A router names at least one route.");
	}
	if (sent.length > MAX_ROUTES) return problem("routes", `At most ${MAX_ROUTES} routes.`);
	const routes: Route[] = [];
	const keys = new Set<string>();
	for (const [i, one] of sent.entries()) {
		const at = `routes[${i}]`;
		if (!isObject(one)) return problem(at, "A route is an object.");
		const key = one.key;
		if (typeof key !== "string" || !ROUTE_KEY.test(key)) {
			return problem(`${at}.key`, "Letters, digits, `_` and `-`, up to 64.");
		}
		if (keys.has(key)) return problem(`${at}.key`, "Each route's key once.");
		keys.add(key);
		if (one.name !== undefined && (typeof one.name !== "string" || one.name.length > 200)) {
			return problem(`${at}.name`, "Text, up to 200 characters.");
		}
		if (!Array.isArray(one.conditions) || one.conditions.length === 0) {
			return problem(
				`${at}.conditions`,
				"A route reads the request: at least one `$request.*` condition.",
			);
		}
		const conditions: PersonPredicate[] = [];
		for (const [c, condition] of one.conditions.entries()) {
			const cat = `${at}.conditions[${c}]`;
			if (!isObject(condition) || typeof condition.key !== "string") {
				return problem(cat, "A condition is `{key, operator?, value?}`.");
			}
			// A router reads the request alone: a person's property is no request property.
			const wrong = requestPropertyProblem(condition.key, condition.operator, condition.value);
			if (wrong) return problem(`${cat}.${wrong.attr}`, wrong.detail);
			conditions.push({
				type: "person",
				key: condition.key,
				...(condition.operator === undefined || condition.operator === null
					? {}
					: { operator: condition.operator as PersonPredicate["operator"] }),
				...(condition.value === undefined ? {} : { value: condition.value }),
				...(condition.negation === true ? { negation: true } : {}),
			});
		}
		const variants = variantsOf(one, at);
		if ("problem" in variants) return variants;
		routes.push({
			key,
			...(typeof one.name === "string" && one.name !== "" ? { name: one.name } : {}),
			conditions,
			variants: variants.variants,
		});
	}
	return { routes };
}

/** A route's variants: `variant` alone, all of it, or `variants` with their shares. */
function variantsOf(
	one: Json,
	at: string,
): { variants: Route["variants"] } | { problem: RouteProblem } {
	const problem = (attr: string, detail: string) => ({ problem: { attr, detail } });
	if (one.variant !== undefined && one.variants !== undefined) {
		return problem(`${at}.variant`, "`variant` or `variants`, not both.");
	}
	const listed: unknown[] =
		one.variant !== undefined
			? [{ key: one.variant, weight: 100 }]
			: Array.isArray(one.variants)
				? one.variants
				: [];
	if (listed.length === 0) return problem(`${at}.variant`, "The variant the route is shown.");
	if (listed.length > MAX_ROUTE_VARIANTS) {
		return problem(`${at}.variants`, `At most ${MAX_ROUTE_VARIANTS} variants a route.`);
	}
	const variants: Route["variants"] = [];
	for (const [v, sent] of listed.entries()) {
		const vat = one.variant !== undefined ? `${at}.variant` : `${at}.variants[${v}]`;
		const key = isObject(sent) ? sent.key : sent;
		if (typeof key !== "string" || !VARIANT_KEY.test(key)) {
			return problem(vat, "A variant's key: letters, digits, `_` and `-`.");
		}
		if (key === ROUTER_CONTROL) {
			return problem(vat, "The control is the router's holdout: a route is shown another variant.");
		}
		if (variants.some((other) => other.key === key)) return problem(vat, "Each variant once.");
		const weight =
			isObject(sent) && sent.weight !== undefined ? sent.weight : listed.length === 1 ? 100 : NaN;
		if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0 || weight > 100) {
			return problem(`${vat}.weight`, "A share of the routed, more than 0 and at most 100.");
		}
		variants.push({ key, weight });
	}
	const total = variants.reduce((sum, variant) => sum + Math.round(variant.weight * 100), 0);
	if (total !== 10_000) return problem(`${at}.variants`, "The shares must add up to exactly 100.");
	return { variants };
}

/** Target routes as sent: up to 20, each text up to 100 characters. */
export function readTargets(sent: unknown): { targets: string[] } | { problem: RouteProblem } {
	if (sent === undefined || sent === null) return { targets: [] };
	if (!Array.isArray(sent) || sent.length > MAX_TARGETS) {
		return { problem: { attr: "targets", detail: `At most ${MAX_TARGETS} routes.` } };
	}
	for (const [i, one] of sent.entries()) {
		if (typeof one !== "string" || one === "" || one.length > TARGET_CHARS) {
			return {
				problem: {
					attr: `targets[${i}]`,
					detail: `A route as the catalogue writes one (\`/landing\`), up to ${TARGET_CHARS} characters.`,
				},
			};
		}
	}
	return { targets: [...new Set(sent as string[])] };
}

/** Every variant key the routes name, each once, in order. */
export function routedKeys(routes: readonly Pick<Route, "variants">[]): string[] {
	return [...new Set(routes.flatMap((route) => route.variants.map((variant) => variant.key)))];
}

/** What a router's flag is made of, besides its routes. */
export interface RouterShape {
	experimentId: number;
	/** The slot it routes, or none for a code branch's keys. */
	slot: string | null;
	targets: readonly string[];
	/** Each routed variant's value, by key: a slot's live variant's props. Ignored without a slot. */
	values?: ReadonlyMap<string, FlagValue>;
	holdout: { id: number; exclusion_percentage: number };
	rollout: number;
	/** Whether its routes are paused: a draft's are not, its flag off. */
	paused: boolean;
}

/**
 * A router's flag's config: one rule a route, each keeping the id (and so
 * the seed) of the route of its key it had in `current`, where it had one.
 * Null with the variant whose value is not given, for a slot's.
 */
export function routerConfig(
	routes: readonly Route[],
	shape: RouterShape,
	current?: Pick<Config, "rules"> | null,
): { config: Config } | { missing: string } {
	const had = new Map(
		routerRules({ rules: current?.rules ?? [] }).map((rule) => [rule.metadata?.route, rule]),
	);
	const control: FlagValue = shape.slot === null ? ROUTER_CONTROL : { slot: shape.slot };
	const valueOf = (key: string): FlagValue | undefined =>
		shape.slot === null ? key : shape.values?.get(key);
	for (const key of routedKeys(routes)) {
		if (valueOf(key) === undefined) return { missing: key };
	}
	const rules = routes.map((route) => {
		const before = had.get(route.key);
		const metadata: RouteMetadata = {
			router: true,
			route: route.key,
			...(route.name ? { name: route.name } : {}),
			...(shape.slot === null ? {} : { slot: shape.slot }),
			...(shape.targets.length > 0 ? { targets: [...shape.targets] } : {}),
		};
		return {
			...(before ? { id: before.id } : {}),
			rule_type: "experiment" as const,
			experiment_id: shape.experimentId,
			paused: shape.paused,
			targeting: { properties: route.conditions.map((one) => ({ ...one })) },
			metadata: metadata as unknown as Json,
			rollout_percentage: shape.rollout,
			// One its rollout misses goes on to the next route that holds, as an unrouted visitor.
			on_rollout_miss: "continue" as const,
			assignment_algorithm: "sha1_60_v1" as const,
			variants: [
				{ key: ROUTER_CONTROL, weight: 0, value: control },
				...route.variants.map((variant) => ({
					key: variant.key,
					weight: variant.weight,
					value: valueOf(variant.key) as FlagValue,
				})),
			],
			holdout: { id: shape.holdout.id, exclusion_percentage: shape.holdout.exclusion_percentage },
		};
	});
	return {
		config: {
			version: 2,
			return_type: shape.slot === null ? "string" : "object",
			default_value: null,
			rules: rules as unknown as Config["rules"],
		},
	};
}
