/**
 * Whether a file table may read a URL, as PostHog decides it
 * (`products/warehouse_sources/backend/models/util.py`,
 * `validate_warehouse_table_url_pattern`, and the SSRF guard it calls,
 * `posthog/security/url_validation.py`, `is_url_allowed`, at `6e7cc9f`,
 * MIT): https only; never the deployment's own buckets, in any form a
 * bucket answers to, nor with a glob, a percent escape or a dot segment
 * where a path-style URL names its bucket; and never a host that is, or
 * resolves to, a loopback, private, link-local, metadata or otherwise
 * internal address, an IPv6 form of one included.
 *
 * Where PostHog refuses its own buckets, Plovent takes the deployment's
 * (`ownBuckets`, `ownStorageDomains`), and knows R2's endpoints besides
 * S3's and GCS's, since its own buckets are in R2. DNS is the caller's
 * (`resolve`). The verdict turns on how Python reads the URL, so this reads
 * it as Python's `urllib.parse` and `ipaddress` do (3.14, PostHog's): the
 * WHATWG parser would resolve a `..` before the check could see it. An
 * internationalized host is put in ASCII as the WHATWG parser does, where
 * PostHog uses Python's IDNA 2003 codec; the two agree on every way to
 * spell an ASCII name. A URL Python can't parse, which makes PostHog raise,
 * is `Invalid URL`.
 */

import { pythonStrip } from "./naming.ts";

// ---- Python's urllib.parse ---------------------------------------------------

export interface PythonUrl {
	scheme: string;
	netloc: string;
	path: string;
	params: string;
	query: string;
	fragment: string;
	/** Lower-cased but for an IPv6 zone; null when there is none. */
	hostname: string | null;
}

const SCHEME_CHARS = /^[A-Za-z0-9+\-.]+$/;
const USES_PARAMS = new Set([
	"",
	"ftp",
	"hdl",
	"prospero",
	"http",
	"imap",
	"https",
	"shttp",
	"rtsp",
	"rtsps",
	"rtspu",
	"sip",
	"sips",
	"mms",
	"sftp",
	"tel",
]);

/** `urllib.parse.urlparse`; throws Python's `ValueError`s. */
export function pythonUrlParse(raw: string): PythonUrl {
	// oxlint-disable-next-line no-control-regex -- the characters Python strips
	let url = raw.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
	let scheme = "";
	let netloc = "";
	let query = "";
	let fragment = "";
	const colon = url.indexOf(":");
	if (colon > 0 && /^[A-Za-z]/.test(url) && SCHEME_CHARS.test(url.slice(0, colon))) {
		scheme = url.slice(0, colon).toLowerCase();
		url = url.slice(colon + 1);
	}
	if (url.startsWith("//")) {
		const ends = ["/", "?", "#"].map((char) => url.indexOf(char, 2)).filter((at) => at >= 0);
		const end = ends.length > 0 ? Math.min(...ends) : url.length;
		netloc = url.slice(2, end);
		url = url.slice(end);
		if (netloc.includes("[") !== netloc.includes("]")) throw new Error("Invalid IPv6 URL");
		if (netloc.includes("[")) checkBracketedNetloc(netloc);
	}
	if (url.includes("#")) [url, fragment] = splitOnce(url, "#");
	if (url.includes("?")) [url, query] = splitOnce(url, "?");
	checkNetloc(netloc);
	let params = "";
	if (USES_PARAMS.has(scheme) && url.includes(";")) {
		const at = url.includes("/") ? url.indexOf(";", url.lastIndexOf("/")) : url.indexOf(";");
		if (at >= 0) [url, params] = [url.slice(0, at), url.slice(at + 1)];
	}
	return { scheme, netloc, path: url, params, query, fragment, hostname: hostnameOf(netloc) };
}

function splitOnce(text: string, separator: string): [string, string] {
	const at = text.indexOf(separator);
	return [text.slice(0, at), text.slice(at + separator.length)];
}

