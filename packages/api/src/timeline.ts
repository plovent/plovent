/**
 * A recording's timeline (API.md §5.8): what happened in one session, in
 * order, as a model reads it. The pages its visitor viewed; what they
 * clicked, clicked in anger, or clicked to no effect; the forms they sent
 * and changed; the exceptions thrown, the console's warnings and errors and
 * the requests that failed; the flags evaluated; the site's own events; and
 * where they left. Each at its offset from the recording's first moment, and
 * its time.
 *
 * Read from where the rest of a recording is read:
 * - the session's events, by its id, over the recording's span and five
 *   minutes either side (`sessionEventsPlan`), priced and metered as a
 *   question is;
 * - its console lines from `console_logs`, over the days its blocks were
 *   written, as the `recordings` question searches them;
 * - its failed requests from its blocks in R2, as `…/cloudflare` reads them,
 *   and with them what the recorder was told to mask, its `$session_options`.
 *
 * What a recording masks is never answered. An element's text, a label or a
 * page's title is left out where the recorder masked or blocked it, or the
 * element around it, by class or by selector; where the recorder said
 * nothing of how it masked, or a selector says more than this can check;
 * and where autocapture kept none of the attributes a class or a selector
 * would be checked against. No input's value is read at all.
 *
 * Repeats are folded into the first of them and counted, and the answer is
 * held to its entries and bytes: what is left out to fit is counted by kind,
 * the clicks, changes, flags and events furthest from a failure first.
 */

import { topFrames } from "@plovent/error-tracking";
import {
	AnswerError,
	lateBuilt,
	type QueryPlan,
	readTime,
	sessionConsolePlan,
	sessionEventsPlan,
} from "@plovent/query";
import { hrefFrom, playback, type SessionBlock, type SnapshotEvent } from "@plovent/replay";
import { type ChainElement, chainToElements } from "@plovent/wire-posthog";
import { invalid } from "./errors.ts";
import { type Answering, buildOf, engineError, priced } from "./question.ts";
import {
	MAX_BLOCKS,
	playable,
	type RecordedRequest,
	type Recordings,
	recordedEvents,
	requestsOf,
	sessionIdOf,
} from "./recordings.ts";

/** Entries an answer holds unless asked: about 40 KB, read at once. */
export const DEFAULT_ENTRIES = 200;
/** The most it holds, however asked. */
export const MAX_ENTRIES = 1000;
/** And the most its entries take, as JSON. */
export const MAX_TIMELINE_BYTES = 64_000;
/** The session's events read at most: a long visit's clicks, and room. */
export const MAX_EVENTS = 3000;
/** Its console lines read at most. */
export const MAX_LINES = 1000;

/** The session's events are read from this long before the recording's first moment to this long after its last. */
const MARGIN_MS = 5 * 60_000;
/** A recording is still going while a block arrived this recently, as a summary's `ongoing` says. */
const ONGOING_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;

/** How long each text runs before it is cut. */
const CHARS = { message: 300, url: 300, text: 100, title: 120, selector: 120, name: 100 } as const;

/** What the project's settings say recordings mask (§5.16), where the site's SDK does not. */
export interface ProjectMasking {
	maskTextSelector?: string;
	blockSelector?: string;
}

type Kind =
	| "page"
	| "click"
	| "rage_click"
	| "dead_click"
	| "submit"
	| "change"
	| "exception"
	| "console"
	| "network"
	| "flag"
	| "event"
	| "left";

type Fields = Record<string, string | number | boolean>;

