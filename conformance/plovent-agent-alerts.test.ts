/**
 * Error alerts safe for a coding agent, end to end (API.md §5.22, §5.25):
 * Plovent's browser library catching errors on a page, ingest's error
 * tracking making issues of them in the issues object, each issue's
 * lifecycle events emitted to the project's internal destinations, and the
 * queue's consumer running the coding-agent webhook made from its template
 * through the API, against an agent's endpoint.
 *
 * A flood of errors from a third-party script, its frames resolved through
 * the map its own URL names, and of cross-origin "Script error."s with no
 * frames at all, reaches the agent never: those issues are made and pass
 * their threshold, but not in the site's own code. A regression in the
 * site's own code, resolved through the symbol set its build uploaded,
 * reaches it once, with its source and line; again only as its budget
 * allows.
 */

import { createHash } from "node:crypto";
import { runInThisContext } from "node:vm";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { handleApi } from "../packages/api/src/index.ts";
import {
	consume,
	type DestinationMessage,
	internalEvents,
	SqlDestinations,
	type StoredHogFunction,
} from "../packages/destinations/src/index.ts";
import { nodeSql } from "../packages/destinations/src/sql.fixture.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import {
	exceptionProcessor,
	memoryIssueStore,
	r2Symbols,
} from "../packages/error-tracking/src/index.ts";
import { MemoryFlagStore } from "../packages/flags/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import { secretBox } from "../packages/secrets/src/secrets.ts";
import { resolveRelease, uploadSymbolSets } from "../packages/vite/src/api.ts";
import { createChunkIdComment, createChunkIdSnippet } from "../packages/vite/src/chunk-ids.ts";
import { releaseHashId } from "../packages/vite/src/release.ts";
import { encodeSourceAndMap } from "../packages/vite/src/symbol-data.ts";

const ADMIN = "admin-secret-for-tests";
const TOKEN = "phc_plovent_agent_alerts";
const PROJECT = "p1";
const HOST = "https://site.example.test";
const SITE = "https://plovent.example.test";
const APP_URL = `${HOST}/assets/index-d4e5f6.js`;
const VENDOR_URL = "https://cdn.vendor.example.test/widget.js";
const AGENT_URL = "https://agent.example.test/hooks/plovent";
const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));
const BROWSER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

const THRESHOLD = "$error_tracking_issue_threshold";

/** The browser library, as plovent-browser-errors.test.ts imports it: typed by what is used. */
interface BrowserClient {
	getExtension(name: string): { captureException(error: unknown): void } | undefined;
	flush(): Promise<void>;
	shutdown(timeoutMs?: number): Promise<void>;
}
const BROWSER = "../packages/browser/src";
const library = async () => {
	const core = (await import(/* @vite-ignore */ `${BROWSER}/core.ts`)) as {
		createPostHog: (options: Record<string, unknown>) => Promise<BrowserClient>;
	};
	const { analytics } = (await import(/* @vite-ignore */ `${BROWSER}/analytics.ts`)) as {
		analytics: (options: Record<string, unknown>) => unknown;
	};
	const { errors } = (await import(/* @vite-ignore */ `${BROWSER}/errors/index.ts`)) as {
		errors: (options: Record<string, unknown>) => unknown;
	};
	return { ...core, analytics, errors };
};

/** The site's own code: two regressions waiting to happen. */
const APP = `interface Item {
	price: number;
}

export function checkout(items: Item[]): number {
	return total(items);
}

function total(items: Item[]): number {
	if (items.length === 0) {
		throw new TypeError("the cart is empty");
	}
	return items.reduce((sum, item) => sum + item.price, 0);
}

export function applyCoupon(code: string): number {
	if (code.length !== 4) {
		throw new RangeError("not a coupon");
	}
	return 10;
}

(globalThis as { checkoutApp?: unknown }).checkoutApp = { checkout, applyCoupon };
`;
const THROW_LINE = APP.split("\n").findIndex((line) => line.includes("the cart is empty")) + 1;

/** A third party's widget, its map published beside it, as many vendors publish theirs. */
const VENDOR = `export function render(config: { el: string } | null): string {
	return mount(config);
}

function mount(config: { el: string } | null): string {
	return (config as { el: string }).el.toUpperCase();
}

(globalThis as { vendorWidget?: unknown }).vendorWidget = { render };
`;

