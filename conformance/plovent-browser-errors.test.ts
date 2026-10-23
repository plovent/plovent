/**
 * Error tracking from Plovent's own browser library, end to end: a chunk built
 * as `@plovent/vite` builds one (minified, its map uploaded as its symbol set,
 * the chunk-id snippet at its end), an error thrown in it caught by
 * `@plovent/browser/errors`, delivered over Capture V1 through Plovent's own
 * router, and ingest's error tracking making an issue of it, its frames
 * resolved through the symbol set its chunk id names (API.md §5.22).
 */

import { createHash } from "node:crypto";
import { runInThisContext } from "node:vm";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { handleApi } from "../packages/api/src/index.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import {
	exceptionProcessor,
	memoryIssueStore,
	r2Symbols,
} from "../packages/error-tracking/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import { resolveRelease, uploadSymbolSets } from "../packages/vite/src/api.ts";
import { createChunkIdComment, createChunkIdSnippet } from "../packages/vite/src/chunk-ids.ts";
import { releaseHashId } from "../packages/vite/src/release.ts";
import { encodeSourceAndMap } from "../packages/vite/src/symbol-data.ts";

const ADMIN = "admin-secret-for-tests";
const TOKEN = "phc_plovent_browser_errors";
const PROJECT = "p1";
const HOST = "https://site.example.test";
const CHUNK_URL = `${HOST}/assets/index-a1b2c3.js`;
const BROWSER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/**
 * The browser library, imported where the page runs, by a path this
 * directory's typecheck does not follow: the library is typed against the
 * DOM, and this directory against Workers. Typed here by what the test uses.
 */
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

/** The app's own source, as its author wrote it. */
const ORIGINAL = `interface Item {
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

(globalThis as { checkoutApp?: unknown }).checkoutApp = { checkout };
`;
const THROW_LINE = ORIGINAL.split("\n").findIndex((line) => line.includes("throw new")) + 1;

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

/** A deployment that tracks errors, in memory: the router, ingest, the issues object and R2. */
function deployment() {
	const issues = memoryIssueStore();
	const r2 = bucket(new Map());
	const sink = new MemorySink();
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === TOKEN ? { project_id: PROJECT, enabled: true, quota: null } : null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink,
		meter: new NoopMeter(),
		clock: { now: () => Date.now() },
		exceptions: exceptionProcessor({
			issues: () => issues,
			symbols: { bucket: () => r2Symbols(r2) },
		}),
	};
	/** Every request the page and the build make, answered as the Worker answers it. */
	const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const request = new Request(String(input), init);
		// A browser always says who it is; Node's Request does not, and Capture V1 requires it.
		if (!request.headers.has("user-agent")) request.headers.set("user-agent", BROWSER_AGENT);
		const response = new URL(request.url).pathname.startsWith("/posthog/")
			? await handleRequest(request, { deps })
			: await handleApi(
					request,
					{ ADMIN_TOKEN: ADMIN, PROJECT_ID: PROJECT },
					{ issues, symbolSets: r2, now: () => Date.now() },
				);
		return response ?? new Response("not found", { status: 404 });
	};
	return { issues, sink, fetch };
}

/** The chunk as `@plovent/vite` leaves it, and the symbol set it uploads for it. */
async function builtChunk(releaseId: string) {
	const built = await build({
		stdin: { contents: ORIGINAL, sourcefile: "src/checkout.ts", loader: "ts" },
		absWorkingDir: "/app",
		outfile: "/app/dist/assets/index-a1b2c3.js",
		bundle: true,
		minify: true,
		format: "iife",
		sourcemap: "external",
		write: false,
		logLevel: "silent",
	});
	const code = built.outputFiles.find((file) => file.path.endsWith(".js"))?.text ?? "";
	const map = built.outputFiles.find((file) => file.path.endsWith(".map"))?.text ?? "";
	const chunkId = "0b1c9f3e-5d2a-5c4e-9f10-2a3b4c5d6e7f";
	const chunk = `${code}\n${createChunkIdSnippet(chunkId, releaseId)}${createChunkIdComment(chunkId)}`;
	const named = JSON.stringify({ ...JSON.parse(map), chunk_id: chunkId });
	return {
		chunk,
		chunkId,
		set: {
			chunkId,
			data: encodeSourceAndMap(chunk, named),
			contentHash: createHash("sha512").update(chunk).update(named).digest("hex"),
		},
	};
}

