/**
 * A router simulated against a request described (API.md §5.62): which of
 * its routes' conditions hold of it, the route that decides (the first),
 * the shares that route gives whom it reaches, and, for a distinct id, what
 * that visitor would be shown. Evaluated as `/flags` and the site's Worker
 * evaluate it (`evaluateRules`), never written, nothing kept.
 */

import { Zone } from "@plovent/query";
import { evaluateRules } from "./evaluate.ts";
import { requestPropertiesOf } from "./request.ts";
import { ROUTER_CONTROL, routerRules, urlExpanded } from "./routers.ts";
import type { Config, FlagValue, Outcome } from "./types.ts";

/** A request as a simulation describes it: a page, and where and on what its visitor is. */
export interface SimulatedRequest {
	/** The landing page: its URL, its query with any `utm_*` and `plv_*` it carries. */
	page?: string;
	/** Its referrer: a URL or a host. */
	referrer?: string;
	/** Whether the visitor was here before. */
	returning?: boolean;
	/** Two letters, ISO 3166-1, as Cloudflare places them. */
	country?: string;
	region?: string;
	/** `Accept-Language`, `User-Agent` and `Sec-CH-UA-Mobile`, as sent. */
	accept_language?: string;
	user_agent?: string;
	bot?: boolean;
	/** Request properties set outright, each `$request.<name>`, over what the rest gives. */
	properties?: Record<string, unknown>;
}

/** What one route makes of the request. */
export interface SimulatedRoute {
	key: string;
	rule_id: string;
	/** Whether its conditions hold; `error` where one cannot be read of this request. */
	matches: boolean | "error";
}

/** A router simulated. */
export interface Simulation {
	/** The request properties the request gives, each `$request.<name>`. */
	request: Record<string, unknown>;
	/** Tagged by an ad and landed off every page the router routes: no route decides. */
	url_expanded: boolean;
	routes: SimulatedRoute[];
	/** The route that decides: the first whose conditions hold; null for none. */
	route: string | null;
	/**
	 * Of everyone that route reaches: the share its rollout leaves to the next
	 * route, held out (shown the control), and shown each routed variant, in
	 * percent.
	 */
	shares: { not_enrolled: number; holdout: number; variants: Record<string, number> } | null;
	/** For a distinct id: what that visitor is shown, and why. */
	visitor?: { reason: Outcome["reason"]; variant: string | null; value: FlagValue | null };
}

/** The request properties a described request gives (`requestPropertiesOf`), then those set outright. */
export function simulatedProperties(described: SimulatedRequest): Record<string, unknown> {
	const headers = new Headers();
	if (described.accept_language) headers.set("accept-language", described.accept_language);
	if (described.user_agent) headers.set("user-agent", described.user_agent);
	const read = requestPropertiesOf({
		headers,
		place: described.country
			? {
					country: described.country,
					...(described.region ? { regionCode: described.region } : {}),
				}
			: null,
		page: {
			...(described.page ? { url: described.page } : {}),
			...(described.referrer ? { referrer: described.referrer } : {}),
			...(described.returning === undefined ? {} : { returning: described.returning }),
		},
		...(described.bot === undefined ? {} : { bot: described.bot }),
	});
	const merged: Record<string, unknown> = { ...read };
	for (const [key, value] of Object.entries(described.properties ?? {})) {
		if (key.startsWith("$request.") && value !== undefined) merged[key] = value;
	}
	return merged;
}

/** A router's flag simulated against `described`; with `distinctId`, that visitor's own answer too. */
export async function simulateRouter(
	config: Config,
	described: SimulatedRequest,
	options: { distinctId?: string; timezone: string; now: number },
): Promise<Simulation> {
	const request = simulatedProperties(described);
	const matching = { zone: Zone.of(options.timezone), now: options.now, explicit: true };
	const context = { identifier: "", properties: {}, complete: true, matching, request };
	const routes: SimulatedRoute[] = [];
	for (const rule of routerRules(config)) {
		// Its conditions alone, as a release of everyone they hold for.
		const outcome = await evaluateRules(
			{
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{ id: rule.id, rule_type: "targeted_release", targeting: rule.targeting, value: true },
				],
			},
			context,
		);
		routes.push({
			key: typeof rule.metadata?.route === "string" ? rule.metadata.route : "",
			rule_id: rule.id,
			matches:
				outcome.reason === "targeting_match"
					? true
					: outcome.reason === "no_rule_match"
						? false
						: "error",
		});
	}
	const expanded = urlExpanded(config, request);
	const deciding = expanded ? undefined : routes.find((one) => one.matches === true);
	const rule = deciding
		? routerRules(config).find((one) => one.id === deciding.rule_id)
		: undefined;
	let shares: Simulation["shares"] = null;
	if (rule) {
		const enrolled = rule.rollout_percentage / 100;
		const held = (rule.holdout?.exclusion_percentage ?? 0) / 100;
		const round = (share: number) => Math.round(share * 10_000) / 100;
		shares = {
			not_enrolled: round(1 - enrolled),
			holdout: round(enrolled * held),
			variants: Object.fromEntries(
				rule.variants
					.filter((variant) => variant.key !== ROUTER_CONTROL)
					.map((variant) => [variant.key, round(enrolled * (1 - held) * (variant.weight / 100))]),
			),
		};
	}
	const simulation: Simulation = {
		request,
		url_expanded: expanded,
		routes,
		route: deciding?.key ?? null,
		shares,
	};
	if (options.distinctId !== undefined) {
		const outcome = await evaluateRules(config, {
			...context,
			identifier: options.distinctId,
			...(request["$request.bot"] === true ? { bot: true } : {}),
		});
		simulation.visitor = {
			reason: outcome.reason,
			variant: "variant_key" in outcome ? outcome.variant_key : null,
			value: "value" in outcome ? (outcome.value ?? null) : null,
		};
	}
	return simulation;
}
