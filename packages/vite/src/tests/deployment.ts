/**
 * A Plovent deployment for the plugin's tests: the API's own handlers
 * (`handleApi`), with the issues object and R2 in memory, served over HTTP on
 * a local port, so a build uploads to it as it would to a Worker. A token
 * on the `build` template is issued through the
 * API, as a person would issue one; the project's flags object is in memory,
 * where its slot catalogue and code references are kept. `/posthog/flags/`
 * answers every visitor one flag, as a site's server asks it for a returning
 * visitor's page: Plovent's own `/flags`
 * is held to its tests elsewhere (conformance/plovent-worker-bootstrap.test.ts).
 * `/v0/flags/local` gives a site's Worker holding a flags token
 * (`PLOVENT_FLAGS_TOKEN`) the local feed (`LOCAL_FEED`): the same flag, an
 * experiment that splits every visitor to one variant, decided at the edge.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { handleApi, MemoryTokenStore } from "@plovent/api";
// Borrowed by path: the plugin itself never needs the flags object.
import { MemoryFlagStore } from "../../../flags/src/index.ts";
import { memoryIssueStore, type SymbolBucket } from "@plovent/error-tracking";

const ADMIN = "admin-secret-for-the-plugin-tests";

export interface TestDeployment {
	/** `http://127.0.0.1:<port>` */
	url: string;
	/** A `prc_` token on the `build` template: `error_tracking:write`, `release:write`, `experiment:read`. */
	token: string;
	/** The project's flags object, in memory: what the builds' code references were kept by. */
	flags: MemoryFlagStore;
	issues: ReturnType<typeof memoryIssueStore>;
	/** R2's objects, by key. */
	objects: Map<string, Uint8Array>;
	/** The same objects, as the resolver reads them. */
	symbols: SymbolBucket;
	/** Each request's method and path, without its query. */
	requests: string[];
	close(): Promise<void>;
}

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

/** `/flags` v3's answer for any visitor: one flag, whose value names them. */
export const FLAG_KEY = "new-checkout";
function flagsAnswer(body: unknown): Response {
	const visitor = (body as { distinct_id?: unknown }).distinct_id;
	return Response.json({
		flags: {
			[FLAG_KEY]: {
				key: FLAG_KEY,
				value: `one-page-for-${String(visitor)}`,
				enabled: true,
				variant: `one-page-for-${String(visitor)}`,
				reason: { code: "condition_match", condition_index: 0, description: "Matched" },
				metadata: { id: 1, version: 1 },
			},
		},
		errorsWhileComputingFlags: false,
		requestId: "flags-request",
	});
}

/** The variant `LOCAL_FEED`'s experiment shows every visitor. */
export const FEED_VARIANT = "one-page";
/** The flags token a fixture's Worker is given (`PLOVENT_FLAGS_TOKEN`), which `/v0/flags/local` takes. */
export const FLAGS_TOKEN = "phx_fixture_flags_token";
/** The feed's version, as its ETag names it. */
export const FEED_VERSION = "local-fixture-feed";

/**
 * The project's local flags feed (`GET /v0/flags/local`, API.md §5.46): `FLAG_KEY` an experiment
 * whose every visitor is split to `FEED_VARIANT`, its control `control`.
 */
export const LOCAL_FEED = {
	version: 1,
	project: "test",
	flags: [
		{
			id: 1,
			key: FLAG_KEY,
			name: "",
			active: true,
			deleted: false,
			version: 1,
			evaluation_runtime: "all",
			evaluation_contexts: [],
			created_at: 0,
			updated_at: 0,
			created_by: "admin",
			filters: {
				version: 2,
				return_type: "string",
				default_value: null,
				rules: [
					{
						id: "00000000-0000-4000-8000-000000000001",
						rule_type: "experiment",
						targeting: { properties: [] },
						experiment_id: 101,
						paused: false,
						rollout_percentage: 100,
						on_rollout_miss: "return_default",
						assignment_algorithm: "sha1_60_v1",
						seed: "fixture-seed",
						variants: [
							{ key: "control", weight: 0, value: "control" },
							{ key: FEED_VARIANT, weight: 100, value: FEED_VARIANT },
						],
					},
				],
			},
		},
	],
	groupTypes: {},
	cookielessExperiments: { "101": { mode: "control", control: "control" } },
	timezone: "UTC",
	weekStart: "sunday",
	consent: { required: false, unknown_country: false },
	hasFeatureFlags: true,
};

/**
 * What a deployment's slots answer, where a test gives them: the catalogue's
 * slots as `GET /v0/slots` lists them, and each slot's variants as
 * `GET /v0/slots/{key}` gives them (API.md §5.52). A catalogue sent is kept
 * (`POST /v0/slots/catalogue`), as the API keeps one it takes.
 */
export interface TestSlots {
	readonly slots: ReadonlyArray<{ key: string; live_variants: number }>;
	readonly variants: Readonly<
		Record<
			string,
			ReadonlyArray<{ flag: string; variant: string; value: unknown; renders?: boolean }>
		>
	>;
}

export interface DeploymentOptions {
	/** The local flags feed `/v0/flags/local` gives: `LOCAL_FEED` unless said. */
	readonly feed?: unknown;
	/** The project's slots and their live variants. */
	readonly slots?: TestSlots;
	/**
	 * The project's landing pages made without a merge (API.md §5.68), as
	 * `/v0/pages/local` gives a site's Worker holding a flags token: the index
	 * of live pages, and each version's content by its hash.
	 */
	readonly pages?: TestPages;
}

