/**
 * Whether the content blockers' default lists block an address the browser
 * client or the beacon asks for. On 2026-12-13 EasyPrivacy, on by default in
 * uBlock Origin, Brave and AdGuard, was found blocking every event the client
 * sent, at a site's own first-party path too (`/analytics/event`), and the
 * beacon's script (`/beacon.js`); a visitor with a blocker sent no event at
 * all, and nothing said so. The lists change weekly, so a weekly workflow
 * (.github/workflows/blockers.yml) runs this against them as they are.
 *
 *     node --experimental-strip-types --no-warnings scripts/check-blockers.ts
 *     node --experimental-strip-types --no-warnings scripts/check-blockers.ts --lists <dir>
 *
 * `--lists` reads each `*.txt` in a folder in place of fetching them. It
 * prints each address with what blocks it and exits 1 where any is blocked
 * by a filter that names it. A filter that names no address and blocks a
 * whole kind of request to other sites (EasyPrivacy's `*$ping,third-party`)
 * is said as "3p only" and passes: a site's own `/_p` is not touched by it,
 * which is what sending from there is for.
 *
 * The matcher is uBlock Origin's and AdBlock Plus's network filter syntax as
 * far as it decides a site's own fetch, beacon or script: `||`, `|`, `^`,
 * `*`, `/regex/`, `@@` exceptions, party, `domain=`/`from=`, `method=` and
 * the resource types. A filter that rewrites a request rather than blocking
 * it (`removeparam`, `redirect-rule`, `csp`, …), or matches only by what the
 * request resolves to (`ipaddress`, `to`, `denyallow`, `header`), is left
 * out. Cosmetic filters (`##`) block no request.
 */

/** The lists blockers turn on by default, as their makers publish them. */
export const LISTS: Readonly<Record<string, string>> = {
	easyprivacy: "https://easylist.to/easylist/easyprivacy.txt",
	easylist: "https://easylist.to/easylist/easylist.txt",
	"ublock-filters": "https://ublockorigin.github.io/uAssets/filters/filters.txt",
	"ublock-privacy": "https://ublockorigin.github.io/uAssets/filters/privacy.txt",
	"ublock-badware": "https://ublockorigin.github.io/uAssets/filters/badware.txt",
	"ublock-quick-fixes": "https://ublockorigin.github.io/uAssets/filters/quick-fixes.txt",
	"adguard-base": "https://filters.adtidy.org/extension/ublock/filters/2.txt",
	"adguard-tracking": "https://filters.adtidy.org/extension/ublock/filters/3.txt",
	"adguard-url-tracking": "https://filters.adtidy.org/extension/ublock/filters/17.txt",
};

export type RequestType = "xmlhttprequest" | "ping" | "script";

/** An address a page asks for: what kind of request, from which page. */
export interface Asked {
	readonly what: string;
	readonly type: RequestType;
	readonly method: "get" | "post";
	readonly url: string;
	readonly page: string;
}

const SITE = "https://www.example.com";
const DEPLOYMENT = "https://plovent.example.workers.dev";

/**
 * What the browser client and the beacon ask for, below a site's own first-party
 * path (`/_p`, the Worker's `FIRST_PARTY_PATH`) and straight from the deployment
 * (`/posthog`). The paths are the code's: check-blockers.test.ts holds them to it.
 */
export const PATHS: ReadonlyArray<Omit<Asked, "url" | "page"> & { readonly path: string }> = [
	{
		what: "events (capture-v1.ts's CAPTURE_V1_PATH)",
		type: "xmlhttprequest",
		method: "post",
		path: "/i/v1/b",
	},
	{
		what: "events sent as the page closes",
		type: "xmlhttprequest",
		method: "post",
		path: "/i/v1/b",
	},
	{ what: "flags", type: "xmlhttprequest", method: "post", path: "/flags/?v=3" },
	{ what: "remote config", type: "xmlhttprequest", method: "get", path: "/array/phc_0000/config" },
	{
		what: "session recordings (replay's DEFAULT_ENDPOINT)",
		type: "xmlhttprequest",
		method: "post",
		path: "/s/",
	},
	{
		what: "a recording's last part as the page closes, by sendBeacon",
		type: "ping",
		method: "post",
		path: "/s/",
	},
	{
		what: "a beacon's view (beacon.ts's BEACON_PATH), a keepalive fetch",
		type: "xmlhttprequest",
		method: "post",
		path: "/v",
	},
	{
		what: "the beacon's script (beacon.ts's BEACON_SCRIPT_PATH)",
		type: "script",
		method: "get",
		path: "/v.js",
	},
	{ what: "a form's submission", type: "xmlhttprequest", method: "post", path: "/f/contact" },
];

