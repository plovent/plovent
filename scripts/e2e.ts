/**
 * A deployment end to end, as a site's visitor uses it: a page in a real
 * browser (the machine's Chrome) runs `@plovent/browser` as built, with its
 * flags, errors, autocapture and session replay, and sends to the deployment
 * the way a site would; then everything it sent is asked back through the
 * deployment's API, live where the deployment answers live and from the
 * tables once the five-minute roll has written them.
 *
 *   node --experimental-strip-types scripts/e2e.ts --api-token-file infra/.api-token \
 *     [--timeout-minutes 15] [--keep] [--headed]
 *   … --clean   # removes whatever earlier runs left, whatever its age, and runs nothing
 *
 * The page is an ordinary visitor's: the deployment leaves out a browser that
 * says it is headless and marks one that says it is automated (API.md §4.9),
 * and `@plovent/browser` sends nothing from one, so Chrome runs without its
 * automation flag and with its own user agent and Client Hints, and the run
 * checks that the page reads as no bot before it trusts anything after.
 *
 * The run's pages are served from this machine, `127.0.0.1`, which a project's
 * default test account filter counts as local development and its questions
 * leave out (`packages/api/src/settings.ts`): every question here asks with
 * `filter_test_accounts: false`, and finds the run's own events by its pages'
 * path, `/<run>/`, never by a port another run may have had.
 *
 * What it checks:
 * - the page reads as a person's browser;
 * - every request the page made to the deployment was answered 2xx;
 * - a flag made for the run reaches the page, on;
 * - an experiment made and launched for the run gives the page a variant;
 * - the visitor, identified, is a person at once;
 * - its exceptions, one caught and one uncaught, are an issue at once;
 * - from the tables: both page views, the page's own event, a click by
 *   autocapture, both exceptions and the flag's call, under the one person;
 * - the experiment counts the visitor's exposure, in the variant they got;
 * - its clicks are heatmap points on the run's own pages;
 * - its session recording is listed and contains a full snapshot;
 * - once its teardown erases the visitor, none of its events is left to any question.
 *
 * Deterministic and idempotent: every name is the run's own (`plovent-e2e-<run>`),
 * so nothing another run left can pass or fail a check. Whatever happens,
 * the run tears down what it made, unless `--keep`: the experiment ended,
 * archived and deleted, both flags deleted, the issues resolved, the
 * recordings deleted, and the visitor erased (their events hidden at once,
 * their rows gone at the next daily job). Heatmap points belong to no person
 * and are not erased: they are the run's own page, on a port of its own, so
 * no other run reads them, and they age out with the table. A run first
 * clears what earlier runs left behind, older than an hour, should one have
 * been killed before its teardown.
 *
 * Read from apps/edge-self/wrangler.jsonc: the deployment's address and its
 * project token. The API token needs `feature_flag:write`, `experiment:write`,
 * `person:read` and `person:write`, `error_tracking:write`, `query:read`,
 * `event:read`, `heatmap:read` and `session_recording:read` and `:write`.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { chromium } from "playwright";
import { build } from "rolldown";

import { parseJsonc } from "./setup-access.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({
	options: {
		"api-token-file": { type: "string" },
		"timeout-minutes": { type: "string", default: "15" },
		keep: { type: "boolean", default: false },
		headed: { type: "boolean", default: false },
		clean: { type: "boolean", default: false },
	},
});
if (!values["api-token-file"]) throw new Error("--api-token-file names a token's file");
const TOKEN = readFileSync(values["api-token-file"], "utf8").trim();
const config = parseJsonc(readFileSync(join(ROOT, "apps/edge-self/wrangler.jsonc"), "utf8")) as {
	vars: { PUBLIC_URL: string; PROJECT_TOKEN: string };
};
const BASE = config.vars.PUBLIC_URL;
const PROJECT_TOKEN = config.vars.PROJECT_TOKEN;
const TIMEOUT_MS = Number(values["timeout-minutes"]) * 60_000;

/** The run's own names: nothing another run made is ever read as this one's. */
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = "plovent-e2e-";
const DISTINCT_ID = `${PREFIX}${RUN}`;
const FLAG = `${PREFIX}${RUN}`;
const EXPERIMENT_FLAG = `${PREFIX}${RUN}-experiment`;
const VARIANTS = ["control", "test"];
/** The run's two pages, under its own path: how its events, points and recordings are found. */
const FIRST = `/${RUN}/`;
const SECOND = `/${RUN}/second`;
/** Its exceptions' type, its own: error tracking groups by type and stack, so each run has its own issue. */
const ERROR_TYPE = `E2eError_${RUN}`;
const STARTED = Date.now();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// oxlint-disable-next-line no-explicit-any -- each answer is read as the API docs give it
type Json = any;

