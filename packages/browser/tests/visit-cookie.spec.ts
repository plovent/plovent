// @vitest-environment jsdom
/*
 * A cookieless visit's experiment variants kept for the visit (API.md
 * §5.46, `visits`): the client sends what its session cookie kept with each
 * `/flags` request while the visitor has not answered, keeps what the
 * deployment answers, sends it once more with the request that carries the
 * visit at a yes, and forgets it at a no. A visitor kept on the device
 * sends none.
 */

import { analytics as createAnalytics } from "../src/analytics.ts";
import { parseVisitCookie, visitCookie, visitCookieName } from "../src/cookie/visit.ts";
import { createPostHog } from "../src/core.ts";
import { FeatureFlagsExtension, flags } from "../src/flags/index.ts";
import type { BrowserFetch, PostHog } from "../src/types.ts";

const HOST = "https://ingest.example.com";
const TOKEN = "ph_visit";
const SEALED = "c2.sealed-visit";

/** A deployment that keeps whatever visit it is sent, and draws `test` for experiment 7. */
const deployment =
	(bodies: Record<string, unknown>[]): BrowserFetch =>
	async (input, init = {}) => {
		const url = new URL(String(input));
		const body =
			typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
		if (url.pathname.startsWith("/array/")) return Response.json({ supportedCompression: [] });
		if (url.pathname.startsWith("/flags")) {
			bodies.push(body);
			const kept = (body.visit ?? undefined) as Record<string, string> | undefined;
			return Response.json({
				flags: {},
				errorsWhileComputingFlags: false,
				...(kept && body.cookieless_carry === undefined
					? { visit: { "7": kept["7"] ?? "test" } }
					: {}),
				...(body.cookieless_carry === true ? { cookielessCarry: SEALED } : {}),
			});
		}
		return Response.json({});
	};

const clients: PostHog[] = [];

async function setup(consent: "required" | "none") {
	const bodies: Record<string, unknown>[] = [];
	const posthog = await createPostHog({
		projectToken: TOKEN,
		apiHost: HOST,
		navigator: { userAgent: "Mozilla/5.0 Chrome/141.0.0.0" },
		fetch: deployment(bodies),
		extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 }), flags()],
		capturePageview: false,
		consent,
	});
	clients.push(posthog);
	return { posthog, bodies };
}

const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 10));
};

const cookieOf = () =>
	parseVisitCookie(
		decodeURIComponent(
			document.cookie
				.split("; ")
				.find((one) => one.startsWith(`${visitCookieName(TOKEN)}=`))
				?.slice(visitCookieName(TOKEN).length + 1) ?? "",
		) || undefined,
	);

const clearDevice = (): void => {
	for (const cookie of document.cookie.split(";")) {
		const name = cookie.split("=")[0]?.trim();
		if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
	}
	localStorage.clear();
	sessionStorage.clear();
};

describe("a visit's kept variants", () => {
	beforeEach(clearDevice);
	afterEach(async () => {
		await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
		clearDevice();
	});

	it("are asked for by a cookieless visitor, kept in a session cookie, and sent back", async () => {
		const { posthog, bodies } = await setup("required");
		await settle();
		expect(bodies.at(-1)?.visit).toEqual({});
		expect(cookieOf()).toEqual({ "7": "test" });
		// A session cookie: no expiry, the page's host alone.
		expect(visitCookie(TOKEN, { "7": "test" }, true)).toBe(
			`${visitCookieName(TOKEN)}=7%3Dtest; Path=/; SameSite=Lax; Secure`,
		);
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		expect(bodies.at(-1)?.visit).toEqual({ "7": "test" });
	});

	it("are forgotten at a no, and never sent after it", async () => {
		const { posthog, bodies } = await setup("required");
		await settle();
		expect(cookieOf()).toEqual({ "7": "test" });
		const before = bodies.length;
		posthog.optOut();
		await settle();
		expect(cookieOf()).toBeUndefined();
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		for (const body of bodies.slice(before)) expect(body).not.toHaveProperty("visit");
	});

	it("go with the request that carries the visit at a yes, then are done with", async () => {
		const { posthog, bodies } = await setup("required");
		await settle();
		posthog.optIn({ captureEventName: false });
		await settle();
		const carrying = bodies.find((body) => body.cookieless_carry === true);
		expect(carrying?.visit).toEqual({ "7": "test" });
		expect(cookieOf()).toBeUndefined();
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		expect(bodies.at(-1)).not.toHaveProperty("visit");
	});

	it("are never asked for by a visitor kept on the device", async () => {
		const { bodies } = await setup("none");
		await settle();
		expect(bodies.length).toBeGreaterThan(0);
		for (const body of bodies) expect(body).not.toHaveProperty("visit");
		expect(cookieOf()).toBeUndefined();
	});
});
