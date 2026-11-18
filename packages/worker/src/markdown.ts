/**
 * Markdown versions of a site's pages (the internal plan's G1): the
 * page's own HTML, as the site rendered it, turned into Markdown here, in
 * the site's Worker, for an agent that asks for it. **Derived only**: there
 * is no agent-only copy, nothing an agent reads that a person's page does
 * not say, as Google and Bing reportedly treat a separate page for bots as
 * cloaking.
 *
 * - **By negotiation**: a request whose `Accept` prefers `text/markdown` to
 *   `text/html` (`prefersMarkdown`) is answered Markdown at the page's own
 *   URL, `Vary: Accept` saying the URL answers both; a person's page is
 *   unchanged but for that `Vary` and a `Link` naming the Markdown.
 * - **At `<path>.md`** (`markdownSourcePath`), the llms.txt convention
 *   (llmstxt.org: `page.md`, `page.html.md`, `index.md` for a directory),
 *   where the Worker's own fetch handler is wrapped (`serveForAgents`, in
 *   `index.ts`): a framework's middleware runs after its router, which
 *   cannot be asked for another path. Marked `X-Robots-Tag: noindex`, and
 *   `Link: rel="canonical"` to the HTML, so no search engine indexes a copy.
 *
 * The Markdown is what Cloudflare's own converter (Markdown for Agents,
 * developers.cloudflare.com/fundamentals/reference/markdown-for-agents/,
 * read 2026-11-18) gives, as far as its documentation says: YAML
 * frontmatter of the page's title, description and image where its meta
 * tags say them; its body with the navigation, header, footer, scripts and
 * styles left out (a page's `<main>` alone, where it has one); its JSON-LD
 * as one fenced `json` block at the end; at most 6 MiB of HTML read, past
 * which the HTML is served as it was. Cloudflare's converter is the zone's
 * setting, Pro and up: it says nothing of responses a Worker makes, which
 * is why this one is the Worker's own, and works on the Free plan.
 *
 * `Content-Signal` (contentsignals.org) is set on each Markdown response
 * the page did not set one on: `search=yes, ai-input=yes, ai-train=no`
 * unless the site says (`DEFAULT_CONTENT_SIGNAL`), where Cloudflare's
 * converter's default is `ai-train=yes, search=yes, ai-input=yes`: a page
 * asked for by an agent may be used to answer a person and to index it,
 * and is not given away for training unless the site says it may be.
 *
 * Read by `HTMLRewriter`, as the page streams past; nothing where the
 * runtime has none.
 */

/** A Markdown response's type, as Cloudflare's converter answers. */
export const MARKDOWN_TYPE = "text/markdown; charset=utf-8";

/** What a page is used for unless the site says: searched and answered with, never trained on. */
export const DEFAULT_CONTENT_SIGNAL = "search=yes, ai-input=yes, ai-train=no";

/** The most HTML read for one page's Markdown: Cloudflare's converter's limit, 6 MiB. */
export const MARKDOWN_MAX_BYTES = 6 * 1024 * 1024;

/** The header a `.md` request's page is asked with: the page was asked for at `<path>.md`. */
export const MARKDOWN_PATH_HEADER = "x-plovent-markdown";

/** Markdown versions of the site's pages (`WorkerOptions.markdown`). */
export interface MarkdownOptions {
	/** Markdown at a page's own URL for an `Accept` preferring it. Default on. */
	negotiate?: boolean | undefined;
	/** Markdown at `<path>.md`, where the fetch handler is wrapped (`serveForAgents`). Default on. */
	paths?: boolean | undefined;
	/**
	 * The `Content-Signal` each Markdown response carries where the page set
	 * none: `DEFAULT_CONTENT_SIGNAL` unless given; `false` sets none.
	 */
	contentSignal?: string | false | undefined;
	/** The most HTML read for a page, in bytes: `MARKDOWN_MAX_BYTES` unless given. */
	maxBytes?: number | undefined;
}

