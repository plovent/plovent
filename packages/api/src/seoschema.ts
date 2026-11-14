/**
 * An experiment's check for search engines (API.md §5.39, the internal plan
 * plan's A7): what `POST /v0/experiments/{id}/seo_check` and
 * `POST /v0/experiments/seo_check` take and answer, for the OpenAPI
 * document. A request is read with these by `seocheck.ts`.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

/** The most pages one experiment's check fetches. */
export const SEO_MAX_PAGES = 5;

export const SeoCheckRequest = v.strictObject({
	urls: v.optional(
		describe(
			v.pipe(
				v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(2048))),
				v.minLength(1),
				v.maxLength(SEO_MAX_PAGES),
			),
			"The experiment's pages to check, whole `https://` URLs on the project's own hosts: else those its visitors saw most these 30 days. Only with an experiment's id",
		),
	),
	max_pages: v.optional(
		describe(
			v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(SEO_MAX_PAGES)),
			"Pages checked per experiment, its busiest first: 3 unless sent, 5 at most",
		),
	),
});

export const SEO_SEVERITIES = ["error", "warning", "info"] as const;

export const SeoFinding = v.object({
	severity: describe(
		v.picklist(SEO_SEVERITIES),
		"`error`: search engines are likely misled; `warning`: worth a look; `info`: what could not be checked",
	),
	code: describe(v.string(), "What was found, as a stable name: `variant_noindex`, `arm_held`, …"),
	experiment_id: v.number(),
	flag: v.string(),
	url: describe(
		v.nullable(v.string()),
		"The page, without its query; null for the experiment's own",
	),
	variant: describe(
		v.nullable(v.string()),
		"The variant it is about, `googlebot` for Googlebot's page; null for the experiment",
	),
	message: v.string(),
	fix: describe(v.string(), "What to do about it, in a line"),
});

export const SeoCheckedExperiment = v.object({
	id: v.number(),
	name: v.string(),
	feature_flag_key: v.string(),
	status: v.string(),
	days_running: describe(v.nullable(v.number()), "Whole days since its launch; null for a draft"),
	pages: describe(v.array(v.string()), "The pages fetched for it"),
});

export const ExperimentSeoCheck = v.object({
	ok: describe(v.boolean(), "Whether no finding is an `error`"),
	checked_at: v.string(),
	experiments: v.array(SeoCheckedExperiment),
	findings: v.array(SeoFinding),
	fetches: describe(v.number(), "Requests made to the site, redirects each one"),
});

export const COMPONENTS = { SeoCheckRequest, SeoFinding, SeoCheckedExperiment, ExperimentSeoCheck };

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	id: Doc;
}

type SeoOperation = Extract<OperationId, "experimentSeoCheck" | "experimentsSeoCheck">;

const HOW =
	"each page fetched by the deployment as each variant (a preview link's cookie) and as Googlebot, only on the project's own hosts, 5 seconds and 1 MiB a page: a variant's `noindex`, its canonical against the control's, a 301 or 308 to it, Googlebot shown other than the control, and a changed title, first `h1`, description or structured data; and a warning at 90 days running, or where one arm has held over 90% of the split for 14 days";

/** What each of the check's operations does, takes and answers. */
export function seoDocs(h: DocHelpers): Record<SeoOperation, Doc> {
	const { answer, body, failures, id } = h;
	return {
		experimentSeoCheck: {
			summary: `An experiment's check for search engines (§5.39): ${HOW}. Needs \`query:read\` too`,
			parameters: [id],
			requestBody: { required: false, ...body("SeoCheckRequest") },
			responses: {
				"200": answer("What was found", "ExperimentSeoCheck"),
				...failures(400, 401, 403, 404, 413, 429),
			},
		},
		experimentsSeoCheck: {
			summary: `Every running experiment's check for search engines, ten at most (§5.39): ${HOW}. Needs \`query:read\` too`,
			requestBody: { required: false, ...body("SeoCheckRequest") },
			responses: {
				"200": answer("What was found", "ExperimentSeoCheck"),
				...failures(400, 401, 403, 413, 429),
			},
		},
	};
}
