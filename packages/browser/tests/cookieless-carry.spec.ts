// @vitest-environment jsdom
/*
 * A yes on a cookieless visit carries the visit over (API.md §5.46): nothing
 * the visitor was shown moves. Their flags stand while the deployment
 * answers for the new identity, which asks with `cookieless_carry: true`,
 * keeps the visit sealed, and sends it with every request after, as does the
 * identity cookie the site's server reads; the visit says so, still
 * cookieless, with `$cookieless_carried`. A visitor kept on the device
 * already, or one reset, carries nothing.
 */

import { analytics as createAnalytics } from "../src/analytics.ts";
import type { CaptureV1Event } from "../src/capture-v1.ts";
import { identityCookie, identityCookieName } from "../src/cookie/index.ts";
import { createPostHog } from "../src/core.ts";
import { FeatureFlagsExtension, flags } from "../src/flags/index.ts";
import type { BrowserFetch, PostHog } from "../src/types.ts";
import type { SentRequest } from "./helpers.ts";

const HOST = "https://ingest.example.com";
const TOKEN = "ph_carry";
const STATE_KEY = `ph_${TOKEN}_posthog_browser_v2`;
const SENTINEL = "$posthog_cookieless";
const SEALED = "c2.sealed-visit";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const record = (value: string, variant: string, reason = "experiment_split") => ({
	key: "checkout",
	value,
	reason: {
		code: reason,
		condition_index: 0,
		description: `Assigned variant ${variant} by rule 1`,
	},
	metadata: {
		id: 1,
		version: 1,
		config_version: 2,
		description: null,
		payload: null,
		has_experiment: true,
		variant_key: variant,
	},
});

/**
 * A deployment whose experiment put the visit in test, and would put a new
 * identity asked for without the visit in control: what a yes would flip.
 */
const deployment =
	(requests: SentRequest[], options: { carries?: boolean } = {}): BrowserFetch =>
	async (input, init = {}) => {
		const url = new URL(String(input));
		const body =
			typeof init.body === "string"
				? (JSON.parse(init.body) as Record<string, unknown>)
				: undefined;
		requests.push({ url, init, body });
		if (url.pathname.startsWith("/array/")) return Response.json({ supportedCompression: [] });
		if (url.pathname.startsWith("/flags")) {
			const visit =
				body?.distinct_id === SENTINEL ||
				body?.cookieless_carry === SEALED ||
				(body?.cookieless_carry === true && options.carries !== false);
			return Response.json({
				flags: { checkout: visit ? record("compact", "test") : record("standard", "control") },
				errorsWhileComputingFlags: false,
				...(body?.cookieless_carry === true && options.carries !== false
					? { cookielessCarry: SEALED }
					: {}),
			});
		}
		return Response.json({});
	};

const clients: PostHog[] = [];

async function setup(options: { carries?: boolean } = {}) {
	const requests: SentRequest[] = [];
	const posthog = await createPostHog({
		projectToken: TOKEN,
		apiHost: HOST,
		navigator: { userAgent: "Mozilla/5.0 Chrome/141.0.0.0" },
		fetch: deployment(requests, options),
		extensions: [
			createAnalytics({ flushAt: 1, flushInterval: 0 }),
			flags(),
			identityCookie({ secure: false }),
		],
		capturePageview: false,
		consent: "required",
	});
	clients.push(posthog);
	const flagRequests = () =>
		requests
			.filter((request) => request.url.pathname.startsWith("/flags"))
			.map((request) => request.body ?? {});
	const sent = async (): Promise<CaptureV1Event[]> => {
		await posthog.flush();
		return requests.flatMap((request) =>
			request.url.pathname === "/i/v1/analytics/events"
				? ((request.body?.batch as CaptureV1Event[]) ?? [])
				: [],
		);
	};
	const checkout = () =>
		posthog.getExtension(FeatureFlagsExtension)?.getFeatureFlagValue("checkout");
	return { posthog, flagRequests, sent, checkout };
}

const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 10));
};

const clearDevice = (): void => {
	for (const cookie of document.cookie.split(";")) {
		const name = cookie.split("=")[0]?.trim();
		if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
	}
	localStorage.clear();
	sessionStorage.clear();
};