/** The settings as used: undefined where Markdown is off. */
export interface MarkdownSettings {
	negotiate: boolean;
	paths: boolean;
	contentSignal: string | undefined;
	maxBytes: number;
}

/** A signal's parts, as contentsignals.org writes them: `name=yes` or `name=no`, comma-separated. */
const SIGNAL =
	/^\s*[a-z][a-z-]{0,31}\s*=\s*(?:yes|no)\s*(?:,\s*[a-z][a-z-]{0,31}\s*=\s*(?:yes|no)\s*)*$/iu;

/** `WorkerOptions.markdown` as used: on unless `false`, each part on unless said. */
export function markdownSettingsOf(
	given: boolean | MarkdownOptions | undefined,
): MarkdownSettings | undefined {
	if (given === false) return undefined;
	const options = typeof given === "object" ? given : {};
	const negotiate = options.negotiate !== false;
	const paths = options.paths !== false;
	if (!negotiate && !paths) return undefined;
	const said = options.contentSignal;
	const contentSignal =
		said === false
			? undefined
			: said !== undefined && SIGNAL.test(said)
				? said.trim()
				: DEFAULT_CONTENT_SIGNAL;
	const max = options.maxBytes;
	return {
		negotiate,
		paths,
		contentSignal,
		maxBytes:
			typeof max === "number" && Number.isFinite(max) && max > 0
				? Math.min(Math.floor(max), MARKDOWN_MAX_BYTES)
				: MARKDOWN_MAX_BYTES,
	};
}

/**
 * Whether an `Accept` header prefers Markdown to HTML: `text/markdown`
 * named with a quality above 0, and none lower than HTML's. A tie is
 * Markdown's, as Cloudflare converts wherever `text/markdown` is "one of the
 * options", so `text/markdown, text/html` is Markdown and
 * `text/html, text/markdown;q=0.5` is HTML. No browser names it.
 */
export function prefersMarkdown(accept: string | null | undefined): boolean {
	if (!accept) return false;
	let markdown = -1;
	let html = -1;
	for (const part of accept.split(",")) {
		const [type = "", ...parameters] = part.split(";").map((piece) => piece.trim().toLowerCase());
		let quality = 1;
		for (const parameter of parameters) {
			const said = /^q\s*=\s*([0-9.]+)$/u.exec(parameter)?.[1];
			if (said !== undefined) quality = Number(said);
		}
		if (!Number.isFinite(quality) || quality < 0) quality = 0;
		if (type === "text/markdown" || type === "text/x-markdown")
			markdown = Math.max(markdown, quality);
		else if (type === "text/html" || type === "application/xhtml+xml")
			html = Math.max(html, quality);
	}
	return markdown > 0 && markdown >= html;
}

/**
 * The page a `.md` path is the Markdown of, as llmstxt.org names them:
 * `/pricing.md` is `/pricing`, `/guide.html.md` `/guide.html`, `/index.md`
 * `/` and `/docs/index.md` `/docs/`. Undefined for any other path.
 */
export function markdownSourcePath(pathname: string): string | undefined {
	if (!pathname.endsWith(".md")) return undefined;
	const page = pathname.slice(0, -3);
	if (page === "" || page.endsWith("/")) return undefined;
	if (page === "/index") return "/";
	if (page.endsWith("/index")) return page.slice(0, -"index".length);
	return page;
}

/** The `.md` path of a page's: `markdownSourcePath`'s inverse. */
export function markdownPathOf(pathname: string): string {
	if (pathname === "" || pathname.endsWith("/")) return `${pathname || "/"}index.md`;
	return `${pathname}.md`;
}

/**
 * A `.md` request as its page's: the page's URL, asked for Markdown, and
 * marked as asked at `.md` (`MARKDOWN_PATH_HEADER`), so that what answers it
 * says `noindex`. Undefined for any other request.
 */
