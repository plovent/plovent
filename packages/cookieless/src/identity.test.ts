/**
 * What the cookieless hash is given of a visitor (`identity.ts`): their user
 * agent without the versions that change during a day, held to a corpus of
 * real browsers' user agents, each before and after an update of the
 * browser or the app, to the same device across an update of its system,
 * which splits it once, and to the devices that must stay apart; their
 * address, grouped on relay networks and by IPv6 link, exact elsewhere; and
 * the scheme a day's salt says to read both by.
 */

import { describe, expect, it } from "vitest";
import cases from "./fixtures/posthog-test-cases.json";
import { doHash } from "./hash.ts";
import {
	addressForHash,
	CURRENT_SCHEME,
	inputsForHash,
	isRelayNetwork,
	KNOWN_SCHEMES,
	networkOf,
	POSTHOG_SCHEME,
	RELAY_ASNS,
	RELAY_NETWORKS,
	relayAsnsOf,
	relayKindOf,
	schemeOf,
	userAgentForHash,
	userAgentForHash1,
	type VisitorNetwork,
} from "./identity.ts";
import { DISTINCT, OS_APART, OS_UPDATES, UPDATES } from "./identity.corpus.ts";
import RELAY_LIST from "./relay-asns.json" with { type: "json" };
import { RELAY_ALWAYS, RELAY_NEVER } from "./relay-overrides.ts";

