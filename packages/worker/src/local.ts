/**
 * A page's flags decided in the site's own server, from the project's local
 * flags feed (`GET /v0/flags/local`, API.md §5.46), by the deployment's own
 * code: `/flags`' answer (`@plovent/flags`' `answerLocally`), its v3 records
 * (`@plovent/edge`'s `v3Records`), and the carried visit opened as `/flags`
 * opens it (`@plovent/cookieless`). So a page's flags are what the visitor's
 * browser would be answered for the same request: never a call per page.
 *
 * Those packages are the deployment's, and not published: for a tarball or
 * the registry this module is built into one with what it imports
 * (`ploventBundle` in package.json, scripts/build-package.mjs).
 */

import {
	type ConsentRule,
	consentFor,
	decodeCarryKey,
	openCarry,
	readConsentRule,
} from "@plovent/cookieless/portable";
import { askingBot, botRequestOf, cloudflareVerdictOf } from "@plovent/edge/bots";
import { v3Records } from "@plovent/edge/records";
import {
	answerLocally,
	type CloudflareLocation,
	geoipProperties,
	type LocalFeed,
	readLocalFeed,
	runtimeOf,
} from "@plovent/flags/portable";

export type { ConsentRule, LocalFeed };
export { readConsentRule, readLocalFeed };

/** Whether a visitor in `country` is asked before anything is kept on their device, by the project's rule. */
export function requiredFor(
	rule: { readonly required: boolean | readonly string[]; readonly unknown_country: boolean },
	country: string | null,
): boolean {
	return consentFor(country, rule.required, rule.unknown_country).required;
}

/**
 * Whether a page's request is a bot's, by what it says for certain, as
 * `/flags` reads its browser's own (`@plovent/edge`'s `askingBot`): a user
 * agent naming a crawler, an AI agent's fetcher, an automated browser or an
 * HTTP library, Client Hints naming HeadlessChrome, or Cloudflare's verified
 * bot where the site's zone has Bot Management. The page's request is the
 * visitor's own, so it is read as theirs.
 */
export function isBotRequest(request: Request): boolean {
	const cf = (request as { cf?: unknown }).cf;
	return askingBot(botRequestOf(request, true, null, cloudflareVerdictOf(cf))) !== null;
}

/** A page's flags, as `/flags` answers them, and how many were left to the browser. */
export interface LocalFlags {
	readonly response: {
		readonly flags: Record<string, unknown>;
		readonly errorsWhileComputingFlags: boolean;
		readonly requestId: string;
		readonly evaluatedAt: number;
	};
	readonly unavailable: number;
	/**
	 * The experiments that split the visitor to a variant other than their
	 * control, by flag key: the variant's key. A control, a bot's or a held
	 * out visitor's, a rollout's miss and a holdout are not here: the page
	 * they are shown is the control's.
	 */
	readonly variants: Readonly<Record<string, string>>;
}

type Rule = LocalFeed["flags"][number]["filters"]["rules"][number];
type ExperimentRule = Extract<Rule, { rule_type: "experiment" }>;

const experimentRules = (flag: LocalFeed["flags"][number]): ExperimentRule[] =>
	flag.filters.rules.filter((rule): rule is ExperimentRule => rule.rule_type === "experiment");

/**
 * An experiment's control, as `/flags` gives it to a visitor it holds out:
 * a running experiment's baseline (`cookielessExperiments`), else its
 * variant keyed `control`, else its first.
 */
function controlOf(feed: LocalFeed, flagKey: string, experimentId: number): string | undefined {
	const running = feed.cookielessExperiments[String(experimentId)]?.control;
	if (running !== undefined) return running;
	const flag = feed.flags.find((candidate) => candidate.key === flagKey);
	const rule = flag && experimentRules(flag).find((one) => one.experiment_id === experimentId);
	return rule?.variants.find((variant) => variant.key === "control")?.key ?? rule?.variants[0]?.key;
}

/**
 * How many pages the experiments among `flagKeys` (all of the feed's where
 * none are named) can make a page into: each active flag with an experiment
 * that is not paused gives as many as its variants, and the pages are their
 * product, the control's one of them.
 */
export function pagesOf(feed: LocalFeed, flagKeys?: readonly string[]): number {
	const named = flagKeys ? new Set(flagKeys) : undefined;
	let pages = 1;
	for (const flag of feed.flags) {
		if (!flag.active || (named && !named.has(flag.key))) continue;
		const keys = new Set(
			experimentRules(flag)
				.filter((rule) => !rule.paused)
				.flatMap((rule) => rule.variants.map((variant) => variant.key)),
		);
		if (keys.size > 1) pages *= keys.size;
	}
	return pages;
}

/**
 * The visitor's flags from the feed, as their browser's `/flags` would be
 * answered: the same request the site's server would have sent
 * (`evaluation_runtime: "client"`, their distinct id, their carried visit),
 * placed where they are (`cf`); a bot's (`isBotRequest`) shown every
 * experiment's control, as `/flags` shows its browser. The flags that need what only `/flags` has —
 * the stored person, a cohort, a stored group — and every flag depending on
 * one are left out, for the browser to ask.
 */
export async function localFlags(
	feed: LocalFeed,
	visitor: {
		readonly distinctId: string;
		readonly cookielessCarry?: string | undefined;
		readonly bot?: boolean | undefined;
	},
	input: {
		readonly cf?: unknown;
		readonly flagKeys?: readonly string[] | undefined;
		readonly now: number;
	},
): Promise<LocalFlags> {
	let carried: { hashKey: string; held: number[] } | undefined;
	if (visitor.cookielessCarry && feed.carryKey) {
		const key = decodeCarryKey(feed.carryKey);
		const visit = key ? await openCarry(key, feed.project, visitor.cookielessCarry) : null;
		if (visit) carried = { hashKey: visit.hash, held: visit.held };
	}
	const answer = await answerLocally(
		feed,
		{
			token: null,
			distinctId: visitor.distinctId,
			personProperties: {},
			groups: {},
			groupProperties: {},
			...(input.flagKeys ? { keys: [...input.flagKeys] } : {}),
			runtime: "client",
			disableFlags: false,
			geoipDisable: false,
			...(carried ? { hashKey: carried.hashKey } : {}),
			...(carried && carried.held.length > 0 ? { held: carried.held } : {}),
			...(visitor.bot ? { bot: true } : {}),
		},
		runtimeOf("client", new Headers()),
		geoipProperties(input.cf as CloudflareLocation | undefined),
		input.now,
	);
	const variants: Record<string, string> = {};
	for (const [key, result] of answer.flags) {
		const { outcome } = result;
		if (outcome.reason !== "experiment_split") continue;
		if (outcome.variant_key !== controlOf(feed, key, outcome.experiment_id)) {
			variants[key] = outcome.variant_key;
		}
	}
	return {
		response: {
			flags: v3Records(answer.flags),
			errorsWhileComputingFlags: answer.errors,
			requestId: crypto.randomUUID(),
			evaluatedAt: input.now,
		},
		unavailable: answer.unavailable.size,
		variants,
	};
}
