/**
 * `GET /v0/indexnow` (API.md §5.72): a project's IndexNow as the daily
 * site audit keeps it. Turned on and off with the `indexnow` setting
 * (`PATCH /v0/project/settings`), its key made the first time and kept;
 * the site's `@plovent/worker` serves the key at `/<key>.txt` from the
 * local flags feed, and each audit run posts the sitemap URLs it finds new
 * or changed. This says where the key files are, what waits, and the last
 * posts, a 403 among them said as the key file not reachable yet with the
 * URL to open. Of pages, never of visitors.
 */

import {
	type IndexNowPost,
	type IndexNowState,
	indexNowKeyLocation,
} from "@plovent/warehouse/audit";
import { json } from "./errors.ts";
import type { AuditSetting } from "./siteaudit.ts";

/** What the route reads: the project's settings and hosts, and its audit's IndexNow where the deployment runs one. */
export interface IndexNowAsked {
	settings(): Promise<{ indexnow: boolean; indexnow_key: string | null }>;
	setting(): Promise<AuditSetting>;
	/** The audit's IndexNow; undefined where the deployment runs no site audit. */
	state: (() => Promise<IndexNowState>) | undefined;
}

/** The posts the answer lists. */
const POSTS_SHOWN = 20;

const postView = (post: IndexNowPost) => ({ ...post, at: new Date(post.at).toISOString() });

/** `GET /v0/indexnow`. */
export async function indexNowRoute(asked: IndexNowAsked): Promise<Response> {
	const [settings, setting] = await Promise.all([asked.settings(), asked.setting()]);
	const key = settings.indexnow_key;
	const on = settings.indexnow && key !== null;
	const kept: IndexNowState = asked.state
		? await asked.state()
		: { baseline_day: null, pending: 0, posts: [] };
	const posts = kept.posts.slice(0, POSTS_SHOWN).map(postView);
	const [status, detail] = !asked.state
		? [
				"not_configured",
				"IndexNow is posted by the daily site audit, which needs the ADS Durable Object and the AD_READS Workflow: this deployment has not bound them",
			]
		: !settings.indexnow
			? [
					"off",
					"Turn it on with `indexnow: true` in the project's settings (`PATCH /v0/project/settings`): the key is made then",
				]
			: setting.hosts.length === 0
				? [
						"no_site_hosts",
						"The project names no host of its own, so no audit runs and nothing is posted: set `site_hosts` in its settings",
					]
				: ["on", null];
	return json({
		status,
		detail,
		indexnow: settings.indexnow,
		key,
		key_files: on ? setting.hosts.map((host) => indexNowKeyLocation(host, key)) : [],
		hosts: setting.hosts,
		baseline_day: kept.baseline_day,
		pending: kept.pending,
		last_post: posts[0] ?? null,
		posts,
	});
}
