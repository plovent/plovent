/**
 * A site's readiness for agents (the internal plan's G3): what
 * `POST /v0/agent_readiness` takes and answers, for the OpenAPI document. A
 * request is read with these by `agentreadiness.ts`.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

export const AgentReadinessRequest = v.strictObject({
	url: v.optional(
		describe(
			v.pipe(v.string(), v.minLength(1), v.maxLength(2048)),
			"The page to check, a whole `https://` URL on one of the project's own hosts (§5.16: its `site_hosts`, else those configured or learned): else its main host's home page. The site's `robots.txt`, sitemap and `llms.txt` are read at its origin",
		),
	),
	llms_txt: v.optional(
		describe(
			v.boolean(),
			"Check `/llms.txt` too. Off unless sent, as Cloudflare's scorer leaves it out by default: Ahrefs found 97% of valid ones were never requested",
		),
	),
});

export const READINESS_STATUSES = ["pass", "warn", "fail", "skipped"] as const;

export const AgentReadinessCheck = v.object({
	id: describe(
		v.string(),
		"A stable name: `robots_txt`, `sitemap`, `link_headers`, `markdown_negotiation`, `markdown_path`, `content_signals`, `ai_bot_rules`, `web_bot_auth`, `capabilities`, `llms_txt`",
	),
	dimension: describe(
		v.picklist(["discoverability", "content", "bot_access_control", "capabilities", "optional"]),
		"Cloudflare's Agent Readiness dimension it belongs to, or `optional`",
	),
	status: describe(
		v.picklist(READINESS_STATUSES),
		"`pass`; `warn`, there but wanting; `fail`; `skipped`, not run here, `detail` saying why",
	),
	scored: describe(
		v.boolean(),
		"Whether it counts toward `score`: Cloudflare's checks that are run here",
	),
	detail: v.string(),
	fix: describe(
		v.nullable(
			v.object({
				file: describe(
					v.nullable(v.string()),
					"The file in the site's repository to change, where one is: `public/robots.txt`, `astro.config.mjs`",
				),
				instructions: v.string(),
				patch: describe(
					v.nullable(v.string()),
					"Text to add to that file, as it would be written: never applied by Plovent",
				),
			}),
		),
		"What to change in the site's repository; null where nothing is to be done",
	),
});

export const AgentReadiness = v.object({
	ok: describe(v.boolean(), "Whether no scored check failed"),
	url: v.string(),
	checked_at: v.string(),
	score: describe(
		v.object({ passed: v.number(), scored: v.number() }),
		"Scored checks that passed, of those run",
	),
	source: describe(
		v.object({
			name: v.string(),
			url: v.string(),
			run_here: v.array(v.string()),
			not_run: v.array(v.string()),
		}),
		"Whose checks these are: Cloudflare's published Agent Readiness checks, those run here and those not",
	),
	checks: v.array(AgentReadinessCheck),
	fetches: describe(v.number(), "Requests made to the site, redirects each one"),
});

export const COMPONENTS = { AgentReadinessRequest, AgentReadinessCheck, AgentReadiness };

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
}

/** What the readiness check does, takes and answers. */
export function readinessDocs(h: DocHelpers): Record<Extract<OperationId, "agentReadiness">, Doc> {
	const { answer, body, failures } = h;
	return {
		agentReadiness: {
			summary:
				"A site's readiness for agents (the internal plan's G3): Cloudflare's published Agent Readiness checks that a site's own pages answer (robots.txt, its sitemap, Link headers, Markdown by `Accept`, Content Signals, AI bots' robots rules), Plovent's `.md` pages, and `llms.txt` where asked; each failure with what to change in the site's repository. Fetched by the deployment, only on the project's own hosts, as an experiment's SEO check fetches. Needs `query:read`",
			requestBody: { required: false, ...body("AgentReadinessRequest") },
			responses: {
				"200": answer("What was found", "AgentReadiness"),
				...failures(400, 401, 403, 413, 429),
			},
		},
	};
}
