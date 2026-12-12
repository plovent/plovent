/**
 * Campaign links (API.md §5.71): a short key that redirects to a
 * destination, adding the campaign tags it holds, kept in the project's
 * library object (`@plovent/library`).
 *
 * A key never changes once made and a link is never deleted, so an address
 * printed or posted goes on working: `archived` leaves one out of the lists
 * and it still redirects.
 *
 * Here: what a link may hold, the addresses it answers on, and the two rules
 * a limited credential's link is held to (§5.45), which the routes apply:
 * its destination one of the project's own hosts or one a person listed
 * (`links.agent_hosts`), and a change only to a link limited credentials
 * made.
 */

import {
	isRefused,
	LINK_TAGS,
	type LibraryClient,
	type LinkChange,
	type LinkFields,
	type LinkQuery,
	type LinkTag,
	type StoredLink,
	type Writer,
} from "@plovent/library";
import * as v from "valibot";
import { refusalError } from "./drf.ts";
import { invalid, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { decodeKeyset, encodeKeyset } from "./keyset.ts";
import { one, readParams } from "./params.ts";
import { wholeParam } from "./savedinsights.ts";
import { LinkChange as LinkChangeBody, LinkRequest } from "./schema.ts";
import { iso } from "./time.ts";

/** A key: lower case letters, digits, `-` and `_`, 64 at most, a letter or digit first. */
export const LINK_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** What a key the server makes is made of: no `0`, `1`, `i`, `l` or `o`, which read alike. */
export const KEY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
/** How long a key the server makes is: 31^7, some 27 billion. */
export const KEY_LENGTH = 7;
export const MAX_URL = 2048;
export const MAX_TAG = 200;
export const MAX_NOTE = 500;
/** The parameter a link's landing address names it by, which attribution reads (§5.70). */
export const LINK_PARAM = "plv_l";
/** Where the deployment answers a link: `/l/<key>`, or `/l/<project>/<key>`. */
export const LINK_PATH = "/l";

const PAGE_DEFAULT = 100;
const PAGE_MOST = 1000;
/** How many keys are tried before giving up: each a one in 27 billion chance of being taken. */
const KEY_TRIES = 5;

/** A key the server makes, each character as likely as any other. */
export function randomKey(): string {
	let key = "";
	// 248 is the most multiples of 31 a byte holds: a byte past it is drawn again.
	const most = 256 - (256 % KEY_ALPHABET.length);
	while (key.length < KEY_LENGTH) {
		for (const byte of crypto.getRandomValues(new Uint8Array(KEY_LENGTH * 2))) {
			if (byte >= most || key.length === KEY_LENGTH) continue;
			key += KEY_ALPHABET[byte % KEY_ALPHABET.length];
		}
	}
	return key;
}

/** An id as the library keeps one: a UUIDv7, so links made later sort later. */
export function linkId(now: number): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	const ms = BigInt(now);
	for (let i = 0; i < 6; i++) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
	bytes[6] = ((bytes[6] as number) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
	const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const LINK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const noLink = (id: string) => notFound(`there is no link with the id ${id}`);

/**
 * A destination as it is kept: an `https:` address, with no user name or
 * password in it, 2,048 characters at most, as the URL parser writes it.
 */
export function destinationOf(text: string): URL {
	if (text.length > MAX_URL) {
		throw invalid(
			"too_long",
			`\`url\` is ${MAX_URL.toLocaleString("en")} characters at most`,
			"url",
		);
	}
	if (!URL.canParse(text)) {
		throw invalid(
			"invalid_value",
			"`url` is the whole address a link leads to, such as `https://www.example.com/pricing`",
			"url",
		);
	}
	const url = new URL(text);
	if (url.protocol !== "https:") {
		throw invalid(
			"invalid_value",
			"`url` is an `https:` address: a link leads nowhere else",
			"url",
		);
	}
	if (url.username !== "" || url.password !== "") {
		throw invalid(
			"invalid_value",
			"`url` holds no user name or password: whoever follows the link would be sent them",
			"url",
		);
	}
	if (url.searchParams.has(LINK_PARAM)) {
		throw invalid(
			"invalid_value",
			`\`url\` names no \`${LINK_PARAM}\`: the redirect sets it to the link's key`,
			"url",
		);
	}
	if (url.href.length > MAX_URL) {
		throw invalid(
			"too_long",
			`\`url\` is ${MAX_URL.toLocaleString("en")} characters at most`,
			"url",
		);
	}
	return url;
}

/** A tag or a note: trimmed, none where blank, refused past its length or holding a control character. */
function textOf(value: string | null, attr: string, max: number): string | null {
	if (value === null) return null;
	const text = value.trim();
	if (text === "") return null;
	if ([...text].length > max) {
		throw invalid("too_long", `\`${attr}\` is ${max} characters at most`, attr);
	}
	// oxlint-disable-next-line no-control-regex -- control characters are what it refuses
	if (/[\u0000-\u001f\u007f]/u.test(text)) {
		throw invalid("invalid_value", `\`${attr}\` holds no control characters or line breaks`, attr);
	}
	return text;
}

/** The fields a body sent, each as it is kept; those not sent left out. */
function fieldsOf(body: v.InferOutput<typeof LinkChangeBody>): Partial<LinkFields> {
	const fields: Partial<LinkFields> = {};
	if (body.url !== undefined) fields.url = destinationOf(body.url).href;
	for (const tag of LINK_TAGS) {
		const sent = body[tag];
		if (sent !== undefined) fields[tag] = textOf(sent, tag, MAX_TAG);
	}
	if (body.note !== undefined) fields.note = textOf(body.note, "note", MAX_NOTE);
	if (body.archived !== undefined) fields.archived = body.archived;
	return fields;
}

/** A link to make, read from its body: its key the one sent, or none for the server to make. */
export function readNewLink(raw: unknown): {
	key: string | null;
	fields: Omit<LinkFields, "archived">;
} {
	const parsed = v.safeParse(LinkRequest, raw);
	if (!parsed.success) throw problemOf(parsed.issues, "a link");
	const { key, ...rest } = parsed.output;
	if (key !== undefined && !LINK_KEY.test(key)) {
		throw invalid(
			"invalid_value",
			"`key` is lower case letters, digits, `-` and `_`, 64 at most, a letter or a digit first; leave it out and one is made",
			"key",
		);
	}
	const { archived: _archived, ...sent } = fieldsOf(rest);
	return {
		key: key ?? null,
		fields: {
			utm_source: null,
			utm_medium: null,
			utm_campaign: null,
			utm_term: null,
			utm_content: null,
			note: null,
			...sent,
			url: sent.url as string,
		},
	};
}

/** A change, read from its body: the fields sent, and only those. */
export function readLinkChange(raw: unknown): Partial<LinkFields> {
	if (raw !== null && typeof raw === "object" && !Array.isArray(raw) && "key" in raw) {
		throw invalid(
			"read_only",
			"A link's `key` never changes: the address made of it may be printed or posted already. Make another link, and archive this one",
			"key",
		);
	}
	const parsed = v.safeParse(LinkChangeBody, raw);
	if (!parsed.success) throw problemOf(parsed.issues, "a change to a link");
	return fieldsOf(parsed.output);
}

/** Where a project's links answer: the deployment's own address, and the site's where it serves them. */
export interface LinkAddresses {
	/** The deployment's origin, no slash after it. */
	origin: string;
	/** The project's id where the deployment serves several, as the address names it. */
	project: string | null;
	/** The site's own hosts, where `links.site_path` says its Worker serves links. */
	siteHosts: readonly string[];
	sitePath: string | null;
}

/** The addresses a key answers on: the site's own first, where it serves links, then the deployment's. */
export function shortUrls(key: string, at: LinkAddresses): string[] {
	const site =
		at.sitePath === null ? [] : at.siteHosts.map((host) => `https://${host}${at.sitePath}/${key}`);
	const project = at.project === null ? "" : `/${encodeURIComponent(at.project)}`;
	return [...site, `${at.origin}${LINK_PATH}${project}/${key}`];
}

/** A link as the API answers with it. */
export function linkJson(link: StoredLink, at: LinkAddresses) {
	return {
		id: link.id,
		key: link.key,
		url: link.url,
		utm_source: link.utm_source,
		utm_medium: link.utm_medium,
		utm_campaign: link.utm_campaign,
		utm_term: link.utm_term,
		utm_content: link.utm_content,
		note: link.note,
		archived: link.archived,
		agent_made: link.agent_made,
		short_urls: shortUrls(link.key, at),
		created_at: iso(link.created_at),
		created_by: link.created_by,
		updated_at: iso(link.updated_at),
		updated_by: link.updated_by,
	};
}

/** A link as the activity record keeps it, before or after a change: what it leads to and adds. */
export function linkRecord(link: StoredLink): Record<string, unknown> {
	return {
		key: link.key,
		url: link.url,
		...Object.fromEntries(LINK_TAGS.map((tag) => [tag, link[tag]])),
		note: link.note,
		archived: link.archived,
	};
}

/**
 * `POST /v0/links`: a link made, its key the one sent or one made here. A
 * key made here that turns out taken is made again; one sent and taken is
 * 409 `key_taken`.
 */
export async function createLink(
	store: LibraryClient,
	input: ReturnType<typeof readNewLink>,
	writer: Writer,
): Promise<StoredLink> {
	for (let tries = 1; ; tries++) {
		const outcome = await store.createLink({
			id: linkId(writer.now),
			key: input.key ?? randomKey(),
			...input.fields,
			...writer,
		});
		if (!isRefused(outcome)) return outcome.link;
		const taken = outcome.refused.code === "key_taken";
		if (!taken || input.key !== null || tries >= KEY_TRIES) throw refusalError(outcome.refused);
	}
}

/** `GET /v0/links/{id}`. */
export async function linkAt(store: LibraryClient, id: string): Promise<StoredLink> {
	const found = LINK_ID.test(id) ? await store.link(id) : null;
	if (!found) throw noLink(id);
	return found;
}

/** `PATCH /v0/links/{id}`: the fields sent, over what it has; the link as it is and as it was. */
export async function updateLink(
	store: LibraryClient,
	id: string,
	fields: Partial<LinkFields>,
	writer: Writer,
): Promise<{ link: StoredLink; before: StoredLink }> {
	if (!LINK_ID.test(id)) throw noLink(id);
	const change: LinkChange = { ...fields, ...writer };
	const outcome = await store.updateLink(id, change);
	if (!outcome) throw noLink(id);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return outcome;
}

/** Whether a change changed anything a link holds. */
export const linkChanged = (before: StoredLink, after: StoredLink): boolean =>
	before.url !== after.url ||
	before.note !== after.note ||
	before.archived !== after.archived ||
	LINK_TAGS.some((tag: LinkTag) => before[tag] !== after[tag]);

const LIST_PARAMS = ["archived", "search", "limit", "cursor"];

/** `GET /v0/links`: a page of links, newest first. `{"links", "next_cursor"}`. */
export async function listLinks(store: LibraryClient, url: URL, at: LinkAddresses) {
	const params = readParams(url, LIST_PARAMS);
	const query: LinkQuery = { limit: wholeParam(params, "limit", 1, PAGE_MOST) ?? PAGE_DEFAULT };
	const archived = one(params, "archived", 8);
	if (archived !== undefined) {
		if (archived !== "true" && archived !== "false") {
			throw invalid("invalid_value", "`archived` is `true` or `false`", "archived");
		}
		query.archived = archived === "true";
	}
	const search = one(params, "search", 200)?.trim();
	if (search) query.search = search;
	const cursor = params.get("cursor");
	if (cursor !== null) {
		const [madeAt, id] = (decodeKeyset(cursor, "links", params) as unknown[] | null) ?? [];
		if (!Number.isSafeInteger(madeAt) || typeof id !== "string" || !LINK_ID.test(id)) {
			throw invalid("invalid_value", "`cursor` is not one this API made", "cursor");
		}
		query.after = { created_at: madeAt as number, id };
	}
	const page = await store.listLinks(query);
	const last = page.links.at(-1);
	return {
		links: page.links.map((link) => linkJson(link, at)),
		next_cursor:
			page.has_more && last ? encodeKeyset("links", params, [last.created_at, last.id]) : null,
	};
}