export function markdownRequest(request: Request): Request | undefined {
	if (request.method !== "GET" && request.method !== "HEAD") return undefined;
	const url = new URL(request.url);
	const page = markdownSourcePath(url.pathname);
	if (page === undefined) return undefined;
	url.pathname = page;
	const asked = new Request(url.href, request);
	asked.headers.set("accept", "text/markdown, text/html;q=0.9");
	asked.headers.set(MARKDOWN_PATH_HEADER, "path");
	return asked;
}

/** Whether a response is a page whose Markdown may be made: a 200 with HTML. */
export function convertible(response: Response): boolean {
	return (
		response.status === 200 &&
		/^\s*(text\/html|application\/xhtml\+xml)\b/iu.test(response.headers.get("content-type") ?? "")
	);
}

/** Whether a response is Markdown. */
export const isMarkdown = (response: Response): boolean =>
	/^\s*text\/markdown\b/iu.test(response.headers.get("content-type") ?? "");

/** `Vary` with `Accept` among its names, once. */
export function withVaryAccept(headers: Headers): void {
	const vary = headers.get("vary");
	if (!vary) headers.set("vary", "Accept");
	else if (!vary.split(",").some((name) => ["accept", "*"].includes(name.trim().toLowerCase()))) {
		headers.set("vary", `${vary}, Accept`);
	}
}

// ---------------------------------------------------------------------------
// HTML to Markdown

const ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	laquo: "«",
	raquo: "»",
	middot: "·",
	bull: "•",
	copy: "©",
	reg: "®",
	trade: "™",
	times: "×",
	euro: "€",
	pound: "£",
	yen: "¥",
	cent: "¢",
	deg: "°",
	larr: "←",
	rarr: "→",
	shy: "",
	zwj: "‍",
	zwnj: "‌",
};

/** Text with its character references decoded, as the page's reader would see it. */
export function decodeEntities(raw: string): string {
	return raw.replace(
		/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});/giu,
		(whole, name: string) => {
			if (name.startsWith("#")) {
				const code = /^#x/iu.test(name)
					? Number.parseInt(name.slice(2), 16)
					: Number.parseInt(name.slice(1), 10);
				return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
					? String.fromCodePoint(code)
					: whole;
			}
			return ENTITIES[name] ?? ENTITIES[name.toLowerCase()] ?? whole;
		},
	);
}

/** What no reader of the page's text reads: its code, media, forms and chrome. Left out with all they hold. */
const LEFT_OUT = new Set([
	"script",
	"style",
	"noscript",
	"template",
	"svg",
	"math",
	"iframe",
	"object",
	"embed",
	"canvas",
	"video",
	"audio",
	"map",
	"nav",
	"form",
	"button",
	"select",
	"textarea",
	"dialog",
	"head",
]);

/** Left out outside a `<main>` or `<article>`: the site's own header, footer and sidebars. */
const CHROME = new Set(["header", "footer", "aside"]);

/** Elements with no end tag, whose end is never heard. */
const VOID = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);

/** A paragraph's elements, a blank line before and after. */
const PARAGRAPHS = new Set(["p", "figure", "address", "details", "dl"]);

/** Elements on lines of their own. */
const LINES = new Set([
	"div",
	"section",
	"article",
	"main",
	"header",
	"footer",
	"aside",
	"figcaption",
	"summary",
	"dt",
	"dd",
	"caption",
]);

/** A cell's mark, between a row's cells while it is read: no page's text holds it. */
const CELL = "\u0000";

/** A page's Markdown, as `htmlToMarkdown` reads it. */
export interface PageMarkdown {
	markdown: string;
	/** The page's own `rel=canonical`, absolute; null where it names none. */
	canonical: string | null;
}

/** A string as YAML reads it: JSON's double-quoted form, which YAML takes as its own. */
const yaml = (value: string) => JSON.stringify(value);

/** Text as one line, its whitespace collapsed. */
const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();

