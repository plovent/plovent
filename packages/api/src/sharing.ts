/**
 * Share links and embeds (API.md §5.47): PostHog's sharing of an insight or
 * a dashboard (`posthog/api/sharing.py`, its `SharingConfigurationViewSet`
 * and `SharingViewerPageViewSet`, and `posthog/api/test/test_sharing.py`, at
 * `0899a94`), as JSON a page or an embed draws.
 *
 * ## The owner's side
 *
 * `GET`, `PATCH /v0/{insights,dashboards}/{id}/sharing`, `POST …/refresh`
 * and `…/passwords`, PostHog's routes under its own: the object's scope,
 * read or write, and then what its questions need, since the link shows
 * their answers to anyone, so a token cannot publish what it may not read
 * (PostHog's publish gate, `blocked_access_for_publisher`). Each change is
 * kept in the activity record after it, never its token whole.
 *
 * ## The link's side
 *
 * `GET /v0/shared/{token}` answers what the object shows, asked as
 * `/answer` and `/answers` ask it: the same `ask()` and cache, so a link
 * computes only where the cache holds nothing fresh, as the cache's own rules
 * say, and never on demand — nothing it is sent asks again. It is held to a
 * rate a link and a client address in each location, and its questions to an
 * hourly budget of their own, so a public link cannot run up what the
 * project pays. It carries no SQL, no rows of events or people, and nothing
 * of the project beyond what the object displays: an SQL insight is not
 * shared, since its rows could be anything; each answer is its `results`
 * and when they were computed. A token unknown, rotated or off, and the
 * object deleted, answer the same 404.
 */

import type { ActivityDraft, ActivityNote, Exposure } from "@plovent/flags";
import {
	type DashboardView,
	isRefused,
	type LibraryClient,
	newShareToken,
	type SharedObject,
	type ShareKind,
	type ShareSettings,
	type ShareView,
	type StoredInsight,
	type StoredShare,
	type TileView,
} from "@plovent/library";
import * as v from "valibot";
import { effective, type Effective, TILES_AT_ONCE } from "./answers.ts";
import { dashboardAt } from "./dashboards.ts";
import { refusalError } from "./drf.ts";
import type { EndpointCache } from "./endpoints.ts";
import { ApiError, invalid, json, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import type { Layer } from "./overlay.ts";
import { questionScope, type WholeQuestion } from "./question.ts";
import { insightAt } from "./savedinsights.ts";
import type { Scope } from "./scopes.ts";
import { SharePasswordRequest, SharingChange, ShareUnlockRequest } from "./sharingschema.ts";

/** Views of a link a minute in each location, unless `SHARE_RATE_LIMIT` says. */
export const DEFAULT_SHARE_RATE_LIMIT = 1_200;

/**
 * Views of any link a minute from one client address in each location,
 * unless `SHARE_CLIENT_RATE_LIMIT` says: two a second, an office's worth of
 * people opening a dashboard at once.
 */
export const DEFAULT_SHARE_CLIENT_RATE_LIMIT = 120;

/** Unlocks tried a minute on one link, right or wrong: PostHog's `SharePasswordVolumeThrottle`. */
export const UNLOCKS_PER_MINUTE = 60;

/** Wrong passwords a minute on one link: PostHog's `SharePasswordThrottle`, charged only on a wrong one. */
export const WRONG_PASSWORDS_PER_MINUTE = 10;

/** How long a location keeps what a token shows: a change elsewhere is seen within it. */
export const SHARE_CACHE_SECONDS = 60;

/**
 * Counting toward a rate, in this location: Workers Rate Limiting in a
 * deployment (`@plovent/edge`'s `shareLimiter`), memory in a test.
 */
export interface ShareLimiter {
	/** One more toward `limit` a minute under `key`: false once it is spent. */
	take(key: string, limit: number): Promise<boolean>;
	/** The client's address as a key, an IPv6 one by its /64; null where there is none. */
	address(request: Request): string | null;
}

// ---------------------------------------------------------------------------
// Passwords, kept as PBKDF2 hashes in Django's layout: `pbkdf2_sha256$<iterations>$<salt>$<hash>`.

/** The most a Worker's PBKDF2 takes; Django's own default is higher. */
const PBKDF2_ITERATIONS = 100_000;

const base64 = (bytes: Uint8Array) => {
	let text = "";
	for (const byte of bytes) text += String.fromCharCode(byte);
	return btoa(text);
};

async function pbkdf2(password: string, salt: string, iterations: number): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(password),
		"PBKDF2",
		false,
		["deriveBits"],
	);
	const bits = await crypto.subtle.deriveBits(
		{ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations },
		key,
		256,
	);
	return new Uint8Array(bits);
}