describe("userAgentForHash", () => {
	it.each(Object.entries(UPDATES))(
		"keeps one device one visitor through an update of its browser or app: %s",
		(_, [before, after]) => {
			expect(before).not.toBe(after);
			expect(userAgentForHash(before)).toBe(userAgentForHash(after));
		},
	);

	it.each(Object.entries(OS_UPDATES))(
		"splits one device once at an update of its system: %s",
		(_, [before, after]) => {
			expect(userAgentForHash(before)).not.toBe(userAgentForHash(after));
		},
	);

	it.each(Object.entries(OS_APART))(
		"keeps two devices apart that differ by their system's version alone: %s",
		(_, [one, other]) => {
			expect(userAgentForHash(one)).not.toBe(userAgentForHash(other));
		},
	);

	it("keeps every device of the corpus apart", () => {
		const seen = new Map<string, string>();
		for (const [name, userAgent] of Object.entries(DISTINCT)) {
			const read = userAgentForHash(userAgent);
			expect(seen.get(read), `${name} merged with ${seen.get(read)}: ${read}`).toBeUndefined();
			seen.set(read, name);
		}
	});

	it("takes the browser's versions out and leaves the system's, the browser and the device", () => {
		expect(userAgentForHash(DISTINCT["Chrome, Windows 10/11"] as string)).toBe(
			"Mozilla/ (Windows NT 10.0; Win64; x64) AppleWebKit/ (KHTML, like Gecko) Chrome/ Safari/",
		);
		expect(userAgentForHash(DISTINCT["Safari, iPhone"] as string)).toBe(
			"Mozilla/ (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/ (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/",
		);
		expect(userAgentForHash(DISTINCT["Chrome, iPhone"] as string)).toBe(
			"Mozilla/ (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/ (KHTML, like Gecko) CriOS/ Mobile/15E148 Safari/",
		);
		expect(userAgentForHash(DISTINCT["Firefox, Android phone"] as string)).toBe(
			"Mozilla/ (Android 15; Mobile; rv:) Gecko/ Firefox/",
		);
		expect(userAgentForHash(DISTINCT["Firefox, macOS"] as string)).toBe(
			"Mozilla/ (Macintosh; Intel Mac OS X 10.15; rv:) Gecko/ Firefox/",
		);
		expect(userAgentForHash(DISTINCT["WebView, Pixel 8"] as string)).toBe(
			"Mozilla/ (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/ (KHTML, like Gecko) Version/4.0 Chrome/ Mobile Safari/",
		);
		expect(userAgentForHash(DISTINCT["Chrome, ChromeOS"] as string)).toBe(
			"Mozilla/ (X11; CrOS x86_64 14541.0.0) AppleWebKit/ (KHTML, like Gecko) Chrome/ Safari/",
		);
		expect(userAgentForHash(DISTINCT["WeChat, iPhone"] as string)).toBe(
			"Mozilla/ (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/ (KHTML, like Gecko) Mobile/15E148 MicroMessenger/ NetType/WIFI Language/zh_CN",
		);
	});

	it("keeps what sits where a version might and is the device's or its system's", () => {
		const facebook = userAgentForHash(DISTINCT["Facebook, iPhone 14 Pro"] as string);
		expect(facebook).toContain("FBDV/iPhone15,2");
		expect(facebook).toContain("FBLC/en_US");
		expect(facebook).toContain("FBSV/17.5.1");
		expect(facebook).not.toContain("470.0");
		expect(facebook).not.toContain("636512143");
		expect(
			userAgentForHash("Mozilla/5.0 (Linux; Android 9; SM-A505FN/DS) Chrome/100.0.0.0"),
		).toContain("SM-A505FN/DS");
		expect(userAgentForHash("Dalvik/2.1.0 (Linux; U; Android 13; FBCA/armeabi-v7a)")).toContain(
			"FBCA/armeabi-v7a",
		);
		const instagram = userAgentForHash(DISTINCT["Instagram, iPhone 14 Pro"] as string);
		expect(instagram).toContain("(iPhone15,2; iOS 17_5_1; en_US; en; scale=3.00; 1179x2556; )");
		expect(instagram).not.toContain("339.0");
		const android = userAgentForHash(DISTINCT["Instagram, Galaxy S23"] as string);
		expect(android).toContain(
			"Android (34/14; 480dpi; 1080x2340; samsung; SM-S911B; dm1q; qcom; en_US; )",
		);
		expect(android).not.toContain("345.0");
		expect(userAgentForHash("Snapchat/12.95.0.40 (iPhone15,2; iOS 17.5.1; gzip)")).toBe(
			"Snapchat/ (iPhone15,2; iOS 17.5.1; gzip)",
		);
	});

	it("takes ByteDance's in-app browsers' app versions, builds and tags out, and leaves the system's", () => {
		expect(userAgentForHash(DISTINCT["TikTok, iPhone"] as string)).toBe(
			"Mozilla/ (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/ (KHTML, like Gecko) Mobile/15E148 BytedanceWebview/ musical_ly_ JsSdk/ NetType/G Channel/App Store ByteLocale/en Region/US FalconTag/",
		);
		expect(userAgentForHash(DISTINCT["TikTok, Moto G7"] as string)).toBe(
			"Mozilla/ (Linux; Android 10; moto g(7) Build/QP6_S30.52-23-13-4; wv) AppleWebKit/ (KHTML, like Gecko) Version/4.0 Chrome/ Mobile Safari/ musical_ly_ JsSdk/ NetType/WIFI Channel/googleplay AppName/musical_ly app_version/ ByteLocale/en ByteFullLocale/en Region/US Spark/ AppVersion/ PIA/ BytedanceWebview/",
		);
		// Glued to Safari's token, as TikTok Lite sends it.
		expect(userAgentForHash(DISTINCT["TikTok Lite, an Android tablet"] as string)).toContain(
			"Safari/trill_ JsSdk/",
		);
		// A name like theirs that is no app of theirs is left.
		expect(userAgentForHash("Example/1.0 my_trill_2 Rifles_3.0")).toBe(
			"Example/ my_trill_2 Rifles_3.0",
		);
	});

	it("leaves a user agent with no versions as it is", () => {
		for (const userAgent of ["Test User Agent", "curl", "Mozilla (compatible; Example)"]) {
			expect(userAgentForHash(userAgent)).toBe(userAgent);
		}
	});
});