/** Every address to ask about: each path on the site's own address and on the deployment's, and the script tag's. */
export function asked(browserVersion: string): Asked[] {
	const all: Asked[] = [];
	for (const { path, ...rest } of PATHS) {
		all.push({ ...rest, what: `${rest.what}, on the site`, url: `${SITE}/_p${path}`, page: SITE });
		all.push({
			...rest,
			what: `${rest.what}, from the deployment`,
			url: `${DEPLOYMENT}/posthog${path}`,
			page: SITE,
		});
	}
	all.push({
		what: "the browser client's script tag, from jsDelivr",
		type: "script",
		method: "get",
		url: `https://cdn.jsdelivr.net/npm/@plovent/browser@${browserVersion}/dist/plovent-browser.min.js`,
		page: SITE,
	});
	return all;
}

export interface Filter {
	readonly list: string;
	readonly text: string;
	readonly exception: boolean;
	/** The address part as written, made a regular expression only when a request might match it. */
	readonly written: string;
	/** Its longest run of plain characters, lowercased, which any address it matches holds: "" for a regex. */
	readonly literal: string;
	readonly options: string;
}

const compiled = new Map<string, RegExp | null>();

/** A filter's address part as a regular expression, made once. */
function patternFor(filter: Filter): RegExp | undefined {
	let pattern = compiled.get(filter.written);
	if (pattern === undefined) {
		pattern = patternOf(filter.written) ?? null;
		compiled.set(filter.written, pattern);
	}
	return pattern ?? undefined;
}

/** Whether a filter's address part matches a URL, its plain characters asked first. */
export function matches(filter: Filter, url: string): boolean {
	if (filter.literal && !url.toLowerCase().includes(filter.literal)) return false;
	return patternFor(filter)?.test(url) ?? false;
}

const SEPARATOR = String.raw`(?:[^a-zA-Z0-9_\-.%]|$)`;

/** A filter's address part as a regular expression; undefined where it is none. */
export function patternOf(written: string): RegExp | undefined {
	if (written.length > 2 && written.startsWith("/") && written.endsWith("/")) {
		try {
			return new RegExp(written.slice(1, -1), "i");
		} catch {
			return undefined;
		}
	}
	let rest = written;
	let source = "";
	if (rest.startsWith("||")) {
		source = String.raw`^[a-z]+://([^/]*\.)?`;
		rest = rest.slice(2);
	} else if (rest.startsWith("|")) {
		source = "^";
		rest = rest.slice(1);
	}
	let end = "";
	if (rest.endsWith("|")) {
		end = "$";
		rest = rest.slice(0, -1);
	}
	for (const character of rest) {
		if (character === "*") source += ".*";
		else if (character === "^") source += SEPARATOR;
		else source += character.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
	}
	try {
		return new RegExp(source + end, "i");
	} catch {
		return undefined;
	}
}

