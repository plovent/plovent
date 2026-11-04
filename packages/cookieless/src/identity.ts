/**
 * What the cookieless hash is given of a visitor's address and user agent:
 * each read so that one visitor stays one id through their day where a
 * part of either changes under them, and so that two visitors who were told
 * apart stay apart. Plovent's own, and a difference from PostHog, which
 * hashes both exactly as the request carries them
 * (nodejs/src/ingestion/common/cookieless/cookieless-manager.ts at
 * d89edf9d5652f76d0145c9362afcd4e9e8a8502a, unchanged on its master of
 * 2026-11-04). `doHash` stays PostHog's, held to its test cases; what it is
 * given is read here, by capture (`step.ts`) and `/flags` (`flags.ts`)
 * alike, so that the two keep giving a visitor the same id.
 *
 * - **The user agent without its versions** (`userAgentForHash`). A
 *   browser's update changes the version tokens it sends and nothing else,
 *   so a visitor whose browser restarted into an update between two visits
 *   came back as someone new. Kept: the browser, the operating system, the
 *   device's class and model, its architecture.
 * - **An address on a relay network as its block** (`addressForHash`): an
 *   IPv4 address as its /24, an IPv6 address as its /48. iCloud Private
 *   Relay, Cloudflare WARP, VPNs and corporate gateways send one visitor
 *   out through a pool of addresses that changes between requests, so one
 *   visit became several visitors, its sessions cut short. A relay network
 *   is told by the request's own network, its ASN and organisation
 *   (`isRelayNetwork`), never by a list of addresses.
 * - **Every other IPv6 address as its /64.** A /64 is one link, a home's
 *   network or a phone's connection, never two subscribers'; inside it a
 *   device takes a new temporary address (RFC 8981) every day or sooner, at
 *   whatever hour, so the exact address cut a visitor's day in two. Devices
 *   on one home network share their /64 as they share the home's one IPv4
 *   address behind its router, which is hashed exact, as it always was.
 *
 * What it costs is merging: two visitors behind one address, or one relay
 * block, whose browsers differ only by version, or by address within the
 * block, are now one. A visitor split in two counts twice and loses the
 * session, the funnel and the experiment exposure that joined their visits;
 * two merged count once. Grouping is therefore kept to where addresses are
 * known to change under one visitor, and residential and mobile IPv4 stay
 * exact: a carrier's or an ISP's shared address pool would merge neighbours.
 *
 * Nothing here outlives the day: the salt stays daily, and a visitor is
 * someone new the next day, as before.
 */

/**
 * The network a request came from, as Cloudflare names it on every plan
 * (`request.cf.asn`, `request.cf.asOrganization`). Passed in by the caller:
 * the deployment reads its request's own, and a first-party proxy passes
 * on its visitor's.
 */
export interface VisitorNetwork {
	/** The autonomous system number. */
	asn: number | null;
	/** The organisation that holds it, as Cloudflare names it ("Google Cloud"). */
	asOrganization: string | null;
}

/** The network a Cloudflare request's `cf` names; null where it names none. */
export function networkOf(cf: unknown): VisitorNetwork | null {
	if (typeof cf !== "object" || cf === null) return null;
	const { asn, asOrganization } = cf as { asn?: unknown; asOrganization?: unknown };
	const number = typeof asn === "number" && Number.isInteger(asn) && asn > 0 ? asn : null;
	const name =
		typeof asOrganization === "string" && asOrganization.trim() !== ""
			? asOrganization.trim()
			: null;
	return number === null && name === null ? null : { asn: number, asOrganization: name };
}

/**
 * The networks whose addresses change under one visitor, by ASN, each with
 * who holds it and why it is here. Checked against RIPEstat's holder of
 * each (stat.ripe.net/data/as-overview) on 2026-11-04, and Apple's iCloud
 * Private Relay egress list (mask-api.icloud.com/egress-ip-ranges.csv),
 * whose blocks were all announced by 36183, 13335, 54113 and 394192 then.
 *
 * Only networks that serve no homes and no phones belong here: an ISP's
 * block grouped would merge its subscribers. To add one, confirm its holder
 * and that it announces no residential or mobile space, and say why.
 */