describe("the scheme a day's salt says to read by", () => {
	const RELAY_NETWORK: VisitorNetwork = { asn: 36183, asOrganization: "Akamai Technologies, Inc." };
	const CHROME =
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

	it("is PostHog's for a salt kept with none, from before schemes were kept", () => {
		expect(schemeOf(null)).toBe(POSTHOG_SCHEME);
		expect(schemeOf(undefined)).toBe(POSTHOG_SCHEME);
		expect(schemeOf(0)).toBe(POSTHOG_SCHEME);
		expect(schemeOf(1)).toBe(1);
		expect(schemeOf(2)).toBe(2);
		expect(schemeOf("2")).toBe(CURRENT_SCHEME);
		// One from a later deploy, rolled back: the nearest this code has.
		expect(schemeOf(7)).toBe(CURRENT_SCHEME);
		expect(CURRENT_SCHEME).not.toBe(POSTHOG_SCHEME);
	});

	it("under PostHog's, gives the address and user agent exactly as the request carries them", () => {
		expect(inputsForHash(POSTHOG_SCHEME, "172.224.226.9", CHROME, RELAY_NETWORK)).toEqual({
			ip: "172.224.226.9",
			userAgent: CHROME,
		});
		expect(
			inputsForHash(POSTHOG_SCHEME, "2001:db8:1234:5678:a1b2:c3d4:e5f6:789", CHROME, null),
		).toEqual({ ip: "2001:db8:1234:5678:a1b2:c3d4:e5f6:789", userAgent: CHROME });
	});

	it("under PostHog's, hashes PostHog's shared test cases as PostHog does, whatever the network", () => {
		for (const testCase of cases.test_cases) {
			const { ip, userAgent } = inputsForHash(
				POSTHOG_SCHEME,
				testCase.ip,
				testCase.user_agent,
				RELAY_NETWORK,
			);
			const hash = doHash(
				Uint8Array.from(atob(testCase.salt), (char) => char.charCodeAt(0)),
				String(testCase.team_id),
				ip,
				testCase.root_domain,
				userAgent,
				testCase.n,
				testCase.hash_extra,
			);
			expect(btoa(String.fromCharCode(...hash))).toBe(testCase.expected);
		}
	});

	it("reads TikTok's user agent by the day's scheme: from 2 an update of the app is one visitor, under 1 two", () => {
		const [before, after] = UPDATES["TikTok's in-app browser, iPhone"] as [string, string];
		const read = (scheme: number, userAgent: string) =>
			inputsForHash(scheme, "203.0.113.7", userAgent, null).userAgent;
		expect(read(1, before)).not.toBe(read(1, after));
		expect(read(1, before)).toBe(userAgentForHash1(before));
		expect(read(2, before)).toBe(read(2, after));
		expect(read(2, before)).toBe(userAgentForHash(before));
		// Scheme 2 differs from 1 only where ByteDance's tokens are.
		for (const userAgent of Object.values(DISTINCT)) {
			if (/musical_ly|trill_|aweme|Bytedance/.test(userAgent)) continue;
			expect(read(2, userAgent), userAgent).toBe(read(1, userAgent));
		}
	});

	it("under every scheme, reads no more of the user agent than a client sends of one", () => {
		// A request's own header, or what a client cared to send: a page's is 1,000 characters at most.
		const long = `${CHROME} ${"Slack/4.41.105 ".repeat(20_000)}`;
		const cut = `${long.slice(0, 997)}...`;
		expect(KNOWN_SCHEMES.length).toBeGreaterThan(1);
		for (const scheme of KNOWN_SCHEMES) {
			const started = performance.now();
			const read = inputsForHash(scheme, "203.0.113.7", long, null);
			expect(performance.now() - started, String(scheme)).toBeLessThan(500);
			// As the cut a page would have sent of it, which is read as it always was.
			expect(read, String(scheme)).toEqual(inputsForHash(scheme, "203.0.113.7", cut, null));
			expect(read.userAgent.length, String(scheme)).toBeLessThanOrEqual(1_000);
		}
		expect(inputsForHash(POSTHOG_SCHEME, "203.0.113.7", long, null).userAgent).toBe(cut);
		expect(inputsForHash(CURRENT_SCHEME, "203.0.113.7", long, null).userAgent).toBe(
			userAgentForHash(cut),
		);
	});

	it("under the current one, reads both as this module does", () => {
		expect(inputsForHash(CURRENT_SCHEME, "172.224.226.9", CHROME, RELAY_NETWORK)).toEqual({
			ip: addressForHash("172.224.226.9", RELAY_NETWORK),
			userAgent: userAgentForHash(CHROME),
		});
		expect(inputsForHash(CURRENT_SCHEME, "172.224.226.9", CHROME, RELAY_NETWORK).ip).toBe(
			"172.224.226.0/24",
		);
	});
});

const RELAY: VisitorNetwork = { asn: 36183, asOrganization: "Akamai Technologies, Inc." };
const HOME: VisitorNetwork = { asn: 7922, asOrganization: "Comcast Cable Communications, LLC" };

