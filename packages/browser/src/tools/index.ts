/*
 * A site's tools for AI agents in the page, by WebMCP (the internal plan
 * plan's G4): the tools `./definitions.ts` defines once, which the site's
 * own Worker serves over MCP at `/_p/mcp` too (`@plovent/worker`'s
 * `siteTools`), registered with the browser's `document.modelContext`, so an
 * agent in the browser reads the site and sends its forms as the page's own
 * tools, and each call is recorded as `tool_called` (`surface: "webmcp"`).
 *
 * WebMCP (webmachinelearning.github.io/webmcp, read 2026-11-23) is early: a
 * Chrome origin trial (M149 to M162), WebKit opposed, Mozilla neutral, and
 * Gemini in Chrome does not call its tools yet. So this is feature-detected,
 * and does nothing where `document.modelContext` is absent: never a
 * polyfill, which would offer tools no agent asked for. Its declarative
 * HTML attributes are not used; nor are tools other origins' pages register.
 *
 * - **`list_pages`**: the site's pages, from its `llms.txt`, else its
 *   sitemap, fetched from the page's own origin.
 * - **`get_page`**: the page the visitor is on, from its DOM (its title,
 *   description and main content as text); another page of the site, asked
 *   for as Markdown, which the site's Worker answers where it makes it, else
 *   read from its HTML.
 * - **A form's tool** for each form the site names (`forms`): posted to the
 *   form's agents' path (`/_p/f/<form>/agent`), as an agent's, marked
 *   `consequentialHint`, so the browser may ask the person first.
 *
 * Each is registered with `exposedTo` as given, else none, which the spec
 * reads as the page's own origin alone; and unregistered by the signal given,
 * or the extension's `dispose`.
 */

import type { Client, Extension, ExtensionToken } from "../common/index.ts";
import {
	capped,
	formFieldsOf,
	formProblem,
	GET_PAGE,
	LIST_PAGES,
	listPagesAnswer,
	PAGE_TEXT_MAX,
	pageAsked,
	readSitePages,
	type SiteForm,
	type SiteToolDefinition,
	siteToolDefinitions,
	TOOL_CALLED,
} from "./definitions.ts";

export * from "./definitions.ts";

