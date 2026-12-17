/*
 * A stand-in for a deployment's release and symbol set routes, as
 * `plovent-cli hermes upload` calls them: enough for the native builds'
 * upload steps to be run against. The CLI's own tests upload to Plovent's
 * real handlers and resolve a stack through what they stored; these only
 * need to see what a build sent.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface StandInRelease {
	hashId: string;
	project: string;
	version: string;
}

export interface StandIn {
	url: string;
	token: string;
	/** The releases made, in order. */
	releases: StandInRelease[];
	/** The chunk ids of the symbol sets stored. */
	sets: Set<string>;
	close(): Promise<void>;
}

const PREFIX = "/api/projects/@current";

export async function startStandIn(): Promise<StandIn> {
	const token = "prc_stand_in";
	const releases: StandInRelease[] = [];
	const sets = new Set<string>();
	const started = new Set<string>();
	const handle = async (request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks);
		const url = new URL(request.url ?? "/", "http://stand-in");
		const path = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : url.pathname;
		const json = (status: number, value: unknown) => {
			response.writeHead(status, { "content-type": "application/json" });
			response.end(JSON.stringify(value));
		};
		if (path.startsWith("/put/")) {
			const chunkId = decodeURIComponent(path.slice("/put/".length));
			if (started.delete(chunkId) && body.length > 0) sets.add(chunkId);
			response.writeHead(200);
			response.end();
			return;
		}
		if (request.headers.authorization !== `Bearer ${token}`) {
			json(401, { detail: "Invalid token." });
			return;
		}
		const parsed = (body.length > 0 ? JSON.parse(body.toString("utf8")) : {}) as {
			hash_id?: string;
			project?: string;
			version?: string;
			symbol_sets?: Array<{ chunk_id: string }>;
		};
		const entries = parsed.symbol_sets ?? [];
		if (path.startsWith("/v0/error_tracking/releases/hash/")) {
			const hashId = path.slice("/v0/error_tracking/releases/hash/".length);
			const found = releases.find((release) => release.hashId === hashId);
			json(found ? 200 : 404, found ? { id: found.hashId } : {});
		} else if (path === "/v0/error_tracking/releases" && request.method === "POST") {
			releases.push({
				hashId: String(parsed.hash_id),
				project: String(parsed.project),
				version: String(parsed.version),
			});
			json(201, { id: parsed.hash_id });
		} else if (path === "/v0/error_tracking/symbol_sets/bulk_check_upload") {
			json(200, {
				chunk_ids_to_upload: entries.map((set) => set.chunk_id).filter((id) => !sets.has(id)),
			});
		} else if (path === "/v0/error_tracking/symbol_sets/bulk_start_upload") {
			const { port } = server.address() as AddressInfo;
			const idMap: Record<string, unknown> = {};
			for (const { chunk_id: chunkId } of entries) {
				started.add(chunkId);
				idMap[chunkId] = {
					symbol_set_id: chunkId,
					presigned_put_url: `http://127.0.0.1:${port}/put/${encodeURIComponent(chunkId)}`,
				};
			}
			json(201, { id_map: idMap });
		} else if (path === "/v0/error_tracking/symbol_sets/bulk_finish_upload") {
			json(201, {});
		} else {
			json(404, {});
		}
	};
	const server = createServer((request, response) => void handle(request, response));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		token,
		releases,
		sets,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
}
