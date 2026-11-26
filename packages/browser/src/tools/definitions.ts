/**
 * A site's tools for AI agents, defined once (the internal plan's
 * G4): what the site's own Worker serves over MCP at `/_p/mcp`
 * (`@plovent/worker`'s `siteTools`) and what a page registers with the
 * browser's WebMCP (`document.modelContext`, `./index.ts`). The two surfaces
 * offer the same tools, by the same names, taking the same arguments and
 * answering the same shapes; only where each reads a page from differs.
 *
 * - **`list_pages`**: the site's pages, from its own `llms.txt` (which
 *   `@plovent/vite` writes from the build's sitemap, each page with its
 *   title), else its `sitemap.xml` (an index's sitemaps followed, one level),
 *   only the site's own: at most `PAGES_LISTED_MAX`.
 * - **`get_page`**: a page's main content as Markdown, as `@plovent/worker`
 *   makes it from the page's own HTML (its `.md`), at most `PAGE_TEXT_MAX`
 *   characters. Read-only, and nothing an agent reads that a person's page
 *   does not say.
 * - **A form's tool** (`submit_<form>`), one for each form the site names
 *   (`SiteForm`), opt-in: the form posted to `/_p/f/<form>/agent`, the agents'
 *   path, which checks no Turnstile (an agent cannot solve one) and holds an
 *   agent to the tighter rate at the deployment, marked as an agent's. It
 *   writes, and is marked consequential: a message sent to the site's people.
 *
 * Each call is recorded as `tool_called` (`TOOL_CALLED`), with the tool and
 * the surface it came by, never its arguments' values.
 *
 * Nothing here touches the DOM or a Worker's runtime: the Worker and the
 * page each import it.
 */

/** The event each tool call is recorded as. */
export const TOOL_CALLED = "tool_called";

/** Where a tool was called: the site's MCP endpoint, or the page's WebMCP. */
export type ToolSurface = "mcp" | "webmcp";

/** The most pages `list_pages` answers with: a sitemap's 50,000 would be no answer. */
export const PAGES_LISTED_MAX = 500;

/** The most characters of a page `get_page` answers with; past it, cut and marked `truncated`. */
export const PAGE_TEXT_MAX = 100_000;

/** The sitemaps a site may serve at its root, in the order looked for. */
export const SITEMAP_PATHS: readonly string[] = [
	"/sitemap-index.xml",
	"/sitemap_index.xml",
	"/sitemap.xml",
];

/** The most sitemaps an index's are followed to. */
const SITEMAPS_FOLLOWED = 8;

/** A tool, as each surface offers it. */
export interface SiteToolDefinition {
	/** Its name, as MCP's `tools/call` and WebMCP's `registerTool` take it. */
	readonly name: string;
	/** A title for people. */
	readonly title: string;
	/** What it does, for the model. */
	readonly description: string;
	/** Its arguments, as JSON Schema. */
	readonly inputSchema: Readonly<Record<string, unknown>>;
	/** It reads, and changes nothing: MCP's and WebMCP's `readOnlyHint`. */
	readonly readOnly: boolean;
	/** It does something significant in the world, such as sending a message: WebMCP's `consequentialHint`. */
	readonly consequential: boolean;
	/** The form it posts, for a form's tool. */
	readonly form?: string;
}

/** A field of a form a site offers agents, as JSON Schema says it to them. */
export interface SiteFormField {
	/** What it holds: text unless said. `email`, `url` and `tel` are text of that format. */
	type?: "string" | "email" | "url" | "tel" | "number" | "boolean" | undefined;
	/** What to write in it, for the model. */
	description?: string | undefined;
	/** Whether a submission must fill it in. */
	required?: boolean | undefined;
	/** The only values it takes, where it is a choice. */
	enum?: readonly string[] | undefined;
	/** The most characters it takes: 10,000 unless said, as the deployment keeps at most. */
	maxLength?: number | undefined;
}