/** A moment of the timeline, and the repeats folded into it. */
interface Entry {
	kind: Kind;
	/** Epoch ms. */
	at: number;
	fields: Fields;
	/** It and its repeats, and when the last repeat was. */
	count: number;
	last: number;
	/** Read order, which breaks a tie in time. */
	seq: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() !== "" ? value : undefined;

/** Text as one line, cut to `chars` characters, whole code points, `…` where cut. */
function cut(value: string, chars: number): string {
	const points = [...value.replace(/\s+/g, " ").trim()];
	return points.length > chars ? `${points.slice(0, chars - 1).join("")}…` : points.join("");
}

/** A chain's value as written, its escaped quotes read back. */
const unescaped = (value: string | undefined) => value?.replaceAll('\\"', '"');

// ---------------------------------------------------------------------------
// What the recorder masked.

/** One compound selector: a tag, an id, classes and attributes, each to hold of one element. */
interface Compound {
	tag?: string;
	id?: string;
	classes: string[];
	attributes: Array<{ name: string; op?: string; value?: string }>;
}

/** A selector: its compounds from the outermost, each joined to the next by a descendant (` `) or child (`>`) step. */
interface Selector {
	compounds: Compound[];
	joins: Array<" " | ">">;
}

/** What the recorder masked or blocked, as far as the timeline can check. */
interface Masking {
	/** Every element's text: `*`, or a rule the timeline cannot check. */
	all: boolean;
	classes: Set<string>;
	selectors: Selector[];
}

/** Plovent's recorder's classes and posthog-js's: masked text, and elements left out. */
const RECORDER_CLASSES = ["plovent-mask", "ph-mask", "plovent-no-capture", "ph-no-capture"];

/** The patterns the two recorders name their classes by, as `String(RegExp)` writes them. */
const CLASS_PATTERNS: Readonly<Record<string, readonly string[]>> = {
	"/^(plovent|ph)-mask$/": ["plovent-mask", "ph-mask"],
	"/^(plovent|ph)-no-capture$/": ["plovent-no-capture", "ph-no-capture"],
};

const IDENT = /^-?[_a-zA-Z][_a-zA-Z0-9-]*/;
/** The longest selector, and the most compounds in one, checked: past them, every text is masked. */
const MAX_SELECTOR_CHARS = 1000;
const MAX_COMPOUNDS = 8;

/** A selector list's parts, by its commas outside brackets and quotes; null where they do not close. */
function selectorParts(list: string): string[] | null {
	const parts: string[] = [];
	let depth = 0;
	let quote: string | null = null;
	let start = 0;
	for (let i = 0; i < list.length; i++) {
		const c = list[i];
		if (quote) {
			if (c === quote) quote = null;
		} else if (c === '"' || c === "'") quote = c;
		else if (c === "[") depth++;
		else if (c === "]") depth--;
		else if (c === "," && depth === 0) {
			parts.push(list.slice(start, i));
			start = i + 1;
		}
		if (depth < 0) return null;
	}
	if (quote || depth !== 0) return null;
	parts.push(list.slice(start));
	return parts;
}

/**
 * One selector, as far as the timeline checks one: tags, `*`, ids, classes
 * and attributes (`[a]`, `[a=v]`, `~=`, `^=`, `$=`, `*=`, `|=`), joined by
 * descendant and child steps. Null for anything else — a pseudo-class, a
 * sibling step, an escape, `html`, which a chain never holds — which masks
 * every text.
 */
function parseSelector(source: string): Selector | null {
	const selector: Selector = { compounds: [], joins: [] };
	let rest = source.trim();
	let compound: Compound | null = null;
	let join: " " | ">" | null = null;
	const open = (): Compound => {
		if (compound) return compound;
		if (selector.compounds.length > 0) selector.joins.push(join ?? " ");
		compound = { classes: [], attributes: [] };
		selector.compounds.push(compound);
		join = null;
		return compound;
	};
	while (rest.length > 0) {
		const c = rest[0] as string;
		if (/\s/.test(c) || c === ">") {
			const step = /^\s*(>?)\s*/.exec(rest) as RegExpExecArray;
			if (!compound) return null;
			compound = null;
			join = step[1] === ">" ? ">" : " ";
			rest = rest.slice(step[0].length);
			continue;
		}
		if (c === "*") {
			open();
			rest = rest.slice(1);
			continue;
		}
		if (c === "#" || c === ".") {
			const name = IDENT.exec(rest.slice(1))?.[0];
			if (!name) return null;
			const into = open();
			if (c === "#") into.id = name;
			else into.classes.push(name);
			rest = rest.slice(1 + name.length);
			continue;
		}
		if (c === "[") {
			const attribute =
				/^\[\s*(-?[_a-zA-Z][_a-zA-Z0-9-]*)\s*(?:([~^$*|]?=)\s*(?:"([^"\\]*)"|'([^'\\]*)'|(-?[_a-zA-Z0-9-]+))\s*)?\]/.exec(
					rest,
				);
			if (!attribute) return null;
			const name = (attribute[1] as string).toLowerCase();
			const value = attribute[3] ?? attribute[4] ?? attribute[5];
			open().attributes.push({
				name,
				...(attribute[2] ? { op: attribute[2] } : {}),
				...(value === undefined ? {} : { value }),
			});
			rest = rest.slice(attribute[0].length);
			continue;
		}
		const tag = IDENT.exec(rest)?.[0];
		if (!tag || compound) return null;
		if (tag.toLowerCase() === "html") return null;
		open().tag = tag.toLowerCase();
		rest = rest.slice(tag.length);
	}
	if (!compound || selector.compounds.length > MAX_COMPOUNDS) return null;
	return selector;
}

/** The selectors of a list, or null where any of them is past checking. */
function parseSelectorList(list: string): Selector[] | null {
	if (list.length > MAX_SELECTOR_CHARS) return null;
	const parts = selectorParts(list);
	if (!parts) return null;
	const selectors: Selector[] = [];
	for (const part of parts) {
		const selector = parseSelector(part);
		if (!selector) return null;
		selectors.push(selector);
	}
	return selectors;
}

/**
 * What the recorder masked: the classes and selectors each of its
 * `$session_options` names, those the project's settings name, and the
 * recorders' own classes. Every text is masked where that cannot be told: a
 * recorder that said nothing of its masking (no `$session_options`, as
 * mobile SDKs say nothing, and a block not read may have held it), a class
 * named by a pattern other than the recorders' own, or a selector past
 * checking.
 */
function maskingOf(options: readonly unknown[], project: ProjectMasking | null): Masking {
	const masking: Masking = { all: false, classes: new Set(RECORDER_CLASSES), selectors: [] };
	const addClass = (value: unknown) => {
		if (value === undefined || value === null || value === "") return;
		const named = typeof value === "string" ? CLASS_PATTERNS[value] : undefined;
		if (named) for (const name of named) masking.classes.add(name);
		else if (typeof value === "string" && IDENT.exec(value)?.[0] === value)
			masking.classes.add(value);
		else masking.all = true;
	};
	const addSelector = (value: unknown) => {
		if (value === undefined || value === null) return;
		if (typeof value !== "string") {
			masking.all = true;
			return;
		}
		if (value.trim() === "") return;
		const selectors = parseSelectorList(value);
		if (selectors) masking.selectors.push(...selectors);
		else masking.all = true;
	};
	const recorded = options.flatMap((payload) =>
		isObject(payload) && isObject(payload.sessionRecordingOptions)
			? [payload.sessionRecordingOptions]
			: [],
	);
	for (const one of recorded) {
		addClass(one.maskTextClass);
		addClass(one.blockClass);
		addSelector(one.maskTextSelector);
		addSelector(one.blockSelector);
	}
	if (project) {
		addSelector(project.maskTextSelector);
		addSelector(project.blockSelector);
	}
	if (recorded.length === 0) masking.all = true;
	return masking;
}

const idOf = (element: ChainElement): string | undefined =>
	unescaped(element.attr_id ?? element.attributes.attr__id);

const classesOf = (element: ChainElement): string[] =>
	element.attr_class ?? element.attributes.attr__class?.split(/\s+/).filter(Boolean) ?? [];

/** An attribute of an element, as autocapture kept it; none where it kept none. */
function attributeOf(element: ChainElement, name: string): string | undefined {
	if (name === "id") return idOf(element);
	if (name === "class") {
		const classes = classesOf(element);
		return classes.length > 0 ? classes.join(" ") : undefined;
	}
	if (name === "href") return unescaped(element.href ?? element.attributes.attr__href);
	return unescaped(element.attributes[`attr__${name}`]);
}

function compoundHolds(compound: Compound, element: ChainElement): boolean {
	if (compound.tag !== undefined && compound.tag !== (element.tag_name ?? "").toLowerCase())
		return false;
	if (compound.id !== undefined && idOf(element) !== compound.id) return false;
	const classes = classesOf(element);
	if (compound.classes.some((name) => !classes.includes(name))) return false;
	return compound.attributes.every(({ name, op, value }) => {
		const held = attributeOf(element, name);
		if (held === undefined) return false;
		if (op === undefined || value === undefined) return true;
		switch (op) {
			case "=":
				return held === value;
			case "~=":
				return held.split(/\s+/).includes(value);
			case "^=":
				return value !== "" && held.startsWith(value);
			case "$=":
				return value !== "" && held.endsWith(value);
			case "*=":
				return value !== "" && held.includes(value);
			default:
				return held === value || held.startsWith(`${value}-`);
		}
	});
}

/**
 * Whether a selector holds of the chain's element at `at`, its ancestors
 * after it: the last compound of that element, each before it of an
 * ancestor (`" "`) or the parent (`">"`). Each pair of compound and element
 * is tried once.
 */
function selectorHolds(selector: Selector, chain: readonly ChainElement[], at: number): boolean {
	const last = selector.compounds.length - 1;
	const tried = new Map<number, boolean>();
	const from = (k: number, index: number): boolean => {
		if (k === 0) return true;
		const key = k * chain.length + index;
		const known = tried.get(key);
		if (known !== undefined) return known;
		const compound = selector.compounds[k - 1] as Compound;
		let held = false;
		if (selector.joins[k - 1] === ">") {
			const parent = chain[index + 1];
			held = parent !== undefined && compoundHolds(compound, parent) && from(k - 1, index + 1);
		} else {
			for (let j = index + 1; j < chain.length && !held; j++) {
				held = compoundHolds(compound, chain[j] as ChainElement) && from(k - 1, j);
			}
		}
		tried.set(key, held);
		return held;
	};
	return (
		compoundHolds(selector.compounds[last] as Compound, chain[at] as ChainElement) && from(last, at)
	);
}

/** Whether autocapture kept any attribute of the chain: a class, an id, or one of its `attr__`. */
const keptAttributes = (chain: readonly ChainElement[]) =>
	chain.some(
		(element) =>
			classesOf(element).length > 0 ||
			idOf(element) !== undefined ||
			Object.keys(element.attributes).some((key) => key.startsWith("attr__")),
	);

/**
 * Whether the recording masked, or may have masked, the text of a chain's
 * element: masked by class or selector, it or an element around it; or
 * past checking, where autocapture kept no attribute to check.
 */
function textMasked(chain: readonly ChainElement[], masking: Masking): boolean {
	if (masking.all || chain.length === 0 || !keptAttributes(chain)) return true;
	return chain.some(
		(element, i) =>
			classesOf(element).some((name) => masking.classes.has(name)) ||
			masking.selectors.some((selector) => selectorHolds(selector, chain, i)),
	);
}

/** A page's `<title>` where it is in the document, for the selectors it may match. */
const TITLE_CHAIN: ChainElement[] = [
	{ tag_name: "title", attributes: {}, order: 0 },
	{ tag_name: "head", attributes: {}, order: 1 },
];

/** Whether the recording masked a page's title: every text, or a selector of it or its `<head>`. */
const titleMasked = (masking: Masking) =>
	masking.all || masking.selectors.some((selector) => selectorHolds(selector, TITLE_CHAIN, 0));

// ---------------------------------------------------------------------------
// The events.

/** A short selector of what was clicked: its tag and id, or a test id, name and two classes, under the nearest ancestor with an id. */
function selectorOf(chain: readonly ChainElement[]): string | undefined {
	const target = chain[0];
	if (!target) return undefined;
	const plain = (value: string) => /^-?[_a-zA-Z][_a-zA-Z0-9-]*$/.test(value);
	const compound = (element: ChainElement): string => {
		const tag = element.tag_name || "*";
		const id = idOf(element);
		if (id !== undefined) return plain(id) ? `${tag}#${id}` : `${tag}[id="${id}"]`;
		const test =
			attributeOf(element, "data-testid") !== undefined
				? `[data-testid="${attributeOf(element, "data-testid")}"]`
				: attributeOf(element, "data-attr") !== undefined
					? `[data-attr="${attributeOf(element, "data-attr")}"]`
					: "";
		const name = attributeOf(element, "name");
		const classes = classesOf(element)
			.filter(plain)
			.slice(0, 2)
			.map((one) => `.${one}`)
			.join("");
		return `${tag}${test}${name === undefined ? "" : `[name="${name}"]`}${classes}`;
	};
	const own = compound(target);
	if (idOf(target) !== undefined) return own;
	const anchor = chain.slice(1).find((element) => idOf(element) !== undefined);
	return anchor ? `${compound(anchor)} ${own}` : own;
}

/** A form field, whose value no timeline reads, nor its text. */
const FIELDS = new Set(["input", "select", "textarea"]);

/** What an element of a click, a change or a submit was: its tag, its text where it is not masked, its selector. */
function elementFields(
	chainText: string | null,
	properties: Record<string, unknown>,
	masking: Masking,
	withText: boolean,
): Fields {
	const chain = chainText ? chainToElements(chainText) : [];
	const target = chain[0];
	const fields: Fields = {};
	if (target?.tag_name) fields.tag = target.tag_name;
	const field =
		target !== undefined &&
		(FIELDS.has((target.tag_name ?? "").toLowerCase()) ||
			attributeOf(target, "contenteditable") !== undefined);
	if (withText && target && !field && !textMasked(chain, masking)) {
		const own = text(properties.$el_text) ?? text(unescaped(target.text));
		const label = text(attributeOf(target, "aria-label"));
		if (own) fields.text = cut(own, CHARS.text);
		else if (label) fields.label = cut(label, CHARS.text);
	}
	const selector = selectorOf(chain);
	if (selector) fields.selector = cut(selector, CHARS.selector);
	return fields;
}

/** An exception's type, message, top in-app frame and issue. */
function exceptionFields(properties: Record<string, unknown>): Fields {
	const list = Array.isArray(properties.$exception_list) ? properties.$exception_list : [];
	const first = isObject(list[0]) ? list[0] : {};
	const firstOf = (value: unknown) => (Array.isArray(value) ? text(value[0]) : undefined);
	const type =
		text(first.type) ?? firstOf(properties.$exception_types) ?? text(properties.$exception_type);
	const message =
		text(first.value) ??
		firstOf(properties.$exception_values) ??
		text(properties.$exception_message);
	const fields: Fields = { type: cut(type ?? "Error", CHARS.name) };
	if (message) fields.message = cut(message, CHARS.message);
	const top = topFrames(properties)[0];
	if (top?.source) {
		const where = [top.source, top.line, top.column].filter((part) => part !== null).join(":");
		fields.frame = cut(top.function ? `${where} in ${top.function}` : where, CHARS.message);
	}
	const issue = text(properties.$exception_issue_id);
	if (issue) fields.issue_id = issue;
	return fields;
}

/** A flag's value as an entry holds one: a boolean or a variant, anything else as its JSON. */
function flagValue(value: unknown): string | boolean | undefined {
	if (typeof value === "boolean" || typeof value === "string") return value;
	if (value === undefined || value === null) return undefined;
	return cut(JSON.stringify(value) ?? "", CHARS.name);
}

/** One event of the session, as read. */
interface SessionEvent {
	id: string;
	event: string;
	at: number;
	url: string | null;
	chain: string | null;
	properties: Record<string, unknown>;
}

function eventOf(row: Record<string, unknown>): SessionEvent | null {
	const at = readTime(row.timestamp);
	if (at === null || typeof row.event !== "string") return null;
	let properties: Record<string, unknown> = {};
	if (typeof row.properties === "string") {
		try {
			const parsed: unknown = JSON.parse(row.properties);
			if (isObject(parsed)) properties = parsed;
		} catch {
			// Stored as sent: what does not read is no property.
		}
	}
	return {
		id: String(row.event_id ?? ""),
		event: row.event,
		at,
		url: typeof row.url === "string" && row.url !== "" ? row.url : null,
		chain: typeof row.elements_chain === "string" ? row.elements_chain : null,
		properties,
	};
}

/** What the events say: the moments they are, and where the visitor last was. */
interface FromEvents {
	entries: Array<Omit<Entry, "count" | "last" | "seq">>;
	/** The last `$pageleave` after the last page, where there was one. */
	leave: { at: number; url: string | null } | null;
	/** The last page an event named. */
	url: string | null;
	/** When the last event happened. */
	last: number | null;
}

function fromEvents(events: readonly SessionEvent[], masking: Masking): FromEvents {
	const entries: FromEvents["entries"] = [];
	let leave: FromEvents["leave"] = null;
	let url: string | null = null;
	let last: number | null = null;
	const titles = !titleMasked(masking);
	const add = (event: SessionEvent, kind: Kind, fields: Fields) =>
		entries.push({ kind, at: event.at, fields });
	for (const event of events) {
		const props = event.properties;
		last = event.at;
		if (event.url) url = event.url;
		switch (event.event) {
			case "$pageview": {
				const title = titles ? text(props.title) : undefined;
				leave = null;
				add(event, "page", {
					...(event.url ? { url: cut(event.url, CHARS.url) } : {}),
					...(title ? { title: cut(title, CHARS.title) } : {}),
				});
				break;
			}
			case "$screen": {
				const screen = text(props.$screen_name);
				leave = null;
				add(event, "page", screen ? { screen: cut(screen, CHARS.name) } : {});
				break;
			}
			case "$pageleave":
				leave = { at: event.at, url: event.url };
				break;
			case "$autocapture": {
				const type = props.$event_type;
				// A mobile SDK's tap is its `touch`.
				if (type === "click" || type === "touch")
					add(event, "click", elementFields(event.chain, props, masking, true));
				else if (type === "submit")
					add(event, "submit", elementFields(event.chain, props, masking, false));
				else if (type === "change")
					add(event, "change", elementFields(event.chain, props, masking, false));
				break;
			}
			case "$rageclick":
				add(event, "rage_click", elementFields(event.chain, props, masking, true));
				break;
			case "$dead_click":
				add(event, "dead_click", elementFields(event.chain, props, masking, true));
				break;
			case "$exception":
				add(event, "exception", exceptionFields(props));
				break;
			case "$feature_flag_called": {
				const flag = text(props.$feature_flag);
				const value = flagValue(props.$feature_flag_response);
				if (flag)
					add(event, "flag", {
						flag: cut(flag, CHARS.name),
						...(value === undefined ? {} : { value }),
					});
				break;
			}
			default:
				// The site's own events, and `$identify`: a visitor's signing in.
				if (!event.event.startsWith("$") || event.event === "$identify")
					add(event, "event", { event: cut(event.event, CHARS.name) });
		}
	}
	return { entries, leave, url, last };
}

/** Whether a request failed: an error status, or none at all from the page's own fetch or XHR. */
function failed(request: RecordedRequest): boolean {
	if (request.status === null) return false;
	if (request.status >= 400) return true;
	// A resource from another origin, fetched without CORS, reads 0 however it went.
	return (
		request.status === 0 &&
		(request.initiator === "fetch" || request.initiator === "xmlhttprequest")
	);
}

// ---------------------------------------------------------------------------
// The blocks.

/** A line's event type, where the line starts as a block writes it: `["<window>",{"type":N`. */
const LINE_TYPE = /^\["(?:[^"\\]|\\.)*",\{"type":(\d+)/;

