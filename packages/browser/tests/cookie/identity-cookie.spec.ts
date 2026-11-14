/*
 * The identity cookie: its name and format, read back by a server; when the
 * extension writes it, deletes it, and keeps nothing; and the domain it is
 * shared on, as posthog-js's cookie store chooses it.
 *
 * The domain cases after PostHog's tests (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/browser/src/__tests__/storage.test.ts's `seekFirstNonPublicSubDomain`
 * and `chooseCookieDomain` cases, and cookie-public-suffix.test.ts.
 */

import {
	identityCookie,
	IdentityCookieExtension,
	identityCookieName,
	liveSessionOf,
	parseIdentityCookie,
	readIdentityCookie,
	resetSubDomainCache,
	serializeIdentityCookie,
	SESSION_IDLE_TIMEOUT_MS,
	SESSION_MAX_LENGTH_MS,
} from "../../src/cookie/index.ts";
import {
	chooseCookieDomain,
	isCrossDomainCookie,
	seekFirstNonPublicSubDomain,
} from "../../src/cookie/domain.ts";
import { createTestClient, type TestClient } from "../support/test-client.ts";

/**
 * A browser's cookie jar for one page, as far as these tests need it: a
 * cookie on a domain the page is not under, or on a public suffix, is
 * refused; an expiry in the past deletes; reading lists name=value pairs.
 */
class FakeJar {
	readonly writes: string[] = [];
	// By name and where it is kept, as a browser keeps them: a cookie on the page's own host
	// alone and one on its domain are two, listed in the order they were made.
	private readonly _cookies = new Map<string, { name: string; value: string; domain: string }>();
	constructor(
		private readonly _hostname: string,
		private readonly _publicSuffixes: readonly string[] = [
			"com",
			"co",
			"dev",
			"app",
			"workers.dev",
			"vercel.app",
		],
	) {}

	get cookie(): string {
		return [...this._cookies.values()].map(({ name, value }) => `${name}=${value}`).join("; ");
	}

	set cookie(line: string) {
		this.writes.push(line);
		const [pair = "", ...attributes] = line.split(";").map((part) => part.trim());
		const index = pair.indexOf("=");
		const name = pair.slice(0, index);
		const value = pair.slice(index + 1);
		let domain = this._hostname;
		let hostOnly = true;
		let expired = false;
		for (const attribute of attributes) {
			const [key = "", raw = ""] = attribute.split("=");
			const lower = key.toLowerCase();
			if (lower === "domain") {
				domain = raw.replace(/^\./, "");
				hostOnly = false;
			}
			if (lower === "max-age" && Number(raw) <= 0) expired = true;
			if (lower === "expires" && Date.parse(raw) < Date.now()) expired = true;
		}
		// a cookie for a domain the page is not under, or for a public suffix, is refused
		if (!(this._hostname === domain || this._hostname.endsWith(`.${domain}`))) return;
		if (this._publicSuffixes.includes(domain)) return;
		const key = `${name}\u0000${hostOnly ? "" : domain}`;
		if (expired) {
			this._cookies.delete(key);
		} else if (this._cookies.has(key)) {
			(this._cookies.get(key) as { value: string }).value = value;
		} else {
			this._cookies.set(key, { name, value, domain });
		}
	}

	domainOf(name: string): string | undefined {
		return [...this._cookies.values()].find((cookie) => cookie.name === name)?.domain;
	}

	/** How many cookies of the name it keeps, wherever. */
	count(name: string): number {
		return [...this._cookies.values()].filter((cookie) => cookie.name === name).length;
	}
}

const TOKEN = "phc_cookie_test";
const NAME = identityCookieName(TOKEN);

function installed(
	options: {
		hostname?: string;
		client?: Parameters<typeof createTestClient>[0];
		cookie?: Parameters<typeof identityCookie>[0];
	} = {},
) {
	const hostname = options.hostname ?? "www.example.com";
	const jar = new FakeJar(hostname);
	const client: TestClient = createTestClient({
		projectToken: TOKEN,
		distinctId: "visitor-1",
		anonymousId: "visitor-1",
		session: { sessionId: "session-1", windowId: "window-1", sessionStartTimestamp: 1_000 },
		...options.client,
	});
	const extension = identityCookie({ jar, hostname, secure: false, ...options.cookie });
	void extension.setup(client);
	return { jar, client, extension };
}

afterEach(() => {
	resetSubDomainCache();
	vi.useRealTimers();
});

