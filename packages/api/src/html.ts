/**
 * The HTML a survey may hold, cleaned as PostHog cleans it: `nh3.clean` with
 * the lists of `nh3_clean_with_allow_list` (`products/surveys/backend/api/
 * survey.py:3851-3995` at `6e7cc9f`), applied where `nh3.is_html` finds a
 * tag, a comment or a doctype. nh3 binds ammonia, whose cleaning is ported
 * here (`Builder::clean_dom` in ammonia 4) onto parse5, which parses and
 * writes HTML by the same standard as ammonia's html5ever:
 *
 * - the text is parsed as the children of a `<div>`;
 * - `<script>` and `<style>` go with what is in them, comments and doctypes
 *   go, and any element not listed, or not HTML's own (SVG, MathML), goes
 *   while what is in it stays;
 * - an element keeps only the attributes listed for every element or for
 *   it, and a link only of a scheme ammonia allows, or relative;
 * - every link gets `rel="noopener"`.
 */

import {
	type DefaultTreeAdapterMap,
	defaultTreeAdapter,
	html,
	parseFragment,
	serialize,
	Tokenizer,
} from "parse5";

type Node = DefaultTreeAdapterMap["childNode"];
type Parent = DefaultTreeAdapterMap["parentNode"];
type Element = DefaultTreeAdapterMap["element"];

/** The tags kept: PostHog's list. */
const TAGS = new Set([
	"a",
	"abbr",
	"acronym",
	"area",
	"article",
	"aside",
	"b",
	"bdi",
	"bdo",
	"blockquote",
	"br",
	"caption",
	"center",
	"cite",
	"code",
	"col",
	"colgroup",
	"data",
	"dd",
	"del",
	"details",
	"dfn",
	"div",
	"dl",
	"dt",
	"em",
	"figcaption",
	"figure",
	"footer",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hgroup",
	"hr",
	"i",
	"img",
	"ins",
	"kbd",
	"li",
	"map",
	"mark",
	"nav",
	"ol",
	"p",
	"pre",
	"q",
	"rp",
	"rt",
	"rtc",
	"ruby",
	"s",
	"samp",
	"small",
	"span",
	"strike",
	"strong",
	"sub",
	"summary",
	"sup",
	"table",
	"tbody",
	"td",
	"th",
	"thead",
	"time",
	"tr",
	"tt",
	"u",
	"ul",
	"var",
	"wbr",
]);

/** Attributes any kept element keeps. */
const GENERIC_ATTRIBUTES = new Set(["style", "lang", "title", "width", "height"]);

const CELL = [
	"abbr",
	"align",
	"axis",
	"bgcolor",
	"char",
	"charoff",
	"colspan",
	"headers",
	"height",
	"nowrap",
	"rowspan",
	"scope",
	"valign",
	"width",
];
const SECTION = ["align", "char", "charoff", "valign"];

/** Attributes only these elements keep: PostHog's list, mostly ammonia's own. */
const TAG_ATTRIBUTES: Record<string, ReadonlySet<string>> = {
	a: new Set(["href", "hreflang", "target"]),
	bdo: new Set(["dir"]),
	blockquote: new Set(["cite"]),
	col: new Set(["align", "char", "charoff", "span"]),
	colgroup: new Set(["align", "char", "charoff", "span"]),
	del: new Set(["cite", "datetime"]),
	hr: new Set(["align", "size", "width"]),
	img: new Set(["align", "alt", "height", "src", "width"]),
	ins: new Set(["cite", "datetime"]),
	ol: new Set(["start", "type"]),
	q: new Set(["cite"]),
	table: new Set([
		"align",
		"bgcolor",
		"border",
		"cellpadding",
		"cellspacing",
		"frame",
		"rules",
		"summary",
		"width",
	]),
	tbody: new Set(SECTION),
	td: new Set(CELL),
	tfoot: new Set(SECTION),
	th: new Set(CELL),
	thead: new Set(SECTION),
	tr: new Set(["align", "bgcolor", "char", "charoff", "valign"]),
};

/** Elements that go with everything in them: ammonia's `clean_content_tags`. */
const CLEAN_CONTENT = new Set(["script", "style"]);