/**
 * The lines the timeline reads: pages (meta and custom events), the
 * recorder's options (custom), and network requests. A line of another
 * shape is read whole.
 */
function wantedLine(line: string): boolean {
	const type = LINE_TYPE.exec(line)?.[1];
	if (type === undefined || type === "4" || type === "5") return true;
	return type === "6" && line.includes('"rrweb/network@1"');
}

/** What the blocks say: the requests that failed, the pages named, and the recorder's options. */
interface FromBlocks {
	requests: RecordedRequest[];
	pages: Array<{ at: number; url: string }>;
	options: unknown[];
	/** Whether every block was read. */
	complete: boolean;
}

async function fromBlocks(
	recordings: Recordings,
	blocks: readonly SessionBlock[],
): Promise<FromBlocks> {
	const read: FromBlocks = {
		requests: [],
		pages: [],
		options: [],
		complete: blocks.length <= MAX_BLOCKS,
	};
	const keys = blocks.slice(0, MAX_BLOCKS).map((block) => block.key);
	try {
		for await (const event of recordedEvents(playback(recordings.store, keys, true), wantedLine)) {
			if (!isObject(event)) continue;
			if (event.type === 6) read.requests.push(...requestsOf(event).filter(failed));
			if (event.type !== 4 && event.type !== 5) continue;
			if (event.type === 5 && isObject(event.data) && event.data.tag === "$session_options") {
				read.options.push(event.data.payload);
			}
			const href =
				typeof event.timestamp === "number" ? hrefFrom(event as SnapshotEvent) : undefined;
			if (href) read.pages.push({ at: event.timestamp as number, url: href });
		}
	} catch {
		// A block gone part way through: what was read stands, and the answer says so.
		read.complete = false;
	}
	return read;
}