describe("isRelayNetwork", () => {
	it("is every listed network, by its ASN, whatever its name", () => {
		for (const asn of RELAY_ASNS.keys()) {
			expect(isRelayNetwork({ asn, asOrganization: null }), String(asn)).toBe(true);
		}
		expect(RELAY_ASNS.size).toBeGreaterThan(0);
		for (const [asn, holder] of RELAY_ASNS) {
			expect(holder.trim(), String(asn)).not.toBe("");
		}
	});

	it("is iCloud Private Relay's egress operators and Cloudflare WARP's network", () => {
		for (const asn of [36183, 13335, 54113, 394192]) {
			expect(isRelayNetwork({ asn, asOrganization: null })).toBe(true);
		}
	});

	it("is a network named for hosting, a VPN, a proxy or a cloud", () => {
		for (const name of [
			"Tencent Cloud",
			"Huawei Cloud Service Data Center",
			"Example Hosting Ltd",
			"ExampleVPN, Inc. VPN",
			"Example Data Center LLC",
			"Example Datacentre Ltd",
			"Servers.com, Inc.",
			"Example Colocation",
			"Example VPS",
			"Example Proxy Services",
		]) {
			expect(isRelayNetwork({ asn: 64_512, asOrganization: name }), name).toBe(true);
		}
	});

	it("is not a home's or a phone's network", () => {
		for (const [asn, name] of [
			[7922, "Comcast Cable Communications, LLC"],
			[20115, "Charter Communications"],
			[3320, "Deutsche Telekom AG"],
			[2856, "British Telecommunications PLC"],
			[5089, "Virgin Media Limited"],
			[3215, "Orange"],
			[21928, "T-Mobile USA, Inc."],
			[6167, "Verizon Business"],
			[7018, "AT&T Services, Inc."],
			[55836, "Reliance Jio Infocomm Limited"],
			[5432, "Proximus NV"],
			[14593, "Space Exploration Technologies Corporation"],
			[3462, "Data Communication Business Group"],
			[16591, "Google Fiber Inc."],
			[714, "Apple Inc."],
		] as const) {
			expect(isRelayNetwork({ asn, asOrganization: name }), name).toBe(false);
		}
	});

	it("is not a network that is unknown", () => {
		expect(isRelayNetwork(null)).toBe(false);
		expect(isRelayNetwork(undefined)).toBe(false);
		expect(isRelayNetwork({ asn: null, asOrganization: null })).toBe(false);
	});
});

describe("the relay list", () => {
	it("holds every network kept by hand, as kept, and none kept out", () => {
		for (const [asn, override] of RELAY_ALWAYS) {
			expect(RELAY_NETWORKS.get(asn), String(asn)).toEqual(override);
		}
		for (const [asn, why] of RELAY_NEVER) {
			expect(RELAY_NETWORKS.has(asn), `AS${asn}: ${why}`).toBe(false);
		}
	});

	it("names each network's holder, kind and sources, one entry an ASN, ascending", () => {
		const asns = RELAY_LIST.networks.map((network) => network.asn);
		expect(asns).toEqual([...new Set(asns)].sort((a, b) => a - b));
		const sources = new Set(Object.keys(RELAY_LIST.sources));
		for (const network of RELAY_LIST.networks) {
			expect(network.holder.trim(), String(network.asn)).not.toBe("");
			expect(network.sources.length, String(network.asn)).toBeGreaterThan(0);
			for (const source of network.sources) expect(sources).toContain(source);
		}
		expect(relayKindOf(36183)).toBe("private-relay");
		expect(relayKindOf(7922)).toBeNull();
		expect(relayKindOf(null)).toBeNull();
	});

	it("is the current scheme's, and scheme 2's is the hand-kept list it grew from", () => {
		expect(relayAsnsOf(CURRENT_SCHEME)).toEqual([...RELAY_ASNS.keys()]);
		expect(relayAsnsOf(2)).toEqual([...RELAY_ALWAYS.keys()].sort((a, b) => a - b));
		expect(relayAsnsOf(1)).toEqual(relayAsnsOf(2));
		expect(relayAsnsOf(POSTHOG_SCHEME)).toEqual([]);
	});

	it("is read by the day's scheme: a network only the generated list holds is grouped from scheme 3", () => {
		const leaseweb: VisitorNetwork = { asn: 393886, asOrganization: "Leaseweb USA, Inc." };
		expect(RELAY_ALWAYS.has(393886)).toBe(false);
		expect(RELAY_NETWORKS.get(393886)?.kind).toBe("hosting");
		const read = (scheme: number) => inputsForHash(scheme, "192.0.2.77", "curl", leaseweb).ip;
		expect(read(2)).toBe("192.0.2.77");
		expect(read(3)).toBe("192.0.2.0/24");
	});
});

