// @vitest-environment jsdom
/**
 * `@plovent/browser/beacon`: a page's views reported to the site's own
 * server, as the page loads, as a single-page app moves to another path, and
 * as the page is shown again from the back-forward cache; the site's own
 * events, by `capture` and by a click on what names one; each sent once
 * more, under its id, where the send failed; nothing from a browser driven
 * by automation.
 */

import { capture, pageviewBeacon } from "../src/beacon.ts";

type Sent = { path: string; body: Record<string, unknown>; init: RequestInit };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Every send, by the page's fetch, answered as `answer` says (204 unless). */
function beacons(
	answer: (sent: Sent) => Response | Promise<Response> = () => new Response(null, { status: 204 }),
): {
	sent: Sent[];
} {
	const sent: Sent[] = [];
	vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
		const one = { path, body: JSON.parse(String(init.body)) as Record<string, unknown>, init };
		sent.push(one);
		return answer(one);
	});
	return { sent };
}

/** What a send says of its page, as the tests read it: its URL, title and event. */
const page = ({ body }: Sent) => [new URL(String(body.u)).pathname, body.t, body.e];

describe("a page's views, reported to the site's server", () => {
	let stop: (() => void) | undefined;

	beforeEach(() => {
		history.replaceState(null, "", "/start");
		document.title = "Start";
	});

	afterEach(() => {
		stop?.();
		stop = undefined;
		vi.unstubAllGlobals();
		vi.useRealTimers();
		vi.restoreAllMocks();
		document.body.innerHTML = "";
	});

	it("reports the page as it loads: its URL, referrer and title, and an id of its own, and nothing of the device", () => {
		const reported = beacons();
		stop = pageviewBeacon();
		expect(reported.sent).toEqual([
			{
				path: "/_p/v",
				body: {
					i: expect.stringMatching(UUID),
					u: `${location.origin}/start`,
					r: document.referrer,
					t: "Start",
				},
				init: expect.objectContaining({ method: "POST", keepalive: true }),
			},
		]);
	});

	it("reports a visitor whose browser sends Global Privacy Control, as the deployment keeps nothing of them", () => {
		const reported = beacons();
		Object.defineProperty(navigator, "globalPrivacyControl", { configurable: true, value: true });
		try {
			stop = pageviewBeacon();
			capture("signup");
			expect(reported.sent.map(({ body }) => body.e)).toEqual([undefined, "signup"]);
		} finally {
			Object.defineProperty(navigator, "globalPrivacyControl", {
				configurable: true,
				value: undefined,
			});
		}
	});

	it("reports nothing more once the visitor has said no to the project, read at each send", () => {
		const reported = beacons();
		stop = pageviewBeacon({ token: "phc_shop" });
		document.cookie = "__ph_opt_in_out_phc_shop=0; path=/";
		try {
			capture("after_no");
			expect(reported.sent.map(({ body }) => body.e)).toEqual([undefined]);
			// Another project's no is not this one's.
			document.cookie = "__ph_opt_in_out_phc_shop=1; path=/";
			document.cookie = "__ph_opt_in_out_phc_other=0; path=/";
			capture("after_yes");
			expect(reported.sent.map(({ body }) => body.e)).toEqual([undefined, "after_yes"]);
		} finally {
			document.cookie = "__ph_opt_in_out_phc_shop=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
			document.cookie = "__ph_opt_in_out_phc_other=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
		}
	});

	it("sends the site's cookies to the site's own server only, where its consent cookie is read", () => {
		const reported = beacons();
		stop = pageviewBeacon();
		expect(reported.sent[0]?.init.credentials).toBe("same-origin");
	});

	it("names the project where given a token, for the deployment to record it by", () => {
		const reported = beacons();
		stop = pageviewBeacon({ path: "https://shop.example/_p/v", token: "phc_shop" });
		expect(reported.sent).toEqual([
			expect.objectContaining({
				path: "https://shop.example/_p/v",
				body: expect.objectContaining({ k: "phc_shop" }),
			}),
		]);
	});

	describe("the count cookie, where the deployment counts the visitor by it", () => {
		const COOKIE = "plovent_count_phc_shop";
		const ID = "a2VwdF9ieV90aGVfYmVhY29u";
		const kept = () =>
			document.cookie
				.split("; ")
				.find((cookie) => cookie.startsWith(`${COOKIE}=`))
				?.slice(COOKIE.length + 1);
		const json = (body: Record<string, unknown>) =>
			new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
		const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

		afterEach(() => {
			document.cookie = `${COOKIE}=; Max-Age=0; Path=/`;
			document.cookie = "__ph_opt_in_out_phc_shop=; Max-Age=0; Path=/";
		});

		it("keeps the id the answer gives, a session cookie, and sends it with every send after", async () => {
			const reported = beacons(({ body }) =>
				json(body.c ? { status: "Ok" } : { status: "Ok", c: ID }),
			);
			stop = pageviewBeacon({ token: "phc_shop" });
			await settled();
			expect(kept()).toBe(ID);
			capture("signup");
			expect(reported.sent.map(({ body }) => body.c)).toEqual([undefined, ID]);
		});

		it("sends the one the site's server set on the page, and removes it where the answer says", async () => {
			document.cookie = `${COOKIE}=${ID}; Path=/`;
			const reported = beacons(() => json({ status: "Ok", c: null }));
			stop = pageviewBeacon({ token: "phc_shop" });
			expect(reported.sent[0]?.body.c).toBe(ID);
			await settled();
			expect(kept()).toBeUndefined();
			capture("later");
			expect(reported.sent[1]?.body).not.toHaveProperty("c");
		});

		it("keeps nothing an answer says that is no id, nor where the answer says nothing, or is no JSON", async () => {
			const answers = [
				json({ status: "Ok", c: "not an id; Path=/" }),
				json({ status: "Ok" }),
				new Response(null, { status: 204 }),
			];
			beacons(() => answers.shift() ?? new Response(null, { status: 204 }));
			stop = pageviewBeacon({ token: "phc_shop" });
			capture("one");
			capture("two");
			await settled();
			expect(kept()).toBeUndefined();
		});

		it("is removed at a no, and none is sent after", async () => {
			document.cookie = `${COOKIE}=${ID}; Path=/`;
			const reported = beacons(() => json({ status: "Ok" }));
			stop = pageviewBeacon({ token: "phc_shop" });
			document.cookie = "__ph_opt_in_out_phc_shop=0; Path=/";
			capture("after_no");
			expect(reported.sent).toHaveLength(1);
			expect(kept()).toBeUndefined();
		});

		it("is never kept by a beacon that names no project, whose cookie it cannot name", async () => {
			const reported = beacons(() => json({ status: "Ok", c: ID }));
			stop = pageviewBeacon();
			await settled();
			expect(document.cookie).not.toContain("plovent_count_");
			expect(reported.sent[0]?.body).not.toHaveProperty("c");
		});
	});

	it("reports a single-page app's move to another path once its title has followed, and not a change of query alone", () => {
		vi.useFakeTimers();
		const reported = beacons();
		stop = pageviewBeacon({ path: "/stats/v" });
		history.pushState(null, "", "/pricing");
		document.title = "Pricing";
		vi.advanceTimersByTime(100);
		history.replaceState(null, "", "/pricing?plan=pro");
		vi.advanceTimersByTime(100);
		expect(reported.sent.map(({ path, body }) => [path, body.u, body.t])).toEqual([
			["/stats/v", `${location.origin}/start`, "Start"],
			["/stats/v", `${location.origin}/pricing`, "Pricing"],
		]);
	});

	it("reports going back, and a page shown again from the back-forward cache", () => {
		vi.useFakeTimers();
		const reported = beacons();
		stop = pageviewBeacon();
		history.pushState(null, "", "/next");
		vi.advanceTimersByTime(100);
		history.replaceState(null, "", "/start");
		window.dispatchEvent(new PopStateEvent("popstate"));
		vi.advanceTimersByTime(100);
		const shown = new Event("pageshow") as PageTransitionEvent;
		Object.defineProperty(shown, "persisted", { value: true });
		window.dispatchEvent(shown);
		// A first load's own `pageshow` is no restore.
		window.dispatchEvent(new Event("pageshow"));
		expect(reported.sent.map(({ body }) => new URL(String(body.u)).pathname)).toEqual([
			"/start",
			"/next",
			"/start",
			"/start",
		]);
	});

	it("waits for a prerendered page to be shown", () => {
		const reported = beacons();
		Object.defineProperty(document, "prerendering", { configurable: true, value: true });
		try {
			stop = pageviewBeacon();
			expect(reported.sent).toHaveLength(0);
			document.dispatchEvent(new Event("prerenderingchange"));
			expect(reported.sent).toHaveLength(1);
		} finally {
			Object.defineProperty(document, "prerendering", { configurable: true, value: false });
		}
	});

	it("reports nothing from a browser driven by automation, its own events included", () => {
		const reported = beacons();
		Object.defineProperty(navigator, "webdriver", { configurable: true, value: true });
		try {
			stop = pageviewBeacon();
			history.pushState(null, "", "/elsewhere");
			capture("signup");
			expect(reported.sent).toHaveLength(0);
		} finally {
			Object.defineProperty(navigator, "webdriver", { configurable: true, value: false });
		}
	});

	it("puts history back as it found it once stopped", () => {
		const push = history.pushState;
		const replace = history.replaceState;
		beacons();
		const end = pageviewBeacon();
		expect(history.pushState).not.toBe(push);
		end();
		expect(history.pushState).toBe(push);
		expect(history.replaceState).toBe(replace);
	});
});

