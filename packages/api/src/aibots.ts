/**
 * The `web_ai_bots` question (API.md §5.49): how AI companies' bots treat a
 * site, Cloudflare's side and the site's own joined by company
 * (`@plovent/query`'s `aibots.ts`).
 *
 * The site's side is a question like the web overview: priced, held to its
 * budget, cached, and answered from Basin SQL whatever Cloudflare says. The
 * Cloudflare side is read beside it (`crawlers.ts`), kept in the location's
 * cache, and costs no budget: where it cannot be read, the answer is the
 * visits sent back alone, its `cloudflare` saying why. A dry run reads
 * neither.
 */

import {
	aiReferralsQuery,
	type AiReferralsQuery,
	joinAiBots,
	readAiReferrals,
} from "@plovent/query";
import type { CrawlerRead } from "./crawlers.ts";
import { type Answering, answerAll, fromTheStart, outcomeMeta, settingOf } from "./question.ts";
import type { WebAiBotsQuestion } from "./schema.ts";
import { windowOf } from "./time.ts";

/** What `cloudflare` says where the deployment hands no reader: a test's, or an engine alone. */
const UNREAD: CrawlerRead = {
	status: "not_configured",
	detail: "this deployment does not read Cloudflare's analytics",
	zones: [],
	hosts: [],
	read: null,
	bots: [],
	truncated: false,
};

const isoOf = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());

export async function askWebAiBots(
	question: WebAiBotsQuestion,
	answering: Answering,
): Promise<unknown> {
	const setting = settingOf(question, answering, true);
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, "day"),
		"-7d",
		setting.clock,
	);
	const query: AiReferralsQuery = {
		window,
		...(setting.filters ? { filters: setting.filters } : {}),
		person_properties: setting.person_properties,
	};
	// Cloudflare is asked while Basin SQL is, where the question is answered at all.
	const crawling: Promise<CrawlerRead> =
		question.dry_run || !answering.crawlers
			? Promise.resolve(UNREAD)
			: answering.crawlers(window).catch((error: unknown) => ({
					...UNREAD,
					status: "unavailable",
					detail: `Cloudflare's side was not read (${error instanceof Error ? error.name : "error"})`,
				}));
	const [outcome] = await answerAll(
		[{ build: (given) => aiReferralsQuery(query, given), window }],
		question,
		setting,
		answering,
	);
	const crawled = await crawling;
	if (!outcome) throw new Error("no outcome");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "web_ai_bots", results: null, meta };
	const referrals = readAiReferrals(outcome.answered.result.rows);
	// Cloudflare's side where it was read; the ratios only where it was read for the whole window.
	const read = crawled.status === "ok" || crawled.status === "partial";
	const report = joinAiBots(referrals, read ? crawled.bots : null, {
		ratios: crawled.status === "ok",
	});
	return {
		kind: "web_ai_bots",
		results: {
			...report,
			cloudflare: {
				status: crawled.status,
				detail: crawled.detail,
				zones: crawled.zones,
				hosts: crawled.hosts,
				from: isoOf(crawled.read?.from),
				to: isoOf(crawled.read?.to),
				truncated: crawled.truncated,
			},
		},
		meta,
	};
}
