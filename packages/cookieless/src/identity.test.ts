/**
 * What the cookieless hash is given of a visitor (`identity.ts`): their user
 * agent without its versions, held to a corpus of real browsers' user
 * agents, each before and after an update, and to the devices that must
 * stay apart; and their address, grouped on relay networks and by IPv6
 * link, exact elsewhere.
 */

import { describe, expect, it } from "vitest";
import {
	addressForHash,
	isRelayNetwork,
	networkOf,
	RELAY_ASNS,
	userAgentForHash,
	type VisitorNetwork,
} from "./identity.ts";

/**
 * One device's user agent before and after an update of its browser, its
 * app or its operating system: each must hash as the same visitor.
 */
const UPDATES: Record<string, [before: string, after: string]> = {
	"Chrome, Windows (reduced)": [
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	],
	"Chrome, macOS (reduced)": [
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	],
	"Chrome, Linux (reduced)": [
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	],
	"Chrome, ChromeOS, its platform updated": [
		"Mozilla/5.0 (X11; CrOS x86_64 15917.71.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
		"Mozilla/5.0 (X11; CrOS x86_64 16033.48.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
	],
	"Chrome, Android phone (reduced)": [
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
	],
	"Chrome, Android, before reduction, Android updated": [
		"Mozilla/5.0 (Linux; Android 13; SM-S908B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.5414.86 Mobile Safari/537.36",
		"Mozilla/5.0 (Linux; Android 14; SM-S908B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.5481.65 Mobile Safari/537.36",
	],
	"Chrome, iPhone, iOS updated": [
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.90 Mobile/15E148 Safari/604.1",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_6_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
	],
	"Edge, Windows": [
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
	],
	"Edge, Android": [
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 EdgA/130.0.0.0",
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0",
	],
	"Edge, iPhone": [
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/130.2849.80 Mobile/15E148 Safari/605.1.15",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/131.2903.68 Mobile/15E148 Safari/605.1.15",
	],
	"Safari, macOS": [
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
	],
	"Safari, iPhone, iOS updated": [
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
	],
	"Safari, iPhone, to Safari 26, whose iOS stays 18_6": [
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
	],
	"Safari, iPad in its mobile mode": [
		"Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
		"Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
	],
	"Firefox, Windows": [
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
	],
	"Firefox, macOS": [
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
	],
	"Firefox, Ubuntu": [
		"Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
		"Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
	],
	"Firefox, Android, Android updated": [
		"Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0",
		"Mozilla/5.0 (Android 15; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0",
	],
	"Firefox, iPhone": [
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/132.1 Mobile/15E148 Safari/605.1.15",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15",
	],
	"Samsung Internet (reduced)": [
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36",
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
	],
	"Samsung Internet, before reduction, Android updated": [
		"Mozilla/5.0 (Linux; Android 13; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/22.0 Chrome/111.0.5563.116 Mobile Safari/537.36",
		"Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.5790.168 Mobile Safari/537.36",
	],
	"Opera, Windows": [
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/116.0.0.0",
	],
	"Android WebView, a security update": [
		"Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/127.0.6533.103 Mobile Safari/537.36",
		"Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240905.003; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/128.0.6613.127 Mobile Safari/537.36",
	],
	"MIUI Browser": [
		"Mozilla/5.0 (Linux; U; Android 12; zh-cn; 2201123C Build/SKQ1.211006.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/100.0.4896.127 Mobile Safari/537.36 XiaoMi/MiuiBrowser/17.1.70906 swan-mibrowser",
		"Mozilla/5.0 (Linux; U; Android 12; zh-cn; 2201123C Build/SKQ1.211006.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/109.0.5414.118 Mobile Safari/537.36 XiaoMi/MiuiBrowser/18.0.30528 swan-mibrowser",
	],
	"Facebook's in-app browser, iPhone": [
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.37.106;FBBV/636512143;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5.1;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5;FBRV/638211584]",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/473.0.0.40.109;FBBV/641822314;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.6;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5;FBRV/643511390]",
	],
	"Instagram's in-app browser, iPhone": [
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 339.0.3.12.91 (iPhone15,2; iOS 17_5_1; en_US; en; scale=3.00; 1179x2556; 0)",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 345.0.5.20.92 (iPhone15,2; iOS 17_6; en_US; en; scale=3.00; 1179x2556; 0)",
	],
	"An Electron app": [
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Slack/4.40.128 Chrome/128.0.6613.186 Electron/32.2.0 Safari/537.36",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Slack/4.41.105 Chrome/130.0.6723.137 Electron/33.2.1 Safari/537.36",
	],
};

/**
 * Devices that must stay apart once their versions are gone: browsers,
 * operating systems, device classes and models, each pair of which a
 * household could own and the hash told apart before.
 */