describe("the site's own events", () => {
	let stop: (() => void) | undefined;

	beforeEach(() => {
		history.replaceState(null, "", "/pricing");
		document.title = "Pricing";
	});

	afterEach(() => {
		stop?.();
		stop = undefined;
		vi.unstubAllGlobals();
		vi.useRealTimers();
		document.body.innerHTML = "";
	});

	it("reports what capture names, with the page it happened on, each with an id of its own", () => {
		const reported = beacons();
		stop = pageviewBeacon({ token: "phc_shop" });
		capture("signup", { plan: "pro", seats: 3 });
		expect(reported.sent.map(page)).toEqual([
			["/pricing", "Pricing", undefined],
			["/pricing", "Pricing", "signup"],
		]);
		expect(reported.sent[1]?.body).toEqual(
			expect.objectContaining({ e: "signup", p: { plan: "pro", seats: 3 }, k: "phc_shop" }),
		);
		expect(reported.sent[1]?.body.i).not.toBe(reported.sent[0]?.body.i);
	});

	it("sends nothing where no beacon runs, nor once it has stopped", () => {
		const reported = beacons();
		capture("early");
		stop = pageviewBeacon();
		stop();
		stop = undefined;
		capture("late");
		expect(reported.sent.map(page)).toEqual([["/pricing", "Pricing", undefined]]);
	});

	it("reports a click on what names an event, or inside it, its properties from its attributes", () => {
		const reported = beacons();
		document.body.innerHTML = `
			<button data-plovent-event="signup" data-plovent-prop-plan="pro" data-plovent-prop-seat-count="3" data-role="cta"><span id="inner">Start</span></button>
			<button id="plain">Nothing</button>
			<a data-plovent-event="" id="unnamed">No name</a>`;
		stop = pageviewBeacon();
		document.getElementById("inner")?.click();
		document.getElementById("plain")?.click();
		document.getElementById("unnamed")?.click();
		expect(reported.sent.map(({ body }) => [body.e, body.p])).toEqual([
			[undefined, undefined],
			["signup", { plan: "pro", "seat-count": "3" }],
		]);
	});

	it("reports a click the page's own handler stops before it reaches the document", () => {
		const reported = beacons();
		document.body.innerHTML = `<button data-plovent-event="buy" id="buy">Buy</button>`;
		document.getElementById("buy")?.addEventListener("click", (event) => event.stopPropagation());
		stop = pageviewBeacon();
		document.getElementById("buy")?.click();
		expect(reported.sent.map(({ body }) => body.e)).toEqual([undefined, "buy"]);
	});

	it("listens for clicks no more once stopped", () => {
		const reported = beacons();
		document.body.innerHTML = `<button data-plovent-event="buy" id="buy">Buy</button>`;
		const end = pageviewBeacon();
		end();
		document.getElementById("buy")?.click();
		expect(reported.sent).toHaveLength(1);
	});
});