describe("a yes on a cookieless visit", () => {
	beforeEach(clearDevice);
	afterEach(async () => {
		await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
		clearDevice();
	});

	it("moves nothing: the flags stand, and the deployment answers the new identity as the visit", async () => {
		const { posthog, flagRequests, checkout } = await setup();
		await settle();
		expect(flagRequests().at(-1)?.distinct_id).toBe(SENTINEL);
		expect(checkout()).toBe("compact");

		posthog.optIn({ captureEventName: false });
		// At once, before anything is asked: the visit's flags, carried over.
		expect(checkout()).toBe("compact");
		await settle();
		const asked = flagRequests().at(-1);
		expect(asked?.distinct_id).toMatch(UUID);
		expect(asked?.cookieless_carry).toBe(true);
		expect(checkout()).toBe("compact");
	});

	it("asks for the visit as the visit asked: with no time zone, where consent is asked, until it is sealed", async () => {
		// The deployment works the visit's day out from the request that asks for it, as it did
		// from the visit's own: a zone named only now would be another day's visit for the hours
		// the device's day and the project's differ, and the variant they saw would move.
		const { posthog, flagRequests } = await setup();
		await settle();
		expect(flagRequests().at(-1)?.distinct_id).toBe(SENTINEL);
		expect(flagRequests().at(-1)).not.toHaveProperty("timezone");

		posthog.optIn({ captureEventName: false });
		await settle();
		const asked = flagRequests().at(-1);
		expect(asked?.cookieless_carry).toBe(true);
		expect(asked).not.toHaveProperty("timezone");

		// Sealed, the visit is found by its token: the zone is the visitor's to send again.
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		const after = flagRequests().at(-1);
		expect(after?.cookieless_carry).toBe(SEALED);
		expect(after?.timezone).toEqual(expect.any(String));
	});

	it("keeps the visit sealed, sends it with every request after, and puts it in the identity cookie", async () => {
		const { posthog, flagRequests, checkout } = await setup();
		await settle();
		posthog.optIn({ captureEventName: false });
		await settle();
		const state = JSON.parse(localStorage.getItem(STATE_KEY) ?? "{}") as { carry?: unknown };
		expect(state.carry).toEqual({ token: SEALED });

		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		expect(flagRequests().at(-1)?.cookieless_carry).toBe(SEALED);
		expect(checkout()).toBe("compact");

		posthog.capture("after");
		const cookie = decodeURIComponent(
			document.cookie
				.split("; ")
				.find((one) => one.startsWith(`${identityCookieName(TOKEN)}=`))
				?.split("=")
				.slice(1)
				.join("=") ?? "",
		);
		expect(JSON.parse(cookie)).toMatchObject({ k: SEALED });
	});

	it("says so from the visit, still cookieless, and reports the flag again as the new identity's", async () => {
		const { posthog, sent, checkout } = await setup();
		await settle();
		checkout();
		posthog.optIn();
		await settle();
		checkout();
		const events = await sent();
		const carried = events.find(({ event }) => event === "$cookieless_carried");
		expect(carried?.distinct_id).toBe(SENTINEL);
		expect(carried?.options.cookieless_mode).toBe(true);
		const names = events.map(({ event }) => event);
		expect(names.indexOf("$cookieless_carried")).toBeLessThan(names.indexOf("$opt_in"));
		const calls = events.filter(({ event }) => event === "$feature_flag_called");
		expect(calls.map((call) => call.distinct_id)).toEqual([SENTINEL, expect.stringMatching(UUID)]);
		expect(calls[1]?.properties.$feature_flag_variant).toBe("test");
	});

	it("forgets the carry where the deployment could not make it, and asks no more", async () => {
		const { posthog, flagRequests } = await setup({ carries: false });
		await settle();
		posthog.optIn({ captureEventName: false });
		await settle();
		expect(flagRequests().at(-1)?.cookieless_carry).toBe(true);
		expect(JSON.parse(localStorage.getItem(STATE_KEY) ?? "{}")).not.toHaveProperty("carry");
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		expect(flagRequests().at(-1)).not.toHaveProperty("cookieless_carry");
	});

	it("carries nothing for a visitor the device kept already, nor after a reset", async () => {
		localStorage.setItem(
			STATE_KEY,
			JSON.stringify({
				version: 1,
				deviceId: "returning",
				anonymousId: "returning",
				distinctId: "returning",
				isIdentified: false,
				groups: {},
				extensionData: {},
			}),
		);
		const { posthog, flagRequests, sent } = await setup();
		await settle();
		posthog.optIn({ captureEventName: false });
		await settle();
		expect(flagRequests().at(-1)).toMatchObject({ distinct_id: "returning" });
		expect(flagRequests().at(-1)).not.toHaveProperty("cookieless_carry");
		expect((await sent()).some(({ event }) => event === "$cookieless_carried")).toBe(false);

		clearDevice();
		const fresh = await setup();
		await settle();
		fresh.posthog.optIn({ captureEventName: false });
		await settle();
		fresh.posthog.reset();
		await settle();
		expect(fresh.flagRequests().at(-1)).not.toHaveProperty("cookieless_carry");
	});
});
