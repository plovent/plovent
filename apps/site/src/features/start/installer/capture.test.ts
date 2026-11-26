/**
 * Serving a deployment's capture from one of the account's domains
 * (capture.ts): the capture Worker bound to the deployment, then its route,
 * against a stand-in for the calls it makes.
 */

import { describe, expect, it } from "vitest";
import { CaptureRefused } from "../cloudflare.ts";
import { CAPTURE_TAG } from "../install.ts";
import { domainOf, serveCapture, stopCapture } from "./capture.ts";
import type { Release, ReleaseStore } from "./release.ts";
import { ApiError, type Rest } from "./rest.ts";

const ACCOUNT = "acc-1";

const RELEASE = {
	version: "v2",
	capture: {
		metadata: {
			main_module: "index.js",
			bindings: [
				{ type: "service", name: "PLOVENT", service: "{{name}}", entrypoint: "Site" },
				{ type: "plain_text", name: "CAPTURE_PATH", text: "/_p" },
			],
		},
		modules: [{ name: "index.js", key: "capture/modules/index.js" }],
	},
} as unknown as Release;

const store: ReleaseStore = {
	release: async () => RELEASE,
	file: async () => new Blob(["export default {}"]),
};

/** The account and its zones as Cloudflare would answer, and what was asked of them. */
function standIn(
	zones: { id: string; name: string; status?: string; account?: string }[],
	routes: Record<string, { id: string; pattern: string; script?: string }[]> = {},
	{
		zoneScopes = true,
		dns,
	}: {
		zoneScopes?: boolean;
		/** Each name's records; any name is a proxied A record where not given. */
		dns?: Record<string, { type: string; proxied: boolean }[]>;
	} = {},
) {
	const calls: string[] = [];
	const uploads: Record<string, unknown>[] = [];
	const scripts = new Set<string>(["acme-capture-old"]);
	/** Each Worker's tags, as its upload set them. */
	const tags = new Map<string, string[]>();
	const missing = (path: string) => new ApiError(404, [10007], "not found", path);
	const api = {
		accountId: ACCOUNT,
		get: async (path: string) => {
			if (path !== "/workers/scripts") throw missing(path);
			return [...scripts].map((id) => ({ id, tags: tags.get(id) ?? [] }));
		},
		find: async (path: string) => {
			const script = /\/workers\/scripts\/([^/]+)\/settings/u.exec(path)?.[1];
			return script && scripts.has(script) ? {} : null;
		},
		delete: async (path: string) => {
			calls.push(`DELETE ${path}`);
			const script = /\/workers\/scripts\/([^/?]+)/u.exec(path)?.[1];
			if (script) scripts.delete(script);
			return null;
		},
		form: async (method: string, path: string, form: FormData) => {
			calls.push(`${method} ${path.replace(/\?.*$/u, "")}`);
			const metadata = JSON.parse(await (form.get("metadata") as Blob).text()) as {
				tags?: string[];
			};
			uploads.push(metadata);
			const script = /\/workers\/scripts\/([^/?]+)/u.exec(path)?.[1];
			if (script) {
				scripts.add(script);
				tags.set(script, metadata.tags ?? []);
			}
			return {};
		},
		zone: async (method: string, path: string, body?: unknown) => {
			calls.push(`${method} /zones${path}`);
			if (!zoneScopes) throw new ApiError(403, [10000], "Authentication error", path);
			if (path.startsWith("?")) {
				const asked = new URLSearchParams(path.slice(1));
				const name = asked.get("name");
				// A page at a time, as Cloudflare lists them: 20 unless asked for more, 50 at most.
				const per = Math.min(50, Number(asked.get("per_page") ?? 20));
				const page = Number(asked.get("page") ?? 1);
				return zones
					.filter((zone) => name === null || zone.name === name)
					.slice((page - 1) * per, page * per)
					.map((zone) => ({
						id: zone.id,
						name: zone.name,
						status: zone.status ?? "active",
						account: { id: zone.account ?? ACCOUNT },
					}));
			}
			const records = /^\/[^/]+\/dns_records\?(.*)$/u.exec(path);
			if (records) {
				const name = new URLSearchParams(records[1]).get("name") ?? "";
				const held = dns ? (dns[name] ?? []) : [{ type: "A", proxied: true }];
				return held.map((record) => ({ name, ...record }));
			}
			const [, zone, , , route] = path.split("/");
			if (!zone) throw missing(path);
			const held = (routes[zone] ??= []);
			if (method === "GET") return held;
			if (method === "POST") {
				held.push({ id: `r${held.length + 1}`, ...(body as { pattern: string; script: string }) });
				return {};
			}
			if (method === "PUT") {
				const at = held.findIndex((one) => one.id === route);
				held[at] = { id: route ?? "", ...(body as { pattern: string; script: string }) };
				return {};
			}
			routes[zone] = held.filter((one) => one.id !== route);
			return null;
		},
	} as unknown as Rest;
	return { api, calls, uploads, scripts, tags, routes };
}