// ---------------------------------------------------------------------------
// Folding, bounding and writing it.

/** The kinds that are a failure, which the entries kept around them are chosen by. */
const FAILURES = new Set<Kind>(["exception", "network", "rage_click", "dead_click"]);
const isFailure = (entry: Entry) =>
	FAILURES.has(entry.kind) || (entry.kind === "console" && entry.fields.level === "error");

/** The kinds left out first to fit: what the visitor did, beside what went wrong. */
const DETAIL = new Set<Kind>(["click", "change", "flag", "event"]);
const isDetail = (entry: Entry) =>
	DETAIL.has(entry.kind) || (entry.kind === "console" && entry.fields.level === "warn");

/** What makes two entries the same: their kind and fields, a request's Ray ID and trace id aside. */
function keyOf(entry: Entry): string {
	const { ray_id: _ray, trace_id: _trace, ...fields } = entry.fields;
	return `${entry.kind} ${JSON.stringify(fields)}`;
}

/**
 * Repeats folded into the first: an entry the same as one since the last
 * page is counted in it, and a page the same as the entry just before it,
 * a reload, too.
 */
function folded(entries: readonly Entry[]): Entry[] {
	const out: Entry[] = [];
	let seen = new Map<string, Entry>();
	for (const entry of entries) {
		const key = keyOf(entry);
		if (entry.kind === "page") {
			const previous = out[out.length - 1];
			if (previous?.kind === "page" && keyOf(previous) === key) {
				previous.count += 1;
				previous.last = entry.at;
				continue;
			}
			seen = new Map();
		} else if (entry.kind !== "left") {
			const earlier = seen.get(key);
			if (earlier) {
				earlier.count += 1;
				earlier.last = entry.at;
				continue;
			}
			seen.set(key, entry);
		}
		out.push(entry);
	}
	return out;
}