/** What follows the last `@`, split into host and port as Python's `_hostinfo` does. */
function hostInfo(netloc: string): [string, string] {
	const hostinfo = netloc.slice(netloc.lastIndexOf("@") + 1);
	const open = hostinfo.indexOf("[");
	if (open === -1) {
		const at = hostinfo.indexOf(":");
		return at === -1 ? [hostinfo, ""] : [hostinfo.slice(0, at), hostinfo.slice(at + 1)];
	}
	const bracketed = hostinfo.slice(open + 1);
	const close = bracketed.indexOf("]");
	if (close === -1) return [bracketed, ""];
	const after = bracketed.slice(close + 1);
	const portAt = after.indexOf(":");
	return [bracketed.slice(0, close), portAt === -1 ? "" : after.slice(portAt + 1)];
}

function hostnameOf(netloc: string): string | null {
	const [hostname] = hostInfo(netloc);
	if (!hostname) return null;
	const zone = hostname.indexOf("%");
	return zone === -1
		? hostname.toLowerCase()
		: hostname.slice(0, zone).toLowerCase() + hostname.slice(zone);
}

function checkBracketedNetloc(netloc: string): void {
	const hostAndPort = netloc.slice(netloc.lastIndexOf("@") + 1);
	const open = hostAndPort.indexOf("[");
	let hostname: string;
	if (open !== -1) {
		if (open > 0) throw new Error("Invalid IPv6 URL");
		const bracketed = hostAndPort.slice(1);
		const close = bracketed.indexOf("]");
		hostname = close === -1 ? bracketed : bracketed.slice(0, close);
		const port = close === -1 ? "" : bracketed.slice(close + 1);
		if (port && !port.startsWith(":")) throw new Error("Invalid IPv6 URL");
	} else {
		hostname = hostAndPort.split(":")[0] ?? "";
	}
	if (/^[vV]/.test(hostname)) {
		if (!/^[vV][a-fA-F0-9]+\..+$/.test(hostname)) throw new Error("IPvFuture address is invalid");
		return;
	}
	const ip = parseIpAddress(hostname);
	if (ip === null) throw new Error(`'${hostname}' does not appear to be an IPv4 or IPv6 address`);
	if (ip.version === 4) throw new Error("An IPv4 address cannot be in brackets");
}