/** An `href` or `src` made absolute against the page, or null where it leads nowhere a reader can go. */
function absolute(raw: string | null, base: string): string | null {
	const value = raw?.trim();
	if (!value || value.startsWith("#")) return null;
	try {
		const url = new URL(decodeEntities(value), base);
		if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "mailto:")
			return null;
		return url.href;
	} catch {
		return null;
	}
}

/** A URL inside Markdown's parentheses: its spaces and parentheses escaped. */
const markdownUrl = (url: string) =>
	url.replace(/ /gu, "%20").replace(/\(/gu, "%28").replace(/\)/gu, "%29");

/**
 * Builds a page's Markdown from what `HTMLRewriter` hears, in the order it
 * hears it: each element's start, its text, its end. What it emits is kept
 * as parts, so that a link's or heading's text, once whole, is rewritten in
 * place.
 */
class Writer {
	readonly parts: string[] = [];
	/** Depth inside elements left out with all they hold. */
	private skipped = 0;
	/** Depth inside `<main>` or `<article>`, where a header and footer are the content's. */
	private content = 0;
	private pre = 0;
	private inHead = false;
	private readonly lists: Array<{ ordered: boolean; n: number }> = [];
	private readonly tables: Array<{ row: number | null; rows: number; header: number }> = [];
	/** The page's first `<main>`: its parts' span, once closed. */
	private main: { from: number; to: number | null } | null = null;
	private textBuffer = "";
	private title: string | null = null;
	private titling = false;
	private titleText = "";
	private ld: string[] | null = null;
	private readonly lds: string[] = [];
	private readonly meta = new Map<string, string>();
	canonical: string | null = null;

	private readonly base: string;

	constructor(base: string) {
		this.base = base;
	}

	private last(): string {
		for (let i = this.parts.length - 1; i >= 0; i--) {
			const part = this.parts[i] as string;
			if (part !== "") return part.at(-1) as string;
		}
		return "\n";
	}

	private push(text: string): void {
		this.parts.push(text);
	}

	/** The parts from `from` on, joined, taken out. */
	private take(from: number): string {
		return this.parts.splice(from).join("");
	}

	/** What to do at the element being opened's end: one handler, as an element keeps only its last. */
	private ends: Array<() => void> = [];

	element(element: Element): void {
		this.ends = [];
		this.open(element);
		const ends = this.ends;
		if (ends.length === 0 || VOID.has(element.tagName.toLowerCase())) return;
		try {
			element.onEndTag(() => {
				for (let i = ends.length - 1; i >= 0; i--) (ends[i] as () => void)();
			});
		} catch {
			// an element with no end tag: nothing to finish
		}
	}

