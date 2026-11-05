/**
 * What the cookieless hash is given of a visitor's address and user agent:
 * each read so that one visitor stays one id through their day where a
 * part of either changes under them, and so that two visitors who were told
 * apart stay apart. Plovent's own, and a difference from PostHog, which
 * hashes both exactly as the request carries them
 * (nodejs/src/ingestion/common/cookieless/cookieless-manager.ts at
 * d89edf9d5652f76d0145c9362afcd4e9e8a8502a, unchanged on its master of
 * 2026-11-04). `doHash` stays PostHog's, held to its test cases; what it is
 * given is read here (`inputsForHash`), by capture (`step.ts`) and `/flags`
 * (`flags.ts`) alike, so that the two keep giving a visitor the same id.
 *
 * - **The user agent without the versions that change during a day**
 *   (`userAgentForHash`). A browser or an app updates whenever it is next
 *   started, at any hour, and changes only its own version tokens, so a
 *   visitor whose browser restarted into an update between two visits came
 *   back as someone new. Those are taken out. An operating system's version
 *   is kept: an update of it needs a restart, which is mostly overnight,
 *   and it is what tells apart a household's two devices of one model.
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
 * block, whose browsers differ only by the browser's version, or by address
 * within the block, are now one. A visitor split in two counts twice and
 * loses the session, the funnel and the experiment exposure that joined
 * their visits; two merged count once. Grouping is therefore kept to where
 * addresses are known to change under one visitor, and residential and
 * mobile IPv4 stay exact: a carrier's or an ISP's shared address pool would
 * merge neighbours. And a visitor whose operating system updates during
 * their day is split once, at the update, as PostHog splits them.
 *
 * **The reading belongs to the day's salt** (`HashScheme`): a salt is kept
 * with the scheme it was made under, and every hash with that salt reads
 * the address and user agent by it, so that a day is hashed one way from
 * its first event to its last. A new reading starts at the first salt made
 * after it is deployed, a day's, with nothing split on the day it lands.
 * Nothing here outlives the day: the salt stays daily, and a visitor is
 * someone new the next day, as before.
 */

import SCHEMES from "./schemes.json" with { type: "json" };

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

/** Relay ASNs, as a list of them or a map from them. */
type RelayAsns = ReadonlySet<number> | ReadonlyMap<number, unknown>;

/**
 * Whether a visitor's network sends one visitor out through many addresses:
 * listed, or named for hosting. Listed by the current list unless another
 * is given: a day's hash reads by its scheme's (`relayAsnsOf`).
 */
