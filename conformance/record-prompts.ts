/**
 * Records PostHog's SDKs fetching prompts from plovent (API.md §5.42), for
 * `prompts.test.ts` to replay: posthog-python's and @posthog/ai's own
 * `Prompts`, each driven step by step by its adapter (`adapters/python/
 * prompts.py`, `adapters/node/prompts.js`), sending through its own
 * transport to plovent's real router, which this serves over HTTP on
 * 127.0.0.1. PostHog's SDK test harness has no prompt contracts, so plovent
 * is the server here, as it is in the replay; every request and plovent's
 * answer is kept, under the step that sent it, beside what the SDK made of it.
 *
 *   RECORD_PROMPTS=1 pnpm exec vitest run --project core conformance/prompts.test.ts
 *
 * writes conformance/prompts/<sdk>@<version>.json; `RECORD_PROMPTS=posthog-ai`
 * or `posthog-python` records one. It runs under vitest, which serves the
 * router's `cloudflare:workers` from the tests' stand-in. The SDKs are pinned
 * where the other recordings pin them: posthog-python in the adapter's uv
 * header, @posthog/ai in adapters/package.json.
 */

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PROMPTS_KEYS, PROMPTS_PROJECT_TOKEN, promptsDeployment } from "./prompts.fixture.ts";

const ADAPTERS = join(import.meta.dirname, "adapters");
export const PROMPTS_CORPUS = join(import.meta.dirname, "prompts");

/** Each SDK's adapter, as `adapters/` runs it. */
export const PROMPT_SDKS: Record<string, string[]> = {
	"posthog-python": ["uv", "run", "--quiet", "python/prompts.py"],
	"posthog-ai": ["node", "node/prompts.js"],
};

/** A request an SDK sent, and plovent's answer. */
export interface Exchange {
	method: string;
	path: string;
	headers: Record<string, string>;
	status: number;
	body: unknown;
}

/** One of the adapter's steps: what the SDK made of it, and what it sent. */
export interface RecordedStep {
	name: string;
	outcome: { ok: true; result: unknown } | { ok: false; error: string };
	requests: Exchange[];
}

export interface PromptsCorpus {
	sdk: { name: string; version: string };
	recorded_at: string;
	/** Where it was served: the SDK's host was this origin's `/posthog`, and a list's `next` is on it. */
	origin: string;
	steps: RecordedStep[];
}

/** The request headers that say who asked: what the SDK sends, its credentials among them. */
const KEPT = ["authorization", "user-agent", "accept", "content-type"];

/** Serves the scenario's deployment, runs one SDK's adapter against it, and keeps what passed. */
async function recordOne(id: string, command: readonly string[]): Promise<string> {
	const answer = await promptsDeployment();
	const exchanges = new Map<string, Exchange[]>();
	let current = "";
	let origin = "";
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		void (async () => {
			const url = new URL(req.url ?? "/", origin);
			if (url.pathname.startsWith("/_step/")) {
				current = decodeURIComponent(url.pathname.slice("/_step/".length));
				exchanges.set(current, []);
				res.writeHead(204).end();
				return;
			}
			const headers = Object.fromEntries(
				KEPT.flatMap((name) => {
					const value = req.headers[name];
					return typeof value === "string" ? [[name, value]] : [];
				}),
			);
			const response = await answer(
				new Request(`${origin}${req.url ?? "/"}`, { method: req.method ?? "GET", headers }),
			);
			const text = await response.text();
			exchanges.get(current)?.push({
				method: req.method ?? "GET",
				path: req.url ?? "/",
				headers,
				status: response.status,
				body: text ? (JSON.parse(text) as unknown) : null,
			});
			res.writeHead(response.status, {
				"content-type": response.headers.get("content-type") ?? "application/json",
			});
			res.end(text);
		})();
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const [program, ...args] = command as [string, ...string[]];
	const child = spawn(program, args, {
		cwd: ADAPTERS,
		env: {
			...process.env,
			HOST: `${origin}/posthog`,
			CONTROL: origin,
			PROJECT_TOKEN: PROMPTS_PROJECT_TOKEN,
			READER: PROMPTS_KEYS.reader,
			NOSCOPE: PROMPTS_KEYS.noscope,
		},
		stdio: ["ignore", "pipe", "inherit"],
	});
	let out = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		out += chunk;
	});
	const code = await new Promise<number | null>((done) => child.on("close", done));
	server.close();
	if (code !== 0) throw new Error(`${id}'s adapter exited ${code}`);
	const lines = out
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map(
			(line) =>
				JSON.parse(line) as {
					sdk?: { name: string; version: string };
					step?: string;
					outcome?: RecordedStep["outcome"];
				},
		);
	const sdk = lines[0]?.sdk;
	if (!sdk) throw new Error(`${id}'s adapter did not say which SDK it drove`);
	const corpus: PromptsCorpus = {
		sdk,
		recorded_at: new Date().toISOString().slice(0, 10),
		origin,
		steps: lines.slice(1).map((line) => ({
			name: line.step as string,
			outcome: line.outcome as RecordedStep["outcome"],
			requests: exchanges.get(line.step as string) ?? [],
		})),
	};
	mkdirSync(PROMPTS_CORPUS, { recursive: true });
	const file = join(PROMPTS_CORPUS, `${id}@${sdk.version}.json`);
	writeFileSync(file, `${JSON.stringify(corpus, null, 2)}\n`);
	return file;
}

/** Records the SDKs named, or every one: the files written. */
export async function recordPrompts(ids: readonly string[]): Promise<string[]> {
	const files: string[] = [];
	for (const [id, command] of Object.entries(PROMPT_SDKS))
		if (ids.length === 0 || ids.includes(id)) files.push(await recordOne(id, command));
	return files;
}
