/*
 * plovent's own: `fetchFlags`, the `/flags` v3 request a server rendering a
 * page makes, so the page starts with the flags it was rendered with.
 */

import { fetchFlags } from "../../src/flags/index.ts";
import { answer } from "./helpers.ts";

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const callOf = (fetch: ReturnType<typeof vi.fn>) => {
	const [input, init] = (fetch.mock.calls as unknown as Array<[URL, RequestInit]>)[0]!;
	return {
		url: String(input),
		init,
		body: JSON.parse(String(init.body)) as Record<string, unknown>,
	};
};

afterEach(() => {
	vi.useRealTimers();
});

describe("fetchFlags", () => {
	it("asks the deployment's /flags for v3 as the browser would, and returns its answer", async () => {
		const evaluation = answer({ hero: "b", banner: false });
		const fetch = vi.fn(async () => json(evaluation));
		await expect(
			fetchFlags({
				apiHost: "https://site.example/posthog/",
				projectToken: "phc_site",
				distinctId: "visitor-1",
				fetch,
			}),
		).resolves.toEqual(evaluation);
		const { url, init, body } = callOf(fetch);
		expect(url).toBe("https://site.example/posthog/flags/?v=3");
		expect(init).toMatchObject({ method: "POST", headers: { "Content-Type": "application/json" } });
		expect(body).toEqual({
			token: "phc_site",
			distinct_id: "visitor-1",
			evaluation_runtime: "client",
		});
	});

	it("sends what the page would evaluate with", async () => {
		const fetch = vi.fn(async () => json(answer({})));
		await fetchFlags({
			apiHost: "https://site.example/posthog",
			projectToken: "phc_site",
			distinctId: "visitor-1",
			personProperties: { plan: "pro" },
			groups: { company: "acme" },
			groupProperties: { company: { seats: 5 } },
			flagKeys: ["hero"],
			evaluationContexts: ["web"],
			disableGeoip: true,
			fetch,
		});
		expect(callOf(fetch).body).toEqual({
			token: "phc_site",
			distinct_id: "visitor-1",
			evaluation_runtime: "client",
			person_properties: { plan: "pro" },
			groups: { company: "acme" },
			group_properties: { company: { seats: 5 } },
			flag_keys: ["hero"],
			evaluation_contexts: ["web"],
			geoip_disable: true,
		});
	});

	it.each([
		["a failed status", () => json({ error: "nope" }, 500)],
		["PostHog's legacy v1 answer", () => json({ featureFlags: { hero: true } })],
		["a body that is not JSON", () => new Response("<html>proxy error</html>")],
	])("is nothing for %s", async (_name, respond) => {
		await expect(
			fetchFlags({
				apiHost: "https://site.example/posthog",
				projectToken: "phc_site",
				distinctId: "visitor-1",
				fetch: vi.fn(async () => respond()),
			}),
		).resolves.toBeUndefined();
	});

	it("is nothing, never a throw, where the request fails", async () => {
		await expect(
			fetchFlags({
				apiHost: "https://site.example/posthog",
				projectToken: "phc_site",
				distinctId: "visitor-1",
				fetch: vi.fn(async () => {
					throw new TypeError("network");
				}),
			}),
		).resolves.toBeUndefined();
	});

	it("is nothing without a host, token or visitor, and asks nothing", async () => {
		const fetch = vi.fn();
		for (const options of [
			{ apiHost: "not a url", projectToken: "phc_site", distinctId: "visitor-1" },
			{ apiHost: "https://site.example/posthog", projectToken: "", distinctId: "visitor-1" },
			{ apiHost: "https://site.example/posthog", projectToken: "phc_site", distinctId: "" },
		]) {
			await expect(fetchFlags({ ...options, fetch })).resolves.toBeUndefined();
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	it("gives up after its timeout", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn(
			(_input: RequestInfo | URL, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
				}),
		);
		const pending = fetchFlags({
			apiHost: "https://site.example/posthog",
			projectToken: "phc_site",
			distinctId: "visitor-1",
			timeoutMs: 50,
			fetch,
		});
		await vi.advanceTimersByTimeAsync(50);
		await expect(pending).resolves.toBeUndefined();
	});
});
