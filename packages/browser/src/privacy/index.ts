/*
 * The deployment's privacy notice, for a site to publish as its own (API.md
 * §5.46): written from what the project and the deployment actually do —
 * what is collected, the cookie and when it is set, counting without it
 * before consent, how long each kind of data is kept, who processes it and
 * where, and how erasure works — never from a template the site fills in.
 *
 * `fetchPrivacyNotice` asks for it (`GET /v0/privacy/notice`, public, by the
 * project's token); `noticeHtml` renders its sections into a page's own
 * markup, so the site's styles apply. Safe on a server: a page rendered
 * there, or at build time, carries the notice as the deployment says it then.
 */

/** One section of the notice: its paragraphs in Markdown, a list one `- ` item a line. */
export interface PrivacySection {
	readonly id: string;
	readonly heading: string;
	readonly paragraphs: readonly string[];
}

/** A value as JSON carries it: what a server rendering a page can hand to it as it is. */
export type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [key: string]: JsonValue };

/** The notice as `format=json` gives it: its sections, and the facts they are written from. */
export interface PrivacyNotice {
	readonly title: string;
	readonly project: { readonly id: string; readonly name: string };
	readonly sections: readonly PrivacySection[];
	readonly facts: { readonly [key: string]: JsonValue };
}

export type PrivacyNoticeFormat = "json" | "html" | "markdown";

export interface PrivacyNoticeOptions {
	/** The deployment's origin, such as `https://plovent.example.com`. */
	host: string;
	/** The project's public token: whose notice. */
	projectToken: string;
	/** The `fetch` to ask with: the global one by default. */
	fetch?: typeof fetch | undefined;
	/** Give up after this long, in milliseconds. Default 5000. */
	timeoutMs?: number | undefined;
}

/** A notice that could not be had: the deployment's answer, or why there was none. */
export class PrivacyNoticeError extends Error {
	readonly status: number | undefined;
	constructor(message: string, status?: number, options?: ErrorOptions) {
		super(message, options);
		this.name = "PrivacyNoticeError";
		this.status = status;
	}
}

/** Where the notice is: as a standalone page with `format: "html"`, the one a banner can link to. */
export function privacyNoticeUrl(
	options: Pick<PrivacyNoticeOptions, "host" | "projectToken">,
	format: PrivacyNoticeFormat = "html",
): string {
	const url = new URL("/v0/privacy/notice", options.host.replace(/\/+$/u, ""));
	url.searchParams.set("token", options.projectToken);
	url.searchParams.set("format", format);
	return url.toString();
}

/** The notice as JSON: its sections and their facts. */
export function fetchPrivacyNotice(
	options: PrivacyNoticeOptions & { format?: "json" },
): Promise<PrivacyNotice>;
/** The notice as a standalone page of HTML, or as Markdown. */
export function fetchPrivacyNotice(
	options: PrivacyNoticeOptions & { format: "html" | "markdown" },
): Promise<string>;
export async function fetchPrivacyNotice(
	options: PrivacyNoticeOptions & { format?: PrivacyNoticeFormat },
): Promise<PrivacyNotice | string> {
	const format = options.format ?? "json";
	const ask = options.fetch ?? globalThis.fetch;
	const origin = options.host.replace(/\/+$/u, "");
	if (typeof ask !== "function") {
		throw new PrivacyNoticeError("No fetch to ask for the privacy notice with");
	}
	let response: Response;
	try {
		response = await ask(privacyNoticeUrl(options, format), {
			headers: { accept: format === "json" ? "application/json" : "text/*" },
			signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
		});
	} catch (error) {
		throw new PrivacyNoticeError(
			`The privacy notice could not be fetched from ${origin}: ${(error as Error)?.message ?? String(error)}`,
			undefined,
			{ cause: error },
		);
	}
	if (response.status === 404) {
		throw new PrivacyNoticeError(
			`The deployment at ${origin} has no project with the token ${options.projectToken}: check the site's project token, or add the project to the deployment`,
			404,
		);
	}
	if (!response.ok) {
		throw new PrivacyNoticeError(
			`The deployment at ${origin} answered ${response.status} for the privacy notice`,
			response.status,
		);
	}
	if (format !== "json") {
		return response.text();
	}
	const notice = (await response.json()) as Partial<PrivacyNotice> | null;
	if (!notice || !Array.isArray(notice.sections) || typeof notice.title !== "string") {
		throw new PrivacyNoticeError("The privacy notice the deployment gave has no sections");
	}
	return notice as PrivacyNotice;
}

const escape = (text: string): string =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The notice's own Markdown, inline, as the deployment writes it: `code`,
 * **strong** and [links](…) to an http(s) page or a mailto address, such as
 * whoever runs the site's contact; the rest escaped.
 */
const inline = (text: string): string =>
	escape(text)
		.replace(/`([^`]+)`/g, "<code>$1</code>")
		.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
		.replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/g, '<a href="$2">$1</a>');

/** A paragraph's markup: a list where it is one `- ` item a line, else a paragraph. */
export function paragraphHtml(paragraph: string): string {
	return paragraph.startsWith("- ")
		? `<ul>${paragraph
				.split("\n")
				.map((item) => `<li>${inline(item.replace(/^- /, ""))}</li>`)
				.join("")}</ul>`
		: `<p>${inline(paragraph)}</p>`;
}

export interface NoticeHtmlOptions {
	/** The sections' heading level. Default 2, under the page's own `<h1>`. */
	headingLevel?: 2 | 3 | 4 | undefined;
	/** The notice's title as an `<h1>` first. Default false: the page has its own. */
	title?: boolean | undefined;
}

/**
 * The notice's sections as HTML for a page's own markup: each a `<section>`
 * with its id, a heading, and its paragraphs and lists, escaped as the
 * deployment's own page escapes them.
 */
export function noticeHtml(notice: PrivacyNotice, options: NoticeHtmlOptions = {}): string {
	const level = options.headingLevel ?? 2;
	const sections = notice.sections
		.map(
			(section) =>
				`<section id="${escape(section.id)}"><h${level}>${escape(section.heading)}</h${level}>${section.paragraphs.map(paragraphHtml).join("")}</section>`,
		)
		.join("");
	return options.title ? `<h1>${escape(notice.title)}</h1>${sections}` : sections;
}
