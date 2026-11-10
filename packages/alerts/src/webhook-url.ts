/**
 * An alert's destinations, as PostHog keeps them
 * (`products/alerts/backend/logic/destinations.py` at `019dfc5109`): a
 * webhook's URL cut to its scheme, host and port for reading, as CPython's
 * `urlsplit` reads it, and how many functions one delete may name.
 */

/** The functions one destination delete may name, unless a group is larger (`MAX_DESTINATION_IDS_PER_DELETE_REQUEST`). */
export const MAX_DESTINATION_IDS_PER_DELETE = 100;

/** What CPython's `urlsplit` reads of a URL's scheme and authority; null where it raises. */
function splitUrl(
	value: string,
): { scheme: string; hostname: string | null; port: string | null } | null {
	// Leading C0 controls and spaces stripped, tabs and newlines removed.
	let start = 0;
	while (start < value.length && value.charCodeAt(start) <= 0x20) start++;
	let url = value.slice(start).replace(/[\t\r\n]/g, "");
	let scheme = "";
	const colon = url.indexOf(":");
	if (colon > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(url.slice(0, colon))) {
		scheme = url.slice(0, colon).toLowerCase();
		url = url.slice(colon + 1);
	}
	let netloc = "";
	if (url.startsWith("//")) {
		const end = url.slice(2).search(/[/?#]/);
		netloc = end === -1 ? url.slice(2) : url.slice(2, 2 + end);
		if (netloc.includes("[") !== netloc.includes("]")) return null;
		if (netloc.includes("[") && !bracketedNetlocIsValid(netloc)) return null;
		if (/[\u0080-￿]/.test(netloc)) {
			// Characters such as U+2100 that NFKC turns into a delimiter (`_checknetloc`).
			const bare = netloc.replace(/[@:#?]/g, "");
			const normalized = bare.normalize("NFKC");
			if (normalized !== bare && /[/?#@:]/.test(normalized)) return null;
		}
	}
	const [hostname, port] = hostinfo(netloc);
	if (hostname === "") return { scheme, hostname: null, port };
	const percent = hostname.indexOf("%");
	const lowered =
		percent === -1
			? hostname.toLowerCase()
			: `${hostname.slice(0, percent).toLowerCase()}${hostname.slice(percent)}`;
	return { scheme, hostname: lowered, port };
}

/** A netloc's host and port as `urlsplit`'s `_hostinfo` takes them apart: the port null where empty. */
function hostinfo(netloc: string): [string, string | null] {
	const info = netloc.slice(netloc.lastIndexOf("@") + 1);
	const open = info.indexOf("[");
	let host: string;
	let rest: string;
	if (open !== -1) {
		const bracketed = info.slice(open + 1);
		const close = bracketed.indexOf("]");
		host = close === -1 ? bracketed : bracketed.slice(0, close);
		const after = close === -1 ? "" : bracketed.slice(close + 1);
		const portAt = after.indexOf(":");
		rest = portAt === -1 ? "" : after.slice(portAt + 1);
	} else {
		const portAt = info.indexOf(":");
		host = portAt === -1 ? info : info.slice(0, portAt);
		rest = portAt === -1 ? "" : info.slice(portAt + 1);
	}
	return [host, rest === "" ? null : rest];
}

/** `_check_bracketed_netloc`: nothing before the bracket, a port after it, and an IPv6 or IPvFuture host in it. */
function bracketedNetlocIsValid(netloc: string): boolean {
	const info = netloc.slice(netloc.lastIndexOf("@") + 1);
	const open = info.indexOf("[");
	let host: string;
	if (open !== -1) {
		if (open > 0) return false;
		const close = info.indexOf("]");
		host = close === -1 ? info.slice(1) : info.slice(1, close);
		const after = close === -1 ? "" : info.slice(close + 1);
		if (after !== "" && !after.startsWith(":")) return false;
	} else {
		host = info.split(":")[0] ?? "";
	}
	if (host.startsWith("v")) return /^v[a-fA-F0-9]+\..+$/.test(host);
	return isIpv6(host);
}

/** Python's dotted IPv4: four decimal octets to 255, no leading zeros. */
const isIpv4 = (text: string) =>
	text.split(".").length === 4 &&
	text.split(".").every((octet) => /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255);

/** Python's `IPv6Address(text)` reads it: one `::` at most, an IPv4 tail, a zone after `%`. */
function isIpv6(text: string): boolean {
	const percent = text.indexOf("%");
	if (percent !== -1 && (percent === text.length - 1 || text.indexOf("%", percent + 1) !== -1)) {
		return false;
	}
	const parts = (percent === -1 ? text : text.slice(0, percent)).split(":");
	if (parts.length < 3) return false;
	const tail = parts.at(-1) ?? "";
	if (tail.includes(".")) {
		if (!isIpv4(tail)) return false;
		parts.splice(-1, 1, "0", "0");
	}
	if (parts.length > 9) return false;
	const skips = parts.slice(1, -1).flatMap((part, i) => (part === "" ? [i + 1] : []));
	if (skips.length > 1) return false;
	const [skip] = skips;
	if (skip === undefined) {
		if (parts.length !== 8 || parts[0] === "" || parts.at(-1) === "") return false;
	} else {
		const high = parts[0] === "" ? skip - 1 : skip;
		const low = parts.at(-1) === "" ? parts.length - skip - 2 : parts.length - skip - 1;
		if ((parts[0] === "" && high !== 0) || (parts.at(-1) === "" && low !== 0)) return false;
		if (high + low > 7) return false;
	}
	return parts.every((part) => part === "" || /^[0-9A-Fa-f]{1,4}$/.test(part));
}

/** A webhook's URL cut to what tells two apart, its scheme, host and port (`_redact_url`): the path, query and userinfo carry its secret. */
export function redactWebhookUrl(url: string): string {
	const split = splitUrl(url);
	if (split === null) return "<redacted>";
	const { scheme, hostname, port } = split;
	if (port !== null && (!/^[0-9]+$/.test(port) || Number(port) > 65_535)) return "<redacted>";
	if (scheme === "" || hostname === null) return "<redacted>";
	return port === null ? `${scheme}://${hostname}` : `${scheme}://${hostname}:${Number(port)}`;
}