export const RELAY_ASNS: ReadonlyMap<number, string> = new Map([
	// iCloud Private Relay's egress operators, and Cloudflare's own relays.
	[36183, "Akamai: iCloud Private Relay egress"],
	[16625, "Akamai"],
	[20940, "Akamai International"],
	[13335, "Cloudflare: WARP, Zero Trust gateway, iCloud Private Relay egress"],
	[209242, "Cloudflare London: WARP egress"],
	[54113, "Fastly: iCloud Private Relay egress"],
	[394192, "Fastly: iCloud Private Relay IPv6 egress"],
	// Clouds, where VPNs, browser relays and proxies run.
	[16509, "Amazon AWS"],
	[14618, "Amazon AWS"],
	[15169, "Google"],
	[396982, "Google Cloud"],
	[8075, "Microsoft"],
	[31898, "Oracle Cloud"],
	[45102, "Alibaba Cloud"],
	[132203, "Tencent Cloud"],
	// Hosting most consumer VPNs exit through.
	[14061, "DigitalOcean"],
	[63949, "Akamai Connected Cloud (Linode)"],
	[20473, "Vultr"],
	[16276, "OVH"],
	[24940, "Hetzner"],
	[51167, "Contabo"],
	[12876, "Scaleway"],
	[60781, "Leaseweb Netherlands"],
	[9009, "M247"],
	[60068, "Datacamp (CDN77)"],
	[212238, "Datacamp (CDNEXT)"],
	[136787, "PacketHub (NordVPN)"],
	[62371, "Proton (Proton VPN)"],
	[39351, "31173 Services (Mullvad)"],
	// Corporate secure web gateways, which send an office out through a pool.
	[22616, "Zscaler"],
	[53813, "Zscaler"],
	[55256, "Netskope"],
	[36692, "Cisco Umbrella"],
	[54538, "Palo Alto Networks: Prisma Access"],
]);

/**
 * Words in a network's organisation that name hosting, not a home or a
 * phone: the networks `RELAY_ASNS` does not list ("Tencent Cloud",
 * "Example VPN Ltd", "Example Hosting"). Whole words only, so that
 * "Cloudflare" is its ASN's and "Proximus", an ISP, is none.
 */
const RELAY_ORGANIZATION =
	/\b(?:hosting|vps|vpn|proxy|data ?cent(?:er|re)s?|colocation|servers?|cloud)\b/i;

/** Whether a visitor's network sends one visitor out through many addresses: listed, or named for hosting. */
export function isRelayNetwork(network: VisitorNetwork | null | undefined): boolean {
	if (!network) return false;
	if (network.asn !== null && RELAY_ASNS.has(network.asn)) return true;
	return network.asOrganization !== null && RELAY_ORGANIZATION.test(network.asOrganization);
}

/** How much of an address is hashed: a relay's IPv4 block, its IPv6 block, and any other IPv6 link. */
const RELAY_IPV4_BITS = 24;
const RELAY_IPV6_BITS = 48;
const LINK_IPV6_BITS = 64;

/** An IPv4 address's four bytes; null for anything else. */
function ipv4Of(text: string): [number, number, number, number] | null {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
	if (!match) return null;
	const bytes = match.slice(1).map(Number);
	return bytes.every((byte) => byte <= 255) ? (bytes as [number, number, number, number]) : null;
}

/** An IPv6 address's eight 16-bit groups, `::` and a dotted IPv4 tail read; null for anything else. */
function ipv6Of(text: string): number[] | null {
	if (!text.includes(":")) return null;
	let address = text.toLowerCase();
	const lastColon = address.lastIndexOf(":");
	const tail = ipv4Of(address.slice(lastColon + 1));
	if (tail) {
		const high = ((tail[0] << 8) | tail[1]).toString(16);
		const low = ((tail[2] << 8) | tail[3]).toString(16);
		address = `${address.slice(0, lastColon + 1)}${high}:${low}`;
	}
	const halves = address.split("::");
	if (halves.length > 2) return null;
	const groupsOf = (part: string | undefined) => (part ? part.split(":") : []);
	const left = groupsOf(halves[0]);
	const right = groupsOf(halves[1]);
	const missing = 8 - left.length - right.length;
	if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
	const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
	if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
	return groups.map((group) => Number.parseInt(group, 16));
}

/** An IPv6 address's first `bits` (a multiple of 16), written as a prefix: `2001:db8:1::/48`. */
function ipv6Prefix(groups: number[], bits: number): string {
	return `${groups
		.slice(0, bits / 16)
		.map((group) => group.toString(16))
		.join(":")}::/${bits}`;
}