const DISTINCT: Record<string, string> = {
	"Chrome, Windows 10/11":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	"Chrome, Windows 7":
		"Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36",
	"Chrome, 32-bit Windows":
		"Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	"Chrome, macOS":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	"Chrome, Linux":
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	"Chrome, ChromeOS":
		"Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	"Chrome, ARM ChromeOS":
		"Mozilla/5.0 (X11; CrOS aarch64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	"Chrome, Android phone":
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
	"Chrome, Android tablet":
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	"Chrome, iPhone":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
	"Chrome, iPad":
		"Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
	"Chrome, Galaxy S22 before reduction":
		"Mozilla/5.0 (Linux; Android 13; SM-S901B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.5414.86 Mobile Safari/537.36",
	"Chrome, Galaxy S22 Ultra before reduction":
		"Mozilla/5.0 (Linux; Android 13; SM-S908B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.5414.86 Mobile Safari/537.36",
	"Chrome, Nokia 6.1 Plus":
		"Mozilla/5.0 (Linux; Android 10; Nokia 6.1 Plus) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.5414.86 Mobile Safari/537.36",
	"Chrome, Nokia 8.3 Plus":
		"Mozilla/5.0 (Linux; Android 10; Nokia 8.3 Plus) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.5414.86 Mobile Safari/537.36",
	"Edge, Windows":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
	"Edge, Android":
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0",
	"Edge, iPhone":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/131.2903.68 Mobile/15E148 Safari/605.1.15",
	"Opera, Windows":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/116.0.0.0",
	"Safari, macOS (and an iPad asking for desktop sites)":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
	"Safari, iPhone":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
	"Safari, iPad":
		"Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
	"Safari, iPod touch":
		"Mozilla/5.0 (iPod touch; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1",
	"Firefox, Windows":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
	"Firefox, macOS":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
	"Firefox, Linux": "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
	"Firefox, Ubuntu":
		"Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
	"Firefox, Android phone": "Mozilla/5.0 (Android 15; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0",
	"Firefox, Android tablet": "Mozilla/5.0 (Android 15; Tablet; rv:133.0) Gecko/133.0 Firefox/133.0",
	"Firefox, iPhone":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15",
	"Samsung Internet":
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
	"Samsung Internet, Galaxy S23 before reduction":
		"Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.5790.168 Mobile Safari/537.36",
	"Samsung Internet, Galaxy S23 Ultra before reduction":
		"Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.5790.168 Mobile Safari/537.36",
	"Samsung Internet, DeX":
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Safari/537.36",
	"WebView, Pixel 8":
		"Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/127.0.6533.103 Mobile Safari/537.36",
	"WebView, Pixel 8 Pro":
		"Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/127.0.6533.103 Mobile Safari/537.36",
	"Facebook, iPhone 14 Pro":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.37.106;FBBV/636512143;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5.1;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5;FBRV/638211584]",
	"Facebook, iPhone 13":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.37.106;FBBV/636512143;FBDV/iPhone14,5;FBMD/iPhone;FBSN/iOS;FBSV/17.5.1;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5;FBRV/638211584]",
	"Facebook, iPhone 14 Pro, in German":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.37.106;FBBV/636512143;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5.1;FBSS/3;FBID/phone;FBLC/de_DE;FBOP/5;FBRV/638211584]",
	"Instagram, iPhone 14 Pro":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 339.0.3.12.91 (iPhone15,2; iOS 17_5_1; en_US; en; scale=3.00; 1179x2556; 0)",
	"An Electron app":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Slack/4.41.105 Chrome/130.0.6723.137 Electron/33.2.1 Safari/537.36",
	"Another Electron app":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Code/1.95.3 Chrome/128.0.6613.186 Electron/32.2.1 Safari/537.36",
};

describe("userAgentForHash", () => {
	it.each(Object.entries(UPDATES))(
		"keeps one device one visitor through an update: %s",
		(_, [before, after]) => {
			expect(before).not.toBe(after);
			expect(userAgentForHash(before)).toBe(userAgentForHash(after));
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

	it("takes the versions out and leaves the browser, the system and the device", () => {
		expect(userAgentForHash(DISTINCT["Chrome, Windows 10/11"] as string)).toBe(
			"Mozilla/ (Windows NT 10.0; Win64; x64) AppleWebKit/ (KHTML, like Gecko) Chrome/ Safari/",
		);
		expect(userAgentForHash(DISTINCT["Safari, iPhone"] as string)).toBe(
			"Mozilla/ (iPhone; CPU iPhone OS like Mac OS X) AppleWebKit/ (KHTML, like Gecko) Version/ Mobile/ Safari/",
		);
		expect(userAgentForHash(DISTINCT["Firefox, Android phone"] as string)).toBe(
			"Mozilla/ (Android; Mobile; rv:) Gecko/ Firefox/",
		);
		expect(userAgentForHash(DISTINCT["WebView, Pixel 8"] as string)).toBe(
			"Mozilla/ (Linux; Android; Pixel 8 Build/; wv) AppleWebKit/ (KHTML, like Gecko) Version/ Chrome/ Mobile Safari/",
		);
		expect(userAgentForHash(DISTINCT["Chrome, ChromeOS"] as string)).toBe(
			"Mozilla/ (X11; CrOS x86_64) AppleWebKit/ (KHTML, like Gecko) Chrome/ Safari/",
		);
	});

	it("keeps what sits where a version might and is the device's", () => {
		const facebook = userAgentForHash(DISTINCT["Facebook, iPhone 14 Pro"] as string);
		expect(facebook).toContain("FBDV/iPhone15,2");
		expect(facebook).toContain("FBLC/en_US");
		expect(facebook).not.toContain("470.0");
		expect(
			userAgentForHash("Mozilla/5.0 (Linux; Android 9; SM-A505FN/DS) Chrome/100.0.0.0"),
		).toContain("SM-A505FN/DS");
		expect(userAgentForHash("Dalvik/2.1.0 (Linux; U; Android 13; FBCA/armeabi-v7a)")).toContain(
			"FBCA/armeabi-v7a",
		);
		const instagram = userAgentForHash(DISTINCT["Instagram, iPhone 14 Pro"] as string);
		expect(instagram).toContain("(iPhone15,2; iOS; en_US; en; scale=3.00; 1179x2556; 0)");
		expect(instagram).not.toContain("339.0");
	});

	it("leaves a user agent with no versions as it is", () => {
		for (const userAgent of ["Test User Agent", "curl", "Mozilla (compatible; Example)"]) {
			expect(userAgentForHash(userAgent)).toBe(userAgent);
		}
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