	private open(element: Element): void {
		const tag = element.tagName.toLowerCase();
		if (tag === "head") {
			this.inHead = true;
			this.onEnd(element, () => {
				this.inHead = false;
			});
		}
		if (tag === "body") this.inHead = false;
		if (tag === "meta") return this.metaOf(element);
		if (tag === "link") {
			const rel = (element.getAttribute("rel") ?? "").toLowerCase().split(/\s+/u);
			if (rel.includes("canonical") && this.canonical === null) {
				this.canonical = absolute(element.getAttribute("href"), this.base);
			}
			return;
		}
		if (tag === "title" && this.inHead && this.skipped === 0 && this.title === null) {
			this.titling = true;
			this.titleText = "";
			this.onEnd(element, () => {
				this.titling = false;
				this.title = oneLine(decodeEntities(this.titleText)) || null;
			});
			return;
		}
		if (
			tag === "script" &&
			(element.getAttribute("type") ?? "").trim().toLowerCase() === "application/ld+json"
		) {
			const kept: string[] = [];
			this.ld = kept;
			this.skipped += 1;
			this.onEnd(element, () => {
				this.skipped -= 1;
				this.ld = null;
				const text = kept.join("").trim();
				if (text) this.lds.push(text);
			});
			return;
		}
		if (this.skipped > 0 || tag === "head") return;
		const hidden =
			element.hasAttribute("hidden") ||
			(element.getAttribute("aria-hidden") ?? "").trim().toLowerCase() === "true";
		if (
			(LEFT_OUT.has(tag) && tag !== "head") ||
			(CHROME.has(tag) && this.content === 0) ||
			(hidden && !VOID.has(tag))
		) {
			this.skipped += 1;
			this.onEnd(element, () => {
				this.skipped -= 1;
			});
			return;
		}
		if (this.inHead) return;
		this.flushText();
		if (tag === "main" || (element.getAttribute("role") ?? "").toLowerCase() === "main") {
			if (this.main === null) {
				const span: { from: number; to: number | null } = { from: this.parts.length, to: null };
				this.main = span;
				this.onEnd(element, () => {
					this.flushText();
					span.to = this.parts.length;
				});
			}
		}
		if (tag === "main" || tag === "article") {
			this.content += 1;
			this.onEnd(element, () => {
				this.content -= 1;
			});
		}
		if (/^h[1-6]$/u.test(tag)) {
			const from = this.parts.length;
			this.push("");
			this.onEnd(element, () => {
				this.flushText();
				const text = oneLine(this.take(from));
				if (text) this.push(`\n\n${"#".repeat(Number(tag[1]))} ${text}\n\n`);
			});
			return;
		}
		if (tag === "a") {
			const href = absolute(element.getAttribute("href"), this.base);
			const from = this.parts.length;
			this.onEnd(element, () => {
				this.flushText();
				const inner = this.take(from);
				const text = oneLine(inner);
				if (!text) return;
				this.push(href ? `[${text.replace(/[[\]]/gu, "\\$&")}](${markdownUrl(href)})` : text);
			});
			return;
		}
		if (tag === "img") {
			const alt = oneLine(decodeEntities(element.getAttribute("alt") ?? ""));
			const src = absolute(element.getAttribute("src"), this.base);
			if (alt && src) this.push(`![${alt.replace(/[[\]]/gu, "\\$&")}](${markdownUrl(src)})`);
			else if (alt) this.push(alt);
			return;
		}
		if (tag === "br") return this.push("\n");
		if (tag === "hr") return this.push("\n\n---\n\n");
		if (tag === "pre") {
			const language = /(?:^|\s)(?:language|lang)-([\w+-]{1,30})/u.exec(
				element.getAttribute("class") ?? "",
			)?.[1];
			this.push(`\n\n\`\`\`${language ?? ""}\n`);
			this.pre += 1;
			this.onEnd(element, () => {
				this.flushText();
				this.pre -= 1;
				this.push("\n```\n\n");
			});
			return;
		}
		if (tag === "code" && this.pre === 0) {
			const from = this.parts.length;
			this.onEnd(element, () => {
				this.flushText();
				const text = this.take(from).replace(/\s+/gu, " ");
				if (text.trim()) this.push(text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``);
			});
			return;
		}
		if (tag === "blockquote") {
			const from = this.parts.length;
			this.onEnd(element, () => {
				this.flushText();
				const text = this.take(from)
					.replace(/\n{3,}/gu, "\n\n")
					.trim();
				if (text)
					this.push(
						`\n\n${text
							.split("\n")
							.map((line) => `> ${line}`.trimEnd())
							.join("\n")}\n\n`,
					);
			});
			return;
		}
		if (tag === "ul" || tag === "ol") {
			const list = {
				ordered: tag === "ol",
				n: Number(element.getAttribute("start") ?? 1) - 1 || 0,
			};
			if (this.lists.length === 0) this.push("\n");
			this.lists.push(list);
			this.onEnd(element, () => {
				this.flushText();
				const at = this.lists.lastIndexOf(list);
				if (at >= 0) this.lists.splice(at);
				// A list inside another's item goes on with the outer list.
				this.push(this.lists.length > 0 ? "\n" : "\n\n");
			});
			return;
		}
		if (tag === "li") {
			const list = this.lists.at(-1);
			const indent = "  ".repeat(Math.max(0, this.lists.length - 1));
			const marker = list?.ordered ? `${(list.n += 1)}. ` : "- ";
			this.push(`\n${indent}${marker}`);
			return;
		}
		if (tag === "table") {
			const table = { row: null as number | null, rows: 0, header: 0 };
			this.tables.push(table);
			this.push("\n\n");
			this.onEnd(element, () => {
				this.flushText();
				this.endRow(table);
				const at = this.tables.lastIndexOf(table);
				if (at >= 0) this.tables.splice(at);
				this.push("\n\n");
			});
			return;
		}
		if (tag === "tr") {
			const table = this.tables.at(-1);
			if (!table) return;
			this.endRow(table);
			table.row = this.parts.length;
			return;
		}
		if (tag === "td" || tag === "th") {
			const table = this.tables.at(-1);
			if (!table || table.row === null) return;
			this.push(CELL);
			return;
		}
		if (PARAGRAPHS.has(tag)) {
			this.push("\n\n");
			this.onEnd(element, () => {
				this.flushText();
				this.push("\n\n");
			});
			return;
		}
		if (LINES.has(tag)) {
			this.push("\n");
			this.onEnd(element, () => {
				this.flushText();
				this.push("\n");
			});
		}
	}