/**
 * The address the hash is given: a relay network's address as its block,
 * IPv4 /24 and IPv6 /48; any other IPv6 address as its /64; any other IPv4
 * address exact. An IPv4 address written as IPv6 (`::ffff:192.0.2.1`) is
 * read as IPv4; anything unreadable is hashed as it came.
 */
export function addressForHash(ip: string, network: VisitorNetwork | null | undefined): string {
	const relay = isRelayNetwork(network);
	const v4 = ipv4Of(ip);
	if (v4) return relay ? `${v4[0]}.${v4[1]}.${v4[2]}.0/${RELAY_IPV4_BITS}` : ip;
	const v6 = ipv6Of(ip);
	if (!v6) return ip;
	const mapped =
		v6.slice(0, 5).every((group) => group === 0) && v6[5] === 0xffff
			? `${(v6[6] as number) >> 8}.${(v6[6] as number) & 0xff}.${(v6[7] as number) >> 8}.${(v6[7] as number) & 0xff}`
			: null;
	if (mapped) return addressForHash(mapped, network);
	return ipv6Prefix(v6, relay ? RELAY_IPV6_BITS : LINK_IPV6_BITS);
}

/**
 * Build identifiers by the key that introduces them, which change on every
 * update and are letters and digits both: iOS's `Mobile/15E148`, an Android
 * WebView's `Build/AP2A.240805.005`. Only these keys: elsewhere a token of
 * letters and digits is as likely a device's model.
 */
const KEYED_BUILD = /\b(Build|Mobile)\/[0-9A-Za-z._-]+/g;

/** Gecko's revision, `rv:133.0`. */
const GECKO_REVISION = /\brv:\d+(?:\.\d+)*/g;

/**
 * Operating system versions, only after the name that introduces them, so
 * that a model's digits stay: iOS's `CPU iPhone OS 17_5_1` and `CPU OS
 * 17_5` (an iPad), an app's `iOS 17_5_1`, `Mac OS X 10_15_7` and Firefox's
 * `Mac OS X 10.15`, `Android 14`, and ChromeOS's platform, `CrOS x86_64
 * 14541.0.0`. Not `Windows NT 10.0`, which no update of Windows 10 or 11
 * changes, and which tells Windows 7's `6.1` from them.
 */
const OS_VERSIONS = [
	/\b(CPU (?:iPhone )?OS|iOS|Mac OS X) \d+(?:[._]\d+)*/g,
	/\b(Android)[ /]\d+(?:\.\d+)*/g,
	/\b(CrOS [^\s);]+) \d+(?:\.\d+)*/g,
];

/**
 * A product's version after its slash, digits only: `Chrome/131.0.0.0`,
 * `Version/18.1`, `Firefox/133.0`, `SamsungBrowser/26.0`, `Gecko/20100101`,
 * `FBAV/470.0.0.37.106`, `Electron/33.2.1`, `MyApp/v2.3`. A token after a
 * slash with a letter in it stays: Facebook's `FBDV/iPhone15,2` and
 * `FBCA/armeabi-v7a` are the device, `FBLC/en_US` its language.
 */
const SLASHED_VERSION = /\/v?\d+(?:[._]\d+)*/g;

/**
 * A version standing alone, three parts or more: an app's
 * `Instagram 320.0.0.34.109`. Two parts are left, as models are named so:
 * `Nokia 6.1 Plus` and `Nokia 8.3 Plus` are two phones.
 */
const BARE_VERSION = /(?<=^|[\s(;])\d+(?:\.\d+){2,}(?=$|[\s);])/g;

/**
 * The user agent the hash is given: the visitor's own, its versions taken
 * out, everything else as sent. `Mozilla/5.0 (Windows NT 10.0; Win64; x64)
 * AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36` is
 * `Mozilla/ (Windows NT 10.0; Win64; x64) AppleWebKit/ (KHTML, like Gecko)
 * Chrome/ Safari/`, whichever Chrome it is.
 *
 * It leaves a version it does not recognise rather than take what may be a
 * device's: a version left costs what it always did, a new id on that
 * update, where a model taken would merge two devices that were apart.
 */
export function userAgentForHash(userAgent: string): string {
	let read = userAgent
		.replace(KEYED_BUILD, "$1/")
		.replace(GECKO_REVISION, "rv:")
		.replace(SLASHED_VERSION, "/");
	for (const pattern of OS_VERSIONS) read = read.replace(pattern, "$1");
	return read.replace(BARE_VERSION, "");
}