/** A password's hash, salted, as Django's `make_password` lays it out. */
export async function hashPassword(password: string): Promise<string> {
	const salt = newShareToken(16);
	const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
	return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${salt}$${base64(hash)}`;
}

/** Whether a password is the one hashed, compared in constant time. */
export async function passwordMatches(password: string, encoded: string): Promise<boolean> {
	const [algorithm, iterations, salt, expected] = encoded.split("$");
	if (algorithm !== "pbkdf2_sha256" || !iterations || salt === undefined || !expected) return false;
	const made = base64(await pbkdf2(password, salt, Number(iterations)));
	if (made.length !== expected.length) return false;
	let differ = 0;
	for (let i = 0; i < made.length; i++) differ |= made.charCodeAt(i) ^ expected.charCodeAt(i);
	return differ === 0;
}

/** A token's SHA-256, hex: how a session is kept, and a location's copy keyed. */
async function digest(text: string): Promise<string> {
	const bytes = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
	);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// The owner's side.

/** What the owner's routes are given: the caller, and where the change is kept and told. */
export interface OwnerContext {
	store: LibraryClient;
	/** Whether the caller holds a scope: asked of the router, for those the operation lists. */
	holds(scope: Scope): boolean;
	by: { by: string; now: number };
	/** The link a token makes: what `url` answers. */
	urlOf(token: string): string;
	/** Who made the change, as the activity record keeps it; null where the deployment keeps no record. */
	note: ActivityNote | null;
	record?(draft: ActivityDraft): Promise<unknown>;
	/** The location's copies of what tokens show, dropped for the tokens a change touched. */
	cache?: EndpointCache;
	project: string;
}

/** What a share is of, found, with what it shows. */
interface Target {
	kind: ShareKind;
	id: number;
	/** The record's `item_key`: an insight's short id, a dashboard's name. */
	key: string;
	insight?: StoredInsight;
	dashboard?: DashboardView;
}

async function targetOf(store: LibraryClient, kind: ShareKind, ref: string): Promise<Target> {
	if (kind === "insight") {
		const insight = await insightAt(store, ref);
		return { kind, id: insight.id, key: insight.short_id, insight };
	}
	const dashboard = await dashboardAt(store, ref);
	return {
		kind,
		id: dashboard.dashboard.id,
		key: dashboard.dashboard.name ?? `dashboard ${dashboard.dashboard.id}`,
		dashboard,
	};
}

/** Whether an insight's question is SQL: never shared, its rows could be anything. */
const isSql = (insight: StoredInsight) => currentKind(insight) === "sql";
const currentKind = (insight: StoredInsight) => (insight.question as { kind?: unknown }).kind;

/** The scopes a link's answers need: each question's, as `/v0/query` would choose it. */
function publishedScopes(target: Target): Scope[] {
	const insights = target.insight
		? [{ insight: target.insight, dashboard: undefined, tile: undefined }]
		: (target.dashboard?.tiles ?? []).flatMap((one) =>
				one.insight
					? [
							{
								insight: one.insight,
								dashboard: target.dashboard?.dashboard.filters as Layer,
								tile: one.tile.filters_overrides as Layer,
							},
						]
					: [],
			);
	const scopes = new Set<Scope>();
	for (const { insight, dashboard, tile } of insights) {
		if (isSql(insight)) continue;
		try {
			const laid = effective(insight, dashboard, tile, {});
			if ("question" in laid) scopes.add(questionScope(laid.question));
		} catch {
			// A question the layers break is never answered through the link: it needs nothing.
		}
	}
	return [...scopes];
}

/** The caller holds what the link would show, or the share is not theirs to read or change. */
function holdsPublished(ctx: OwnerContext, target: Target): void {
	for (const scope of publishedScopes(target)) {
		if (!ctx.holds(scope)) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "missing_scope",
				detail: `this token does not have \`${scope}\`, which a question this ${target.kind}'s link shows needs`,
				extra: { scope },
			});
		}
	}
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A share as PostHog's serializer answers it, and its link. */
export function sharingJson(view: ShareView, urlOf: (token: string) => string) {
	const { share, passwords } = view;
	return {
		created_at: share ? iso(share.created_at) : null,
		enabled: share?.enabled ?? false,
		access_token: share?.access_token ?? null,
		url: share ? urlOf(share.access_token) : null,
		settings: share?.settings ?? null,
		password_required: share?.password_required ?? false,
		share_passwords: passwords.map((password) => ({
			id: password.id,
			created_at: iso(password.created_at),
			note: password.note,
			created_by: password.created_by,
			is_active: true,
		})),
	};
}