const serve = (cloudflare: ReturnType<typeof standIn>, domain: string, release = RELEASE) =>
	serveCapture(
		{ api: cloudflare.api, zones: cloudflare.api.zone, store, release, fetch },
		"acme",
		domain,
	);

describe("a domain typed", () => {
	it("is read as a zone's name would be", () => {
		expect(domainOf(" https://Shop.Example.com/pricing ")).toBe("shop.example.com");
		expect(domainOf("example.com.")).toBe("example.com");
		expect(domainOf("localhost")).toBeUndefined();
		expect(domainOf("not a domain")).toBeUndefined();
	});
});

describe("serving capture from a domain", () => {
	it("uploads the capture Worker bound to the deployment, then routes the domain's /_p to it", async () => {
		const cloudflare = standIn([{ id: "z1", name: "example.com" }]);
		await expect(serve(cloudflare, "shop.example.com")).resolves.toEqual({
			host: "shop.example.com",
			path: "/_p",
			script: "acme-capture",
		});
		expect(cloudflare.uploads[0]?.bindings).toContainEqual({
			type: "service",
			name: "PLOVENT",
			service: "acme",
			entrypoint: "Site",
		});
		expect(cloudflare.routes.z1).toEqual([
			{ id: "r1", pattern: "shop.example.com/_p/*", script: "acme-capture" },
		]);
	});

	it("points a route it made before at the Worker again, rather than making a second", async () => {
		const cloudflare = standIn([{ id: "z1", name: "example.com" }], {
			z1: [{ id: "r9", pattern: "example.com/_p/*", script: "acme-capture" }],
		});
		await serve(cloudflare, "example.com");
		expect(cloudflare.routes.z1).toEqual([
			{ id: "r9", pattern: "example.com/_p/*", script: "acme-capture" },
		]);
	});

	it("refuses, before it changes anything it can't take back, where it can't", async () => {
		const refusal = (promise: Promise<unknown>) =>
			promise.then(
				() => "served",
				(error: unknown) => (error instanceof CaptureRefused ? error.code : error),
			);
		expect(await refusal(serve(standIn([]), "example.com"))).toBe("domain-elsewhere");
		expect(
			await refusal(
				serve(standIn([{ id: "z1", name: "example.com", account: "other" }]), "example.com"),
			),
		).toBe("domain-elsewhere");
		expect(
			await refusal(
				serve(standIn([{ id: "z1", name: "example.com", status: "pending" }]), "example.com"),
			),
		).toBe("domain-pending");
		const taken = standIn([{ id: "z1", name: "example.com" }], {
			z1: [{ id: "r1", pattern: "example.com/_p/*", script: "someone-elses" }],
		});
		expect(await refusal(serve(taken, "example.com"))).toBe("route-taken");
		// A route runs only on a proxied hostname: a DNS-only record, or none, would leave /_p the origin's 404.
		const zone = [{ id: "z1", name: "example.com" }];
		const greyed = standIn(zone, {}, { dns: { "example.com": [{ type: "A", proxied: false }] } });
		expect(await refusal(serve(greyed, "example.com"))).toBe("domain-unproxied");
		expect(greyed.uploads).toEqual([]);
		expect(await refusal(serve(standIn(zone, {}, { dns: {} }), "shop.example.com"))).toBe(
			"domain-unresolved",
		);
		// A name with no record of its own is answered by a wildcard's, as Cloudflare answers it.
		const wild = standIn(
			zone,
			{},
			{ dns: { "*.example.com": [{ type: "CNAME", proxied: true }] } },
		);
		expect(await refusal(serve(wild, "shop.example.com"))).toBe("served");
		const mixed = standIn(
			zone,
			{},
			{
				dns: {
					"example.com": [
						{ type: "A", proxied: true },
						{ type: "AAAA", proxied: false },
					],
				},
			},
		);
		expect(await refusal(serve(mixed, "example.com"))).toBe("domain-unproxied");
		expect(taken.routes.z1).toEqual([
			{ id: "r1", pattern: "example.com/_p/*", script: "someone-elses" },
		]);
		const old = { ...RELEASE, capture: undefined } as Release;
		expect(
			await refusal(serve(standIn([{ id: "z1", name: "example.com" }]), "example.com", old)),
		).toBe("capture-release");
	});
});