/** WebMCP's tool, as `registerTool` takes it. */
export interface ModelContextTool {
	name: string;
	title?: string;
	description: string;
	inputSchema?: object;
	execute: (input: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<unknown>;
	annotations?: { readOnlyHint?: boolean; consequentialHint?: boolean };
}

/** WebMCP's `document.modelContext`: the part used here. */
export interface ModelContextLike {
	registerTool(
		tool: ModelContextTool,
		options?: { exposedTo?: string[]; signal?: AbortSignal },
	): Promise<void> | void;
}

/** The page's `document.modelContext`, where the browser has WebMCP; undefined everywhere else. */
export function modelContextOf(
	doc: Document | undefined = typeof document === "undefined" ? undefined : document,
): ModelContextLike | undefined {
	const context = (doc as { modelContext?: unknown } | undefined)?.modelContext;
	return context && typeof (context as ModelContextLike).registerTool === "function"
		? (context as ModelContextLike)
		: undefined;
}

/** What the page's tools are registered with. */
export interface SiteToolsOptions {
	/** The forms an agent may send, each a tool, as the site's Worker offers them. None unless named. */
	forms?: readonly SiteForm[] | undefined;
	/** The first-party path forms are posted below: `/_p` unless the site says. */
	path?: string | undefined;
	/** Origins whose agents may see the tools, besides the page's own: none unless given. */
	exposedTo?: readonly string[] | undefined;
}

/** What `registerSiteTools` reads the page and the network with, and records calls by. */
export interface SiteToolsHost extends SiteToolsOptions {
	/** Each call's event properties, recorded: the client's `capture`, in `siteTools`. */
	record?: ((properties: Record<string, string | boolean>) => void) | undefined;
	/** Unregisters every tool when aborted. */
	signal?: AbortSignal | undefined;
	/** The page: `document` unless given. */
	document?: Document | undefined;
	/** The page's `fetch` unless given. */
	fetch?: typeof fetch | undefined;
}

/** The first-party path, trimmed: `/_p` unless given. */
const basePath = (path: string | undefined): string => {
	const trimmed = (path ?? "/_p").replace(/^\/+|\/+$/gu, "");
	return trimmed ? `/${trimmed}` : "/_p";
};

/** Text with its whitespace collapsed, paragraphs kept. */
const tidy = (text: string): string =>
	text
		.replace(/[ \t\f\v ]+/gu, " ")
		.replace(/ *\n[ \n]*/gu, (gap) => (gap.split("\n").length > 2 ? "\n\n" : "\n"))
		.trim();

/** Elements a reader sees as their own lines. */
const BLOCKS = new Set([
	"ADDRESS",
	"ARTICLE",
	"ASIDE",
	"BLOCKQUOTE",
	"DD",
	"DIV",
	"DL",
	"DT",
	"FIGCAPTION",
	"FIGURE",
	"FOOTER",
	"FORM",
	"H1",
	"H2",
	"H3",
	"H4",
	"H5",
	"H6",
	"HEADER",
	"HR",
	"LI",
	"MAIN",
	"NAV",
	"OL",
	"P",
	"PRE",
	"SECTION",
	"TABLE",
	"TR",
	"UL",
]);

/** An element's text with its blocks on lines of their own, for a document with no layout to ask. */
function blockText(node: Node): string {
	if (node.nodeType === 3) return node.textContent ?? "";
	if (node.nodeType !== 1 && node.nodeType !== 11) return "";
	const element = node as Element;
	if (element.tagName === "BR") return "\n";
	const inner = Array.from(node.childNodes, blockText).join("");
	return BLOCKS.has(element.tagName) ? `\n${inner}\n` : inner;
}

/**
 * A page's main content as text: its `<main>` (or `[role=main]`, else its
 * one `<article>`, else its body), without scripts, styles or what is
 * hidden; its title and description as frontmatter, as the site's Worker
 * says them in Markdown.
 */
export function pageText(doc: Document): string {
	const root =
		doc.querySelector("main, [role=main]") ??
		(doc.querySelectorAll("article").length === 1 ? doc.querySelector("article") : null) ??
		doc.body;
	let text = "";
	if (root) {
		const copy = root.cloneNode(true) as Element;
		for (const gone of copy.querySelectorAll(
			"script, style, noscript, template, [hidden], [aria-hidden=true]",
		))
			gone.remove();
		// The live page's own rendering, where it has one: its line breaks as a reader sees them.
		const live = root as HTMLElement;
		text =
			root.ownerDocument === doc &&
			doc.defaultView !== null &&
			typeof live.innerText === "string" &&
			live.innerText !== ""
				? live.innerText
				: blockText(copy);
	}
	const title = doc.title.trim();
	const description = doc
		.querySelector('meta[name="description"]')
		?.getAttribute("content")
		?.trim();
	const front = [
		...(title ? [`title: ${JSON.stringify(title)}`] : []),
		...(description ? [`description: ${JSON.stringify(description)}`] : []),
	];
	return `${front.length > 0 ? `---\n${front.join("\n")}\n---\n\n` : ""}${tidy(text)}\n`;
}

/** Runs a tool's call in the page: its answer, or an error the agent reads. */
async function run(
	tool: SiteToolDefinition,
	input: Record<string, unknown>,
	host: SiteToolsHost,
	forms: readonly SiteForm[],
	signal: AbortSignal | undefined,
): Promise<unknown> {
	const doc = host.document ?? document;
	const send = host.fetch ?? fetch;
	const origin = doc.location?.origin ?? new URL(doc.URL).origin;
	const base = basePath(host.path);
	if (tool.name === LIST_PAGES.name) {
		const read = async (path: string) => {
			const response = await send(new URL(path, origin), {
				...(signal ? { signal } : {}),
				headers: { accept: "text/plain, application/xml, */*" },
			});
			return response.ok ? response.text() : undefined;
		};
		const { pages, source } = await readSitePages(read, origin);
		return listPagesAnswer(pages, source, input);
	}
	if (tool.name === GET_PAGE.name) {
		const asked = pageAsked(input, origin, base);
		if (!(asked instanceof URL)) throw new Error(asked.refused);
		const here = new URL(doc.URL);
		// The page the visitor is on: read from what they see.
		if (
			input.path === undefined ||
			(asked.pathname === here.pathname && asked.search === here.search)
		) {
			const { text, truncated } = capped(pageText(doc), PAGE_TEXT_MAX);
			return { url: here.origin + here.pathname + here.search, markdown: text, truncated };
		}
		const response = await send(asked, {
			...(signal ? { signal } : {}),
			headers: { accept: "text/markdown, text/html;q=0.9" },
		});
		if (!response.ok) throw new Error(`the page answered ${response.status}: ${asked.pathname}`);
		const type = response.headers.get("content-type") ?? "";
		const body = await response.text();
		let markdown: string;
		if (/^\s*text\/markdown\b/iu.test(type)) markdown = body;
		else if (/^\s*(text\/html|application\/xhtml\+xml)\b/iu.test(type))
			markdown = pageText(new DOMParser().parseFromString(body, "text/html"));
		else throw new Error(`${asked.pathname} is not a page`);
		const { text, truncated } = capped(markdown, PAGE_TEXT_MAX);
		return { url: response.url || asked.href, markdown: text, truncated };
	}
	const form = forms.find((one) => one.id === tool.form);
	if (!form) throw new Error("this form is not offered");
	const fields = formFieldsOf(form, input);
	if ("refused" in fields) throw new Error(fields.refused);
	const response = await send(new URL(`${base}/f/${form.id}/agent`, origin), {
		method: "POST",
		...(signal ? { signal } : {}),
		headers: { "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify(fields.fields),
	});
	const said = (await response.json().catch(() => null)) as Record<string, unknown> | null;
	if (response.ok && said?.ok === true) return { sent: true, form: form.id, id: said.id ?? null };
	const code = typeof said?.error === "string" ? said.error : `refused_${response.status}`;
	const retry = response.headers.get("retry-after");
	throw new Error(`the form was not sent: ${code}${retry ? `; try again after ${retry} s` : ""}`);
}

/** An error's words, or a refusal's code, as a call's outcome. */
const outcomeOf = (error: unknown): string => {
	const message = error instanceof Error ? error.message : "";
	return /^the form was not sent: ([a-z0-9_]+)/u.exec(message)?.[1] ?? "error";
};

/**
 * The site's tools registered with the page's WebMCP: the read tools and a
 * tool for each form named, each call recorded through `record`. Resolves
 * to the names registered: none where the browser has no WebMCP.
 */
export async function registerSiteTools(host: SiteToolsHost = {}): Promise<string[]> {
	const context = modelContextOf(host.document);
	if (!context || host.signal?.aborted) return [];
	const forms = (host.forms ?? []).filter((form) => formProblem(form) === null);
	const registered: string[] = [];
	for (const tool of siteToolDefinitions(forms)) {
		const registering: ModelContextTool = {
			name: tool.name,
			title: tool.title,
			description: tool.description,
			inputSchema: tool.inputSchema,
			annotations: { readOnlyHint: tool.readOnly, consequentialHint: tool.consequential },
			execute: async (input, options) => {
				const properties = {
					tool: tool.name,
					surface: "webmcp",
					...(tool.form ? { form_id: tool.form } : {}),
				};
				try {
					const answered = await run(tool, input ?? {}, host, forms, options?.signal);
					host.record?.({ ...properties, outcome: "ok" });
					return answered;
				} catch (error) {
					host.record?.({ ...properties, outcome: outcomeOf(error) });
					throw error;
				}
			},
		};
		try {
			await context.registerTool(registering, {
				...(host.exposedTo && host.exposedTo.length > 0 ? { exposedTo: [...host.exposedTo] } : {}),
				...(host.signal ? { signal: host.signal } : {}),
			});
			registered.push(tool.name);
		} catch {
			// A name the page registered already, or a browser that refused it: the rest go on.
		}
	}
	return registered;
}

/** The installed site tools extension. */
export interface SiteTools extends Extension {
	/** The tools registered with the page's WebMCP: none where the browser has none. */
	ready(): Promise<string[]>;
}

/** The site tools extension's name, resolved without importing its implementation. */
export const SiteToolsExtension = "site-tools" as ExtensionToken<SiteTools>;

/**
 * The site's tools for agents in the page, as a client's extension: each
 * call recorded as `tool_called` with the client's `capture`; unregistered
 * when the client disposes it. Nothing where the browser has no WebMCP.
 */
export const siteTools = (options: SiteToolsOptions = {}): SiteTools => {
	const controller = new AbortController();
	let registered: Promise<string[]> = Promise.resolve([]);
	return {
		name: SiteToolsExtension,
		setup: (client: Client) => {
			registered = registerSiteTools({
				...options,
				signal: controller.signal,
				record: (properties) => client.capture(TOOL_CALLED, properties),
			}).catch(() => []);
		},
		ready: () => registered,
		dispose: () => controller.abort(),
	};
};