	/** A table's row, once its last cell is read: one line, `| a | b |`, the first followed by its rule. */
	private endRow(table: { row: number | null; rows: number; header: number }): void {
		if (table.row === null) return;
		const cells = this.take(table.row)
			.split(CELL)
			.slice(1)
			.map((cell) => oneLine(cell).replace(/\|/gu, "\\|"));
		table.row = null;
		if (cells.length === 0) return;
		this.push(`\n| ${cells.join(" | ")} |`);
		if (table.rows === 0) {
			table.header = cells.length;
			this.push(`\n|${" --- |".repeat(cells.length)}`);
		}
		table.rows += 1;
	}

	private metaOf(element: Element): void {
		const name = (element.getAttribute("name") ?? element.getAttribute("property") ?? "")
			.trim()
			.toLowerCase();
		const content = element.getAttribute("content");
		if (!name || content === null) return;
		if (!this.meta.has(name)) this.meta.set(name, oneLine(decodeEntities(content)));
	}

	private onEnd(_element: Element, done: () => void): void {
		this.ends.push(done);
	}

	text(chunk: Text): void {
		if (this.ld) {
			this.ld.push(chunk.text);
			return;
		}
		if (this.titling) {
			this.titleText += chunk.text;
			return;
		}
		if (this.skipped > 0 || this.inHead) return;
		this.textBuffer += chunk.text;
		if (chunk.lastInTextNode) this.flushText();
	}

	/** The text heard since the last element, decoded and, outside `<pre>`, its whitespace collapsed. */
	private flushText(): void {
		if (this.textBuffer === "") return;
		const raw = decodeEntities(this.textBuffer);
		this.textBuffer = "";
		if (this.pre > 0) {
			this.push(raw);
			return;
		}
		let text = raw.replace(/\s+/gu, " ");
		if (/\s$/u.test(this.last()) || this.last() === CELL) text = text.trimStart();
		if (text) this.push(text);
	}

	/** The page's Markdown, whole. */
	finish(): string {
		this.flushText();
		for (const table of this.tables) this.endRow(table);
		const main = this.main;
		const body =
			main && main.to !== null && this.parts.slice(main.from, main.to).join("").trim() !== ""
				? this.parts.slice(main.from, main.to).join("")
				: this.parts.join("");
		const cleaned = body
			.split("\n")
			.map((line) => line.replace(/[ \t]+$/u, ""))
			.join("\n")
			.replace(/\n{3,}/gu, "\n\n")
			.trim();
		const title = this.meta.get("title") || this.meta.get("og:title") || this.title;
		const description = this.meta.get("description") || this.meta.get("og:description");
		const imageSaid = this.meta.get("og:image");
		const image = imageSaid ? absolute(imageSaid, this.base) : null;
		const front = [
			...(title ? [`title: ${yaml(title)}`] : []),
			...(description ? [`description: ${yaml(description)}`] : []),
			...(image ? [`image: ${yaml(image)}`] : []),
		];
		const pieces = [
			...(front.length > 0 ? [`---\n${front.join("\n")}\n---`] : []),
			...(cleaned ? [cleaned] : []),
			...this.lds.map((ld) => `\`\`\`json\n${ld}\n\`\`\``),
		];
		return `${pieces.join("\n\n")}\n`;
	}
}

