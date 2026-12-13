/**
 * Search Console property names (API.md §5.72): a pasted name brought to
 * the form Search Console lists, and the listed property a near miss most
 * likely meant. Google matches a property byte for byte: a URL-prefix
 * property is `https://example.com/` (lower-case scheme and host, a
 * trailing slash), a domain property `sc-domain:example.com`. Ported from
 * PostHog's `normalize_site_url` and `suggest_registered_site` (MIT, read
 * 2026-12-13 at 91bf421).
 */

/** Where Search Console itself is served: a URL there names no property. */
const SEARCH_CONSOLE_UI_PREFIX = "https://search.google.com/";
/** The quotes a value is pasted with: straight, back and curly. */
const PASTED_QUOTES = "'\"`‘’“”";
const DOMAIN_PROPERTY = /^sc-domain\s*:([\s\S]*)$/i;

const stripQuotes = (text: string) => {
	let start = 0;
	let end = text.length;
	while (start < end && PASTED_QUOTES.includes(text[start] as string)) start++;
	while (end > start && PASTED_QUOTES.includes(text[end - 1] as string)) end--;
	return text.slice(start, end);
};

/** Whether the value is an address of Search Console itself rather than one of its properties. */
export function isSearchConsoleUiUrl(site: string): boolean {
	return site.trim().toLowerCase().startsWith(SEARCH_CONSOLE_UI_PREFIX);
}

const decoded = (text: string) => {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
};

/**
 * A pasted property brought to Google's form where that is unambiguous: a
 * percent-encoded value decoded, Search Console's own address read for its
 * `resource_id`, quotes it was copied with dropped, `SC-DOMAIN:` and a
 * domain lower-cased, a URL-prefix property's scheme and host lower-cased
 * and its trailing slash added (its path's case kept). A bare host is left
 * as it is: it could mean either kind of property.
 */
export function normalizeProperty(raw: string): string {
	let site = raw.trim();
	// A value that opens with a quote was copied with its quotes; one elsewhere may be the path's.
	if (PASTED_QUOTES.includes(site.slice(0, 1)) && site.length > 0) site = stripQuotes(site).trim();
	if (isSearchConsoleUiUrl(site)) {
		try {
			const resource = new URL(site).searchParams.get("resource_id");
			if (resource) site = resource.trim();
		} catch {
			// Not a URL after all: left to fail as one.
		}
	}
	if (site.includes("%")) site = decoded(site).trim();
	const domain = DOMAIN_PROPERTY.exec(site);
	if (domain) {
		// A domain holds no quote, so a stray one (a copied message's closing quote) is dropped.
		const name = stripQuotes((domain[1] as string).trim())
			.replace(/\/+$/, "")
			.trim();
		return `sc-domain:${name.toLowerCase()}`;
	}
	const scheme = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/i.exec(site);
	if (scheme && ["http", "https"].includes((scheme[1] as string).toLowerCase())) {
		const rest = scheme[3] as string;
		site = `${(scheme[1] as string).toLowerCase()}://${(scheme[2] as string).toLowerCase()}${rest}`;
		if (!site.endsWith("/")) site = `${site}/`;
	}
	return site;
}

/** Whether a normalized property has one of the two forms Search Console lists. */
export function isPropertyForm(property: string): boolean {
	if (property.startsWith("sc-domain:")) return property.length > "sc-domain:".length;
	return /^https?:\/\/[^/?#\s]+\/\S*$/.test(property);
}

const hostOfUrl = (url: string): { host: string; path: string; query: string } | null => {
	try {
		const parsed = new URL(url);
		return { host: parsed.hostname.toLowerCase(), path: parsed.pathname, query: parsed.search };
	} catch {
		return null;
	}
};

/**
 * The listed property an unlisted entry most likely meant, or null: a bare
 * host's URL-prefix property (https first) or domain property (a `www.`
 * host's bare domain too); a site's root URL's domain property (never a
 * URL with a path, which the domain would widen); a domain property's root
 * URL-prefix property, with or without `www.`.
 */
export function suggestRegisteredProperty(
	site: string,
	registered: Iterable<string>,
): string | null {
	const listed = new Set(registered);
	if (site.startsWith("sc-domain:")) {
		const domain = site
			.slice("sc-domain:".length)
			.trim()
			.replace(/^\/+|\/+$/g, "")
			.toLowerCase();
		if (!domain) return null;
		for (const scheme of ["https", "http"])
			for (const host of [domain, `www.${domain}`])
				if (listed.has(`${scheme}://${host}/`)) return `${scheme}://${host}/`;
		return null;
	}
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(site)) {
		const parsed = hostOfUrl(site);
		if (!parsed || !parsed.host || !["", "/"].includes(parsed.path) || parsed.query) return null;
		for (const domain of [parsed.host, parsed.host.replace(/^www\./, "")])
			if (listed.has(`sc-domain:${domain}`)) return `sc-domain:${domain}`;
		return null;
	}
	const host = site
		.trim()
		.replace(/^\/+|\/+$/g, "")
		.toLowerCase();
	if (!host) return null;
	for (const candidate of [
		`https://${host}/`,
		`http://${host}/`,
		`sc-domain:${host}`,
		`sc-domain:${host.replace(/^www\./, "")}`,
	]) {
		if (listed.has(candidate)) return candidate;
	}
	return null;
}

/** The host a property covers: a domain property's domain, a URL-prefix property's host. */
export function propertyHost(property: string): string | null {
	if (property.startsWith("sc-domain:")) return property.slice("sc-domain:".length) || null;
	return hostOfUrl(property)?.host || null;
}

/** Whether a property covers a host: a domain property its domain and every subdomain, a URL-prefix property its own host. */
export function propertyCovers(property: string, host: string): boolean {
	const own = propertyHost(property);
	if (!own) return false;
	const asked = host.toLowerCase();
	if (property.startsWith("sc-domain:")) return asked === own || asked.endsWith(`.${own}`);
	return asked === own;
}

/**
 * Whether a property covers a page's URL, as URL Inspection takes it (read
 * 2026-12-13: the URL "must be under the property"): a domain property any
 * scheme on its domain and every subdomain, a URL-prefix property a URL
 * that starts with it, scheme, host and path alike.
 */
export function propertyCoversUrl(property: string, url: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
	if (property.startsWith("sc-domain:")) return propertyCovers(property, parsed.hostname);
	let prefix: URL;
	try {
		prefix = new URL(property);
	} catch {
		return false;
	}
	return (
		parsed.protocol === prefix.protocol &&
		parsed.host.toLowerCase() === prefix.host.toLowerCase() &&
		parsed.pathname.startsWith(prefix.pathname)
	);
}