/** The schemes a link may have: ammonia's default `url_schemes`. */
const URL_SCHEMES = new Set([
	"bitcoin",
	"ftp",
	"ftps",
	"geo",
	"http",
	"https",
	"im",
	"irc",
	"ircs",
	"magnet",
	"mailto",
	"mms",
	"mx",
	"news",
	"nntp",
	"openpgp4fpr",
	"sip",
	"sms",
	"smsto",
	"ssh",
	"tel",
	"url",
	"webcal",
	"wtai",
	"xmpp",
]);

/** ammonia's `is_url_attr`: the attributes that hold a link. */
function isUrlAttribute(element: string, attribute: string): boolean {
	return (
		attribute === "href" ||
		attribute === "src" ||
		(element === "form" && attribute === "action") ||
		(element === "object" && attribute === "data") ||
		((element === "button" || element === "input") && attribute === "formaction") ||
		(element === "a" && attribute === "ping") ||
		(element === "video" && attribute === "poster")
	);
}

/**
 * Whether a link is kept: one with a scheme, only if the standard's URL
 * parser reads it and the scheme is allowed; one without, which is relative,
 * always (ammonia's `UrlRelative::PassThrough`).
 */
function urlKept(value: string): boolean {
	// The URL standard's first steps: no surrounding control characters or spaces, no tabs or breaks.
	// oxlint-disable-next-line no-control-regex -- the characters the standard strips
	const input = value.replace(/^[\u0000- ]+|[\u0000- ]+$/g, "").replace(/[\t\n\r]/g, "");
	const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(input);
	if (!scheme) return true;
	try {
		return URL_SCHEMES.has(new URL(input).protocol.slice(0, -1));
	} catch {
		return false;
	}
}

const isElement = (node: Node): node is Element => defaultTreeAdapter.isElementNode(node);

/** An element's copy, without its children, with only the attributes it keeps. */
function keptElement(element: Element): Element {
	const name = element.tagName;
	const attrs = element.attrs.filter((attr) => {
		if (attr.namespace) return false;
		const listed =
			GENERIC_ATTRIBUTES.has(attr.name) || TAG_ATTRIBUTES[name]?.has(attr.name) === true;
		if (!listed) return false;
		return !isUrlAttribute(name, attr.name) || urlKept(attr.value);
	});
	if (name === "a") attrs.push({ name: "rel", value: "noopener" });
	return defaultTreeAdapter.createElement(name, html.NS.HTML, attrs);
}

/** `nh3.clean`, as PostHog calls it for surveys. */
export function cleanHtml(source: string): string {
	const context = defaultTreeAdapter.createElement("div", html.NS.HTML, []);
	const parsed = parseFragment(context, source, {});
	const out = defaultTreeAdapter.createDocumentFragment();
	// Depth first, in order, without recursion, so no nesting can overflow the stack.
	const stack: Array<[Node, Parent]> = parsed.childNodes.map((node): [Node, Parent] => [node, out]);
	stack.reverse();
	for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
		const [node, parent] = next;
		let into = parent;
		if (defaultTreeAdapter.isTextNode(node)) {
			defaultTreeAdapter.insertText(parent, node.value);
			continue;
		}
		if (!isElement(node)) continue;
		if (CLEAN_CONTENT.has(node.tagName)) continue;
		if (TAGS.has(node.tagName) && node.namespaceURI === html.NS.HTML) {
			into = keptElement(node);
			defaultTreeAdapter.appendChild(parent, into);
		}
		for (let i = node.childNodes.length - 1; i >= 0; i--) {
			stack.push([node.childNodes[i] as Node, into]);
		}
	}
	return serialize(out);
}

/**
 * `nh3.is_html`, ammonia's `is_html`: whether tokenizing the text, as the
 * standard tokenizes HTML, finds a start or end tag, a comment or a doctype.
 */
export function isHtml(source: string): boolean {
	let found = false;
	const yes = () => {
		found = true;
	};
	const no = () => undefined;
	const tokenizer = new Tokenizer(
		{},
		{
			onComment: yes,
			onDoctype: yes,
			onStartTag: yes,
			onEndTag: yes,
			onEof: no,
			onCharacter: no,
			onNullCharacter: no,
			onWhitespaceCharacter: no,
		},
	);
	tokenizer.write(source, true);
	return found;
}

/** PostHog's `_sanitize_survey_html`: cleaned only where it is HTML. */
export function cleanIfHtml(value: string): string {
	return isHtml(value) ? cleanHtml(value) : value;
}