describe("taking capture off its domains", () => {
	it("takes the routes running its capture Worker, then the Worker, and leaves others' routes", async () => {
		const cloudflare = standIn([{ id: "z1", name: "example.com" }], {
			z1: [
				{ id: "r1", pattern: "example.com/_p/*", script: "acme-capture" },
				{ id: "r2", pattern: "example.com/api/*", script: "someone-elses" },
			],
		});
		await serve(cloudflare, "example.com");
		const removed = await stopCapture({ api: cloudflare.api, zones: cloudflare.api.zone }, "acme");
		expect(removed).toEqual(["route example.com/_p/*", "Worker acme-capture"]);
		expect(cloudflare.routes.z1).toEqual([
			{ id: "r2", pattern: "example.com/api/*", script: "someone-elses" },
		]);
		expect(cloudflare.scripts.has("acme-capture")).toBe(false);
	});

	it("takes its routes off every zone of the account, past the first page of them", async () => {
		// 120 zones, as Cloudflare lists them fifty a page; its capture serves from the last.
		const zones = Array.from({ length: 120 }, (_, at) => ({ id: `z${at}`, name: `site${at}.com` }));
		const cloudflare = standIn(zones, {
			z7: [{ id: "r1", pattern: "site7.com/_p/*", script: "acme-capture" }],
			z119: [{ id: "r1", pattern: "site119.com/_p/*", script: "acme-capture" }],
		});
		cloudflare.scripts.add("acme-capture");
		cloudflare.tags.set("acme-capture", [CAPTURE_TAG]);
		const removed = await stopCapture({ api: cloudflare.api, zones: cloudflare.api.zone }, "acme");
		expect(removed).toEqual([
			"route site7.com/_p/*",
			"route site119.com/_p/*",
			"Worker acme-capture",
		]);
		expect(cloudflare.routes.z119).toEqual([]);
		// Three pages asked, the last short of full.
		expect(cloudflare.calls.filter((call) => call.startsWith("GET /zones?"))).toHaveLength(3);
	});

	it("still takes the Worker where the zones can't be read, and nothing where there is none", async () => {
		const cloudflare = standIn([{ id: "z1", name: "example.com" }], {}, { zoneScopes: false });
		cloudflare.scripts.add("acme-capture");
		cloudflare.tags.set("acme-capture", [CAPTURE_TAG]);
		expect(await stopCapture({ api: cloudflare.api, zones: cloudflare.api.zone }, "acme")).toEqual([
			"Worker acme-capture",
		]);
		expect(await stopCapture({ api: cloudflare.api, zones: undefined }, "acme")).toEqual([]);
	});

	it("touches no Worker of its capture Worker's name that it didn't make: not served over, not removed", async () => {
		const cloudflare = standIn([{ id: "z1", name: "example.com" }], {
			z1: [{ id: "r1", pattern: "example.com/_p/*", script: "acme-capture" }],
		});
		// Someone's own Worker, which happens to have the name: it bears no tag of the installer's.
		cloudflare.scripts.add("acme-capture");
		await expect(serve(cloudflare, "example.com")).rejects.toMatchObject({ code: "worker-taken" });
		expect(cloudflare.uploads).toEqual([]);
		expect(await stopCapture({ api: cloudflare.api, zones: cloudflare.api.zone }, "acme")).toEqual(
			[],
		);
		expect(cloudflare.scripts.has("acme-capture")).toBe(true);
		expect(cloudflare.routes.z1).toHaveLength(1);
		expect(cloudflare.calls.filter((call) => call.startsWith("DELETE"))).toEqual([]);
		// Its own, it serves again and removes: the upload tags it.
		const own = standIn([{ id: "z1", name: "example.com" }]);
		await serve(own, "example.com");
		expect(own.uploads[0]?.tags).toEqual([CAPTURE_TAG]);
		await expect(serve(own, "example.com")).resolves.toMatchObject({ script: "acme-capture" });
	});
});