/** A netloc whose compatibility form would add a delimiter, which IDNA would apply (`_checknetloc`). */
function checkNetloc(netloc: string): void {
	// oxlint-disable-next-line no-control-regex -- ASCII is exactly the check.
	if (!netloc || /^[\x00-\x7f]*$/.test(netloc)) return;
	const n = netloc.replace(/[@:#?]/g, "");
	const normalized = n.normalize("NFKC");
	if (n !== normalized && /[/?#@:]/.test(normalized)) {
		throw new Error(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
	}
}

// ---- Python's ipaddress ------------------------------------------------------

export type IpAddress =
	| { version: 4; value: number }
	| { version: 6; value: bigint; scope: string | null };

function parseIPv4(text: string): number | null {
	const octets = text.split(".");
	if (octets.length !== 4) return null;
	let value = 0;
	for (const octet of octets) {
		// ASCII digits only, at most three, no leading zero, as glibc's inet_pton.
		if (!/^\d{1,3}$/.test(octet) || (octet !== "0" && octet.startsWith("0")) || Number(octet) > 255)
			return null;
		value = value * 256 + Number(octet);
	}
	return value;
}

function parseIPv6(text: string): { value: bigint; scope: string | null } | null {
	const percent = text.indexOf("%");
	const address = percent === -1 ? text : text.slice(0, percent);
	const scope = percent === -1 ? null : text.slice(percent + 1);
	if (scope !== null && (scope === "" || scope.includes("%"))) return null;
	if (address === "" || address.length > 45) return null;
	const parts = address.split(":");
	if (parts.length < 3) return null;
	if ((parts.at(-1) as string).includes(".")) {
		const v4 = parseIPv4(parts.pop() as string);
		if (v4 === null) return null;
		parts.push(Math.floor(v4 / 65_536).toString(16), (v4 % 65_536).toString(16));
	}
	if (parts.length > 9) return null;
	let skip: number | null = null;
	for (let i = 1; i < parts.length - 1; i++) {
		if (parts[i] !== "") continue;
		if (skip !== null) return null;
		skip = i;
	}
	let high = parts.length;
	let low = 0;
	if (skip !== null) {
		high = skip;
		low = parts.length - skip - 1;
		if (parts[0] === "" && --high) return null;
		if (parts.at(-1) === "" && --low) return null;
		if (8 - (high + low) < 1) return null;
	} else if (parts.length !== 8) {
		return null;
	}
	const hextets = [
		...parts.slice(0, high),
		...Array<string>(8 - high - low).fill("0"),
		...parts.slice(parts.length - low),
	];
	let value = 0n;
	for (const hextet of hextets) {
		if (!/^[0-9a-fA-F]{1,4}$/.test(hextet)) return null;
		value = (value << 16n) | BigInt(Number.parseInt(hextet, 16));
	}
	return { value, scope };
}

/** `ipaddress.ip_address` of a string, or null where it raises. */
export function parseIpAddress(text: string): IpAddress | null {
	if (text.includes("/")) return null;
	const v4 = parseIPv4(text);
	if (v4 !== null) return { version: 4, value: v4 };
	const v6 = parseIPv6(text);
	return v6 === null ? null : { version: 6, ...v6 };
}

function ipv4Mapped(ip: IpAddress): number | null {
	return ip.version === 6 && ip.value >> 32n === 0xffffn ? Number(ip.value & 0xffff_ffffn) : null;
}

/** Python's `str()` of an address. */
export function formatIpAddress(ip: IpAddress): string {
	if (ip.version === 4) {
		return [24, 16, 8, 0].map((shift) => Math.floor(ip.value / 2 ** shift) % 256).join(".");
	}
	const mapped = ipv4Mapped(ip);
	const zone = ip.scope ? `%${ip.scope}` : "";
	if (mapped !== null) return `::ffff:${formatIpAddress({ version: 4, value: mapped })}${zone}`;
	const hextets = Array.from({ length: 8 }, (_, i) =>
		((ip.value >> BigInt(112 - 16 * i)) & 0xffffn).toString(16),
	);
	// The longest run of two or more zero groups, the first if tied, becomes `::`.
	let best = -1;
	let bestLength = 1;
	for (let start = 0; start < 8; start++) {
		let length = 0;
		while (start + length < 8 && hextets[start + length] === "0") length++;
		if (length > bestLength) [best, bestLength] = [start, length];
	}
	if (best === -1) return hextets.join(":") + zone;
	const head = hextets.slice(0, best).join(":");
	const tail = hextets.slice(best + bestLength).join(":");
	return `${head}::${tail}${zone}`;
}

type Network = [IpAddress, number];

const network = (address: string, prefix: number): Network => [
	parseIpAddress(address) as IpAddress,
	prefix,
];

function inNetwork(ip: IpAddress, [base, prefix]: Network): boolean {
	if (ip.version === 4 && base.version === 4) {
		const size = 2 ** (32 - prefix);
		return Math.floor(ip.value / size) === Math.floor(base.value / size);
	}
	if (ip.version === 6 && base.version === 6) {
		const shift = BigInt(128 - prefix);
		return ip.value >> shift === base.value >> shift;
	}
	return false;
}

// ipaddress's tables, as Python 3.14 has them.
const V4_PRIVATE = [
	network("0.0.0.0", 8),
	network("10.0.0.0", 8),
	network("127.0.0.0", 8),
	network("169.254.0.0", 16),
	network("172.16.0.0", 12),
	network("192.0.0.0", 24),
	network("192.0.0.170", 31),
	network("192.0.2.0", 24),
	network("192.168.0.0", 16),
	network("198.18.0.0", 15),
	network("198.51.100.0", 24),
	network("203.0.113.0", 24),
	network("240.0.0.0", 4),
	network("255.255.255.255", 32),
];
const V4_PRIVATE_EXCEPTIONS = [network("192.0.0.9", 32), network("192.0.0.10", 32)];
const V4_INTERNAL = [
	network("127.0.0.0", 8), // loopback
	network("169.254.0.0", 16), // link-local
	network("224.0.0.0", 4), // multicast
	network("240.0.0.0", 4), // reserved
	network("0.0.0.0", 32), // unspecified
	// Carrier-grade NAT: neither private nor global to ipaddress, yet routable inside VPCs.
	network("100.64.0.0", 10),
];
const V6_PRIVATE = [
	network("::1", 128),
	network("::", 128),
	network("::ffff:0:0", 96),
	network("64:ff9b:1::", 48),
	network("100::", 64),
	network("2001::", 23),
	network("2001:db8::", 32),
	network("2002::", 16),
	network("3fff::", 20),
	network("fc00::", 7),
	network("fe80::", 10),
];
const V6_PRIVATE_EXCEPTIONS = [
	network("2001:1::1", 128),
	network("2001:1::2", 128),
	network("2001:3::", 32),
	network("2001:4:112::", 48),
	network("2001:20::", 28),
	network("2001:30::", 28),
];
const V6_INTERNAL = [
	network("::1", 128), // loopback
	network("fe80::", 10), // link-local
	network("ff00::", 8), // multicast
	network("::", 128), // unspecified
	// reserved
	...(
		[
			["::", 8],
			["100::", 8],
			["200::", 7],
			["400::", 6],
			["800::", 5],
			["1000::", 4],
			["4000::", 3],
			["6000::", 3],
			["8000::", 3],
			["a000::", 3],
			["c000::", 3],
			["e000::", 4],
			["f000::", 5],
			["f800::", 6],
			["fe00::", 9],
		] as const
	).map(([address, prefix]) => network(address, prefix)),
];

/**
 * Whether an address is one PostHog won't reach (`_is_internal_ip`):
 * private, loopback, link-local, multicast, reserved, unspecified or
 * carrier-grade NAT; an IPv4-mapped IPv6 address by its IPv4. Every 6to4
 * address is private to ipaddress.
 */
export function isInternalIp(ip: IpAddress): boolean {
	const mapped = ipv4Mapped(ip);
	const address: IpAddress = mapped === null ? ip : { version: 4, value: mapped };
	const [privateNets, exceptions, internal] =
		address.version === 4
			? [V4_PRIVATE, V4_PRIVATE_EXCEPTIONS, V4_INTERNAL]
			: [V6_PRIVATE, V6_PRIVATE_EXCEPTIONS, V6_INTERNAL];
	const isPrivate =
		privateNets.some((net) => inNetwork(address, net)) &&
		!exceptions.some((net) => inNetwork(address, net));
	return isPrivate || internal.some((net) => inNetwork(address, net));
}

// ---- The SSRF guard --------------------------------------------------------------

const METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/** Suffixes of names private networks use (`INTERNAL_DOMAIN_PATTERNS`). */
export const INTERNAL_DOMAIN_PATTERNS = [
	".local",
	".internal",
	".svc.cluster.local",
	".cluster.local",
	".consul",
	".lan",
	".home",
	".corp",
	".localdomain",
	".home.arpa",
	".intranet",
	".priv",
] as const;

/** The one form every check reads a host in: ASCII, lower-cased, no root dot (`_canonicalize_host`). */
export function canonicalizeHost(host: string): string {
	let ascii = host;
	// oxlint-disable-next-line no-control-regex -- ASCII is exactly the check.
	if (/[^\x00-\x7f]/.test(host)) {
		try {
			ascii = new URL(`http://${host}/`).hostname;
		} catch {
			// A name that can't be made ASCII stays as it is, and the shape check refuses it.
		}
	}
	return ascii.toLowerCase().replace(/\.+$/, "");
}

const LABEL = "[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?";
const BARE_HOSTNAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*\\.?$`);

/** Why a host can't be one, judged by its form (`_host_shape_error`), or null. */
export function hostShapeError(host: string): string | null {
	if (pythonStrip(host) === "") return "Host is empty";
	if (parseIpAddress(host) !== null) return null;
	const canonical = canonicalizeHost(host);
	if (canonical.length > 253 || !BARE_HOSTNAME.test(canonical))
		return "Host must be a hostname or IP address";
	return null;
}

/** Why a host is refused by its name alone, before any lookup (`_blocked_host_name`), or null. */
export function blockedHostName(host: string): string | null {
	const canonical = canonicalizeHost(host);
	if (METADATA_HOSTS.has(canonical)) return "Local/metadata host";
	if (LOOPBACK_HOSTS.has(canonical)) return "Local/Loopback host not allowed";
	const pattern = INTERNAL_DOMAIN_PATTERNS.find((suffix) => canonical.endsWith(suffix));
	if (pattern) return `Internal domain pattern blocked: ${pattern}`;
	const ip = parseIpAddress(canonical);
	if (ip !== null && isInternalIp(ip)) return "Private IP address not allowed";
	return null;
}

/** A name's addresses, from the caller's DNS; none when it fails or finds none. */
export type Resolve = (host: string) => Promise<readonly string[]>;

async function resolveHostIps(host: string, resolve: Resolve): Promise<IpAddress[]> {
	const literal = parseIpAddress(host);
	if (literal !== null) return [literal];
	if (hostShapeError(host) !== null) return [];
	let answers: readonly string[];
	try {
		answers = await resolve(host);
	} catch {
		return [];
	}
	return answers.flatMap((answer) => {
		const ip = parseIpAddress(answer);
		return ip === null ? [] : [ip];
	});
}

/**
 * Why a URL is refused for a fetch, or null (`is_url_allowed`): a backslash
 * or `%5c`, which a client may read as ending the authority where Python's
 * parser doesn't; a scheme but http(s); no host; a blocked name; a name
 * that resolves to nothing, or to any internal address.
 */
export async function urlRefusal(rawUrl: string, resolve: Resolve): Promise<string | null> {
	if (rawUrl.includes("\\") || rawUrl.toLowerCase().includes("%5c"))
		return "Invalid URL: ambiguous authority";
	let url: PythonUrl;
	try {
		url = pythonUrlParse(rawUrl);
	} catch {
		return "Invalid URL";
	}
	if (url.scheme !== "http" && url.scheme !== "https")
		return "URL must start with http:// or https://";
	if (!url.netloc) return "Missing host";
	const host = canonicalizeHost(url.hostname ?? "");
	const blocked = blockedHostName(host);
	if (blocked !== null) return blocked;
	const ips = await resolveHostIps(host, resolve);
	if (ips.length === 0) return "Could not resolve host";
	const internal = ips.find(isInternalIp);
	return internal === undefined ? null : `Disallowed target IP: ${formatIpAddress(internal)}`;
}

// ---- The deployment's own storage ---------------------------------------------

/** PostHog's words, which name it. */
export const OWN_STORAGE_MESSAGE =
	"This URL points to PostHog's internal storage and can't be used as a source. Enter the location of your own bucket instead.";

// S3 in every endpoint form a bucket answers on, GCS, and, Plovent's own, R2:
// a 32-hex account, maybe in a jurisdiction, so a path-style R2 host never reads as virtual-hosted.
const STORAGE_ENDPOINT =
	"(?:s3[.-][a-z0-9.-]*amazonaws\\.com|storage\\.googleapis\\.com|[0-9a-f]{32}(?:\\.(?:eu|fedramp))?\\.r2\\.cloudflarestorage\\.com)";
const PATH_STYLE_HOST = new RegExp(`^${STORAGE_ENDPOINT}$`);
const VIRTUAL_HOSTED_HOST = new RegExp(`^(.+?)\\.${STORAGE_ENDPOINT}$`);

/** ClickHouse expands these in a URL; they belong in a key, never where the bucket is named. */
const GLOB_CHARACTERS = /[*?{}[\]]/;

export interface UrlPatternPolicy {
	/** The deployment's buckets: names, `bucket/prefix`, or `s3://bucket` URIs. */
	ownBuckets: readonly string[];
	/** Hosts serving the deployment's storage; any URL that mentions one is refused. */
	ownStorageDomains?: readonly string[];
	resolve: Resolve;
}

/** Each bucket's name, as PostHog reads its settings (`_posthog_owned_bucket_names`). */
export function ownBucketNames(buckets: readonly string[]): Set<string> {
	const names = new Set<string>();
	for (const value of buckets) {
		if (!value) continue;
		const bucket = value.startsWith("s3://")
			? pythonUrlParse(value).netloc
			: (value.replace(/^\/+|\/+$/g, "").split("/")[0] ?? "");
		if (bucket) names.add(bucket);
	}
	return names;
}

/**
 * Why a URL addresses the deployment's own storage, or null
 * (`_validate_url_pattern_is_not_posthog_storage`): a bucket answers to a
 * virtual-hosted host and a path-style one, so both are checked; a path
 * names its bucket exactly, as a glob, an escape or a dot segment could
 * resolve to another than the one checked.
 */
function ownStorageRefusal(
	urlPattern: string,
	host: string,
	path: string,
	policy: UrlPatternPolicy,
): string | null {
	const lowered = urlPattern.toLowerCase();
	for (const domain of policy.ownStorageDomains ?? []) {
		const configured = pythonStrip(domain.toLowerCase());
		if (configured && lowered.includes(configured)) return OWN_STORAGE_MESSAGE;
	}
	const owned = ownBucketNames(policy.ownBuckets);
	const virtual = VIRTUAL_HOSTED_HOST.exec(host);
	if (virtual) return owned.has(virtual[1] as string) ? OWN_STORAGE_MESSAGE : null;
	if (!PATH_STYLE_HOST.test(host)) return null;
	const segments = path.replace(/^\/+/, "").split("/");
	const bucket = segments[0] ?? "";
	if (GLOB_CHARACTERS.test(bucket)) {
		return "The bucket name in a URL pattern must be exact. Wildcards belong in the file path.";
	}
	if (bucket.includes("%"))
		return "The bucket name in a URL pattern can't contain percent-encoded characters.";
	if (segments.some((segment) => segment === "." || segment === "..")) {
		return "The path in a URL pattern can't contain '.' or '..' segments.";
	}
	return owned.has(bucket) ? OWN_STORAGE_MESSAGE : null;
}

/**
 * Why a file table may not read a URL, or null when it may
 * (`validate_warehouse_table_url_pattern`). The own-storage check comes
 * before the SSRF guard, so a URL aimed at it says so, whatever its host
 * resolves to.
 */
export async function validateWarehouseTableUrlPattern(
	urlPattern: string | null | undefined,
	policy: UrlPatternPolicy,
): Promise<string | null> {
	if (!urlPattern) return null;
	let url: PythonUrl;
	try {
		url = pythonUrlParse(urlPattern);
	} catch {
		return "Invalid URL";
	}
	if (url.scheme !== "https") return "URL pattern must use https.";
	if (!url.hostname) return "URL pattern must include a valid hostname.";
	const host = pythonStrip(url.hostname.toLowerCase()).replace(/\.+$/, "");
	const own = ownStorageRefusal(urlPattern, host, url.path, policy);
	if (own !== null) return own;
	return urlRefusal(urlPattern, policy.resolve);
}
