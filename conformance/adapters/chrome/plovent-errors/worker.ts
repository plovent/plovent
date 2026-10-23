/*
 * Plovent served locally for the real-browser errors check
 * (../plovent-errors.js): the edge's router with ingest's error tracking, as
 * a deployment runs them, and the API the build uploads its release and
 * symbol sets to, under `wrangler dev`, which runs them in workerd. Issues
 * and the symbol sets' bucket are kept in memory, as
 * conformance/plovent-browser-errors.test.ts keeps them. Two routes of its
 * own let the check read back what reached it: `/__events`, the events the
 * sink was handed, their frames resolved, and `/__issues`, the issues made.
 * The admin token is this fixture's own, for `wrangler dev` only. Part of
 * Plovent (Apache-2.0).
 */

import { handleApi } from "../../../../packages/api/src/index.ts";
import { handleRequest } from "../../../../packages/edge/src/index.ts";
import {
	exceptionProcessor,
	memoryIssueStore,
	r2Symbols,
} from "../../../../packages/error-tracking/src/index.ts";

const TOKEN = "phc_plovent_real_browsers";
const PROJECT = "p1";
const ADMIN = "admin-token-for-the-local-check";

const events: Array<{ event: string; properties: Record<string, unknown> }> = [];
const issues = memoryIssueStore();

/** R2, as much of it as the API and the resolver use, in memory. */
const objects = new Map<string, Uint8Array>();
const bucket = {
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

const deps = {
	tenants: {
		byToken: async (token: string) =>
			token === TOKEN ? { project_id: PROJECT, enabled: true, quota: null } : null,
	},
	// everyone is a person of their own, as in the router's tests
	people: {
		touches: 0,
		process: async (_project: string, distinctId: string, steps: unknown[]) => ({
			results: steps.map(() => ({ person_id: `person_${distinctId}`, properties: {}, created_at: 0 })),
			cached: false,
		}),
		lookup: async () => null,
	},
	sink: {
		// a canonical event's properties are JSON text
		emit: async (emitted: Array<{ event: string; properties: string }>) => {
			events.push(...emitted.map(({ event, properties }) => ({ event, properties: JSON.parse(properties) })));
			return undefined;
		},
	},
	meter: { record: () => {} },
	clock: { now: () => Date.now() },
	exceptions: exceptionProcessor({ issues: () => issues, symbols: { bucket: () => r2Symbols(bucket) } }),
};

export default {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/__events") return Response.json(events);
		if (url.pathname === "/__issues") return Response.json(await issues.listIssues());
		if (url.pathname.startsWith("/posthog/")) return handleRequest(request, { deps: deps as never });
		const answered = await handleApi(
			request,
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: PROJECT } as never,
			{ issues, symbolSets: bucket, now: () => Date.now() } as never,
		);
		return answered ?? new Response("not found", { status: 404 });
	},
};
