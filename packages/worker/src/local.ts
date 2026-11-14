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
	return {
		response: {
			flags: v3Records(answer.flags),
			errorsWhileComputingFlags: answer.errors,
			requestId: crypto.randomUUID(),
			evaluatedAt: input.now,
		},
		unavailable: answer.unavailable.size,
	};
}