/** R2, as much of it as the API and the resolver use. */
function bucket(objects: Map<string, Uint8Array>) {
	return {
		async put(key: string, value: ReadableStream | ArrayBuffer | Uint8Array | string) {
			const bytes =
				typeof value === "string"
					? new TextEncoder().encode(value)
					: value instanceof Uint8Array
						? value
						: value instanceof ArrayBuffer
							? new Uint8Array(value)
							: new Uint8Array(await new Response(value).arrayBuffer());
			objects.set(key, bytes);
			return { key, size: bytes.length };
		},
		async get(key: string) {
			const found = objects.get(key);
			if (!found) return null;
			return {
				size: found.length,
				body: new Response(found).body,
				arrayBuffer: async () => found.slice().buffer,
			};
		},
		async head(key: string) {
			const found = objects.get(key);
			return found ? { size: found.length } : null;
		},
		async delete(key: string) {
			objects.delete(key);
		},
	} as unknown as R2Bucket;
}

async function minified(source: string, sourcefile: string, outfile: string) {
	const built = await build({
		stdin: { contents: source, sourcefile, loader: "ts" },
		absWorkingDir: "/app",
		outfile,
		bundle: true,
		minify: true,
		format: "iife",
		sourcemap: "external",
		write: false,
		logLevel: "silent",
	});
	return {
		code: built.outputFiles.find((file) => file.path.endsWith(".js"))?.text ?? "",
		map: built.outputFiles.find((file) => file.path.endsWith(".map"))?.text ?? "",
	};
}

/**
 * A deployment that tracks errors and runs destinations, in memory: the
 * router, ingest, the issues object, R2, the flags object the functions are
 * kept in, the queue, the consumer and the destinations object, on a clock
 * a test moves. The vendor's CDN answers the resolver's fetches.
 */
async function deployment() {
	const clock = { now: Date.now() };
	const issues = memoryIssueStore();
	const r2 = bucket(new Map());
	const sink = new MemorySink();
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const flags = new MemoryFlagStore();
	const box = await secretBox(KEY);
	const object = new SqlDestinations(nodeSql(), () => clock.now);
	const cdn = new Map<string, string>();
	const queue: DestinationMessage[] = [];
	const emitted: Array<{ event: string; issue: string; first_party: unknown }> = [];
	const pending: Promise<unknown>[] = [];
	const agent: Array<Record<string, unknown>> = [];

	const running = async () => (await flags.list()).hogFunctions as unknown as StoredHogFunction[];
	const events = internalEvents({
		functions: running,
		send: async (messages) => void queue.push(...messages),
		project: () => ({ name: "Checkout", siteUrl: SITE }),
		now: () => clock.now,
	});
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === TOKEN ? { project_id: PROJECT, enabled: true, quota: null } : null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink,
		meter: new NoopMeter(),
		clock: { now: () => clock.now },
		exceptions: exceptionProcessor({
			issues: () => issues,
			symbols: {
				bucket: () => r2Symbols(r2),
				fetch: {
					fetch: async (request) => {
						const body = cdn.get(request.url);
						return body === undefined
							? new Response("not found", { status: 404 })
							: new Response(body, { status: 200 });
					},
				},
			},
			now: () => clock.now,
		}),
		issueEvents: {
			dispatch: (project, sent) => {
				for (const event of sent) {
					emitted.push({
						event: event.event,
						issue: String(event.properties.issue_id),
						first_party: event.properties.first_party,
					});
					pending.push(events.emit(project, event));
				}
			},
			// Its sink stores every event: none are held or let go.
			hold: () => {},
			letGo: () => {},
		},
	};
	/** Every request the page and the build make, answered as the Worker answers it. */
	const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const request = new Request(String(input), init);
		if (!request.headers.has("user-agent")) request.headers.set("user-agent", BROWSER_AGENT);
		const response = new URL(request.url).pathname.startsWith("/posthog/")
			? await handleRequest(request, { deps })
			: await handleApi(
					request,
					{ ADMIN_TOKEN: ADMIN, PROJECT_ID: PROJECT },
					{
						issues,
						symbolSets: r2,
						flags,
						destinations: { object, box, fetch: async () => new Response("{}") },
						now: () => clock.now,
					},
				);
		return response ?? new Response("not found", { status: 404 });
	};
	/** The queue drained by the consumer: what reached the agent's endpoint. */
	const drain = async () => {
		await Promise.all(pending.splice(0));
		const batch = queue.splice(0).map((body) => ({
			body: structuredClone(body),
			ack: () => undefined,
			retry: () => undefined,
		}));
		await consume(batch, {
			functions: running,
			box,
			destinations: () => object,
			fetch: async (url, init) => {
				if (url !== AGENT_URL) return new Response("not found", { status: 404 });
				agent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				return new Response("{}", { status: 202 });
			},
			now: () => clock.now,
			wait: async () => undefined,
			random: () => 0,
		});
	};
	return { clock, issues, sink, cdn, object, emitted, agent, fetch, drain };
}

