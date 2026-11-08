/**
 * An exception in a site's own code, end to end on a deployment (the urgent
 * errors path's step 12): a small app built and minified as a site's build
 * makes it, its release made and its chunk's symbol set uploaded as
 * `@plovent/vite` uploads them; the app run here, its error thrown and
 * captured by `@plovent/browser` as a page would capture it. Its issue is
 * made by the exception, which the deployment judges first party (its top
 * in-app frame resolved through the uploaded set), so its issue-created
 * alert starts an AI diagnosis. Timed from the capture's answer to
 *
 * - **live**: its issue in `GET /v0/error_tracking/issues` (polled every 250 ms);
 * - **diagnosed**: its diagnosis written, `GET …/issues/{id}/diagnosis` (every 2 s).
 *
 *   node --experimental-strip-types scripts/probe-first-party.ts \
 *     --api-token-file infra/.api-token [--timeout-minutes 5]
 *
 * The token needs `error_tracking:read` and `error_tracking:write`. Each run
 * makes a new issue: the error's name carries the run's id. Its symbol set is
 * left to the deployment's cleanup, 30 days unused. The diagnosis is printed.
 */

import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { runInThisContext } from "node:vm";
import { resolveRelease, uploadSymbolSets } from "../packages/vite/src/api.ts";
import { createChunkIdComment, createChunkIdSnippet } from "../packages/vite/src/chunk-ids.ts";
import { releaseHashId } from "../packages/vite/src/release.ts";
import { encodeSourceAndMap } from "../packages/vite/src/symbol-data.ts";
import { parseJsonc } from "./setup-access.ts";

const { values } = parseArgs({
	options: {
		"api-token-file": { type: "string" },
		"timeout-minutes": { type: "string", default: "5" },
	},
});
if (!values["api-token-file"]) throw new Error("--api-token-file names a token's file");
const TOKEN = readFileSync(values["api-token-file"], "utf8").trim();
const config = parseJsonc(readFileSync("apps/edge-self/wrangler.jsonc", "utf8")) as {
	vars: { PUBLIC_URL: string; PROJECT_TOKEN: string };
};
const BASE = config.vars.PUBLIC_URL.replace(/\/+$/, "");
const PROJECT_TOKEN = config.vars.PROJECT_TOKEN;
const TIMEOUT_MS = Number(values["timeout-minutes"]) * 60_000;
const RUN = randomUUID().slice(0, 8);
const NAME = `FirstPartyProbe${RUN}`;