/**
 * A form the site offers agents as a tool: its id, as its page posts it
 * (`/_p/f/<id>`) and the deployment knows it (`POST /v0/forms`), what it is
 * for, and its fields. Only a form named here becomes a tool; any other the
 * site has is a person's alone.
 */
export interface SiteForm {
	/** The form's id: `[a-z0-9][a-z0-9_-]{0,63}`, as the deployment takes one. */
	id: string;
	/** A title for people: `Submit <id>` unless given. */
	title?: string | undefined;
	/** What the form is for and when to send it, for the model: "Ask the sales team a question." */
	description: string;
	/** Its fields, by name, in the order they are said. */
	fields: Readonly<Record<string, SiteFormField>>;
}

/** A form's id, as the deployment takes one. */
const FORM_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

/** A field's name: what a form posts, never `_`-led (the honeypot's, `_next`), never Turnstile's. */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;

/** The most characters a field takes unless said: as many as the deployment keeps of one. */
const FIELD_MAX = 10_000;

/** `list_pages`: the site's pages, from its own `llms.txt`, else its sitemap. */
export const LIST_PAGES: SiteToolDefinition = {
	name: "list_pages",
	title: "List the site's pages",
	description:
		"Lists this site's pages, each with its URL and, where the site says it, its title: from the site's own llms.txt, else its sitemap. Read one with `get_page`.",
	inputSchema: {
		type: "object",
		properties: {
			prefix: {
				type: "string",
				description: "Only pages whose path starts with this, such as `/blog/`",
			},
			limit: {
				type: "integer",
				minimum: 1,
				maximum: PAGES_LISTED_MAX,
				description: `The most pages to answer with: 100 unless given, at most ${PAGES_LISTED_MAX}`,
			},
		},
		additionalProperties: false,
	},
	readOnly: true,
	consequential: false,
};

/** `get_page`: a page of the site as Markdown. */
export const GET_PAGE: SiteToolDefinition = {
	name: "get_page",
	title: "Read a page",
	description: `Reads one of this site's pages as Markdown: its title and description, and its main content, without its navigation, header and footer, at most ${PAGE_TEXT_MAX.toLocaleString("en-US")} characters. The page as any visitor sees it.`,
	inputSchema: {
		type: "object",
		properties: {
			path: {
				type: "string",
				description:
					"The page's path on this site, such as `/pricing`, or its full URL; the home page where left out",
			},
		},
		additionalProperties: false,
	},
	readOnly: true,
	consequential: false,
};

/** A form's tool's name: `submit_<form>`. */
export const formToolName = (id: string): string => `submit_${id}`;

/** The JSON Schema of a form's field. */
function fieldSchema(field: SiteFormField): Record<string, unknown> {
	const type = field.type ?? "string";
	const text = type === "string" || type === "email" || type === "url" || type === "tel";
	return {
		type: text ? "string" : type,
		...(type === "email" ? { format: "email" } : {}),
		...(type === "url" ? { format: "uri" } : {}),
		...(field.description ? { description: field.description } : {}),
		...(field.enum ? { enum: [...field.enum] } : {}),
		...(text ? { maxLength: Math.min(field.maxLength ?? FIELD_MAX, FIELD_MAX) } : {}),
	};
}

/**
 * Why a form cannot be offered as a tool: an id the deployment would not
 * take, no description, or a field's name a form cannot post. Null where it
 * can.
 */
export function formProblem(form: SiteForm): string | null {
	if (!FORM_ID.test(form.id)) return `the form id \`${form.id}\` is not [a-z0-9][a-z0-9_-]{0,63}`;
	if (!form.description?.trim()) return `the form \`${form.id}\` says nothing of what it is for`;
	const names = Object.keys(form.fields ?? {});
	if (names.length === 0) return `the form \`${form.id}\` has no fields`;
	const bad = names.find((name) => !FIELD_NAME.test(name) || name === "cf-turnstile-response");
	return bad === undefined
		? null
		: `the form \`${form.id}\`'s field \`${bad}\` is not a name a form posts`;
}