/** An offset as a clock reads it: `m:ss`, `h:mm:ss`, a minus before the recording began. */
function offsetOf(ms: number): string {
	let seconds = Math.floor(Math.abs(ms) / 1000);
	const hours = Math.floor(seconds / 3600);
	seconds -= hours * 3600;
	const minutes = Math.floor(seconds / 60);
	seconds -= minutes * 60;
	const ss = String(seconds).padStart(2, "0");
	const clock =
		hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${ss}` : `${minutes}:${ss}`;
	return ms < 0 && clock !== "0:00" ? `-${clock}` : clock;
}

function written(entry: Entry, start: number): Record<string, unknown> {
	return {
		offset: offsetOf(entry.at - start),
		time: new Date(entry.at).toISOString(),
		kind: entry.kind,
		...entry.fields,
		...(entry.count > 1 ? { count: entry.count, last: offsetOf(entry.last - start) } : {}),
	};
}

/**
 * The entries that fit `limit` and the bytes: the visitor's clicks, changes,
 * flags, events and warnings left out first, those furthest from a failure
 * first, or the latest where nothing failed; then, past that, the latest of
 * the rest, never where they left.
 */
function bounded(
	entries: readonly Entry[],
	limit: number,
	start: number,
): { kept: Entry[]; omitted: Record<string, number> } {
	const encoder = new TextEncoder();
	const sizes = entries.map(
		(entry) => encoder.encode(JSON.stringify(written(entry, start))).length + 1,
	);
	let count = entries.length;
	let bytes = sizes.reduce((sum, size) => sum + size, 0);
	const over = () => count > limit || bytes > MAX_TIMELINE_BYTES;
	if (!over()) return { kept: [...entries], omitted: {} };
	// In time order, as the entries are: the nearest is found by halving.
	const failures = entries.filter(isFailure).map((entry) => entry.at);
	const distance = (at: number) => {
		let low = 0;
		let high = failures.length;
		while (low < high) {
			const mid = (low + high) >> 1;
			if ((failures[mid] as number) < at) low = mid + 1;
			else high = mid;
		}
		const after = failures[low];
		const before = failures[low - 1];
		return Math.min(
			after === undefined ? Number.POSITIVE_INFINITY : after - at,
			before === undefined ? Number.POSITIVE_INFINITY : at - before,
		);
	};
	const dropped = new Set<number>();
	const drop = (i: number) => {
		dropped.add(i);
		count -= 1;
		bytes -= sizes[i] as number;
	};
	const details = entries
		.map((entry, i) => ({
			i,
			rank: failures.length > 0 ? distance(entry.at) : entry.at,
			at: entry.at,
		}))
		.filter(({ i }) => isDetail(entries[i] as Entry))
		.sort((a, b) => b.rank - a.rank || b.at - a.at);
	for (const { i } of details) {
		if (!over()) break;
		drop(i);
	}
	for (let i = entries.length - 1; i >= 0 && over(); i--) {
		if (!dropped.has(i) && entries[i]?.kind !== "left") drop(i);
	}
	const omitted: Record<string, number> = {};
	for (const i of dropped) {
		const entry = entries[i] as Entry;
		omitted[entry.kind] = (omitted[entry.kind] ?? 0) + entry.count;
	}
	return { kept: entries.filter((_, i) => !dropped.has(i)), omitted };
}

/** `limit`, a whole number from 1 to `MAX_ENTRIES`, or the default. */
function limitOf(url: URL): number {
	const asked = url.searchParams.get("limit");
	if (asked === null) return DEFAULT_ENTRIES;
	const limit = /^\d{1,7}$/.test(asked) ? Number(asked) : Number.NaN;
	if (!(limit >= 1 && limit <= MAX_ENTRIES)) {
		throw invalid(
			"invalid_value",
			`\`limit\` is a whole number from 1 to ${MAX_ENTRIES}: the entries the answer holds`,
			"limit",
		);
	}
	return limit;
}

