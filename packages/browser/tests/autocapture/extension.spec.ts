// @vitest-environment jsdom

/*
 * The autocapture extension's entry: it loads the part that captures only
 * once the project's remote config lets it (or, told not to wait, at once),
 * and never where the project opted out. What captures is held to
 * posthog-js's own tests in ./autocapture.spec.ts and ./targets.spec.ts.
 */

import { autocapture, AutocaptureExtension } from "../../src/autocapture/index.ts";
import { AUTOCAPTURE_DISABLED_SERVER_SIDE } from "../../src/autocapture/options.ts";
import { createTestClient, type TestClient } from "../support/test-client.ts";

const REMOTE = { supportedCompression: [] };

async function installed(
	options: Parameters<typeof autocapture>[0] = {},
	setUp: (client: TestClient) => void = () => {},
) {
	const client = createTestClient();
	setUp(client);
	const extension = autocapture(options);
	await extension.setup(client);
	return { client, extension };
}

const click = (el: Element) =>
	el.dispatchEvent(
		new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }),
	);

describe("autocapture()", () => {
	afterEach(() => {
		document.body.innerHTML = "";
	});

	it("is named for getExtension", () => {
		expect(autocapture().name).toBe(AutocaptureExtension);
	});

	it("loads nothing until the project's remote config arrives", async () => {
		const { extension } = await installed();
		expect(await extension.ready()).toBe(false);
		expect(extension.isEnabled).toBe(false);
	});

	it("captures a click as $autocapture, with its element chain, once the project lets it", async () => {
		const { client, extension } = await installed();
		client.setRemoteConfig({ ...REMOTE, autocapture_opt_out: false, elementsChainAsString: true });
		expect(await extension.ready()).toBe(true);
		expect(extension.isEnabled).toBe(true);
		document.body.innerHTML = '<div><button id="signup" class="cta">Sign up</button></div>';

		click(document.getElementById("signup")!);

		expect(client.capturedEvents).toHaveLength(1);
		const [captured] = client.capturedEvents;
		expect(captured!.event).toBe("$autocapture");
		expect(captured!.properties).toMatchObject({
			$event_type: "click",
			$el_text: "Sign up",
			$elements_chain: expect.stringContaining('button.cta:attr__class="cta"attr__id="signup"'),
		});
		expect(captured!.properties).not.toHaveProperty("$elements");
		extension.dispose?.();
	});

	it("sends the element chain alone, even before remote config asks for it", async () => {
		const { client, extension } = await installed();
		client.setRemoteConfig({ ...REMOTE, autocapture_opt_out: false });
		await extension.ready();
		document.body.innerHTML = '<button id="b">Go</button>';
		click(document.getElementById("b")!);
		expect(client.capturedEvents[0]!.properties).not.toHaveProperty("$elements");
		expect(client.capturedEvents[0]!.properties.$elements_chain).toContain('attr__id="b"');
		extension.dispose?.();
	});

	it("loads nothing where the project opted out, and remembers it did", async () => {
		const { client, extension } = await installed();
		client.setRemoteConfig({ ...REMOTE, autocapture_opt_out: true });
		expect(await extension.ready()).toBe(false);
		expect(client.kv.get(AUTOCAPTURE_DISABLED_SERVER_SIDE)).toBe(true);
		document.body.innerHTML = "<button>Go</button>";
		click(document.querySelector("button")!);
		expect(client.capturedEvents).toEqual([]);
	});

	describe("on a returning visitor's next page, fetched when the page is idle", () => {
		let idle: Array<() => void>;
		beforeEach(() => {
			idle = [];
			vi.stubGlobal("requestIdleCallback", (callback: () => void) => idle.push(callback));
		});
		afterEach(() => {
			vi.unstubAllGlobals();
		});
		const idleNow = () => idle.splice(0).forEach((callback) => callback());
		/** The next page: the same storage, a client of its own, its config not here yet. */
		const nextPage = async (from: TestClient) => {
			const client = createTestClient();
			client.kv.set(
				AUTOCAPTURE_DISABLED_SERVER_SIDE,
				from.kv.get(AUTOCAPTURE_DISABLED_SERVER_SIDE),
			);
			const extension = autocapture();
			await extension.setup(client);
			return { client, extension };
		};

		it("where the last page's config let it capture", async () => {
			const { client, extension } = await installed({}, (c) =>
				c.kv.set(AUTOCAPTURE_DISABLED_SERVER_SIDE, false),
			);
			extension.dispose?.();
			const next = await nextPage(client);
			idleNow();
			expect(await next.extension.ready()).toBe(true);
			next.extension.dispose?.();
		});

		it("never, once the project opted out, though the part that captures never loaded", async () => {
			// The last page let it capture; this one's config, which arrives before the page is
			// idle, opts the project out, so nothing loads here.
			const { client, extension } = await installed({}, (c) =>
				c.kv.set(AUTOCAPTURE_DISABLED_SERVER_SIDE, false),
			);
			client.setRemoteConfig({ ...REMOTE, autocapture_opt_out: true });
			idleNow();
			expect(await extension.ready()).toBe(false);

			extension.dispose?.();
			const next = await nextPage(client);
			idleNow();
			expect(await next.extension.ready()).toBe(false);
			next.client.setRemoteConfig({ ...REMOTE, autocapture_opt_out: true });
			expect(await next.extension.ready()).toBe(false);
		});

		it("again, once the project opts back in", async () => {
			const { client, extension } = await installed({}, (c) =>
				c.kv.set(AUTOCAPTURE_DISABLED_SERVER_SIDE, true),
			);
			client.setRemoteConfig({ ...REMOTE, autocapture_opt_out: false });
			extension.dispose?.();
			const next = await nextPage(client);
			idleNow();
			expect(await next.extension.ready()).toBe(true);
			next.extension.dispose?.();
		});
	});

	it("after a failed fetch, captures where an earlier page's config let it", async () => {
		const { client, extension } = await installed({}, (c) =>
			c.kv.set(AUTOCAPTURE_DISABLED_SERVER_SIDE, false),
		);
		client.setRemoteConfigResult({ ok: false });
		expect(await extension.ready()).toBe(true);
		expect(extension.isEnabled).toBe(true);
		extension.dispose?.();
	});

	it("after a failed fetch, stays off where no page's config ever let it", async () => {
		const { client, extension } = await installed();
		client.setRemoteConfigResult({ ok: false });
		expect(await extension.ready()).toBe(false);
		expect(extension.isEnabled).toBe(false);
	});

	it("starts at once, told not to wait for remote config", async () => {
		const { client, extension } = await installed({ waitForRemoteConfig: false });
		expect(await extension.ready()).toBe(true);
		document.body.innerHTML = "<button>Go</button>";
		click(document.querySelector("button")!);
		expect(client.capturedEvents.map((captured) => captured.event)).toEqual(["$autocapture"]);
		extension.dispose?.();
	});

	it("keeps elements marked plovent-no-capture, and what is inside them, out", async () => {
		const { client, extension } = await installed({ waitForRemoteConfig: false });
		await extension.ready();
		document.body.innerHTML =
			'<div class="plovent-no-capture"><button id="secret">Secret</button></div><button class="plovent-no-autocapture">Hidden</button>';
		click(document.getElementById("secret")!);
		click(document.querySelector(".plovent-no-autocapture")!);
		expect(client.capturedEvents).toEqual([]);
		extension.dispose?.();
	});

	it("adds an element's data-plovent-capture-attribute-* values to its event", async () => {
		const { client, extension } = await installed({ waitForRemoteConfig: false });
		await extension.ready();
		document.body.innerHTML =
			'<button data-plovent-capture-attribute-plan="pro" data-ph-capture-attribute-seats="5">Buy</button>';
		click(document.querySelector("button")!);
		expect(client.capturedEvents[0]!.properties).toMatchObject({ plan: "pro", seats: "5" });
		extension.dispose?.();
	});

	it("captures rage clicks by default, but not on steppers", async () => {
		const { client, extension } = await installed({ waitForRemoteConfig: false });
		await extension.ready();
		document.body.innerHTML = '<button id="pay">Pay</button><button id="plus">+</button>';
		for (let i = 0; i < 3; i++) click(document.getElementById("pay")!);
		for (let i = 0; i < 3; i++) click(document.getElementById("plus")!);
		const events = client.capturedEvents.map((captured) => captured.event);
		expect(events.filter((event) => event === "$rageclick")).toHaveLength(1);
		expect(events.filter((event) => event === "$autocapture")).toHaveLength(6);
		extension.dispose?.();
	});

	it("captures nothing more once disposed", async () => {
		const { client, extension } = await installed({ waitForRemoteConfig: false });
		await extension.ready();
		extension.dispose?.();
		document.body.innerHTML = "<button>Go</button>";
		click(document.querySelector("button")!);
		expect(client.capturedEvents).toEqual([]);
	});

	it("stays off where a URL pattern is invalid, as posthog-js does", async () => {
		const { client, extension } = await installed({
			waitForRemoteConfig: false,
			urlAllowlist: ["["],
		});
		expect(await extension.ready()).toBe(false);
		document.body.innerHTML = "<button>Go</button>";
		click(document.querySelector("button")!);
		expect(client.capturedEvents).toEqual([]);
	});
});