/** A list's line as a network filter; undefined for a comment, a cosmetic filter or none. */
export function parseFilter(line: string, list: string): Filter | undefined {
	let text = line.trim();
	if (!text || text.startsWith("!") || text.startsWith("[")) return undefined;
	if (/#[@?$%]?#|#@\$#|#@%#/u.test(text)) return undefined;
	const exception = text.startsWith("@@");
	if (exception) text = text.slice(2);
	let options = "";
	const isRegex = text.startsWith("/") && text.endsWith("/") && text.length > 2;
	if (!isRegex) {
		const at = text.lastIndexOf("$");
		if (at > 0 && !text.slice(at).includes("/")) {
			options = text.slice(at + 1);
			text = text.slice(0, at);
		}
	}
	if (!text) return undefined;
	if (/^[a-z0-9.-]+$/u.test(text) && text.includes(".")) text = `||${text}^`;
	const literal = isRegex
		? ""
		: text
				.replace(/^\|\|?/u, "")
				.split(/[*^|]/u)
				.reduce((longest, part) => (part.length > longest.length ? part : longest), "")
				.toLowerCase();
	return { list, text: line.trim(), exception, written: text, literal, options };
}

const TYPE_NAMES: Readonly<Record<string, RequestType | "other">> = {
	xmlhttprequest: "xmlhttprequest",
	xhr: "xmlhttprequest",
	fetch: "xmlhttprequest",
	ping: "ping",
	beacon: "ping",
	script: "script",
};
const ALL_TYPES = new Set([
	...Object.keys(TYPE_NAMES),
	"image",
	"stylesheet",
	"css",
	"object",
	"subdocument",
	"frame",
	"document",
	"doc",
	"media",
	"font",
	"websocket",
	"other",
	"popup",
]);
const REWRITES = new Set([
	"removeparam",
	"redirect",
	"redirect-rule",
	"csp",
	"permissions",
	"replace",
	"urltransform",
	"uritransform",
	"urlskip",
	"cookie",
	"stealth",
	"removeheader",
	"jsonprune",
	"hls",
	"referrerpolicy",
]);
const BY_RESOLUTION = new Set(["ipaddress", "to", "denyallow", "header", "app"]);

const hostOf = (url: string): string => new URL(url).hostname;
const under = (host: string, domain: string): boolean =>
	host === domain || host.endsWith(`.${domain}`);

/** Whether a filter's options let it apply to this request. */
export function applies(options: string, request: Asked): boolean {
	if (!options) return true;
	const host = hostOf(request.url);
	const page = hostOf(request.page);
	const firstParty = under(host, page) || under(page, host);
	const typesOn = new Set<string>();
	const typesOff = new Set<string>();
	for (const raw of options.split(",")) {
		const option = raw.trim().toLowerCase();
		const negated = option.startsWith("~");
		const [name = "", value = ""] = (negated ? option.slice(1) : option).split("=", 2);
		if (name === "third-party" || name === "3p" || name === "strict3p") {
			if (negated !== firstParty) return false;
		} else if (name === "first-party" || name === "1p" || name === "strict1p") {
			if (negated === firstParty) return false;
		} else if (name === "domain" || name === "from") {
			const domains = value.split("|");
			const on = domains.filter((domain) => !domain.startsWith("~"));
			const off = domains
				.filter((domain) => domain.startsWith("~"))
				.map((domain) => domain.slice(1));
			if (off.some((domain) => under(page, domain))) return false;
			if (on.length && !on.some((domain) => under(page, domain))) return false;
		} else if (name === "method") {
			const methods = value.split("|");
			const on = methods.filter((method) => !method.startsWith("~"));
			if (on.length && !on.includes(request.method)) return false;
			if (methods.includes(`~${request.method}`)) return false;
		} else if (REWRITES.has(name) || BY_RESOLUTION.has(name)) {
			return false;
		} else if (ALL_TYPES.has(name)) {
			const type = TYPE_NAMES[name] ?? name;
			(negated ? typesOff : typesOn).add(type);
		}
	}
	if (typesOn.size && !typesOn.has(request.type)) return false;
	return !typesOff.has(request.type);
}

/** What blocks a request, and what lets it through regardless. */
export function verdict(
	filters: readonly Filter[],
	request: Asked,
): { blocked: Filter[]; allowed: Filter[] } {
	const blocked: Filter[] = [];
	const allowed: Filter[] = [];
	for (const filter of filters) {
		if (!matches(filter, request.url) || !applies(filter.options, request)) continue;
		(filter.exception ? allowed : blocked).push(filter);
	}
	return { blocked, allowed };
}

/** Whether a filter names no address and so blocks a whole kind of request, as `*$ping,third-party`. */
export function isEveryAddress(filter: Filter): boolean {
	return filter.written === "*" || filter.written === "";
}

export function parseList(text: string, list: string): Filter[] {
	const filters: Filter[] = [];
	for (const line of text.split("\n")) {
		const filter = parseFilter(line, list);
		if (filter) filters.push(filter);
	}
	return filters;
}

async function readLists(folder: string | undefined): Promise<Filter[]> {
	const filters: Filter[] = [];
	if (folder) {
		const { readdir, readFile } = await import("node:fs/promises");
		for (const name of (await readdir(folder)).filter((file) => file.endsWith(".txt")).sort()) {
			for (const filter of parseList(
				await readFile(`${folder}/${name}`, "utf8"),
				name.slice(0, -4),
			)) {
				filters.push(filter);
			}
		}
		return filters;
	}
	for (const [list, url] of Object.entries(LISTS)) {
		const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
		if (!response.ok) throw new Error(`${list}: ${url} answered ${response.status}`);
		for (const filter of parseList(await response.text(), list)) filters.push(filter);
	}
	return filters;
}

async function main(): Promise<void> {
	const at = process.argv.indexOf("--lists");
	const folder = at > 0 ? process.argv[at + 1] : undefined;
	const { readFile } = await import("node:fs/promises");
	const browser = JSON.parse(
		await readFile(new URL("../packages/browser/package.json", import.meta.url), "utf8"),
	) as { version: string };
	const filters = await readLists(folder);
	console.log(`${filters.length} network filters from ${folder ?? Object.keys(LISTS).join(", ")}`);
	let failures = 0;
	for (const request of asked(browser.version)) {
		const { blocked, allowed } = verdict(filters, request);
		// A filter of no address (`*$ping,third-party`) blocks every request of its kind to
		// another site: what sending from the site's own address is for, and nothing to move.
		const named = blocked.filter((filter) => !isEveryAddress(filter));
		const isBlocked = named.length > 0 && allowed.length === 0;
		const isThirdPartyOnly = !isBlocked && blocked.length > 0 && allowed.length === 0;
		if (isBlocked) failures++;
		const mark = isBlocked ? "BLOCKED" : isThirdPartyOnly ? "3p only" : "ok     ";
		console.log(`${mark} ${request.what}: ${request.url}`);
		for (const filter of isBlocked
			? named.slice(0, 5)
			: isThirdPartyOnly
				? blocked.slice(0, 2)
				: []) {
			console.log(`    ${filter.list}: ${filter.text}`);
		}
	}
	if (failures) {
		console.log(
			`BLOCKED: ${failures} address${failures === 1 ? "" : "es"} on a blocker's default list`,
		);
		process.exitCode = 1;
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	await main();
}