describe("the identity cookie's format", () => {
	it("is named for the project, its token sanitized as posthog-js's cookie is", () => {
		expect(identityCookieName("phc_abc")).toBe("plovent_phc_abc");
		expect(identityCookieName("a+b/c=")).toBe("plovent_aPLbSLcEQ");
	});

	it("is under 256 bytes of JSON, read back whole", () => {
		const cookie = {
			distinctId: "0199c0de-7a2b-7c3d-8e4f-5a6b7c8d9e0f",
			isIdentified: true,
			anonymousId: "0199c0de-7a2b-7c3d-8e4f-5a6b7c8d9e11",
			sessionId: "0199c0de-7a2b-7c3d-8e4f-5a6b7c8d9e10",
			sessionStartTimestamp: 1_760_000_000_000,
			lastActivityTimestamp: 1_760_000_060_000,
		};
		const value = serializeIdentityCookie(cookie);
		expect(encodeURIComponent(value).length).toBeLessThan(256);
		expect(parseIdentityCookie(value)).toEqual(cookie);
		// An anonymous visitor's anonymous id is their distinct id: kept once.
		const anonymous = serializeIdentityCookie({
			distinctId: "a",
			isIdentified: false,
			anonymousId: "a",
		});
		expect(anonymous).toBe('{"d":"a"}');
		expect(parseIdentityCookie(anonymous)).toEqual({
			distinctId: "a",
			isIdentified: false,
			anonymousId: "a",
		});
	});

	it("reads nothing a visitor could send in its place", () => {
		for (const value of [
			"",
			"{",
			"[]",
			"null",
			'{"d":1}',
			'{"d":""}',
			`{"d":"${"x".repeat(201)}"}`,
		]) {
			expect(parseIdentityCookie(value)).toBeUndefined();
		}
		// a session that does not read is left out, the visitor kept
		expect(parseIdentityCookie('{"d":"v","s":5,"st":"x"}')).toEqual({
			distinctId: "v",
			isIdentified: false,
			anonymousId: "v",
		});
		// an identified visitor's anonymous id, where the cookie kept one; none where it
		// is from before it did, or does not read
		expect(parseIdentityCookie('{"d":"ada@example.com","i":1,"a":"anon-1"}')).toEqual({
			distinctId: "ada@example.com",
			isIdentified: true,
			anonymousId: "anon-1",
		});
		expect(parseIdentityCookie('{"d":"ada@example.com","i":1}')).toEqual({
			distinctId: "ada@example.com",
			isIdentified: true,
		});
		expect(parseIdentityCookie(`{"d":"ada@example.com","i":1,"a":"${"x".repeat(101)}"}`)).toEqual({
			distinctId: "ada@example.com",
			isIdentified: true,
		});
	});

	it("is read from a Cookie header among others, encoded as the page writes it", () => {
		const value = encodeURIComponent(
			serializeIdentityCookie({ distinctId: "v 1", isIdentified: false }),
		);
		const header = `theme=dark; ${NAME}=${value}; ph_${TOKEN}_posthog=%7B%7D`;
		expect(readIdentityCookie(header, TOKEN)).toEqual({
			distinctId: "v 1",
			isIdentified: false,
			anonymousId: "v 1",
		});
		expect(readIdentityCookie("theme=dark", TOKEN)).toBeUndefined();
		expect(readIdentityCookie(null, TOKEN)).toBeUndefined();
		// a malformed escape is read as it is, and then refused
		expect(readIdentityCookie(`${NAME}=%E0%A4%A`, TOKEN)).toBeUndefined();
	});

	it("names a session only while it lives, by the client's own rules", () => {
		const cookie = {
			distinctId: "v",
			isIdentified: false,
			sessionId: "s",
			sessionStartTimestamp: 0,
			lastActivityTimestamp: 1_000,
		};
		expect(liveSessionOf(cookie, 1_000 + SESSION_IDLE_TIMEOUT_MS)).toBe("s");
		expect(liveSessionOf(cookie, 1_001 + SESSION_IDLE_TIMEOUT_MS)).toBeUndefined();
		expect(
			liveSessionOf(
				{ ...cookie, lastActivityTimestamp: SESSION_MAX_LENGTH_MS },
				SESSION_MAX_LENGTH_MS + 1,
			),
		).toBeUndefined();
		expect(liveSessionOf({ distinctId: "v", isIdentified: false })).toBeUndefined();
	});
});