type Deployment = Awaited<ReturnType<typeof deployment>>;

async function until(check: () => boolean, ms = 10_000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > ms) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

const exceptions = (deployed: Deployment) =>
	deployed.sink.events.filter((event) => event.event === "$exception").length;

/** One visitor's page: the library on it, each act's error caught and sent. */
async function visit(deployed: Deployment, visitor: string, acts: Array<() => unknown>) {
	const { createPostHog, analytics, errors } = await library();
	const client = await createPostHog({
		projectToken: TOKEN,
		apiHost: `${HOST}/posthog`,
		fetch: deployed.fetch,
		navigator: false,
		storage: false,
		capturePageview: false,
		remoteConfigLoader: false,
		bootstrap: { distinctId: visitor },
		extensions: [analytics({ flushAt: 1, flushInterval: 0 }), errors({ capture: false })],
	});
	const before = exceptions(deployed);
	for (const act of acts) {
		try {
			act();
		} catch (error) {
			client.getExtension("errors")?.captureException(error);
		}
	}
	await client.flush();
	await until(() => exceptions(deployed) >= before + acts.length);
	await client.shutdown();
}

/** A cross-origin script's error as a browser reports it: "Script error.", no error, no frames. */
async function scriptError(deployed: Deployment, visitor: string) {
	const before = exceptions(deployed);
	const response = await deployed.fetch(`${HOST}/posthog/i/v0/e/`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			api_key: TOKEN,
			event: "$exception",
			distinct_id: visitor,
			properties: {
				$session_id: `session-${visitor}`,
				$exception_list: [
					{
						type: "Error",
						value: "Script error.",
						mechanism: { type: "onerror", handled: false, synthetic: true },
					},
				],
				$exception_level: "error",
			},
		}),
	});
	expect(response.status).toBe(200);
	await until(() => exceptions(deployed) >= before + 1);
}

const page = globalThis as Record<string, unknown>;
afterEach(() => {
	for (const key of ["_ploventChunkIds", "_ploventReleaseId", "checkoutApp", "vendorWidget"]) {
		delete page[key];
	}
});

