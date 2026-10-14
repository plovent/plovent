/**
 * The client's transport sends a body its caller gzipped as it is: by
 * beacon as `text/plain`, a CORS-safelisted type, and by `fetch` where the
 * browser has no beacon, both marked `compression=gzip-js` as posthog-js
 * marks them.
 */

import { gzipSync, strToU8 } from "fflate";
import { type RequestRuntime, sendRequest } from "../../src/request.ts";

const gzipped = gzipSync(strToU8('[{"event":"$snapshot"}]'));

describe("a body gzipped already", () => {
	it("goes by beacon as text/plain, marked gzip-js", async () => {
		const beacon = vi.fn((_url: string, _data?: BodyInit | null) => true);
		const fetch = vi.fn();
		const runtime: RequestRuntime = [
			{ api: "https://ingest.example.com/posthog", flags: "", assets: "" },
			"phc_token",
			fetch,
			{ sendBeacon: beacon },
		];
		const response = await sendRequest(runtime, "/s/", {
			gzippedBody: gzipped,
			transport: "sendBeacon",
			query: { _: "1" },
		});
		expect(response.statusCode).toBe(202);
		expect(fetch).not.toHaveBeenCalled();
		const [url, data] = beacon.mock.calls[0]!;
		const sentUrl = new URL(url);
		expect(sentUrl.pathname).toBe("/posthog/s/");
		expect(sentUrl.searchParams.get("compression")).toBe("gzip-js");
		expect(sentUrl.searchParams.get("token")).toBe("phc_token");
		expect((data as Blob).type).toBe("text/plain");
		expect(new Uint8Array(await (data as Blob).arrayBuffer())).toEqual(gzipped);
	});

	it("goes by fetch, kept alive, where there is no beacon", async () => {
		const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
			return new Response('{"status":"Ok"}', { status: 200 });
		});
		const runtime: RequestRuntime = [
			{ api: "https://ingest.example.com/posthog", flags: "", assets: "" },
			"phc_token",
			fetch,
			undefined,
		];
		const response = await sendRequest(runtime, "/s/", {
			gzippedBody: gzipped,
			transport: "sendBeacon",
		});
		expect(response.statusCode).toBe(200);
		const [url, init] = fetch.mock.calls[0]!;
		expect(new URL(String(url)).searchParams.get("compression")).toBe("gzip-js");
		expect(init).toMatchObject({ method: "POST", keepalive: true });
		expect((init?.headers as Record<string, string> | undefined)?.["Content-Type"]).toBe(
			"text/plain",
		);
		expect(init?.body).toBe(gzipped);
	});
});
