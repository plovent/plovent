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
 *
 * Beside them (the internal plan's G2): **agents' requests**, what
 * the site's own Worker served agents (a page's Markdown by negotiation or
 * at `.md`, `llms.txt`), by agent and how each was known, from
 * `PAGE_TALLIES` (`agentRequestsReaderOf`); and **the visits sent back
 * tied to conversions**, each session's channel type and AI source with
 * whether it held the goal's event, the assistants' rate against every
 * other session's (`aiConversionsQuery`), the goal the question's
 * `conversion_goal`, else the project's (the findings settings', else the
 * global holdout's named conversion metric, else the event its experiments'
 * primary metrics convert on most), else none and no conversions read.
 */

import {
	aiBotOf,
	type AiConversions,
	aiConversionsQuery,
	type AiPurpose,
	aiReferralsQuery,
	type AiReferralsQuery,
	joinAiBots,
	readAiConversions,
	readAiReferrals,
} from "@plovent/query";
import type {
	AgentIdentityKind,
	AgentKind,
	AgentRequestsRead,
	AgentRequestsReader,
} from "./account-analytics.ts";
import type { CrawlerRead } from "./crawlers.ts";
import type { BuildOptions } from "@plovent/query";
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

/** What `web_ai_bots` reads beside its question, where the deployment has it. */
export interface AiBotsExtras {
	/** The agents' requests the site's Worker counted. */
	agents?: AgentRequestsReader | undefined;
	/** The project's goal, where its question names none; null where it has none. */
	goal?: (() => Promise<{ event: string; source: string } | null>) | undefined;
}

type Counts = Record<AgentKind | "total", number>;
const counts = (): Counts => ({ markdown: 0, md: 0, llms_txt: 0, total: 0 });
const identities = (): Record<AgentIdentityKind, number> => ({
	signed: 0,
	verified: 0,
	claimed: 0,
	none: 0,
});

/** One agent's requests, as the answer gives them. */
export interface AgentRow extends Counts {
	/** The bot its user agent named; null where none did (a person's browser, or a client naming none). */
	agent: string | null;
	/** Its company and what it reads for, where the AI bots' catalog or Cloudflare's category knows. */
	operator: string | null;
	purpose: AiPurpose | null;
	categories: string[];
	identities: Record<AgentIdentityKind, number>;
}

/** The agents' requests, summed by agent, kind and how each was known. */
export function agentsSummary(read: AgentRequestsRead) {
	const total = counts();
	const known = identities();
	const rows = new Map<string, AgentRow>();
	for (const group of read.groups) {
		const key = group.agent ?? "";
		let row = rows.get(key);
		if (!row) {
			const seen = group.agent ? aiBotOf(group.category, group.agent) : null;
			row = {
				agent: group.agent,
				operator: seen?.operator ?? null,
				purpose: seen?.purpose ?? null,
				categories: [],
				identities: identities(),
				...counts(),
			};
			rows.set(key, row);
		}
		row[group.kind] += group.requests;
		row.total += group.requests;
		row.identities[group.identity] += group.requests;
		if (group.category && !row.categories.includes(group.category))
			row.categories.push(group.category);
		total[group.kind] += group.requests;
		total.total += group.requests;
		known[group.identity] += group.requests;
	}
	return {
		status: read.status,
		detail: read.detail,
		total,
		identities: known,
		rows: [...rows.values()].sort(
			(a, b) => b.total - a.total || (a.agent ?? "~").localeCompare(b.agent ?? "~"),
		),
		paths: read.paths,
		signature_agents: read.signature_agents,
		truncated: read.truncated,
	};
}

const AGENTS_UNREAD: AgentRequestsRead = {
	status: "not_configured",
	detail: "this deployment does not count agents' requests",
	groups: [],
	paths: [],
	signature_agents: [],
	truncated: false,
};

export async function askWebAiBots(
	question: WebAiBotsQuestion,
	answering: Answering,
	extras: AiBotsExtras = {},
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
	// Agents' requests, read while Basin SQL is, as Cloudflare's side is.
	const agenting: Promise<AgentRequestsRead> =
		question.dry_run || !extras.agents
			? Promise.resolve(AGENTS_UNREAD)
			: extras.agents(window).catch((error: unknown) => ({
					...AGENTS_UNREAD,
					status: "unavailable" as const,
					detail: `agents' requests were not read (${error instanceof Error ? error.name : "error"})`,
				}));
	// The goal the visits sent back are tied to: the question's, else the project's.
	const goal: { event: string; source: string } | null = question.conversion_goal
		? { event: question.conversion_goal.event, source: "question" }
		: ((await extras.goal?.().catch(() => null)) ?? null);
	const asks = [{ build: (given: BuildOptions) => aiReferralsQuery(query, given), window }];
	if (goal) {
		asks.push({
			build: (given: BuildOptions) =>
				aiConversionsQuery(
					{
						window,
						goal: { event: goal.event },
						...(setting.filters ? { filters: setting.filters } : {}),
						person_properties: setting.person_properties,
					},
					given,
				),
			window,
		});
	}
	const [outcome, converted] = await answerAll(asks, question, setting, answering);
	const crawled = await crawling;
	const agents = await agenting;
	if (!outcome) throw new Error("no outcome");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "web_ai_bots", results: null, meta };
	const referrals = readAiReferrals(outcome.answered.result.rows);
	const conversions: AiConversions | null =
		goal && converted && !converted.dry
			? readAiConversions(converted.answered.result.rows, goal)
			: null;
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
			agents: agentsSummary(agents),
			conversions,
		},
		meta: {
			...meta,
			...(converted && !converted.dry ? { conversions: outcomeMeta(converted, setting.zone) } : {}),
		},
	};
}
