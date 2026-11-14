/**
 * A Plovent deployment for the plugin's tests: the API's own handlers
 * (`handleApi`), with the issues object and R2 in memory, served over HTTP on
 * a local port, so a build uploads to it as it would to a Worker. A token
 * holding `error_tracking:write` alone is issued through the API, as a person
 * would issue one. `/posthog/flags/` answers every visitor one flag, as a
 * site's server asks it for a returning visitor's page: Plovent's own `/flags`
 * is held to its tests elsewhere (conformance/plovent-worker-bootstrap.test.ts).
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { handleApi, MemoryTokenStore } from "@plovent/api";
import { memoryIssueStore, type SymbolBucket } from "@plovent/error-tracking";

const ADMIN = "admin-secret-for-the-plugin-tests";

export interface TestDeployment {
	/** `http://127.0.0.1:<port>` */
	url: string;
	/** A `prc_` token with `error_tracking:write`. */
	token: string;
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

export async function startDeployment(): Promise<TestDeployment> {
	const issues = memoryIssueStore();
	const tokens = new MemoryTokenStore();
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
			const response =
				url.pathname === "/posthog/flags/"
					? flagsAnswer(await request.json().catch(() => ({})))
					: await handleApi(
							request,
							// The fixtures' public token, whose privacy notice a build asks for.
							{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test", PROJECT_TOKEN: "phc_fixture_public_token" },
							{ tokens, issues, symbolSets: r2, now: () => Date.now() },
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
		body: JSON.stringify({ label: "vite plugin", scopes: ["error_tracking:write"] }),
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
		issues,
		objects,
		symbols,
		requests,
		close: () =>
			new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done()))),
	};
}