/**
 * A page's HTML as Markdown (above), read as it streams past: at most
 * `maxBytes` of it, past which null, as is a runtime without `HTMLRewriter`.
 * `base` is the page's URL, which its links and images are made absolute
 * against.
 */
export async function htmlToMarkdown(
	html: Response,
	base: string,
	maxBytes: number = MARKDOWN_MAX_BYTES,
): Promise<PageMarkdown | null> {
	const Rewriter = (globalThis as { HTMLRewriter?: typeof HTMLRewriter }).HTMLRewriter;
	if (!Rewriter || !html.body) return null;
	const writer = new Writer(base);
	const transformed = new Rewriter()
		.on("*", { element: (element) => writer.element(element) })
		.onDocument({ text: (chunk) => writer.text(chunk) })
		.transform(new Response(html.body, { headers: { "content-type": "text/html" } }));
	const reader = (transformed.body as ReadableStream<Uint8Array>).getReader();
	let read = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		read += value.byteLength;
		if (read > maxBytes) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
	}
	return { markdown: writer.finish(), canonical: writer.canonical };
}

/** How a Markdown response came to be asked for. */
export type MarkdownAsked = "negotiated" | "path";

/**
 * The page's Markdown as its response, with the page's own headers but for
 * what described its HTML's bytes, as Cloudflare's converter keeps them:
 * `Content-Type: text/markdown`, `Vary: Accept`, `Link` to the HTML as
 * canonical and as its alternate, `Content-Signal` where the page set none,
 * and at `.md` (`asked: "path"`) `X-Robots-Tag: noindex`. Null where the
 * page is not one (`convertible`), is past `maxBytes`, or the runtime has
 * no `HTMLRewriter`: the page is then served as HTML, from `response`,
 * which is left unread.
 */
export async function markdownResponse(
	response: Response,
	page: string,
	asked: MarkdownAsked,
	settings: MarkdownSettings,
): Promise<{ response: Response; read: PageMarkdown } | { response: Response; read: null }> {
	if (!convertible(response) || typeof HTMLRewriter === "undefined" || !response.body) {
		return { response, read: null };
	}
	// What is served where the Markdown cannot be made: the page, as it was.
	const kept = response.clone();
	let read: PageMarkdown | null = null;
	try {
		read = await htmlToMarkdown(response, page, settings.maxBytes);
	} catch {
		read = null;
	}
	if (!read) return { response: kept, read: null };
	kept.body?.cancel().catch(() => undefined);
	const headers = new Headers(response.headers);
	for (const name of [
		"content-length",
		"content-encoding",
		"content-range",
		"transfer-encoding",
		"etag",
		"last-modified",
	]) {
		headers.delete(name);
	}
	headers.set("content-type", MARKDOWN_TYPE);
	withVaryAccept(headers);
	const canonical = read.canonical ?? page;
	headers.append("link", `<${canonical}>; rel="canonical"`);
	headers.append("link", `<${page}>; rel="alternate"; type="text/html"`);
	if (settings.contentSignal && !headers.has("content-signal")) {
		headers.set("content-signal", settings.contentSignal);
	}
	if (asked === "path") headers.set("x-robots-tag", "noindex");
	return {
		response: new Response(read.markdown, {
			status: 200,
			statusText: response.statusText,
			headers,
		}),
		read,
	};
}