/** A form as a tool: its fields its arguments, those it requires required. */
export function formTool(form: SiteForm): SiteToolDefinition {
	const fields = Object.entries(form.fields);
	const required = fields.filter(([, field]) => field.required).map(([name]) => name);
	return {
		name: formToolName(form.id),
		title: form.title ?? `Submit ${form.id}`,
		description: `${form.description.trim()} Sends the site's form \`${form.id}\` to its people, marked as sent by an agent. Send it only when the person you act for asked you to, with what they said to write.`,
		inputSchema: {
			type: "object",
			properties: Object.fromEntries(fields.map(([name, field]) => [name, fieldSchema(field)])),
			...(required.length > 0 ? { required } : {}),
			additionalProperties: false,
		},
		readOnly: false,
		consequential: true,
		form: form.id,
	};
}

/** Every tool a site offers: the two read tools, then a tool for each form it names that can be one. */
export function siteToolDefinitions(forms: readonly SiteForm[] = []): SiteToolDefinition[] {
	return [
		LIST_PAGES,
		GET_PAGE,
		...forms.filter((form) => formProblem(form) === null).map(formTool),
	];
}

/**
 * A form tool's arguments as the form's fields, held to what it declares:
 * each required one there, none it does not name, each of its type (a
 * number or a choice as text, as a form posts it); or why not, for the
 * model to correct its call.
 */
export function formFieldsOf(
	form: SiteForm,
	args: Readonly<Record<string, unknown>>,
): { fields: Record<string, string> } | { refused: string } {
	const fields: Record<string, string> = {};
	for (const name of Object.keys(args)) {
		if (!(name in form.fields))
			return {
				refused: `\`${name}\` is not a field of this form: it takes ${Object.keys(form.fields)
					.map((one) => `\`${one}\``)
					.join(", ")}`,
			};
	}
	for (const [name, field] of Object.entries(form.fields)) {
		const value = args[name];
		if (value === undefined || value === null || value === "") {
			if (field.required) return { refused: `\`${name}\` is required` };
			continue;
		}
		const type = field.type ?? "string";
		if (type === "number") {
			if (typeof value !== "number" || !Number.isFinite(value))
				return { refused: `\`${name}\` is a number` };
			fields[name] = String(value);
		} else if (type === "boolean") {
			if (typeof value !== "boolean") return { refused: `\`${name}\` is true or false` };
			fields[name] = value ? "true" : "false";
		} else {
			if (typeof value !== "string") return { refused: `\`${name}\` is text` };
			if (value.length > Math.min(field.maxLength ?? FIELD_MAX, FIELD_MAX))
				return { refused: `\`${name}\` is too long` };
			if (field.enum && !field.enum.includes(value))
				return {
					refused: `\`${name}\` is one of ${field.enum.map((one) => `\`${one}\``).join(", ")}`,
				};
			if (type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value))
				return { refused: `\`${name}\` is an email address` };
			fields[name] = value;
		}
	}
	return { fields };
}

/** A page of the site, as `list_pages` answers it. */
export interface SitePage {
	/** Its URL. */
	url: string;
	/** Its path, which `get_page` takes. */
	path: string;
	/** Its title, where the site says it. */
	title?: string;
}

/** Whether two hosts are one site's: the same, or the same but for one's `www.`. */
const sameSite = (host: string, other: string): boolean => {
	const bare = (name: string) => name.toLowerCase().replace(/^www\./u, "");
	return bare(host) === bare(other);
};

