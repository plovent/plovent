/**
 * The `web_served` question (API.md §5.46): the pages a site served in a
 * window, counted as plain numbers for everyone, a visitor who said no
 * among them, beside what the analytics counted. Read by host from what
 * counted it (`servedReaderOf`): the site's own Worker, into the
 * deployment's `PAGE_TALLIES` dataset, or else Cloudflare, which serves
 * it. Nothing in either tells one visitor from another, so it answers by
 * page, day and country, never by visitor.
 */

import type { ServedRead } from "./account-analytics.ts";
import { type Answering, fromTheStart, settingOf } from "./question.ts";
import type { WebServedQuestion } from "./schema.ts";
import { windowOf } from "./time.ts";

/** What is read where the deployment hands no reader: a test's, or an engine alone. */
const UNREAD: ServedRead = {
	status: "not_configured",
	detail: "this deployment does not count pages served",
	pages: 0,
	days: [],
	paths: [],
	countries: [],
	sources: [],
	cloudflare: null,
};

export async function askWebServed(
	question: WebServedQuestion,
	answering: Answering,
): Promise<unknown> {
	const setting = settingOf(question, answering);
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, "day"),
		"-7d",
		setting.clock,
	);
	const meta = {
		window: { from: window.from.toISOString(), to: window.to.toISOString() },
		timezone: setting.zone.name,
	};
	if (question.dry_run) return { kind: "web_served", results: null, meta };
	const read = answering.served
		? await answering.served(window, setting.zone.name).catch((error: unknown): ServedRead => ({
				...UNREAD,
				status: "unavailable",
				detail: `pages served were not read (${error instanceof Error ? error.name : "error"})`,
			}))
		: UNREAD;
	return { kind: "web_served", results: read, meta };
}