describe("error alerts a coding agent may act on", () => {
	it("hear nothing of a third party's flood, and a first-party regression once, within budget", async () => {
		const deployed = await deployment();

		// The agent's webhook, made from its template with its URL alone.
		const made = await deployed.fetch(`${HOST}/v0/hog_functions`, {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify({
				template_id: "template-coding-agent-webhook",
				enabled: true,
				inputs: { url: { value: AGENT_URL } },
			}),
		});
		expect(made.status).toBe(201);
		const fn = (await made.json()) as { id: string; type: string; delivery_limits: unknown };
		expect(fn).toMatchObject({
			type: "internal_destination",
			delivery_limits: { per_day: 10, per_subject: { count: 1, period_hours: 24 } },
		});

		// The site's build: its release, and its chunk's symbol set uploaded.
		const build = { host: HOST, token: ADMIN, fetch: deployed.fetch as typeof fetch };
		const releaseId = await resolveRelease(build, {
			name: "checkout-app",
			version: "1.4.0",
			hashId: releaseHashId("checkout-app", "1.4.0"),
		});
		const app = await minified(APP, "src/checkout.ts", "/app/dist/assets/index-d4e5f6.js");
		const chunkId = "1c2d3e4f-5a6b-5c7d-8e9f-0a1b2c3d4e5f";
		const chunk = `${app.code}\n${createChunkIdSnippet(chunkId, releaseId)}${createChunkIdComment(chunkId)}`;
		const named = JSON.stringify({ ...JSON.parse(app.map), chunk_id: chunkId });
		await expect(
			uploadSymbolSets(build, [
				{
					chunkId,
					data: encodeSourceAndMap(chunk, named),
					contentHash: createHash("sha512").update(chunk).update(named).digest("hex"),
				},
			]),
		).resolves.toEqual({ uploaded: 1, present: 0 });

		// The vendor's widget, served with its map from its CDN, uploaded nowhere.
		const vendor = await minified(VENDOR, "widget/index.ts", "/app/dist/widget.js");
		deployed.cdn.set(VENDOR_URL, `${vendor.code}\n//# sourceMappingURL=widget.js.map`);
		deployed.cdn.set(`${VENDOR_URL}.map`, vendor.map);

		// The page runs both.
		runInThisContext(chunk, { filename: APP_URL });
		runInThisContext(deployed.cdn.get(VENDOR_URL) as string, { filename: VENDOR_URL });
		const site = page.checkoutApp as {
			checkout(items: unknown[]): number;
			applyCoupon(code: string): number;
		};
		const widget = page.vendorWidget as { render(config: unknown): string };

		// A third party's flood: six visitors, three errors each, and six cross-origin errors.
		for (const visitor of ["v1", "v2", "v3", "v4", "v5", "v6"]) {
			await visit(deployed, visitor, [
				() => widget.render(null),
				() => widget.render(null),
				() => widget.render(null),
			]);
			await scriptError(deployed, visitor);
		}
		await deployed.drain();
		const flood = deployed.emitted.filter((one) => one.event === THRESHOLD);
		// Two issues made, each past its threshold, neither in the site's own code.
		expect(new Set(flood.map((one) => one.issue)).size).toBe(2);
		expect(flood.every((one) => one.first_party === false)).toBe(true);
		expect(deployed.agent).toEqual([]);
		// The widget's frames resolved, through the map its own URL named: not first party for that.
		const widgetEvent = deployed.sink.events.find((event) =>
			(event.properties ?? "").includes("cdn.vendor.example.test"),
		);
		const widgetFrames = (
			JSON.parse(widgetEvent?.properties ?? "{}") as {
				$exception_list: Array<{
					stacktrace?: { frames: Array<{ resolved: boolean; source?: string }> };
				}>;
			}
		).$exception_list[0]?.stacktrace?.frames;
		expect(
			widgetFrames?.some(
				(frame) => frame.resolved && (frame.source ?? "").endsWith("widget/index.ts"),
			),
		).toBe(true);
		// Each name's count, summed over the hours it is kept in.
		const totals = () => {
			const summed: Record<string, number> = {};
			for (const row of deployed.object.state.metrics(fn.id, { breakdownBy: "name" }))
				summed[row.breakdown] = (summed[row.breakdown] ?? 0) + row.count;
			return summed;
		};
		expect(totals()).toEqual({ filtered: 2 });

		// The site's own regression: four visitors, twice each.
		const checkout = () => site.checkout([]);
		for (const visitor of ["a1", "a2", "a3", "a4"])
			await visit(deployed, visitor, [checkout, checkout]);
		await deployed.drain();
		expect(deployed.agent).toHaveLength(1);
		const [told] = deployed.agent as Array<{
			event: string;
			first_party: boolean;
			issue: { id: string; name: string; url: string };
			top_frames: Array<{ source: string; line: number; function: string | null }>;
			release: { version: string };
			occurrence: { distinct_id: string; session_id: string | null };
			trigger: Record<string, unknown>;
		}>;
		expect(told).toMatchObject({
			event: THRESHOLD,
			first_party: true,
			issue: {
				name: "TypeError",
				url: expect.stringContaining(`${SITE}/v0/error_tracking/issues/`),
			},
			release: { version: "1.4.0" },
			trigger: { event: THRESHOLD, occurrences: 5, visitors: 3, window_minutes: 60 },
		});
		expect(told?.top_frames[0]).toMatchObject({ function: "total", line: THROW_LINE });
		expect(told?.top_frames[0]?.source).toMatch(/src\/checkout\.ts$/);
		expect(["a1", "a2", "a3", "a4"]).toContain(told?.occurrence.distinct_id);
		// Its issue was made too, and the agent heard nothing of that.
		expect(
			deployed.emitted.some(
				(one) => one.event === "$error_tracking_issue_created" && one.issue === told?.issue.id,
			),
		).toBe(true);

		// An hour on, the same regression passes its threshold again: one an issue a day, held back.
		deployed.clock.now += 61 * 60_000;
		for (const visitor of ["b1", "b2", "b3"]) await visit(deployed, visitor, [checkout, checkout]);
		await deployed.drain();
		expect(
			deployed.emitted.filter((one) => one.event === THRESHOLD && one.issue === told?.issue.id),
		).toHaveLength(2);
		expect(deployed.agent).toHaveLength(1);
		expect(totals()).toMatchObject({ triggered: 1, succeeded: 1, rate_limited: 1 });

		// Another regression in the site's own code: a new issue, within the day's ten.
		const coupon = () => site.applyCoupon("SAVE10");
		for (const visitor of ["c1", "c2", "c3"]) await visit(deployed, visitor, [coupon, coupon]);
		await deployed.drain();
		expect(deployed.agent).toHaveLength(2);
		expect(deployed.agent[1]).toMatchObject({ issue: { name: "RangeError" }, first_party: true });
		expect(totals()).toMatchObject({ triggered: 2, succeeded: 2, rate_limited: 1 });
	});
});