/** Landing pages as the site's Worker reads them: what is live where, and contents by hash. */
export interface TestPages {
	readonly index: ReadonlyArray<{
		slug: string;
		version: number;
		hash: string;
		indexable: boolean;
		published_at: string;
	}>;
	readonly contents: Readonly<Record<string, unknown>>;
}

/** What the stand-in answers of landing pages: undefined for a path that is not theirs. */
function pagesAnswer(
	request: Request,
	path: string,
	pages: TestPages | undefined,
): Response | undefined {
	if (path !== "/v0/pages/local" && !path.startsWith("/v0/pages/local/")) return undefined;
	if (request.headers.get("authorization") !== `Bearer ${FLAGS_TOKEN}`) {
		return Response.json({ error: "forbidden" }, { status: 403 });
	}
	if (path === "/v0/pages/local") return Response.json({ format: 1, pages: pages?.index ?? [] });
	const content = pages?.contents[path.slice("/v0/pages/local/".length)];
	return content === undefined
		? Response.json({ error: "not found" }, { status: 404 })
		: Response.json({ hash: path.slice("/v0/pages/local/".length), content });
}

/** What the stand-in answers of slots: undefined for a path that is not theirs. */
function slotsAnswer(path: string, method: string, slots: TestSlots): Response | undefined {
	if (method === "POST" && path === "/v0/slots/catalogue") {
		return Response.json({
			catalogue: { slots: slots.slots.length },
			migrated: [],
			forced: [],
		});
	}
	if (method !== "GET") return undefined;
	if (path === "/v0/slots")
		return Response.json({ catalogue: null, slots: slots.slots, routes: {} });
	const key = /^\/v0\/slots\/([^/]+)$/u.exec(path)?.[1];
	if (key === undefined) return undefined;
	const slot = decodeURIComponent(key);
	const variants = (slots.variants[slot] ?? []).map((one) => ({ renders: true, ...one }));
	return Response.json({ key: slot, live_variants: variants.length, variants });
}

export async function startDeployment(options: DeploymentOptions = {}): Promise<TestDeployment> {
	const issues = memoryIssueStore();
	const tokens = new MemoryTokenStore();
	const flags = new MemoryFlagStore();
	const objects = new Map<string, Uint8Array>();
	const r2 = bucket(objects);
	const requests: string[] = [];
	const serve = async (req: IncomingMessage, res: ServerResponse) => {
		try {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			const body = Buffer.concat(chunks);
			const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
			requests.push(`${req.method} ${url.pathname}`);
			const headers = new Headers();
			for (const [name, value] of Object.entries(req.headers)) {
				if (typeof value === "string") headers.set(name, value);
			}
			const request = new Request(url, {
				method: req.method ?? "GET",
				headers,
				...(req.method === "GET" || req.method === "HEAD" ? {} : { body }),
			});
			const slotted = options.slots
				? slotsAnswer(url.pathname, req.method ?? "GET", options.slots)
				: undefined;
			const paged = pagesAnswer(request, url.pathname, options.pages);
			const response = paged
				? paged
				: slotted
					? slotted
					: url.pathname === "/posthog/flags/"
						? flagsAnswer(await request.json().catch(() => ({})))
						: url.pathname === "/v0/flags/local"
							? request.headers.get("authorization") === `Bearer ${FLAGS_TOKEN}`
								? Response.json(options.feed ?? LOCAL_FEED, {
										headers: { etag: `W/"${FEED_VERSION}"` },
									})
								: Response.json({ error: "forbidden" }, { status: 403 })
							: await handleApi(
									request,
									// The fixtures' public token, whose privacy notice a build asks for.
									{
										ADMIN_TOKEN: ADMIN,
										PROJECT_ID: "test",
										PROJECT_TOKEN: "phc_fixture_public_token",
									},
									{ tokens, issues, flags, symbolSets: r2, now: () => Date.now() },
								);
			const answer = response ?? new Response("not found", { status: 404 });
			res.writeHead(answer.status, Object.fromEntries(answer.headers));
			res.end(Buffer.from(await answer.arrayBuffer()));
		} catch (error) {
			res.writeHead(500, { "content-type": "text/plain" });
			res.end(String(error));
		}
	};
	const server = createServer((req, res) => {
		void serve(req, res);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as AddressInfo;
	const url = `http://127.0.0.1:${port}`;
	const issued = await fetch(`${url}/v0/tokens`, {
		method: "POST",
		headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
		body: JSON.stringify({
			label: "vite plugin",
			// A build's own template: its source maps, slot catalogue and code references.
			scopes: ["build"],
		}),
	});
	const { token } = (await issued.json()) as { token: string };
	requests.length = 0;
	const symbols: SymbolBucket = {
		get: async (key) => {
			const found = objects.get(key);
			return found ? { size: found.length, read: async () => found } : null;
		},
		put: async (key, data) => {
			objects.set(key, data);
		},
		delete: async (key) => {
			objects.delete(key);
		},
	};
	return {
		url,
		token,
		flags,
		issues,
		objects,
		symbols,
		requests,
		close: () =>
			new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done()))),
	};
}