describe("addressForHash", () => {
	it("keeps a home's or a phone's IPv4 address exact", () => {
		expect(addressForHash("203.0.113.7", HOME)).toBe("203.0.113.7");
		expect(addressForHash("203.0.113.7", null)).toBe("203.0.113.7");
		expect(addressForHash("203.0.113.8", HOME)).not.toBe(addressForHash("203.0.113.7", HOME));
	});

	it("groups a relay's IPv4 addresses by /24", () => {
		expect(addressForHash("172.224.226.9", RELAY)).toBe("172.224.226.0/24");
		expect(addressForHash("172.224.226.250", RELAY)).toBe("172.224.226.0/24");
		expect(addressForHash("172.224.227.9", RELAY)).toBe("172.224.227.0/24");
	});

	it("groups a relay's IPv6 addresses by /48", () => {
		expect(addressForHash("2a02:26f7:b380:1be0::1", RELAY)).toBe("2a02:26f7:b380::/48");
		expect(addressForHash("2a02:26f7:b380:ffff:1:2:3:4", RELAY)).toBe("2a02:26f7:b380::/48");
		expect(addressForHash("2a02:26f7:b381::1", RELAY)).toBe("2a02:26f7:b381::/48");
	});

	it("groups any other IPv6 address by its /64, where a device's temporary addresses change", () => {
		const morning = addressForHash("2001:db8:1234:5678:a1b2:c3d4:e5f6:789", HOME);
		const afternoon = addressForHash("2001:db8:1234:5678:1f2e:3d4c:5b6a:7988", HOME);
		expect(morning).toBe("2001:db8:1234:5678::/64");
		expect(afternoon).toBe(morning);
		// The next subscriber's link is someone else.
		expect(addressForHash("2001:db8:1234:5679::1", HOME)).not.toBe(morning);
		expect(addressForHash("2001:db8:1234:5678::1", null)).toBe(morning);
	});

	it("reads IPv6 however it is written", () => {
		const prefix = "2001:db8:0:0::/64";
		for (const written of [
			"2001:db8::1",
			"2001:0db8:0000:0000:0000:0000:0000:0001",
			"2001:DB8:0:0:0:0:0:1",
			"2001:db8::0.0.0.1",
		]) {
			expect(addressForHash(written, null), written).toBe(prefix);
		}
		expect(addressForHash("::1", null)).toBe("0:0:0:0::/64");
	});

	it("reads an IPv4 address written as IPv6 as IPv4", () => {
		expect(addressForHash("::ffff:203.0.113.7", null)).toBe("203.0.113.7");
		expect(addressForHash("::ffff:cb00:7107", null)).toBe("203.0.113.7");
		expect(addressForHash("::ffff:172.224.226.9", RELAY)).toBe("172.224.226.0/24");
	});

	it("hashes anything it cannot read as it came", () => {
		for (const given of [
			"",
			"not an address",
			"256.1.1.1",
			"1:2:3",
			"1::2::3",
			"fe80::1%eth0",
			"1:2:3:4:5:6:7:8:9",
		]) {
			expect(addressForHash(given, RELAY), given).toBe(given);
		}
	});
});

describe("networkOf", () => {
	it("reads Cloudflare's ASN and organisation", () => {
		expect(networkOf({ asn: 13335, asOrganization: "Cloudflare, Inc.", country: "DE" })).toEqual({
			asn: 13335,
			asOrganization: "Cloudflare, Inc.",
		});
		expect(networkOf({ asn: 13335 })).toEqual({ asn: 13335, asOrganization: null });
		expect(networkOf({ asOrganization: " Example Hosting " })).toEqual({
			asn: null,
			asOrganization: "Example Hosting",
		});
	});

	it("is null for a `cf` that names no network, or none", () => {
		expect(networkOf(undefined)).toBeNull();
		expect(networkOf(null)).toBeNull();
		expect(networkOf({ country: "DE" })).toBeNull();
		expect(networkOf({ asn: "13335", asOrganization: "" })).toBeNull();
		expect(networkOf({ asn: 0, asOrganization: "  " })).toBeNull();
		expect(networkOf({ asn: 1.5 })).toBeNull();
	});
});