/** XML's or Markdown's text with its references decoded and whitespace collapsed. */
function textOf(raw: string): string {
	const named: Readonly<Record<string, string>> = {
		amp: "&",
		lt: "<",
		gt: ">",
		quot: '"',
		apos: "'",
	};
	return raw
		.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/giu, (whole, name: string) => {
			if (name.startsWith("#")) {
				const code = /^#x/iu.test(name)
					? Number.parseInt(name.slice(2), 16)
					: Number.parseInt(name.slice(1), 10);
				return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
			}
			return named[name.toLowerCase()] ?? whole;
		})
		.replace(/\s+/gu, " ")
		.trim();
}

/**
 * A path and query as a URL of the site's own origin: set on a URL of the
 * origin, never read against it again, since a path left starting with two
 * slashes (`/.//other.example/x`, once its dot segment is gone) read again
 * names another host. Undefined for such a path: no page of a site is at
 * one, and whatever reads it next may read it as a URL.
 */
function onSite(pathname: string, search: string, origin: string): URL | undefined {
	const site = new URL(origin).origin;
	const own = new URL(site);
	own.pathname = pathname;
	own.search = search;
	return own.origin === site && !own.pathname.startsWith("//") ? own : undefined;
}

/** A URL of the site's own, as a page; undefined for another site's, or what is no URL. */
function pageOf(raw: string, origin: string, title?: string): SitePage | undefined {
	let url: URL;
	try {
		url = new URL(raw, origin);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
	if (!sameSite(url.host, new URL(origin).host)) return undefined;
	url.hash = "";
	// A page's Markdown, as `llms.txt` may link it, is the page.
	const path = url.pathname.endsWith(".md")
		? url.pathname === "/index.md"
			? "/"
			: url.pathname.endsWith("/index.md")
				? url.pathname.slice(0, -"index.md".length)
				: url.pathname.slice(0, -3)
		: url.pathname;
	const own = onSite(path, url.search, origin);
	if (!own) return undefined;
	return { url: own.href, path: own.pathname + own.search, ...(title ? { title } : {}) };
}

/** A sitemap's pages, of the site's own, and the sitemaps an index of them names. */
export function pagesFromSitemap(
	xml: string,
	origin: string,
): { pages: SitePage[]; sitemaps: string[] } {
	const index = /<(?:[\w-]+:)?sitemapindex\b/u.test(xml);
	const locations = [...xml.matchAll(/<(?:[\w-]+:)?loc>\s*([^<]+?)\s*<\/(?:[\w-]+:)?loc>/gu)].map(
		(match) => textOf(match[1] as string),
	);
	if (index) {
		return {
			pages: [],
			sitemaps: locations.flatMap((one) => {
				const page = pageOf(one, origin);
				return page ? [page.path] : [];
			}),
		};
	}
	return { pages: locations.flatMap((one) => pageOf(one, origin) ?? []), sitemaps: [] };
}

/** `llms.txt`'s links to the site's own pages, each with its text as its title. */
export function pagesFromLlmsTxt(text: string, origin: string): SitePage[] {
	return [...text.matchAll(/\[([^\]\n]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/gu)].flatMap(
		(match) => pageOf(match[2] as string, origin, textOf(match[1] as string) || undefined) ?? [],
	);
}

/** Pages once each, by path, the first said kept: its title, where the first had none, the next's. */
function unique(pages: readonly SitePage[]): SitePage[] {
	const kept = new Map<string, SitePage>();
	for (const page of pages) {
		const had = kept.get(page.path);
		if (!had) kept.set(page.path, page);
		else if (!had.title && page.title) kept.set(page.path, { ...had, title: page.title });
	}
	return [...kept.values()];
}

/** Where a site's pages were read from: its `llms.txt`, its sitemap, or neither (its home page alone). */
export type PagesSource = "llms_txt" | "sitemap" | "home";

/**
 * The site's pages, read with `read` (a path of the site's own, answered
 * with its text where it answers 200, else undefined): its `llms.txt`, else
 * its sitemap, an index's sitemaps followed one level; else its home page
 * alone. At most `PAGES_LISTED_MAX`.
 */
export async function readSitePages(
	read: (path: string) => Promise<string | undefined>,
	origin: string,
): Promise<{ pages: SitePage[]; source: PagesSource }> {
	const llms = await read("/llms.txt").catch(() => undefined);
	const listed = llms ? unique(pagesFromLlmsTxt(llms, origin)) : [];
	if (listed.length > 0) return { pages: listed.slice(0, PAGES_LISTED_MAX), source: "llms_txt" };
	for (const path of SITEMAP_PATHS) {
		const xml = await read(path).catch(() => undefined);
		if (!xml) continue;
		const { pages, sitemaps } = pagesFromSitemap(xml, origin);
		const found = [...pages];
		for (const sitemap of sitemaps.slice(0, SITEMAPS_FOLLOWED)) {
			if (found.length >= PAGES_LISTED_MAX) break;
			const child = await read(sitemap).catch(() => undefined);
			if (child) found.push(...pagesFromSitemap(child, origin).pages);
		}
		const all = unique(found);
		if (all.length > 0) return { pages: all.slice(0, PAGES_LISTED_MAX), source: "sitemap" };
	}
	return { pages: [{ url: new URL("/", origin).href, path: "/" }], source: "home" };
}

/** `list_pages`'s answer: the pages its `prefix` keeps, at most its `limit`, and how many there were. */
export function listPagesAnswer(
	pages: readonly SitePage[],
	source: PagesSource,
	args: Readonly<Record<string, unknown>>,
): { pages: SitePage[]; total: number; truncated: boolean; source: PagesSource } {
	const prefix = typeof args.prefix === "string" ? args.prefix : "";
	const limit =
		typeof args.limit === "number" && Number.isInteger(args.limit)
			? Math.min(Math.max(args.limit, 1), PAGES_LISTED_MAX)
			: 100;
	const kept = prefix ? pages.filter((page) => page.path.startsWith(prefix)) : [...pages];
	return {
		pages: kept.slice(0, limit),
		total: kept.length,
		truncated: kept.length > limit,
		source,
	};
}

/**
 * `get_page`'s page, as a URL of the site's own: its path, or its full URL
 * on the site (its `www.` too); the home page where none is given. Refused:
 * another site's, what is no path, a path that starts with two slashes once
 * read (`/.//other.example/x`), which read again would be another site's,
 * and the paths Plovent serves for itself below `firstParty` (`/_p` unless
 * said), which are no page. What it gives is always of `origin`'s origin.
 */
export function pageAsked(
	args: Readonly<Record<string, unknown>>,
	origin: string,
	firstParty = "/_p",
): URL | { refused: string } {
	const given = args.path;
	if (given !== undefined && typeof given !== "string")
		return { refused: "`path` is a path on this site, such as `/pricing`" };
	const raw = given?.trim() || "/";
	let url: URL;
	try {
		url = new URL(raw.startsWith("/") || /^https?:\/\//iu.test(raw) ? raw : `/${raw}`, origin);
	} catch {
		return { refused: "`path` is a path on this site, such as `/pricing`" };
	}
	if (!sameSite(url.host, new URL(origin).host) || !/^https?:$/u.test(url.protocol))
		return { refused: `only this site's pages are read: ${new URL(origin).host}` };
	if (url.pathname === firstParty || url.pathname.startsWith(`${firstParty}/`))
		return { refused: `${firstParty} is Plovent's, not a page of the site` };
	return (
		onSite(url.pathname, url.search, origin) ?? {
			refused: "`path` is a path on this site, such as `/pricing`",
		}
	);
}

/** Text cut to `max` characters, said where it was. */
export function capped(text: string, max = PAGE_TEXT_MAX): { text: string; truncated: boolean } {
	if (text.length <= max) return { text, truncated: false };
	return { text: `${text.slice(0, max)}\n\n[… cut at ${max} characters]`, truncated: true };
}
