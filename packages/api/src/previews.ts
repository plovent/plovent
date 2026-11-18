/**
 * `POST /v0/flags/{key}/preview`: a preview link for one of a flag's
 * variants (the internal plan's A5, API.md §5.46), so whoever opens it
 * sees the variant on the site's own pages, a draft experiment's too, with
 * no account anywhere: an approver before launch. The link is the page the
 * caller names with `__plovent_preview=<token>` in its query; the site's
 * Worker checks the token with the project's preview key, which it is given
 * in the local flags feed, and shows the variant, never reporting an
 * exposure (`@plovent/flags`' `preview.ts`, `@plovent/worker`).
 *
 * Whoever may read the flag may make one: it shows what the flag's own
 * definition already tells them, and grants nothing else. Each is recorded
 * in the project's record of changes (`previewed`), as every action on a
 * flag is, so who shared which variant, and until when, is known.
 */

import {
	type ActivityNote,
	type FlagStore,
	mintPreview,
	PREVIEW_DEFAULT_SECONDS,
	PREVIEW_PARAMETER,
	previewKeyFor,
	type StoredFlag,
} from "@plovent/flags";
import * as v from "valibot";
import { ApiError, invalid, notConfigured, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { FlagPreviewRequest } from "./schema.ts";

/** What making a link needs. */
export interface PreviewAsked {
	store: FlagStore;
	/** The flag's key, from the path. */
	key: string;
	body: unknown;
	project: string;
	now: number;
	/** The deployment's key each project's preview key is derived from; without it, none is made. */
	deploymentKey?: (() => Promise<Uint8Array>) | undefined;
	/** Who asked, as the record keeps it. */
	note: ActivityNote;
}

/** The variant keys a flag's experiment rules give, a paused or draft experiment's among them, and the experiment of each. */
export function previewableVariants(flag: StoredFlag): Map<string, number> {
	const variants = new Map<string, number>();
	for (const rule of flag.filters.rules) {
		if (rule.rule_type !== "experiment") continue;
		for (const variant of rule.variants) {
			if (!variants.has(variant.key)) variants.set(variant.key, rule.experiment_id);
		}
	}
	return variants;
}

const LOCAL_HOSTS = /^(?:localhost|127\.0\.0\.1|\[::1\])$|\.localhost$/u;

/** The page a link opens: a whole `https:` URL, or `http:` on this machine; no credentials in it. */
export function pageOf(text: string): URL {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw invalid("invalid_input", "send the site's page as a whole URL, `https://…`", "url");
	}
	const local = LOCAL_HOSTS.test(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
		throw invalid(
			"invalid_input",
			"a preview link opens an `https://` page (`http://` only on localhost)",
			"url",
		);
	}
	if (url.username !== "" || url.password !== "") {
		throw invalid("invalid_input", "a page's URL carries no credentials", "url");
	}
	return url;
}

/** The link made, its token, and its entry in the record. */
export async function mintFlagPreview(asked: PreviewAsked): Promise<Response> {
	const parsed = v.safeParse(FlagPreviewRequest, asked.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a preview link");
	const { variant, url: page, expires_in } = parsed.output;
	if (!asked.deploymentKey) {
		throw notConfigured(
			"preview links are signed with a key the COOKIELESS Durable Object keeps, which this deployment has not bound",
		);
	}
	const flag = await asked.store.get(asked.key);
	if (!flag || flag.deleted) throw notFound(`there is no flag with the key ${asked.key}`);
	const variants = previewableVariants(flag);
	const experiment = variants.get(variant);
	if (experiment === undefined) {
		throw new ApiError(422, {
			type: "validation_error",
			code: "invalid_input",
			detail:
				variants.size === 0
					? `the flag ${flag.key} has no experiment, so no variant to preview`
					: `the flag ${flag.key} has no variant ${variant}: its variants are ${[...variants.keys()].join(", ")}`,
			attr: "variant",
		});
	}
	const url = pageOf(page);
	const seconds = expires_in ?? PREVIEW_DEFAULT_SECONDS;
	const expiresAt = asked.now + seconds * 1000;
	const key = await previewKeyFor(await asked.deploymentKey(), asked.project);
	const token = await mintPreview(key, {
		project: asked.project,
		flag: flag.key,
		variant,
		expiresAt,
	});
	url.searchParams.set(PREVIEW_PARAMETER, token);
	// Recorded as every action on a flag is: who shared which variant, and until when.
	const entry = asked.store.recordActivity
		? await asked.store.recordActivity({
				at: asked.now,
				scope: "FeatureFlag",
				item_id: String(flag.id),
				item_key: flag.key,
				activity: "previewed",
				note: asked.note,
				// What was shared, never the token: the variant, until when, and the page without its query.
				before: null,
				after: {
					preview: {
						variant,
						expires_at: new Date(expiresAt).toISOString(),
						page: `${url.origin}${url.pathname}`,
					},
				},
				before_version: flag.version ?? null,
				after_version: flag.version ?? null,
				experiment_id: experiment,
			})
		: null;
	return Response.json(
		{
			url: url.href,
			token,
			flag: flag.key,
			variant,
			expires_at: new Date(Math.floor(expiresAt / 1000) * 1000).toISOString(),
			activity_id: entry?.id ?? null,
		},
		{ status: 201 },
	);
}