describe("identityCookie()", () => {
	it("is named for getExtension", () => {
		expect(identityCookie().name).toBe(IdentityCookieExtension);
	});

	it("keeps the visitor, and their session, as the page starts", () => {
		const { jar, extension } = installed();
		expect(extension.read()).toMatchObject({
			distinctId: "visitor-1",
			isIdentified: false,
			sessionId: "session-1",
			sessionStartTimestamp: 1_000,
		});
		const line = jar.writes.find((write) => write.startsWith(`${NAME}=%`)) ?? "";
		expect(line).toContain("; SameSite=Lax; path=/");
		expect(line).toMatch(/; expires=[^;]+ GMT/);
		expect(line).not.toContain("; secure");
	});

	it("lasts a year by default, and as long as it is told", () => {
		vi.useFakeTimers({ now: Date.UTC(2026, 9, 9) });
		const { jar } = installed();
		expect(jar.writes.at(-1)).toContain(`expires=${new Date(Date.UTC(2027, 9, 9)).toUTCString()}`);
		const short = installed({ cookie: { days: 2 } });
		expect(short.jar.writes.at(-1)).toContain(
			`expires=${new Date(Date.UTC(2026, 9, 11)).toUTCString()}`,
		);
	});

	it("is Secure where told, as on an https page", () => {
		const { jar } = installed({ cookie: { secure: true } });
		expect(jar.writes.at(-1)).toContain("; secure");
	});

	it("says an identified visitor is one", () => {
		const { extension } = installed({
			client: { distinctId: "ada@example.com", anonymousId: "device-1" },
		});
		expect(extension.read()).toMatchObject({ distinctId: "ada@example.com", isIdentified: true });
	});

	it("follows identify and reset", () => {
		const { client, extension } = installed();
		client.distinctId = "ada@example.com";
		client.publishIdentify({
			distinctId: "ada@example.com",
			previousDistinctId: "visitor-1",
			wasIdentified: false,
			set: undefined,
			setOnce: undefined,
		});
		// Identified: the anonymous id is kept beside the distinct id, for the Worker to name
		// the visitor by on Cloudflare's spans.
		expect(extension.read()).toMatchObject({
			distinctId: "ada@example.com",
			isIdentified: true,
			anonymousId: "visitor-1",
		});

		client.distinctId = "visitor-2";
		client.anonymousId = "visitor-2";
		client.session = { sessionId: "", windowId: "", sessionStartTimestamp: 0 };
		client.publishReset();
		// Reset: a new anonymous visitor, whose anonymous id is the new one.
		expect(extension.read()).toEqual({
			distinctId: "visitor-2",
			isIdentified: false,
			anonymousId: "visitor-2",
		});
	});

	it("drops a visitor whose id no server would read, rather than keep the one before", () => {
		const { client, extension } = installed();
		expect(extension.read()?.distinctId).toBe("visitor-1");
		client.distinctId = "x".repeat(201);
		client.publishIdentify({
			distinctId: client.distinctId,
			previousDistinctId: "visitor-1",
			wasIdentified: false,
			set: undefined,
			setOnce: undefined,
		});
		expect(extension.read()).toBeUndefined();
	});

	it("writes activity at most once a minute, and a new session at once", () => {
		vi.useFakeTimers({ now: 100_000 });
		const { jar, client, extension } = installed();
		const writes = () => jar.writes.filter((write) => write.startsWith(`${NAME}=%`)).length;
		expect(writes()).toBe(1);

		vi.advanceTimersByTime(30_000);
		client.capture("$pageview");
		expect(writes()).toBe(1);

		vi.advanceTimersByTime(30_000);
		client.capture("$pageview");
		expect(writes()).toBe(2);
		expect(extension.read()?.lastActivityTimestamp).toBe(160_000);

		client.session = {
			sessionId: "session-2",
			windowId: "window-2",
			sessionStartTimestamp: 160_001,
		};
		client.capture("$pageview");
		expect(writes()).toBe(3);
		expect(extension.read()?.sessionId).toBe("session-2");
	});

	it("keeps nothing where the client keeps nothing, and clears what a past page left", () => {
		const jar = new FakeJar("www.example.com");
		jar.cookie = `${NAME}=${encodeURIComponent(serializeIdentityCookie({ distinctId: "old", isIdentified: false }))}; path=/`;
		const client = createTestClient({ projectToken: TOKEN, persistent: false });
		const extension = identityCookie({ jar, hostname: "www.example.com", crossSubdomain: false });
		void extension.setup(client);
		expect(extension.read()).toBeUndefined();
		client.capture("$pageview");
		expect(jar.cookie).toBe("");
	});

	it("sets nothing before consent, keeps the visitor once given, and deletes them once withdrawn", () => {
		const { jar, client, extension } = installed({ client: { canCapture: false } });
		expect(extension.read()).toBeUndefined();
		expect(jar.writes).toEqual([]);

		client.publishConsent(true);
		expect(extension.read()?.distinctId).toBe("visitor-1");

		client.publishConsent(false);
		expect(extension.read()).toBeUndefined();
		expect(jar.cookie).not.toContain(NAME);
	});

	it("takes over the copy a server set on the page's own host for a first visit, and a no deletes both", () => {
		// `@plovent/worker`'s, set with the page: on its own host alone, made first.
		const jar = new FakeJar("www.example.com");
		jar.cookie = `${NAME}=${encodeURIComponent(serializeIdentityCookie({ distinctId: "visitor-1", isIdentified: false }))}; Path=/; Max-Age=31536000; SameSite=Lax`;
		const client = createTestClient({
			projectToken: TOKEN,
			distinctId: "visitor-1",
			anonymousId: "visitor-1",
			session: { sessionId: "session-1", windowId: "window-1", sessionStartTimestamp: 1_000 },
		});
		const extension = identityCookie({ jar, hostname: "www.example.com", secure: false });
		void extension.setup(client);
		// One cookie, shared across the site's subdomains: the server's own host's copy, which
		// would be sent first and read in its place once this one changes, is gone.
		expect(jar.count(NAME)).toBe(1);
		expect(jar.domainOf(NAME)).toBe("example.com");
		expect(extension.read()).toMatchObject({ distinctId: "visitor-1", sessionId: "session-1" });
		// Deleted once a page, not at every write.
		const deletions = () =>
			jar.writes.filter(
				(write) =>
					write === `${NAME}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax; path=/`,
			).length;
		expect(deletions()).toBe(1);
		client.distinctId = "ada@example.com";
		client.publishIdentify({
			distinctId: "ada@example.com",
			previousDistinctId: "visitor-1",
			wasIdentified: false,
			set: undefined,
			setOnce: undefined,
		});
		expect(deletions()).toBe(1);
		expect(extension.read()?.distinctId).toBe("ada@example.com");
		// A server's copy set again, then a no: neither is left.
		jar.cookie = `${NAME}=${encodeURIComponent(serializeIdentityCookie({ distinctId: "visitor-1", isIdentified: false }))}; Path=/`;
		expect(jar.count(NAME)).toBe(2);
		client.publishConsent(false);
		expect(jar.count(NAME)).toBe(0);
	});

	it("stops with the client", () => {
		const { client, extension, jar } = installed();
		extension.dispose?.();
		const before = jar.writes.length;
		client.capture("$pageview");
		expect(jar.writes.length).toBe(before);
	});
});