/** What this uses of esbuild's `build`: the files it would write, kept. */
type Build = (options: Record<string, unknown>) => Promise<{
	outputFiles: Array<{ path: string; text: string }>;
}>;
// esbuild is the conformance suite's, which builds sites as this does.
const { build } = createRequire(new URL("../conformance/package.json", import.meta.url))(
	"esbuild",
) as { build: Build };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// oxlint-disable-next-line no-explicit-any -- a probe reads each answer as the docs give it
async function api(method: string, path: string): Promise<any> {
	const response = await fetch(`${BASE}${path}`, {
		method,
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
	return text ? JSON.parse(text) : null;
}

/** The site's own code: a checkout whose empty cart throws, under this run's name. */
const APP = `class ${NAME} extends Error {
	constructor(message: string) {
		super(message);
		this.name = ${JSON.stringify(NAME)};
	}
}

interface Item {
	price: number;
}

export function checkout(items: Item[]): number {
	return total(items);
}

function total(items: Item[]): number {
	if (items.length === 0) {
		throw new ${NAME}("the cart is empty: first-party probe ${RUN}");
	}
	return items.reduce((sum, item) => sum + item.price, 0);
}

(globalThis as { probeApp?: unknown }).probeApp = { checkout };
`;

async function minified() {
	const built = await build({
		stdin: { contents: APP, sourcefile: "src/checkout.ts", loader: "ts" },
		absWorkingDir: "/app",
		outfile: `/app/dist/assets/index-${RUN}.js`,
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

/** The browser library, as the conformance tests import it. */
interface BrowserClient {
	getExtension(name: string): { captureException(error: unknown): void } | undefined;
	flush(): Promise<void>;
	shutdown(timeoutMs?: number): Promise<void>;
}
/**
 * `@plovent/browser`'s client, analytics and errors, bundled here: its source
 * keeps TypeScript that Node's type stripping cannot run.
 */
async function library() {
	const bundled = await build({
		stdin: {
			contents: `export { createPostHog } from "./core.ts";
export { analytics } from "./analytics.ts";
export { errors } from "./errors/index.ts";`,
			resolveDir: new URL("../packages/browser/src", import.meta.url).pathname,
			loader: "ts",
		},
		bundle: true,
		format: "esm",
		platform: "neutral",
		mainFields: ["module", "main"],
		write: false,
		logLevel: "silent",
	});
	const code = bundled.outputFiles[0]?.text ?? "";
	return (await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`)) as {
		createPostHog: (options: Record<string, unknown>) => Promise<BrowserClient>;
		analytics: (options: Record<string, unknown>) => unknown;
		errors: (options: Record<string, unknown>) => unknown;
	};
}

const deployment = { host: BASE, token: TOKEN, fetch };
const releaseId = await resolveRelease(deployment, {
	name: "plovent-first-party-probe",
	version: RUN,
	hashId: releaseHashId("plovent-first-party-probe", RUN),
});
const app = await minified();
const chunkId = randomUUID();
const chunk = `${app.code}\n${createChunkIdSnippet(chunkId, releaseId)}${createChunkIdComment(chunkId)}`;
const named = JSON.stringify({ ...JSON.parse(app.map), chunk_id: chunkId });
const uploaded = await uploadSymbolSets(deployment, [
	{
		chunkId,
		data: encodeSourceAndMap(chunk, named),
		contentHash: createHash("sha512").update(chunk).update(named).digest("hex"),
	},
]);
console.log(`run ${RUN}: release ${releaseId}, chunk ${chunkId}, uploaded ${uploaded.uploaded}`);

runInThisContext(chunk, { filename: `${BASE}/probe/assets/index-${RUN}.js` });
const site = (globalThis as { probeApp?: { checkout(items: unknown[]): number } }).probeApp;
if (!site) throw new Error("the app did not run");

const { createPostHog, analytics, errors } = await library();
const client = await createPostHog({
	projectToken: PROJECT_TOKEN,
	apiHost: `${BASE}/posthog`,
	fetch,
	navigator: false,
	storage: false,
	capturePageview: false,
	remoteConfigLoader: false,
	bootstrap: { distinctId: `probe-visitor-${RUN}` },
	extensions: [analytics({ flushAt: 1, flushInterval: 0 }), errors({ capture: false })],
});
try {
	site.checkout([]);
} catch (error) {
	client.getExtension("errors")?.captureException(error);
}
await client.flush();
const sent = Date.now();
await client.shutdown();

let issue: { id: string } | undefined;
while (!issue && Date.now() - sent < TIMEOUT_MS) {
	const listed = await api("GET", "/v0/error_tracking/issues?limit=50");
	issue = (listed.issues as Array<{ id: string; name: string }>).find((one) => one.name === NAME);
	if (!issue) await sleep(250);
}
if (!issue) throw new Error(`no issue named ${NAME} within the timeout`);
const live = (Date.now() - sent) / 1000;
console.log(`live ${live.toFixed(2)} s: issue ${issue.id}`);

// oxlint-disable-next-line no-explicit-any -- as the API answers it
let diagnosis: any = null;
while (Date.now() - sent < TIMEOUT_MS) {
	diagnosis = (await api("GET", `/v0/error_tracking/issues/${issue.id}/diagnosis`)).diagnosis;
	if (diagnosis && diagnosis.state !== "running") break;
	await sleep(2_000);
}
const diagnosed = (Date.now() - sent) / 1000;
if (!diagnosis || diagnosis.state === "running") {
	console.log(
		`no diagnosis written within the timeout (${diagnosis ? "still running" : "none started"})`,
	);
	process.exitCode = 1;
} else {
	console.log(`diagnosed ${diagnosed.toFixed(2)} s: ${diagnosis.state} by ${diagnosis.by}`);
	console.log(JSON.stringify(diagnosis, null, 2));
}