/**
 * A share as the activity record keeps it: never its token whole, which
 * whoever reads the record could open the link with, only its last six
 * characters, as PostHog logs a password attempt's.
 */
function snapshotOf(share: StoredShare | null, passwords: ShareView["passwords"]) {
	if (!share) return null;
	return {
		enabled: share.enabled,
		access_token_suffix: share.access_token.slice(-6),
		settings: share.settings,
		password_required: share.password_required,
		passwords: passwords.map((password) => ({ id: password.id, note: password.note })),
	};
}

type Snapshot = NonNullable<ReturnType<typeof snapshotOf>>;

/** Whether a share's change lets more people see more, fewer, or neither. */
function exposureOf(before: Snapshot | null, after: Snapshot, rotated: boolean): Exposure {
	const was = before?.enabled ?? false;
	if (!was) return after.enabled ? "increase" : "none";
	if (!after.enabled || rotated) return "decrease";
	const before_ = before as Snapshot;
	const opened =
		(before_.password_required && !after.password_required) ||
		(!before_.settings?.detailed && after.settings?.detailed === true) ||
		(before_.settings?.hideExtraDetails === true && !after.settings?.hideExtraDetails) ||
		(after.password_required && after.passwords.length > before_.passwords.length);
	const closed =
		(!before_.password_required && after.password_required) ||
		(before_.settings?.detailed === true && !after.settings?.detailed) ||
		(!before_.settings?.hideExtraDetails && after.settings?.hideExtraDetails === true) ||
		(after.password_required && after.passwords.length < before_.passwords.length);
	return opened ? "increase" : closed ? "decrease" : "none";
}

/**
 * A share's change kept in the activity record, as PostHog logs "sharing
 * enabled", "sharing disabled" and "access token refreshed": nothing where
 * nothing changed. The record is the flags object's, the share the
 * library's: two writes, so a record that fails is logged, and the change
 * stands.
 */
async function recorded(
	ctx: OwnerContext,
	target: Target,
	before: Snapshot | null,
	after: Snapshot,
	rotated = false,
): Promise<void> {
	if (!ctx.record || !ctx.note) return;
	if (!rotated && JSON.stringify(before) === JSON.stringify(after)) return;
	const was = before?.enabled ?? false;
	const activity = rotated
		? "access_token_refreshed"
		: !was && after.enabled
			? "sharing_enabled"
			: was && !after.enabled
				? "sharing_disabled"
				: "sharing_updated";
	try {
		await ctx.record({
			at: ctx.by.now,
			scope: target.kind === "insight" ? "Insight" : "Dashboard",
			item_id: String(target.id),
			item_key: target.key,
			activity,
			note: ctx.note,
			before,
			after,
			before_version: null,
			after_version: null,
			experiment_id: null,
			exposure: exposureOf(before, after, rotated),
		});
	} catch (error) {
		console.error(
			"a share's change was not recorded",
			error instanceof Error ? `${error.name}: ${error.message}` : "error",
		);
	}
}

/** The location's copies of what these tokens show, dropped: here a change is seen at once. */
async function forget(ctx: OwnerContext, ...tokens: Array<string | undefined>): Promise<void> {
	if (!ctx.cache) return;
	for (const token of new Set(tokens)) {
		if (token) await ctx.cache.drop(await cacheKey(ctx.project, token));
	}
}

