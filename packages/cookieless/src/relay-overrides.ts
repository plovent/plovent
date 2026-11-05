/**
 * The relay networks kept by hand, which `scripts/relay-asns.ts` lays over
 * what it generates (`relay-asns.json`): those always listed, whatever the
 * sources say, each with who holds it, what kind of relay it is and why;
 * and those never listed, carriers and ISPs a source has named for hosting.
 *
 * `RELAY_ALWAYS` was the whole list until the list was generated: checked
 * against RIPEstat's holder of each (stat.ripe.net/data/as-overview) on
 * 2026-11-04, and Apple's iCloud Private Relay egress list, whose blocks
 * were all announced by 36183, 13335, 54113 and 394192 then.
 *
 * Only networks that serve no homes and no phones belong in it: an ISP's
 * block grouped would merge its subscribers. The generator's filters err the
 * same way: a VPN or hosting network that looks like an ISP to them (named
 * or registered as one, or holding 1% of a country's users, as Surfshark's
 * Cyberzone, 209854, and Zenlayer, 21859, did on 2026-11-05) is left out,
 * and its visitors hashed by their exact address, so overcounted rather
 * than merged; listing one here is how to take it back in. To add one, confirm its holder
 * and that it announces no residential or mobile space, and say why. A
 * change here changes the list, and so is a new hash scheme once the
 * generator runs (`pnpm relay-asns --write`).
 */

/** What kind of relay a network is: who is behind it, which `isDatacenterNetwork` reads too. */
export type RelayKind =
	/** iCloud Private Relay's egress: people. */
	| "private-relay"
	/** A relay built for people that is not Apple's: WARP, a CDN's egress. */
	| "relay"
	/** A consumer VPN's own network: people. */
	| "vpn"
	/** A corporate secure web gateway: an office's people. */
	| "gateway"
	/** A cloud, where VPNs, browser relays and proxies run, and scrapers. */
	| "cloud"
	/** Hosting, colocation or a data center: servers, and the VPNs on them. */
	| "hosting";

/** A network kept by hand. */
export interface RelayOverride {
	holder: string;
	kind: RelayKind;
}

/** Listed whatever the sources say. */
export const RELAY_ALWAYS: ReadonlyMap<number, RelayOverride> = new Map([
	// iCloud Private Relay's egress operators, and Cloudflare's own relays.
	[36183, { holder: "Akamai: iCloud Private Relay egress", kind: "private-relay" }],
	[16625, { holder: "Akamai", kind: "relay" }],
	[20940, { holder: "Akamai International", kind: "relay" }],
	[
		13335,
		{ holder: "Cloudflare: WARP, Zero Trust gateway, iCloud Private Relay egress", kind: "relay" },
	],
	[209242, { holder: "Cloudflare London: WARP egress", kind: "relay" }],
	[54113, { holder: "Fastly: iCloud Private Relay egress", kind: "private-relay" }],
	[394192, { holder: "Fastly: iCloud Private Relay IPv6 egress", kind: "private-relay" }],
	// Clouds, where VPNs, browser relays and proxies run.
	[16509, { holder: "Amazon AWS", kind: "cloud" }],
	[14618, { holder: "Amazon AWS", kind: "cloud" }],
	[15169, { holder: "Google", kind: "cloud" }],
	[396982, { holder: "Google Cloud", kind: "cloud" }],
	[8075, { holder: "Microsoft", kind: "cloud" }],
	[31898, { holder: "Oracle Cloud", kind: "cloud" }],
	[45102, { holder: "Alibaba Cloud", kind: "cloud" }],
	[132203, { holder: "Tencent Cloud", kind: "cloud" }],
	// Hosting most consumer VPNs exit through.
	[14061, { holder: "DigitalOcean", kind: "hosting" }],
	[63949, { holder: "Akamai Connected Cloud (Linode)", kind: "hosting" }],
	[20473, { holder: "Vultr", kind: "hosting" }],
	[16276, { holder: "OVH", kind: "hosting" }],
	[24940, { holder: "Hetzner", kind: "hosting" }],
	[51167, { holder: "Contabo", kind: "hosting" }],
	[12876, { holder: "Scaleway", kind: "hosting" }],
	[60781, { holder: "Leaseweb Netherlands", kind: "hosting" }],
	[9009, { holder: "M247", kind: "hosting" }],
	[60068, { holder: "Datacamp (CDN77)", kind: "hosting" }],
	[212238, { holder: "Datacamp (CDNEXT)", kind: "hosting" }],
	// Consumer VPNs' own networks.
	[136787, { holder: "PacketHub (NordVPN)", kind: "vpn" }],
	[62371, { holder: "Proton (Proton VPN)", kind: "vpn" }],
	[39351, { holder: "31173 Services (Mullvad)", kind: "vpn" }],
	// Corporate secure web gateways, which send an office out through a pool.
	[22616, { holder: "Zscaler", kind: "gateway" }],
	[53813, { holder: "Zscaler", kind: "gateway" }],
	[55256, { holder: "Netskope", kind: "gateway" }],
	[36692, { holder: "Cisco Umbrella", kind: "gateway" }],
	[54538, { holder: "Palo Alto Networks: Prisma Access", kind: "gateway" }],
]);

/**
 * Never listed, whatever the sources say: carriers and access networks a
 * source names for hosting or a VPN, each with why. APNIC's estimates of
 * their users (stats.labs.apnic.net/aspop, 2026-11-02) are the evidence;
 * the generator drops any network with 1% of a country's users anyway, and
 * these stay out should that estimate be missing.
 */
export const RELAY_NEVER: ReadonlyMap<number, string> = new Map([
	[29465, "MTN Nigeria: mobile carrier, 69% of Nigeria's users; in X4BNet's datacenter list"],
	[36873, "Airtel Networks (Nigeria): mobile carrier, 30% of Nigeria's users"],
	[52468, "UFINET Panama: access network, 14% of Guatemala's users"],
	[137409, "GSL Networks: 14% of Turkmenistan's users"],
	[29119, "Aire Networks del Mediterraneo: wholesale fibre access for Spain's local ISPs"],
	[36290, "The Cable of St. Kitts: cable ISP, 33% of Saint Kitts and Nevis' users"],
	// Homes' and phones' networks the tests name, never to be listed.
	[7922, "Comcast: cable ISP"],
	[20115, "Charter: cable ISP"],
	[3320, "Deutsche Telekom: ISP and carrier"],
	[2856, "BT: ISP"],
	[5089, "Virgin Media: cable ISP"],
	[3215, "Orange: ISP and carrier"],
	[21928, "T-Mobile USA: mobile carrier"],
	[6167, "Verizon: ISP and carrier"],
	[7018, "AT&T: ISP and carrier"],
	[55836, "Reliance Jio: mobile carrier"],
	[5432, "Proximus: ISP and carrier"],
	[14593, "SpaceX Starlink: satellite ISP"],
	[3462, "Chunghwa Telecom HiNet: ISP"],
	[16591, "Google Fiber: ISP"],
	[714, "Apple: its own network, not Private Relay's egress"],
]);