async function api(method: string, path: string, body?: unknown): Promise<Json> {
	const response = await fetch(`${BASE}${path}`, {
		method,
		headers: {
			authorization: `Bearer ${TOKEN}`,
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
	if (response.headers.get("content-type")?.startsWith("application/jsonl"))
		return text
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	return text ? JSON.parse(text) : null;
}

/** The last error each poll met, by what it asks: said where its check fails, never swallowed. */
const lastError = new Map<string, string>();

/** Asks until `ask` answers something, or the time is up: null then, its last error kept under `label`. */
async function until<T>(
	label: string,
	ask: () => Promise<T | null | undefined>,
	ms: number,
	every: number,
): Promise<T | null> {
	const deadline = Date.now() + ms;
	for (;;) {
		const found = await ask().catch((error: unknown) => {
			lastError.set(label, String(error).slice(0, 240));
			return null;
		});
		if (found) return found;
		if (Date.now() + every > deadline) return null;
		await sleep(every);
	}
}

/** A failed check's detail, with the last error its poll met, if any. */
const why = (label: string, detail: string) => {
	const error = lastError.get(label);
	return error ? `${detail}; last error: ${error}` : detail;
};

interface Check {
	name: string;
	ok: boolean;
	detail: string;
}
const checks: Check[] = [];
const check = (name: string, ok: boolean, detail: string) => {
	checks.push({ name, ok, detail });
	console.log(`${ok ? "OK  " : "FAIL"}  ${name}: ${detail}`);
};

/** What the run made, for its teardown. */
const made = {
	flag: false,
	/** Whether the run's events reached the tables: its erasure is then checked against them. */
	landed: false,
	experiment: null as string | null,
	issues: new Set<string>(),
	recordings: new Set<string>(),
};

/** An experiment gone: ended (a draft refuses it, as is fine), archived with its flag off, deleted. */
async function removeExperiment(id: string) {
	await api("POST", `/v0/experiments/${id}/end`, {}).catch(() => {});
	await api("POST", `/v0/experiments/${id}/archive`, { disable_feature_flag: true }).catch(
		() => {},
	);
	await api("PATCH", `/v0/experiments/${id}`, { deleted: true });
}

/**
 * What earlier runs left behind, a run killed before its teardown: by name, and older than
 * `olderThanMs`, so a run going now is spared. Each run is found by its flags' names,
 * `plovent-e2e-<run>` and `…-experiment`, and all of it goes: its experiment, its flags, its
 * issues, and its visitor, erased.
 */
async function sweep(olderThanMs: number) {
	const old = (at?: string) => !at || Date.now() - Date.parse(at) >= olderThanMs;
	const runs = new Set<string>();
	const runOf = (key: string) => key.slice(PREFIX.length).replace(/-experiment$/u, "");
	const archived = await api("GET", "/v0/experiments?limit=200&archived=true").catch(() => null);
	const live = await api("GET", "/v0/experiments?limit=200").catch(() => null);
	for (const experiment of [
		...(archived?.experiments ?? []),
		...(live?.experiments ?? []),
	] as Array<{ id: string; feature_flag_key?: string; created_at?: string }>) {
		const key = experiment.feature_flag_key ?? "";
		if (!key.startsWith(PREFIX) || runOf(key) === RUN || !old(experiment.created_at)) continue;
		runs.add(runOf(key));
		await removeExperiment(String(experiment.id)).then(
			() => console.log(`swept experiment ${experiment.id}, left by run ${runOf(key)}`),
			() => {},
		);
	}
	const listed = await api("GET", "/v0/flags?limit=200").catch(() => null);
	for (const flag of (listed?.results ?? listed?.flags ?? []) as Array<{
		key: string;
		created_at?: string;
	}>) {
		if (!flag.key.startsWith(PREFIX) || runOf(flag.key) === RUN || !old(flag.created_at)) continue;
		runs.add(runOf(flag.key));
		await api("DELETE", `/v0/flags/${encodeURIComponent(flag.key)}`).then(
			() => console.log(`swept flag ${flag.key}`),
			() => {},
		);
	}
	if (runs.size === 0) return;
	const issues = await api("GET", "/v0/error_tracking/issues?limit=200").catch(() => null);
	for (const issue of (issues?.issues ?? []) as Json[]) {
		const text = `${issue.name} ${issue.description ?? ""}`;
		if (issue.status === "resolved" || ![...runs].some((run) => text.includes(run))) continue;
		await api("PATCH", `/v0/error_tracking/issues/${issue.id}`, { status: "resolved" }).then(
			() => console.log(`swept issue ${issue.id}`),
			() => {},
		);
	}
	for (const run of runs)
		await api("POST", "/v0/persons/erase", { distinct_id: `${PREFIX}${run}` }).then(
			() => console.log(`swept visitor ${PREFIX}${run}, erased`),
			() => {},
		);
}

/** `@plovent/browser` as built, with the extensions a site would install, as one script. */
async function pageScript(dir: string): Promise<string> {
	const dist = join(ROOT, "packages/browser/dist");
	const entry = join(dir, "entry.mjs");
	writeFileSync(
		entry,
		[
			`import { createPostHog } from ${JSON.stringify(join(dist, "index.mjs"))};`,
			`import { flags } from ${JSON.stringify(join(dist, "flags.mjs"))};`,
			`import { errors } from ${JSON.stringify(join(dist, "errors.mjs"))};`,
			`import { autocapture } from ${JSON.stringify(join(dist, "autocapture.mjs"))};`,
			`import { sessionReplay } from ${JSON.stringify(join(dist, "replay.mjs"))};`,
			`import { heatmaps } from ${JSON.stringify(join(dist, "heatmaps.mjs"))};`,
			// Each page starts the client once, with every extension on whatever the project's
			// remote config says, so the run does not depend on how the project is set.
			`window.e2e = async (options) => {`,
			`  const flagged = flags();`,
			`  const caught = errors({ capture: true });`,
			`  const posthog = await createPostHog({ ...options, extensions: [flagged, caught, autocapture(), heatmaps({ enabled: true, flushIntervalMilliseconds: 1000 }), sessionReplay({ enabled: true, sampleRate: 1, minimumDurationMilliseconds: 0 })] });`,
			`  return (window.client = { posthog, flags: flagged, errors: caught });`,
			`};`,
		].join("\n"),
	);
	const out = join(dir, "e2e.js");
	await build({
		input: entry,
		output: { file: out, format: "iife" },
		logLevel: "silent",
	});
	return readFileSync(out, "utf8");
}

const page = (title: string, next: string | null) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title><script src="/e2e.js"></script></head>
<body><h1>${title}</h1>
<button id="signup" type="button">Start the trial</button>
<label>Name <input id="name"></label>
${next ? `<a id="next" href="${next}">Next page</a>` : ""}
</body></html>`;

/** The run's pages, served on a port of their own: the heatmap's points are read by it. */
let origin = "";

async function run() {
	await sweep(3_600_000);
	await api("POST", "/v0/flags", {
		key: FLAG,
		name: "End-to-end test (scripts/e2e.ts)",
		active: true,
		filters: {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				{
					rule_type: "percentage_rollout",
					targeting: { properties: [] },
					rollout_percentage: 100,
					on_rollout_miss: "return_default",
					value: true,
				},
			],
		},
	});
	made.flag = true;
	const experiment = await api("POST", "/v0/experiments", {
		name: `End-to-end test ${RUN} (scripts/e2e.ts)`,
		feature_flag_key: EXPERIMENT_FLAG,
		variants: VARIANTS.map((key) => ({ key, rollout_percentage: 50 })),
		metrics: [{ type: "funnel", name: "Checked", steps: [{ event: "e2e_checked" }] }],
		// Its visitor is on 127.0.0.1, which the project's test account filter leaves out.
		filter_test_accounts: false,
	});
	made.experiment = String(experiment.id);
	await api("POST", `/v0/experiments/${made.experiment}/launch`, {});

	const dir = mkdtempSync(join(tmpdir(), "plovent-e2e-"));
	const script = await pageScript(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
	const server = createServer((request, response) => {
		const path = new URL(request.url ?? "/", "http://localhost").pathname;
		if (path === "/e2e.js") {
			response.writeHead(200, { "content-type": "text/javascript" });
			response.end(script);
		} else if (path === FIRST || path === SECOND) {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(path === FIRST ? page("First page", SECOND) : page("Second page", null));
		} else {
			response.writeHead(404);
			response.end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
	const options = { projectToken: PROJECT_TOKEN, apiHost: `${BASE}/posthog` };

	// A person's Chrome: no automation flag, so no `navigator.webdriver`, and its own user agent
	// and Client Hints, where headless Chrome names itself HeadlessChrome in both.
	const browser = await chromium.launch({
		channel: "chrome",
		headless: !values.headed,
		ignoreDefaultArgs: ["--enable-automation"],
		args: ["--disable-blink-features=AutomationControlled"],
	});
	const major = browser.version().split(".")[0] ?? "143";
	const userAgent = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`;
	const answered: Array<{ url: string; method: string; status: number; events: string[] }> = [];
	let flagValue: unknown;
	let variant: unknown;
	try {
		const context = await browser.newContext({ userAgent, locale: "en-US" });
		const tab = await context.newPage();
		const cdp = await context.newCDPSession(tab);
		await cdp.send("Emulation.setUserAgentOverride", {
			userAgent,
			acceptLanguage: "en-US,en",
			userAgentMetadata: {
				brands: [
					{ brand: "Google Chrome", version: major },
					{ brand: "Chromium", version: major },
					{ brand: "Not_A Brand", version: "24" },
				],
				fullVersion: browser.version(),
				platform: "macOS",
				platformVersion: "15.0.0",
				architecture: "arm",
				model: "",
				mobile: false,
			},
		});
		tab.on("response", (response) => {
			if (!response.url().startsWith(BASE)) return;
			const request = response.request();
			// The events a capture request carried, by name, from its body where it is JSON.
			let events: string[] = [];
			try {
				const body = JSON.parse(request.postData() ?? "null") as Json;
				const list = (
					Array.isArray(body) ? body : (body?.batch ?? body?.events ?? [body])
				) as Json[];
				events = list.map((e) => e?.event).filter((e): e is string => typeof e === "string");
			} catch {
				// Compressed or not JSON: its count stays unknown.
			}
			answered.push({
				url: response.url(),
				method: request.method(),
				status: response.status(),
				events,
			});
		});
		const pageErrors: string[] = [];
		tab.on("pageerror", (error) => pageErrors.push(String(error)));

		await tab.goto(`${origin}${FIRST}`);
		const seen = await tab.evaluate(() => ({
			webdriver: navigator.webdriver,
			agent: navigator.userAgent,
			brands: (
				navigator as unknown as { userAgentData?: { brands: Array<{ brand: string }> } }
			).userAgentData?.brands.map((b) => b.brand),
		}));
		const automated =
			seen.webdriver || /headless/iu.test(`${seen.agent} ${(seen.brands ?? []).join(" ")}`);
		check(
			"the page reads as a person's browser",
			!automated,
			`webdriver ${seen.webdriver}, brands ${(seen.brands ?? []).join(", ")}`,
		);
		[flagValue, variant] = await tab.evaluate(
			async ({ options, distinctId, flag, experimentFlag, run, errorType }) => {
				const { posthog, flags, errors } = await (
					window as unknown as { e2e: (o: unknown) => Promise<Json> }
				).e2e(options);
				await posthog.identify(distinctId, { e2e_run: run });
				await flags.reloadFeatureFlags();
				const value = flags.getFeatureFlagValue(flag);
				// Read as a site reads its experiment's flag: the read is the exposure.
				const arm = flags.getFeatureFlagValue(experimentFlag);
				posthog.capture("e2e_checked", { run });
				const caught = new Error(`e2e caught ${run}`);
				caught.name = errorType;
				errors.captureException(caught, { run });
				return [value, arm] as const;
			},
			{
				options,
				distinctId: DISTINCT_ID,
				flag: FLAG,
				experimentFlag: EXPERIMENT_FLAG,
				run: RUN,
				errorType: ERROR_TYPE,
			},
		);
		await tab.click("#signup");
		await tab.mouse.click(40, 40);
		await tab.fill("#name", "Ada");
		// An uncaught error, as a site's own code throws one.
		await tab.evaluate(
			({ run, errorType }) => {
				setTimeout(() => {
					const uncaught = new Error(`e2e uncaught ${run}`);
					uncaught.name = errorType;
					throw uncaught;
				});
			},
			{ run: RUN, errorType: ERROR_TYPE },
		);
		// Past the recorder's first upload, every 4 s once the visitor has interacted, as a real
		// visit stays: a page left sooner may take its recording with it.
		await sleep(6_000);
		await tab.click("#next");
		await tab.waitForURL(`${origin}${SECOND}`);
		await tab.evaluate(async (options) => {
			await (window as unknown as { e2e: (o: unknown) => Promise<Json> }).e2e(options);
		}, options);
		await tab.click("#signup");
		await tab.fill("#name", "Ada Lovelace");
		await sleep(6_000);
		await tab.evaluate(async () => {
			await (window as unknown as { client: Json }).client.posthog.shutdown(5_000);
		});
		await context.close();
		const unexpected = pageErrors.filter((error) => !error.includes(`e2e uncaught ${RUN}`));
		check(
			"the page ran without errors of its own",
			unexpected.length === 0,
			unexpected.length ? unexpected.slice(0, 3).join(" | ") : "none but the one it threw",
		);
	} finally {
		await browser.close();
		server.close();
	}

	for (const a of answered)
		console.log(
			`      ${a.method} ${new URL(a.url).pathname} ${a.status}${a.events.length ? ` [${a.events.join(", ")}]` : ""}`,
		);
	const refused = answered.filter((a) => a.status < 200 || a.status >= 300);
	check(
		"the deployment answered every request 2xx",
		answered.length > 0 && refused.length === 0,
		refused.length
			? refused
					.slice(0, 4)
					.map((a) => `${a.status} ${new URL(a.url).pathname}`)
					.join(", ")
			: `${answered.length} requests`,
	);
	check(
		"the run's flag reached the page, on",
		flagValue === true,
		`value ${JSON.stringify(flagValue)}`,
	);
	check(
		"the experiment gave the page a variant",
		typeof variant === "string" && VARIANTS.includes(variant),
		`variant ${JSON.stringify(variant)}`,
	);

	// Live: what the deployment answers before the tables have it.
	const person = await until(
		"person",
		async () => {
			const found = await api("GET", `/v0/persons?distinct_id=${encodeURIComponent(DISTINCT_ID)}`);
			// `{ "person" }`, following merges: the page's anonymous id is one of its ids by now.
			return (found?.person as Json) ?? null;
		},
		90_000,
		2_000,
	);
	check(
		"the visitor is a person, live",
		Boolean(person),
		person ? `person ${person.id}` : why("person", "not found"),
	);
	const issues = await until(
		"issues",
		async () => {
			const listed = await api("GET", "/v0/error_tracking/issues?limit=100");
			const mine = (listed.issues as Json[]).filter((i) =>
				`${i.name} ${i.description ?? ""}`.includes(RUN),
			);
			// The urgent queue may publish the two exceptions in different batches.
			return mine.length >= 2 ? mine : null;
		},
		90_000,
		2_000,
	);
	for (const issue of issues ?? []) made.issues.add(issue.id);
	check(
		"its exceptions are an issue, live",
		(issues?.length ?? 0) >= 2,
		issues ? issues.map((i) => i.id).join(", ") : why("issues", "none of its type"),
	);

	// Committed: the tables, once the roll has written them.
	const want = ["$pageview", "e2e_checked", "$autocapture", "$exception", "$feature_flag_called"];
	let seen: Record<string, number> = {};
	let paths = new Set<string>();
	let exposed: unknown = null;
	/** The sessions the run's events say they were in: its recording is looked for by them. */
	const sessions = new Set<string>();
	const window = () => ({
		from: new Date(STARTED - 3_600_000).toISOString(),
		to: new Date(Date.now() + 60_000).toISOString(),
	});
	await until(
		"events",
		async () => {
			const answer = await api("POST", "/v0/query", {
				kind: "events",
				// By the run's pages, not its person: an event sent before `identify` is personless, as
				// posthog-js's `identified_only` keeps it, and so under no person's id.
				filters: [{ type: "event", key: "$pathname", operator: "icontains", value: RUN }],
				filter_test_accounts: false,
				window: window(),
				columns: [
					"event",
					"properties.$pathname",
					"properties.$feature_flag",
					"properties.$feature_flag_response",
					"$session_id",
				],
				limit: 500,
			});
			seen = {};
			paths = new Set();
			exposed = null;
			for (const [event, pathname, flag, response, session] of (answer.results?.rows ??
				[]) as Array<[string, string, string, unknown, string | null]>) {
				if (session) sessions.add(session);
				seen[event] = (seen[event] ?? 0) + 1;
				if (event === "$pageview") paths.add(pathname);
				if (event === "$feature_flag_called" && flag === EXPERIMENT_FLAG) exposed = response;
			}
			const complete =
				want.every((event) => seen[event]) &&
				(seen.$exception ?? 0) >= 2 &&
				paths.has(FIRST) &&
				paths.has(SECOND) &&
				exposed !== null;
			if (Object.keys(seen).length > 0) made.landed = true;
			return complete ? true : null;
		},
		TIMEOUT_MS,
		15_000,
	);
	check(
		"both page views are in the tables",
		paths.has(FIRST) && paths.has(SECOND),
		why("events", `paths ${[...paths].join(", ") || "none"}`),
	);
	for (const event of want.filter((e) => e !== "$pageview"))
		check(
			`${event} is in the tables`,
			(seen[event] ?? 0) >= (event === "$exception" ? 2 : 1),
			why("events", `${seen[event] ?? 0}`),
		);

	check(
		"the experiment's exposure is in the tables, in the page's variant",
		exposed !== null && exposed === variant,
		`${JSON.stringify(exposed)} against ${JSON.stringify(variant)}`,
	);
	if (made.experiment) {
		const counted = await until(
			"exposures",
			async () => {
				const results = await api(
					"GET",
					`/v0/experiments/${made.experiment}/results?exposures=true&refresh=true`,
				);
				// `experiment_exposures`: each variant's daily counts, which must come to one or more.
				const series = (results.exposures?.answer?.results?.timeseries ??
					results.exposures?.results?.timeseries ??
					[]) as Array<{ variant: string; exposure_counts: number[] }>;
				const mine = series.find((s) => s.variant === variant);
				const total = (mine?.exposure_counts ?? []).reduce((a, b) => a + b, 0);
				return total > 0 ? `${total} exposure(s) in ${String(variant)}` : null;
			},
			TIMEOUT_MS / 3,
			15_000,
		);
		check(
			"the experiment counts the exposure",
			Boolean(counted),
			counted ?? why("exposures", "no exposure counted in its results"),
		);
	}
	const points = await until(
		"heatmap",
		async () => {
			const answer = await api("POST", "/v0/query", {
				kind: "heatmap",
				type: "click",
				url_pattern: `${origin.replaceAll(".", "\\.")}/${RUN}/.*`,
				filter_test_accounts: false,
				window: { from: new Date(STARTED - 3_600_000).toISOString() },
				refresh: true,
			});
			const rows = (answer.results?.rows ?? answer.rows ?? []) as Array<{ count: number }>;
			const total = rows.reduce((sum, row) => sum + (row.count ?? 0), 0);
			return total > 0 ? total : null;
		},
		TIMEOUT_MS / 3,
		15_000,
	);
	check(
		"its clicks are heatmap points",
		Boolean(points),
		points ? `${points} click point(s)` : why("heatmap", "none"),
	);

	const recordings = await until(
		"recordings",
		async () => {
			// By the sessions its own events were in, else by its visitor.
			const answer = await api("POST", "/v0/query", {
				kind: "recordings",
				window: { from: new Date(STARTED - 3_600_000).toISOString() },
				filter_test_accounts: false,
				...(sessions.size
					? { session_ids: [...sessions] }
					: { distinct_ids: [DISTINCT_ID], ...(person?.id ? { person_id: person.id } : {}) }),
			});
			// Only the recording itself is eligible for teardown. Nested person
			// or event IDs in its metadata do not identify recordings.
			const rows = (answer.results?.recordings ?? []) as Array<{ id: string }>;
			const ids = rows
				.map((row) => row.id)
				.filter((id) => id && (!sessions.size || sessions.has(id)));
			return ids.length ? ids : null;
		},
		TIMEOUT_MS,
		15_000,
	);
	for (const id of recordings ?? []) made.recordings.add(id);
	check(
		"the session's recording is listed",
		Boolean(recordings?.length),
		recordings
			? `${recordings.length} recording(s)`
			: why("recordings", `none, for session(s) ${[...sessions].join(", ") || "unknown"}`),
	);
	for (const id of made.recordings) {
		const path = `/v0/recordings/${encodeURIComponent(id)}/snapshots`;
		const snapshot = await until(
			"playback",
			async () => {
				const { sources } = await api("GET", path);
				for (const { blob_key } of sources) {
					const params = new URLSearchParams({
						source: "blob_v2",
						start_blob_key: blob_key,
						end_blob_key: blob_key,
					});
					const frames = (await api("GET", `${path}?${params}`)) as Array<
						[string, { type: number; timestamp: number }]
					>;
					if (frames.some(([, event]) => event.type === 2 && Number.isFinite(event.timestamp)))
						return true;
				}
				return null;
			},
			90000,
			10000,
		);
		check(
			"the replay contains a full snapshot",
			Boolean(snapshot),
			snapshot ? "read from storage" : why("playback", "no full snapshot"),
		);
	}
}

/** Whatever happened: what the run made, gone. Each step alone, and said. */
async function teardown() {
	const step = async (what: string, act: () => Promise<unknown>) =>
		act().then(
			() => console.log(`teardown: ${what}`),
			(error: unknown) => check(`teardown: ${what}`, false, String(error).slice(0, 200)),
		);
	if (made.experiment) {
		const id = made.experiment;
		await step(`experiment ${id} ended, archived and deleted`, () => removeExperiment(id));
		await step(`flag ${EXPERIMENT_FLAG} deleted`, () =>
			api("DELETE", `/v0/flags/${EXPERIMENT_FLAG}`),
		);
	}
	if (made.flag) await step(`flag ${FLAG} deleted`, () => api("DELETE", `/v0/flags/${FLAG}`));
	// Every issue the run's exceptions made, found again in case the live check missed one.
	const listed = await api("GET", "/v0/error_tracking/issues?limit=100").catch(() => null);
	for (const issue of (listed?.issues ?? []) as Json[])
		if (`${issue.name} ${issue.description ?? ""}`.includes(RUN)) made.issues.add(issue.id);
	for (const id of made.issues)
		await step(`issue ${id} resolved`, () =>
			api("PATCH", `/v0/error_tracking/issues/${id}`, { status: "resolved" }),
		);
	for (const id of made.recordings)
		await step(`recording ${id} deleted`, () => api("DELETE", `/v0/recordings/${id}`));
	await step(`${DISTINCT_ID} erased`, () =>
		api("POST", "/v0/persons/erase", { distinct_id: DISTINCT_ID }),
	);
	// Erasure, checked: what had landed is hidden from every question at once (API.md §7.4).
	if (made.landed) {
		const left = await until(
			"erased",
			async () => {
				const answer = await api("POST", "/v0/query", {
					kind: "events",
					filters: [{ type: "event", key: "$pathname", operator: "icontains", value: RUN }],
					filter_test_accounts: false,
					window: { from: new Date(STARTED - 3_600_000).toISOString() },
					columns: ["event"],
					limit: 10,
				});
				const rows = answer.results?.rows;
				return Array.isArray(rows) && rows.length === 0 ? "none" : null;
			},
			90_000,
			10_000,
		);
		check(
			"the erased visitor's events are hidden",
			left === "none",
			left === "none" ? "none left in the tables" : why("erased", "still there after 90 s"),
		);
	}
}

if (values.clean) {
	// Everything every earlier run left, whatever its age: for when no other run is going.
	await sweep(0);
	process.exit(0);
}
console.log(`end to end against ${BASE}, run ${RUN}`);
try {
	await run();
} catch (error) {
	check("the run finished", false, String(error).slice(0, 300));
} finally {
	if (values.keep) console.log(`kept: flag ${FLAG}, visitor ${DISTINCT_ID}`);
	else await teardown();
}
const failed = checks.filter((c) => !c.ok);
console.log(
	JSON.stringify({
		at: new Date().toISOString(),
		base: BASE,
		run: RUN,
		seconds: Math.round((Date.now() - STARTED) / 1000),
		passed: checks.length - failed.length,
		failed: failed.map((c) => c.name),
	}),
);
process.exit(failed.length ? 1 : 0);