async function until(check: () => boolean, ms = 10_000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > ms) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

type Frame = {
	resolved: boolean;
	source?: string;
	line?: number;
	resolved_name?: string;
	mangled_name: string;
	junk_drawer?: { raw_frame?: { chunk_id?: string } };
};

const page = globalThis as Record<string, unknown>;
afterEach(() => {
	for (const key of ["_ploventChunkIds", "_ploventReleaseId", "checkoutApp"]) delete page[key];
});

describe("@plovent/browser's errors, through Plovent", () => {
	it("makes an issue of a thrown error, its frames resolved through the chunk's symbol set", async () => {
		const deployed = deployment();
		const build = { host: HOST, token: ADMIN, fetch: deployed.fetch as typeof fetch };
		const releaseId = await resolveRelease(build, {
			name: "checkout-app",
			version: "1.4.0",
			hashId: releaseHashId("checkout-app", "1.4.0"),
		});
		const { chunk, chunkId, set } = await builtChunk(releaseId);
		await expect(uploadSymbolSets(build, [set])).resolves.toEqual({ uploaded: 1, present: 0 });

		// The page: the library, then the chunk as the browser runs it.
		const { createPostHog, analytics, errors } = await library();
		const client = await createPostHog({
			projectToken: TOKEN,
			apiHost: `${HOST}/posthog`,
			fetch: deployed.fetch,
			navigator: false,
			storage: false,
			capturePageview: false,
			remoteConfigLoader: false,
			extensions: [analytics({ flushAt: 1, flushInterval: 0 }), errors({ capture: false })],
		});
		runInThisContext(chunk, { filename: CHUNK_URL });
		const app = page.checkoutApp as { checkout(items: unknown[]): number };
		let thrown: unknown;
		try {
			app.checkout([]);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(TypeError);
		client.getExtension("errors")?.captureException(thrown);
		await client.flush();
		await until(() => deployed.sink.events.some((event) => event.event === "$exception"));
		await client.shutdown();

		const [issue, ...others] = await deployed.issues.listIssues();
		expect(others).toEqual([]);
		expect(issue).toMatchObject({ name: "TypeError", description: "the cart is empty" });

		const event = deployed.sink.events.find((stored) => stored.event === "$exception");
		const properties = JSON.parse(event?.properties ?? "{}") as Record<string, unknown> & {
			$exception_list: Array<{ stacktrace: { frames: Frame[] } }>;
		};
		expect(properties.$exception_issue_id).toBe(issue?.id);
		expect(properties.$release_id).toBe(releaseId);
		// The release the entry chunk pinned, found by the id the library sent.
		expect(properties.$exception_release).toMatchObject({
			id: releaseId,
			project: "checkout-app",
			version: "1.4.0",
		});
		const frames = properties.$exception_list[0]?.stacktrace.frames ?? [];
		// The app's frames, each named by the chunk the snippet recorded.
		const ours = frames.filter((frame) => frame.junk_drawer?.raw_frame?.chunk_id === chunkId);
		expect(ours.length).toBeGreaterThanOrEqual(2);
		expect(ours.every((frame) => frame.resolved)).toBe(true);
		const thrower = ours.find((frame) => frame.resolved_name === "total");
		// A resolved line is 0-based, as cymbal gives it.
		expect(thrower).toMatchObject({ resolved: true, line: THROW_LINE - 1 });
		expect(thrower?.source).toMatch(/src\/checkout\.ts$/);
		expect(thrower?.mangled_name).not.toBe("total");
		expect(ours.some((frame) => frame.resolved_name === "checkout")).toBe(true);
	});
});
