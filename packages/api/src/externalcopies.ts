/**
 * Copies of a person plovent has no hold on, named in each erasure's answer
 * and in `GET /v0/erasures` (API.md §7.4–§7.5, research/dpa-erasure.md):
 * what Cloudflare keeps of the site's own Worker, where it runs
 * `@plovent/worker` with Cloudflare's tracing or Workers Issues on.
 *
 * Cloudflare's retention as its documentation stated it on 2026-10-09:
 * Workers Logs 3 days on the Free plan and 7 on Paid
 * (developers.cloudflare.com/workers/observability/logs/workers-logs/);
 * traces 7 days (…/observability/traces/); Issues' occurrence details 7 days
 * (…/observability/issues/investigate/); and from 2026-12-01 Cloudflare
 * Observability's pricing, with 7 days on Free and longer retention, up to a
 * year, announced as coming for Paid (blog.cloudflare.com/one-observability-platform/).
 * None of them deletes a single record on request.
 */

export interface ExternalCopy {
	where: string;
	holds: string;
	deletable: boolean;
	why: string;
	expires: string;
	link: string;
}

export const CLOUDFLARE_COPY: ExternalCopy = {
	where: "cloudflare",
	holds:
		"The visitor's anonymous id (`user.id`) and session ids (`session.id`) on the spans of the site's own Worker, where it runs `@plovent/worker` with Cloudflare's tracing or Workers Issues on, beside what Cloudflare itself keeps of each request, such as its URL, user agent and country. Random ids only: never a distinct id, email or name.",
	deletable: false,
	why: "Cloudflare deletes no single log, trace or Issues record on request: they expire.",
	expires:
		"Traces and Issues' occurrence details after 7 days; Workers Logs, which hold them only where the site's own code logged them, after 3 days on the Free plan and 7 on Paid. From 2026-12-01, Workers Logs after 7 days on Free, and Paid may keep logs and traces longer, up to a year, where the site chooses.",
	link: "Once the erasure is done, nothing in plovent maps those ids to the person: their person objects are wiped, their events and recordings hidden at once and removed by the daily job, and error tracking's links between their ids and the Worker's errors deleted. What stays at Cloudflare is a random id that leads to no one through plovent.",
};

/** The copies an erasure cannot reach, as its answer names them. */
export const EXTERNAL_COPIES: readonly ExternalCopy[] = [CLOUDFLARE_COPY];

/**
 * The copies as one erasure's answer names them: where error tracking could
 * not forget them, the link it keeps is said, and how long it lasts.
 */
export function externalCopiesOf(issues: unknown): ExternalCopy[] {
	const failed = typeof issues === "object" && issues !== null && "error" in issues && issues.error;
	return EXTERNAL_COPIES.map((copy) =>
		failed
			? {
					...copy,
					link: `${copy.link} Except here: error tracking could not forget them, so its links to the Worker's errors stay until they expire, within 30 days.`,
				}
			: copy,
	);
}