/** `GET …/sharing`: the share as it is, or as it would be made, off and with no token. */
export async function readSharing(ctx: OwnerContext, kind: ShareKind, ref: string) {
	const target = await targetOf(ctx.store, kind, ref);
	holdsPublished(ctx, target);
	return sharingJson(await ctx.store.share(kind, target.id), ctx.urlOf);
}

/** `PATCH …/sharing`: on or off, its settings, whether it asks for a password. */
export async function updateSharing(
	ctx: OwnerContext,
	kind: ShareKind,
	ref: string,
	body: unknown,
) {
	// Not an object at all: PostHog's words for it.
	const given = (body as { settings?: unknown } | null)?.settings;
	if (given !== undefined && given !== null && (typeof given !== "object" || Array.isArray(given)))
		throw invalid("invalid_input", "Invalid settings format", "settings");
	const parsed = v.safeParse(SharingChange, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a share");
	const target = await targetOf(ctx.store, kind, ref);
	holdsPublished(ctx, target);
	if (parsed.output.enabled && target.insight && isSql(target.insight)) {
		throw invalid(
			"invalid_value",
			"An SQL insight cannot be shared: its rows could be events' or people's, which a link never shows",
			"enabled",
		);
	}
	const { settings, ...rest } = parsed.output;
	const outcome = await ctx.store.changeShare(
		kind,
		target.id,
		{
			...rest,
			...(settings === undefined ? {} : { settings: settings as ShareSettings | null }),
		},
		ctx.by,
	);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	const after = snapshotOf(outcome.after, outcome.passwords) as Snapshot;
	const before = outcome.before ? snapshotOf(outcome.before, outcome.passwords) : null;
	await recorded(ctx, target, before, after);
	await forget(ctx, outcome.after.access_token);
	return sharingJson({ share: outcome.after, passwords: outcome.passwords }, ctx.urlOf);
}

/** `POST …/sharing/refresh`: a new token, the old link gone. */
export async function refreshSharing(ctx: OwnerContext, kind: ShareKind, ref: string) {
	const target = await targetOf(ctx.store, kind, ref);
	holdsPublished(ctx, target);
	const outcome = await ctx.store.rotateShare(kind, target.id, ctx.by);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	await recorded(
		ctx,
		target,
		snapshotOf(outcome.before, outcome.passwords),
		snapshotOf(outcome.after, outcome.passwords) as Snapshot,
		true,
	);
	await forget(ctx, outcome.before?.access_token, outcome.after.access_token);
	return sharingJson({ share: outcome.after, passwords: outcome.passwords }, ctx.urlOf);
}

/**
 * `POST …/sharing/passwords`, PostHog's `create_password`: 8 characters at
 * least, or one made, `token_urlsafe(16)` as PostHog makes it, answered this
 * once.
 */
export async function createSharePassword(
	ctx: OwnerContext,
	kind: ShareKind,
	ref: string,
	body: unknown,
) {
	const parsed = v.safeParse(SharePasswordRequest, body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a share's password");
	const raw = parsed.output.raw_password || newShareToken(16);
	if (raw.length < 8)
		throw invalid("invalid_value", "Password must be at least 8 characters long.", "raw_password");
	const target = await targetOf(ctx.store, kind, ref);
	const before = await ctx.store.share(kind, target.id);
	const outcome = await ctx.store.addSharePassword(
		kind,
		target.id,
		{ hash: await hashPassword(raw), note: parsed.output.note ?? "" },
		ctx.by,
	);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	const after = await ctx.store.share(kind, target.id);
	await recorded(
		ctx,
		target,
		snapshotOf(before.share, before.passwords),
		snapshotOf(after.share, after.passwords) as Snapshot,
	);
	const { password } = outcome;
	return {
		id: password.id,
		password: raw,
		note: password.note,
		created_at: iso(password.created_at),
		created_by: password.created_by,
	};
}

/** `DELETE …/sharing/passwords/{password}`: PostHog's "Password not found" for one it does not have. */
export async function deleteSharePassword(
	ctx: OwnerContext,
	kind: ShareKind,
	ref: string,
	passwordId: string,
): Promise<void> {
	const target = await targetOf(ctx.store, kind, ref);
	const id = /^[1-9][0-9]{0,14}$/.test(passwordId) ? Number(passwordId) : null;
	const before = await ctx.store.share(kind, target.id);
	if (id === null || !(await ctx.store.removeSharePassword(kind, target.id, id)))
		throw notFound("Password not found");
	const after = await ctx.store.share(kind, target.id);
	await recorded(
		ctx,
		target,
		snapshotOf(before.share, before.passwords),
		snapshotOf(after.share, after.passwords) as Snapshot,
	);
}

// ---------------------------------------------------------------------------
// The link's side.

/** What a link is answered with: the project's library, its limits, and `/v0/query`'s asking. */
export interface LinkContext {
	/** Absent, nothing is shared: every link is 404. */
	store: LibraryClient | undefined;
	project: string;
	now: number;
	cache?: EndpointCache;
	limiter?: ShareLimiter;
	/** Views a minute of one link, and from one address, in each location; false for none. */
	limits: { link: number | false; client: number | false };
	/** A question asked as `/v0/query` asks it, from its cache, the link's hour metered. */
	ask(question: WholeQuestion, share: StoredShare): Promise<unknown>;
}

/** A token's shape: PostHog's are 30 characters of URL-safe base64. Anything else is no token. */
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * What every link's answer carries: no caching outside the location's own
 * minute, so a link turned off is gone everywhere within it; readable from
 * any page, as PostHog's embeds are; kept out of search engines, an unlisted
 * link; its URL never sent on as a referrer; and framed by any site, as
 * PostHog's `xframe_options_exempt` lets its shared pages be. The rendered
 * page and the embed take the same (§5.47).
 */
export const LINK_HEADERS: Readonly<Record<string, string>> = {
	"access-control-allow-origin": "*",
	"x-robots-tag": "noindex, nofollow",
	"referrer-policy": "no-referrer",
	"content-security-policy": "frame-ancestors *",
	"x-content-type-options": "nosniff",
};

/** A link that shows nothing: unknown, rotated, off, or its object deleted, all alike. */
export const notShared = (): ApiError =>
	new ApiError(
		404,
		{ type: "invalid_request", code: "not_found", detail: "There is nothing shared at this link." },
		{ ...LINK_HEADERS, "cache-control": "no-store" },
	);

const throttled = (detail: string): ApiError =>
	new ApiError(
		429,
		{ type: "throttled_error", code: "rate_limited", detail },
		{ ...LINK_HEADERS, "cache-control": "no-store", "retry-after": "60" },
	);

const cacheKey = async (project: string, token: string) =>
	`shared:${project}:${await digest(token)}`;

/**
 * A view of a link counted: the client's address first, so an address over
 * its own limit spends nothing of the link's, then the link's.
 */
async function admit(ctx: LinkContext, request: Request, token: string): Promise<void> {
	const { limiter, limits } = ctx;
	if (!limiter) return;
	const address = limiter.address(request);
	if (address !== null && limits.client !== false) {
		if (!(await limiter.take(`share-client:${address}`, limits.client)))
			throw throttled("Too many requests from here: wait a minute and try again.");
	}
	if (limits.link !== false && !(await limiter.take(`share-link:${token}`, limits.link)))
		throw throttled("This link is asked too often just now: wait a minute and try again.");
}

/** What a token shows, from the location's copy where it has one, kept a minute. */
async function resolve(ctx: LinkContext, token: string): Promise<SharedObject | null> {
	if (!ctx.store) return null;
	const key = ctx.cache ? await cacheKey(ctx.project, token) : null;
	if (ctx.cache && key) {
		const kept = (await ctx.cache.get(key)) as { shared: SharedObject | null } | null;
		if (kept) return kept.shared;
	}
	const shared = await ctx.store.shared(token);
	if (ctx.cache && key) await ctx.cache.put(key, { shared }, SHARE_CACHE_SECONDS);
	return shared;
}

/** The bearer a request carries: an unlocked link's share token. */
function bearerOf(request: Request): string | null {
	const header = request.headers.get("authorization");
	const match = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
	return match?.[1] ?? null;
}

/** An answer as a link shows it: its results, and when, and over what, they were computed. */
function publicAnswer(answer: unknown) {
	const { kind, results, meta } = answer as {
		kind?: unknown;
		results?: unknown;
		meta?: Record<string, unknown>;
	};
	const kept: Record<string, unknown> = {};
	// Not whether it came from the cache: the same answer is the same body, and its ETag.
	for (const field of ["window", "timezone", "computed_at"])
		if (meta?.[field] !== undefined) kept[field] = meta[field];
	return { kind, results, meta: kept };
}

/**
 * An error as a link shows it: whether to try again later, and nothing of
 * why — an engine's refusal can quote the query.
 */
function publicError(error: unknown): { code: string; detail: string } {
	if (error instanceof ApiError && error.status === 429) {
		return {
			code: "throttled",
			detail: "This is asked too often just now: it is answered again in a while.",
		};
	}
	if (!(error instanceof ApiError)) {
		console.error(
			"a shared answer failed",
			error instanceof Error ? `${error.name}: ${error.message}` : "error",
		);
	}
	return { code: "unavailable", detail: "This could not be answered." };
}

const NOT_SHARED_SQL = {
	code: "not_shared",
	detail: "An SQL insight's answer is not shared: its rows could be anything the project holds.",
};

/** An insight as a link shows it: what draws it, its question as `detailed` allows, and its answer. */
async function insightShown(
	ctx: LinkContext,
	share: StoredShare,
	insight: StoredInsight,
	dashboard: Layer | undefined,
	tile: Layer | undefined,
	extra: boolean,
): Promise<Record<string, unknown>> {
	const shown: Record<string, unknown> = {
		short_id: insight.short_id,
		name: insight.name,
		derived_name: insight.derived_name,
		description: insight.description,
		display: insight.display,
		...(extra
			? { created_at: iso(insight.created_at), last_modified_at: iso(insight.last_modified_at) }
			: {}),
	};
	if (isSql(insight)) return { ...shown, question: { kind: "sql" }, error: NOT_SHARED_SQL };
	let laid: Effective | null = null;
	try {
		laid = effective(insight, dashboard, tile, {});
		const question = share.settings?.detailed ? laid.shown : { kind: laid.shown.kind };
		if (!("question" in laid)) return { ...shown, question, error: NOT_SHARED_SQL };
		return { ...shown, question, answer: publicAnswer(await ctx.ask(laid.question, share)) };
	} catch (error) {
		return { ...shown, question: { kind: currentKind(insight) }, error: publicError(error) };
	}
}

/** A dashboard as a link shows it: its tiles in reading order, texts and insights, each answered alone. */
async function dashboardShown(ctx: LinkContext, share: StoredShare, view: DashboardView) {
	const filters = view.dashboard.filters as Layer;
	const tiles = Array.from<Record<string, unknown>>({ length: view.tiles.length });
	let next = 0;
	const worker = async () => {
		for (let i = next++; i < view.tiles.length; i = next++) {
			const { tile, order, insight, text } = view.tiles[i] as TileView;
			const base = {
				id: tile.id,
				order,
				layouts: tile.layouts,
				color: tile.color,
				show_description: tile.show_description,
				transparent_background: tile.transparent_background,
			};
			tiles[i] = insight
				? {
						...base,
						insight: await insightShown(
							ctx,
							share,
							insight,
							filters,
							tile.filters_overrides as Layer,
							false,
						),
					}
				: { ...base, text: { body: text?.body ?? "" } };
		}
	};
	await Promise.all(Array.from({ length: Math.min(TILES_AT_ONCE, view.tiles.length) }, worker));
	return {
		name: view.dashboard.name,
		description: view.dashboard.description,
		...(share.settings?.detailed ? { filters: view.dashboard.filters } : {}),
		tiles,
	};
}

/**
 * `GET /v0/shared/{token}`: what the link shows, as JSON. Nothing it is sent
 * changes what is asked: no `refresh`, no overrides. A link that asks for a
 * password takes the share token its unlock answered, as a bearer.
 */
export async function answerShared(
	ctx: LinkContext,
	request: Request,
	token: string,
): Promise<Response> {
	await admit(ctx, request, token);
	if (!TOKEN.test(token)) throw notShared();
	const shared = await resolve(ctx, token);
	if (!shared) throw notShared();
	const { share } = shared;
	const headers: Record<string, string> = {
		...LINK_HEADERS,
		"cache-control": "private, no-cache",
		vary: "Authorization",
	};
	if (share.password_required) {
		const bearer = bearerOf(request);
		const unlocked =
			bearer !== null &&
			ctx.store !== undefined &&
			(await ctx.store.shareUnlocked(share.id, await digest(bearer), ctx.now));
		if (!unlocked) {
			throw new ApiError(
				401,
				{
					type: "authentication_error",
					code: "password_required",
					detail:
						"This link asks for a password: POST it here as `password` for a share token, and send that as `Authorization: Bearer …`.",
					extra: {
						settings: pick((share.settings ?? {}) as Record<string, unknown>, [
							"theme",
							"whitelabel",
						]),
					},
				},
				{ ...headers, "cache-control": "no-store" },
			);
		}
	}
	const body =
		"insight" in shared
			? {
					kind: "insight",
					settings: share.settings ?? {},
					insight: await insightShown(
						ctx,
						share,
						shared.insight,
						undefined,
						undefined,
						!share.settings?.hideExtraDetails,
					),
				}
			: {
					kind: "dashboard",
					settings: share.settings ?? {},
					dashboard: await dashboardShown(ctx, share, shared.dashboard),
				};
	const text = JSON.stringify(body);
	const etag = `W/"${(await digest(text)).slice(0, 24)}"`;
	if (request.headers.get("if-none-match") === etag)
		return new Response(null, { status: 304, headers: { ...headers, etag } });
	return new Response(text, {
		status: 200,
		headers: { ...headers, etag, "content-type": "application/json" },
	});
}

const pick = (from: Record<string, unknown>, fields: readonly string[]) =>
	Object.fromEntries(
		fields.flatMap((field) => (from[field] === undefined ? [] : [[field, from[field]]])),
	);

/**
 * `POST /v0/shared/{token}`: a link that asks for a password unlocked, as
 * PostHog's shared page takes one. Every try counts toward the link's
 * unlocks a minute; a wrong one toward its wrong guesses, past which the
 * next is 429 rather than 401, as PostHog's throttle is charged only on a
 * wrong password, so one guessing cannot lock out those who know it.
 */
export async function unlockShared(
	ctx: LinkContext,
	request: Request,
	token: string,
	body: unknown,
): Promise<Response> {
	await admit(ctx, request, token);
	if (ctx.limiter && !(await ctx.limiter.take(`share-unlock:${token}`, UNLOCKS_PER_MINUTE)))
		throw throttled("Too many attempts on this link. Wait a minute and try again.");
	const parsed = v.safeParse(ShareUnlockRequest, body);
	if (!parsed.success) throw problemOf(parsed.issues, "an unlock");
	if (!TOKEN.test(token) || !ctx.store) throw notShared();
	const found = await ctx.store.sharePasswords(token);
	if (!found) throw notShared();
	if (!found.share.password_required)
		throw new ApiError(
			400,
			{ type: "invalid_request", code: "no_password", detail: "This link asks for no password." },
			{ ...LINK_HEADERS, "cache-control": "no-store" },
		);
	let matched: number | null = null;
	for (const { id, hash } of found.hashes) {
		if (await passwordMatches(parsed.output.password, hash)) {
			matched = id;
			break;
		}
	}
	if (matched === null) {
		if (
			ctx.limiter &&
			!(await ctx.limiter.take(`share-wrong:${token}`, WRONG_PASSWORDS_PER_MINUTE))
		)
			throw throttled("Too many attempts on this link. Wait a minute and try again.");
		throw new ApiError(
			401,
			{ type: "authentication_error", code: "incorrect_password", detail: "Incorrect password" },
			{ ...LINK_HEADERS, "cache-control": "no-store" },
		);
	}
	const session = newShareToken(32);
	const opened = await ctx.store.openShareSession(token, matched, await digest(session), ctx.now);
	if (!opened) throw notShared();
	return json({ share_token: session, expires_at: iso(opened.expires_at) }, 200, {
		...LINK_HEADERS,
		"cache-control": "no-store",
	});
}