/** A plan's rows, priced and metered as a question's are. */
async function rowsOf(
	plan: QueryPlan,
	answering: Answering,
): Promise<Array<Record<string, unknown>>> {
	await priced(plan, {}, { max_bytes: answering.maxBytes }, answering);
	try {
		const answer = await answering.engine.run(plan);
		if (answering.meter && answer.scanned_bytes) answering.meter.charge(answer.scanned_bytes);
		return answer.rows;
	} catch (error) {
		throw engineError(new AnswerError(plan, error));
	}
}

/**
 * `GET /v0/recordings/{id}/timeline`: the recording's moments, in order, at
 * most `limit` of them (200 unless asked), with where a person watches it.
 * `masking` is the project's `session_recording_masking_config`.
 */
export async function recordingTimeline(
	id: string,
	url: URL,
	recordings: Recordings,
	answering: Answering,
	masking: ProjectMasking | null,
): Promise<Record<string, unknown>> {
	const sessionId = sessionIdOf(id);
	const limit = limitOf(url);
	const now = answering.now();
	const blocks = await playable(recordings, answering.project, sessionId, now);
	let start = Number.POSITIVE_INFINITY;
	let end = 0;
	let first = Number.POSITIVE_INFINITY;
	let arrived = 0;
	for (const block of blocks) {
		start = Math.min(start, block.start);
		end = Math.max(end, block.end);
		first = Math.min(first, block.uploaded);
		arrived = Math.max(arrived, block.uploaded);
	}
	const build = buildOf(answering);
	const eventsPlan = await lateBuilt(
		(given) =>
			sessionEventsPlan(
				{
					session_id: sessionId,
					window: { from: new Date(start - MARGIN_MS), to: new Date(end + MARGIN_MS) },
					limit: MAX_EVENTS,
				},
				given,
			),
		build,
		answering.late_index,
	);
	const consolePlan = sessionConsolePlan(
		{
			session_id: sessionId,
			// A line is written with its block: over the days R2 says they were.
			arrivals: { from: new Date(first - HOUR_MS), to: new Date(arrived + HOUR_MS) },
			limit: MAX_LINES,
		},
		build,
	);
	const [eventRows, recorded, consoleRows] = await Promise.all([
		rowsOf(eventsPlan, answering),
		fromBlocks(recordings, blocks),
		// A deployment that keeps no console lines has none to read: the rest stands without them.
		rowsOf(consolePlan, answering).catch(() => null),
	]);
	const lineRows = consoleRows ?? [];
	const partial = [
		...(eventRows.length > MAX_EVENTS ? ["events"] : []),
		...(consoleRows === null || lineRows.length > MAX_LINES ? ["console"] : []),
		...(recorded.complete ? [] : ["blocks"]),
	];

	const rules = maskingOf(recorded.options, masking);
	const seen = new Set<string>();
	const events: SessionEvent[] = [];
	for (const row of eventRows.slice(0, MAX_EVENTS)) {
		const event = eventOf(row);
		// An event stored twice, as a batch sent again stores it, is one moment.
		if (!event || (event.id !== "" && seen.has(event.id))) continue;
		seen.add(event.id);
		events.push(event);
	}
	const said = fromEvents(events, rules);
	let seq = 0;
	const entries: Entry[] = said.entries.map((entry) => ({
		...entry,
		count: 1,
		last: entry.at,
		seq: seq++,
	}));
	const moment = (kind: Kind, at: number, fields: Fields) =>
		entries.push({ kind, at, fields, count: 1, last: at, seq: seq++ });

	const lines = new Set<string>();
	for (const row of lineRows.slice(0, MAX_LINES)) {
		const at = readTime(row.timestamp);
		const level = row.level === "error" ? "error" : row.level === "warn" ? "warn" : null;
		if (at === null || level === null) continue;
		const message = typeof row.message === "string" ? row.message : "";
		// A block's lines stored twice, as a request sent again stores them, are read once.
		const key = `${at} ${level} ${message}`;
		if (lines.has(key)) continue;
		lines.add(key);
		moment("console", at, { level, message: cut(message, CHARS.message) });
	}

	const requests = new Set<string>();
	for (const request of recorded.requests) {
		const at = request.at ?? start;
		const key = `${at} ${request.method} ${request.url} ${request.status} ${request.ray_id} ${request.trace_id}`;
		if (requests.has(key)) continue;
		requests.add(key);
		moment("network", at, {
			status: request.status as number,
			...(request.method ? { method: request.method } : {}),
			url: cut(request.url, CHARS.url),
			...(request.ray_id ? { ray_id: request.ray_id } : {}),
			...(request.trace_id ? { trace_id: request.trace_id } : {}),
		});
	}

	// Pages the recording named, where no event named any: a site that sends no page views.
	let lastUrl = said.url;
	if (!said.entries.some((entry) => entry.kind === "page")) {
		let previous: string | null = null;
		for (const page of recorded.pages) {
			if (page.url !== previous) moment("page", page.at, { url: cut(page.url, CHARS.url) });
			previous = page.url;
		}
		lastUrl = lastUrl ?? previous;
	}

	const ongoing = arrived >= now - ONGOING_MS;
	if (!ongoing) {
		const where = said.leave?.url ?? lastUrl;
		const at = Math.max(end, said.leave?.at ?? 0, said.last ?? 0);
		moment("left", at, where ? { url: cut(where, CHARS.url) } : {});
	}

	const rank = (kind: Kind) => (kind === "page" ? 0 : kind === "left" ? 2 : 1);
	entries.sort((a, b) => a.at - b.at || rank(a.kind) - rank(b.kind) || a.seq - b.seq);
	const { kept, omitted } = bounded(folded(entries), limit, start);
	const leftOut = Object.values(omitted).reduce((sum, n) => sum + n, 0);
	return {
		id: sessionId,
		start_time: new Date(start).toISOString(),
		end_time: new Date(end).toISOString(),
		recording_duration: Math.floor(end / 1000) - Math.floor(start / 1000),
		ongoing,
		...(answering.player ? { player_url: answering.player(sessionId) } : {}),
		entries: kept.map((entry) => written(entry, start)),
		truncated: leftOut > 0 || partial.length > 0,
		...(leftOut > 0 ? { omitted } : {}),
		...(partial.length > 0 ? { partial } : {}),
	};
}