export function isRelayNetwork(
	network: VisitorNetwork | null | undefined,
	relays: RelayAsns = RELAY_ASNS,
): boolean {
	if (!network) return false;
	if (network.asn !== null && relays.has(network.asn)) return true;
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
export function addressForHash(
	ip: string,
	network: VisitorNetwork | null | undefined,
	relays: RelayAsns = RELAY_ASNS,
): string {
	const relay = isRelayNetwork(network, relays);
	const v4 = ipv4Of(ip);
	if (v4) return relay ? `${v4[0]}.${v4[1]}.${v4[2]}.0/${RELAY_IPV4_BITS}` : ip;
	const v6 = ipv6Of(ip);
	if (!v6) return ip;
	const mapped =
		v6.slice(0, 5).every((group) => group === 0) && v6[5] === 0xffff
			? `${(v6[6] as number) >> 8}.${(v6[6] as number) & 0xff}.${(v6[7] as number) >> 8}.${(v6[7] as number) & 0xff}`
			: null;
	if (mapped) return addressForHash(mapped, network, relays);
	return ipv6Prefix(v6, relay ? RELAY_IPV6_BITS : LINK_IPV6_BITS);
}

/**
 * Operating system versions, kept, each after the name that introduces it:
 * iOS's `CPU iPhone OS 18_1` and `CPU OS 18_1` (an iPad), an app's `iOS
 * 17_5_1` and `iOS 17.5.1`, `Mac OS X 10_15_7` and Firefox's `Mac OS X
 * 10.15`, `Android 14`, Instagram's `Android (34/14`, and ChromeOS's
 * platform, `CrOS x86_64 14541.0.0`. `Windows NT 10.0` is kept by matching
 * nothing. Reduced user agents freeze some of these (`Android 10; K`, `Mac
 * OS X 10_15_7`, ChromeOS's `14541.0.0`); kept, they cost nothing.
 */
const OS_VERSION = String.raw`\b(?:CPU (?:iPhone )?OS|iOS|Mac OS X|Android|CrOS [^\s);]+)[ /]\d+(?:[._]\d+)*|\bAndroid \(\d+\/\d+(?:\.\d+)*`;

/**
 * The operating system's tokens after a slash, kept:
 * - `Version/`, Safari's, which is WebKit's, and on iOS and iPadOS the
 *   system's, updated with it: Safari 18.1 is iOS 18.1's. Since iOS 26
 *   the system's own token stays `CPU iPhone OS 18_6` and only `Version/26.1`
 *   says which iOS it is, and on a Mac `Mac OS X 10_15_7` never moves, so
 *   it is what tells two iPhones or two Macs of a household apart. On a Mac
 *   a Safari update can come apart from a system update, and splits its
 *   visitor once where it lands in their day. Android WebView's
 *   `Version/4.0` never moves.
 * - `Build/`, Android's build (`Build/AP2A.240805.005`), which changes with
 *   a system or security update, and iOS's `Mobile/`, frozen at `15E148` in
 *   Safari and its WebViews, else the system's build.
 * - `FBSV/`, the system version Facebook's in-app browser names.
 */
const OS_KEYED = String.raw`\b(?:Version|Build|Mobile|FBSV)\/[0-9A-Za-z._-]+`;

/** Gecko's revision, `rv:133.0`: Firefox's version. */
const GECKO_REVISION = String.raw`\brv:\d+(?:\.\d+)*`;

/**
 * A product's version after its slash, digits only, stripped: a browser's
 * (`Chrome/131.0.0.0`, `CriOS/131.0.6778.73`, `Firefox/133.0`,
 * `Edg/131.0.0.0`, `SamsungBrowser/26.0`), an app's (`FBAV/470.0.0.37.106`
 * and its builds `FBBV/` and `FBRV/`, `Slack/4.41.105`, `Electron/33.2.1`,
 * `MyApp/v2.3`), and WeChat's with the build after it,
 * `MicroMessenger/8.0.47(0x18002f2f)`; and the tokens that never move
 * (`Mozilla/5.0`, `AppleWebKit/537.36`, `Gecko/20100101`). A token after a
 * slash with a letter in it stays: Facebook's `FBDV/iPhone15,2` and
 * `FBCA/armeabi-v7a` are the device, `FBLC/en_US` its language.
 */
const SLASHED_VERSION = String.raw`\/v?\d+(?:[._]\d+)*(?:\(0x[0-9a-fA-F]+\))?`;

/**
 * A version standing alone, three parts or more, stripped: an app's
 * `Instagram 320.0.0.34.109`. Two parts are left, as models are named so:
 * `Nokia 6.1 Plus` and `Nokia 8.3 Plus` are two phones.
 */
const BARE_VERSION = String.raw`(?<=^|[\s(;])\d+(?:\.\d+){2,}(?=$|[\s);])`;

/**
 * An app's build number, six digits or more, standing last in its
 * parentheses, stripped: Instagram for Android's `; 536988435)`, which
 * moves on every update of the app.
 */
const APP_BUILD = String.raw`(?<=; )\d{6,}(?=\))`;

/**
 * One pass over the user agent, the kept tokens matched first where they
 * begin, so that a version they hold is never read as a product's.
 */
const READ = new RegExp(
	`(${OS_VERSION}|${OS_KEYED})|(${GECKO_REVISION})|(${SLASHED_VERSION})|${BARE_VERSION}|${APP_BUILD}`,
	"g",
);

/**
 * The user agent the hash is given: the visitor's own, without the
 * versions that change during a day, a browser's and an app's, and with
 * the operating system's. `Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like
 * Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73
 * Mobile/15E148 Safari/604.1` is `Mozilla/ (iPhone; CPU iPhone OS 18_1 like
 * Mac OS X) AppleWebKit/ (KHTML, like Gecko) CriOS/ Mobile/15E148
 * Safari/`, whichever Chrome it is, and another on iOS 18.2.
 *
 * It leaves a version it does not recognise rather than take what may be a
 * device's: a version left costs what it always did, a new id on that
 * update, where a model taken would merge two devices that were apart.
 *
 * Read so by scheme 2 and later; scheme 1's reading, `userAgentForHash1`,
 * is this without ByteDance's tokens.
 */
export function userAgentForHash(userAgent: string): string {
	return userAgentForHash1(
		userAgent.replace(BYTEDANCE, (_match, app: string | undefined, keyed: string | undefined) =>
			app !== undefined ? `${app}_` : `${keyed}/`,
		),
	);
}

/** Scheme 1's reading of the user agent: every version `READ` matches, and no more. */
export function userAgentForHash1(userAgent: string): string {
	return userAgent.replace(
		READ,
		(_match, kept: string | undefined, revision: string | undefined, slashed: string | undefined) =>
			kept ?? (revision !== undefined ? "rv:" : slashed !== undefined ? "/" : ""),
	);
}

/**
 * ByteDance's in-app browsers' tokens that move with an update of the app,
 * stripped from scheme 2 on, the name kept. TikTok's (`musical_ly`, and
 * `trill` where it is sold as that), Douyin's (`aweme`) and a module's
 * (`Rifle`), each its name, an underscore and the app's version (iOS:
 * `musical_ly_37.5.0`) or build (Android: `musical_ly_2023705050`), never
 * read by `READ`, which takes a version only after a slash or a space.
 * And, after a slash, what `READ` leaves of a version that has letters in
 * it: the WebView's build (`BytedanceWebview/d8a21c6`), its Spark SDK's
 * (`Spark/1.2.4-alpha.5`), and the UUIDs its containers are tagged with
 * (`FalconTag/`, `HybridTag/`, `BulletTag/`), which ByteDance does not say
 * last an install rather than a page, and which, kept, would split a
 * visitor at each if they did not. With them gone a TikTok visitor is told
 * apart as Safari's is, by their system and its version.
 *
 * Their versions after a slash, `app_version/37.5.0`, `AppVersion/`,
 * `JsSdk/2.0`, `PIA/1.5.10`, `musical_ly/26.3.0`, are `READ`'s already; the
 * device and system are kept (`Build/`, `CPU iPhone OS 17_5_1`), and so are
 * the app's settings (`ByteLocale/en`, `Region/US`, `Channel/googleplay`).
 * The formats are those in ua-parser's uap-core tests, Matomo's
 * device-detector fixtures and isbot's, read 2026-11-05.
 */
const BYTEDANCE_APP = String.raw`(?<![A-Za-z_])(musical_ly|trill|aweme|Rifle)_\d+(?:\.\d+)*`;
const BYTEDANCE_KEYED = String.raw`\b(BytedanceWebview|Spark|FalconTag|HybridTag|BulletTag)\/[0-9A-Za-z._-]+`;
const BYTEDANCE = new RegExp(`${BYTEDANCE_APP}|${BYTEDANCE_KEYED}`, "g");

/** How each version of the user agent's reading reads it, by the number `schemes.json` names it by. */
const USER_AGENT_READINGS: ReadonlyMap<number, (userAgent: string) => string> = new Map([
	[1, userAgentForHash1],
	[2, userAgentForHash],
]);

/** The user agent's newest reading, which a new scheme reads by. */
export const CURRENT_USER_AGENT_READING = Math.max(...USER_AGENT_READINGS.keys());

/**
 * How a day's hash reads the address and the user agent, kept with that
 * day's salt (`DaySalt`), so that every hash of a day reads them one way:
 *
 * - **0, PostHog's**: both exactly as the request carries them. A salt kept
 *   with no scheme, made before schemes were kept, is read so, as it was
 *   used so.
 * - **1 and on, Plovent's**: `addressForHash`, by the relay ASNs the
 *   scheme names, and the user agent by the reading it names, each in
 *   `schemes.json`: 1, the first, `userAgentForHash1` and the hand-kept
 *   list; 2, with ByteDance's in-app browsers' versions taken out too
 *   (`userAgentForHash`).
 *
 * Changing how either reads a visitor is a new scheme, made the current
 * one, the old one kept here until the last salt made under it is gone, 108
 * hours after its day began: then the change starts at a day's salt, and a
 * day's visitors are never split by its deploy. A new list of relay ASNs is
 * a new scheme too (`scripts/relay-asns.ts`), so a deployment takes one up
 * at a day's salt, never during a day. `scheme-guard.test.ts` holds every
 * scheme to the readings recorded for it (`fixtures/scheme-readings.json`)
 * and fails where one reads differently; `pnpm hash-schemes --add-scheme`
 * adds one for the newest reading and list and records it, and `--record`
 * refuses to change a reading recorded.
 */
export type HashScheme = number;

/** A scheme as `schemes.json` keeps it. */
interface SchemeEntry {
	/** When it was added. */
	since: string;
	/** Its reading of the user agent (`USER_AGENT_READINGS`). */
	userAgent: number;
	/** The relay ASNs it groups addresses on, ascending. */
	relayAsns: number[];
}

/** How a scheme reads, as `inputsForHash` reads by it. */
interface Reading {
	userAgent: (userAgent: string) => string;
	relays: ReadonlySet<number>;
	relayAsns: number[];
}

/** PostHog's: the address and user agent as the request carries them. */
export const POSTHOG_SCHEME: HashScheme = 0;

/** Every scheme after PostHog's, by number. A scheme naming a reading this code lacks is a mistake the tests catch. */
const READINGS: ReadonlyMap<HashScheme, Reading> = new Map(
	Object.entries(SCHEMES as Record<string, SchemeEntry>).map(([scheme, entry]) => {
		const userAgent = USER_AGENT_READINGS.get(entry.userAgent);
		if (!userAgent)
			throw new Error(`scheme ${scheme} reads the user agent by ${entry.userAgent}, unknown`);
		return [
			Number(scheme),
			{ userAgent, relays: new Set(entry.relayAsns), relayAsns: entry.relayAsns },
		] as const;
	}),
);

/** Every scheme this code reads, PostHog's first: each held to its recorded readings (`scheme-guard.ts`). */
export const KNOWN_SCHEMES: readonly HashScheme[] = [
	POSTHOG_SCHEME,
	...[...READINGS.keys()].sort((a, b) => a - b),
];

/** The scheme every new salt is made under: the newest. */
export const CURRENT_SCHEME: HashScheme = Math.max(...KNOWN_SCHEMES);

/**
 * The scheme a salt was kept with: none, from before schemes were kept, is
 * PostHog's; one this code does not know, made by a later deploy since
 * rolled back, is read as the current, the nearest it has.
 */
export function schemeOf(kept: unknown): HashScheme {
	if (kept === null || kept === undefined) return POSTHOG_SCHEME;
	return typeof kept === "number" && KNOWN_SCHEMES.includes(kept) ? kept : CURRENT_SCHEME;
}

/** The ASNs a scheme reads as relays, ascending; none for PostHog's, which reads no network. */
export function relayAsnsOf(scheme: HashScheme): number[] {
	return [...(READINGS.get(scheme)?.relayAsns ?? [])];
}

/** The user agent reading a scheme reads by; null for PostHog's, which reads none. */
export function userAgentReadingOf(scheme: HashScheme): number | null {
	const entry = (SCHEMES as Record<string, SchemeEntry>)[String(scheme)];
	return entry ? entry.userAgent : null;
}

/** The current relay list's ASNs, ascending, which a new scheme reads by. */
export function currentRelayAsns(): number[] {
	return [...RELAY_ASNS.keys()].sort((a, b) => a - b);
}

/** The address and user agent a hash is given, read by its day's scheme. */
export function inputsForHash(
	scheme: HashScheme,
	ip: string,
	userAgent: string,
	network: VisitorNetwork | null | undefined,
): { ip: string; userAgent: string } {
	if (scheme === POSTHOG_SCHEME) return { ip, userAgent };
	const reading = (READINGS.get(scheme) ?? READINGS.get(CURRENT_SCHEME)) as Reading;
	return {
		ip: addressForHash(ip, network, reading.relays),
		userAgent: reading.userAgent(userAgent),
	};
}