describe("the domain it is shared on", () => {
	it("is the site's own, across its subdomains", () => {
		const { jar } = installed({ hostname: "app.example.co" });
		expect(jar.domainOf(NAME)).toBe("example.co");
		expect(jar.writes.at(-1)).toContain("; domain=.example.co");
	});

	it("skips a public suffix, as the browser refuses it", () => {
		const jar = new FakeJar("site.user.workers.dev");
		expect(seekFirstNonPublicSubDomain("site.user.workers.dev", jar)).toBe("user.workers.dev");
		// the probes are deleted again
		expect(jar.cookie).toBe("");
	});

	it("is the page's own host on localhost, and on hosts posthog-js keeps it off", () => {
		expect(chooseCookieDomain("localhost", true, new FakeJar("localhost"))).toBe("");
		expect(isCrossDomainCookie("my-site.vercel.app")).toBe(false);
		expect(isCrossDomainCookie("my-site.herokuapp.com")).toBe(false);
		expect(isCrossDomainCookie("my-site.netlify.app")).toBe(false);
		expect(isCrossDomainCookie("www.example.com")).toBe(true);
		expect(isCrossDomainCookie(undefined)).toBe(false);
		const { jar } = installed({ hostname: "my-site.vercel.app" });
		expect(jar.writes.at(-1)).not.toContain("domain=");
	});

	it("is not shared where told not to be", () => {
		const { jar } = installed({ cookie: { crossSubdomain: false } });
		expect(jar.writes.at(-1)).not.toContain("domain=");
		expect(jar.domainOf(NAME)).toBe("www.example.com");
	});
});