describe("a send that failed", () => {
	let stop: (() => void) | undefined;

	beforeEach(() => {
		history.replaceState(null, "", "/start");
		vi.useFakeTimers();
	});

	afterEach(() => {
		stop?.();
		stop = undefined;
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("is sent once more a few seconds later, under the same id, where the network failed", async () => {
		let failing = true;
		const reported = beacons(async () => {
			if (failing) throw new TypeError("Failed to fetch");
			return new Response(null, { status: 204 });
		});
		stop = pageviewBeacon();
		await vi.advanceTimersByTimeAsync(0);
		expect(reported.sent).toHaveLength(1);
		failing = false;
		await vi.advanceTimersByTimeAsync(3_000);
		expect(reported.sent).toHaveLength(2);
		expect(reported.sent[1]?.body).toEqual(reported.sent[0]?.body);
	});

	it("is sent once more where the server could not take it, and no more than once", async () => {
		const reported = beacons(() => new Response(null, { status: 503 }));
		stop = pageviewBeacon();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(reported.sent).toHaveLength(2);
		expect(reported.sent[1]?.body.i).toBe(reported.sent[0]?.body.i);
	});

	it("is not sent again where the server refused it, nor where it was taken", async () => {
		const answers = [400, 204];
		const reported = beacons(() => new Response(null, { status: answers.shift() ?? 204 }));
		stop = pageviewBeacon();
		capture("signup");
		await vi.advanceTimersByTimeAsync(10_000);
		expect(reported.sent).toHaveLength(2);
	});

	it("is not sent again where it has no id to be counted once by, on a page that is not secure", async () => {
		const own = Object.getOwnPropertyDescriptor(window.crypto, "randomUUID");
		Object.defineProperty(window.crypto, "randomUUID", { configurable: true, value: undefined });
		try {
			const reported = beacons(() => new Response(null, { status: 503 }));
			stop = pageviewBeacon();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(reported.sent).toHaveLength(1);
			expect(reported.sent[0]?.body).not.toHaveProperty("i");
		} finally {
			if (own) Object.defineProperty(window.crypto, "randomUUID", own);
			else delete (window.crypto as { randomUUID?: unknown }).randomUUID;
		}
	});
});

describe("the beacon as a script tag", () => {
	const push = history.pushState;
	const replace = history.replaceState;

	beforeEach(() => {
		history.replaceState(null, "", "/start");
		document.title = "Start";
	});

	afterEach(() => {
		Object.defineProperty(document, "currentScript", { configurable: true, value: null });
		// The tag's beacon runs for good: history put back as it was for the tests after.
		history.pushState = push;
		history.replaceState = replace;
		delete (window as { plovent?: unknown }).plovent;
		vi.unstubAllGlobals();
	});

	async function tagged(src: string, token?: string): Promise<void> {
		const tag = document.createElement("script");
		tag.src = src;
		if (token) tag.dataset.token = token;
		Object.defineProperty(document, "currentScript", { configurable: true, value: tag });
		vi.resetModules();
		await import("../src/beacon-tag.ts");
	}

	it("reports beside itself, with its tag's token", async () => {
		const reported = beacons();
		await tagged("https://shop.example/_p/beacon.js?v=1", "phc_tagged");
		expect(reported.sent).toEqual([
			expect.objectContaining({
				path: "https://shop.example/_p/v",
				body: expect.objectContaining({ k: "phc_tagged", u: `${location.origin}/start` }),
			}),
		]);
	});

	it("with no token, reports to the site's own server, naming no project", async () => {
		const reported = beacons();
		await tagged(`${location.origin}/stats/beacon.js`);
		expect(reported.sent).toHaveLength(1);
		expect(reported.sent[0]?.path).toBe(`${location.origin}/stats/v`);
		expect(reported.sent[0]?.body).not.toHaveProperty("k");
	});

	it("takes the page's events as window.plovent.capture, and sends those its stub kept before it ran", async () => {
		const reported = beacons();
		// As the stub a page pastes keeps each call's `arguments`.
		const stub = {
			q: [] as unknown[][],
			capture(...args: unknown[]) {
				this.q.push(args);
			},
		};
		(window as { plovent?: unknown }).plovent = stub;
		stub.capture("early", { from: "stub" });
		await tagged("https://shop.example/_p/beacon.js", "phc_tagged");
		(window as unknown as { plovent: { capture: (event: string) => void } }).plovent.capture(
			"later",
		);
		expect(reported.sent.map(({ body }) => [body.e, body.p])).toEqual([
			[undefined, undefined],
			["early", { from: "stub" }],
			["later", undefined],
		]);
	});

	it("leaves the browser library's own window.plovent as it is", async () => {
		beacons();
		const library = { createPostHog: () => undefined };
		(window as { plovent?: unknown }).plovent = library;
		await tagged("https://shop.example/_p/beacon.js", "phc_tagged");
		expect((window as { plovent?: unknown }).plovent).toBe(library);
	});
});
