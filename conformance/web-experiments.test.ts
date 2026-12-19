/**
 * Web experiments as posthog-js runs them, replayed through Plovent (API.md
 * §5.21): posthog-js in headless Chrome
 * (`adapters/chrome/posthog-web-experiments.js`), with
 * `disable_web_experiments: false`, visiting a page while an experiment made
 * and launched through Plovent's API runs, until one visitor was in its
 * control and another in its test variant; and a preview link of a draft.
 *
 * Every request posthog-js made goes through Plovent's router again, at the
 * time it was made, against the experiments and flags the store kept, and
 * what it was answered, what it changed and what it sent are held to
 * PostHog's side:
 * - `/api/web_experiments/` as PostHog's `web_experiments` view answers it
 *   (`posthog/api/web_experiment.py` at `6e7cc9f`): drafts and running ones,
 *   newest first, each as `WebExperimentsAPISerializer` gives it, its
 *   variants its flag's, each with the flag's share and the experiment's
 *   changes (`_get_corrected_variants`);
 * - `/flags?v=2` as PostHog's flags service answers it
 *   (`rust/feature-flags/src/api/types.rs` and `flags/flag_matching.rs` at
 *   `6e7cc9f`): the running experiment's flag matched, its variant the
 *   visitor's, `Matched condition set 1`, no description in its metadata;
 *   the draft's flag, off until launched, not evaluated at all;
 * - the page as posthog-js's `_applyTransforms` leaves it
 *   (`web-experiments.ts`): for a variant not the control, each change's
 *   `html` as its elements' markup and its `css` as their style, and nothing
 *   of its `text`; for a preview link, its variant's changes whatever the
 *   flag says;
 * - the `$feature_flag_called` events posthog-js sent as it read each
 *   experiment's flag (`getFeatureFlagResult` in `posthog-featureflags.ts`),
 *   kept with the variant, and counted as the experiment's exposures.
 *
 * A flag's split is drawn by a seed the store makes at random, so the
 * recording keeps what the store held (`deployment`), and `/flags` here
 * reads that. Its flag is Rules v2, one experiment rule, where PostHog's is
 * a v1 multivariate flag: the split is Plovent's, the answers PostHog's.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { handleApi, MemoryTokenStore } from "../packages/api/src/index.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import {
	type FlagsPort,
	MemoryFlagStore,
	type StoredFlag,
	type StoredWebExperiment,
	sdkWebExperiments,
} from "../packages/flags/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import { LOCAL_CATALOG } from "../packages/query/src/index.ts";
import { type Made, madeEngine } from "../packages/query/src/made.fixture.ts";

const DIR = join(import.meta.dirname, "web-experiments");
const HOST = "https://ingest.example.test";
const ADMIN = "admin-secret-for-tests";

type Json = Record<string, unknown>;

interface Transform {
	selector?: string;
	html?: string;
	css?: string;
	text?: string;
}

interface Sent {
	name: string;
	variants: Record<string, { rollout_percentage: number; transforms: Transform[] }>;
}

interface RecordedRequest {
	at: number;
	method: string;
	path: string;
	query: string;
	headers: Record<string, string>;
	body?: string;
	answer: { status: number; body?: string };
}

/** What the page showed of the elements the experiments change. */
interface Shown {
	headline: { html: string; text: string };
	lede: { text: string };
	cta: { text: string; style: string | null };
}

interface Visitor {
	search: string;
	distinct_id: string;
	showed: Shown;
	requests: RecordedRequest[];
}

interface Recorded {
	sdk: { name: string; version: string };
	recorded_at: number;
	token: string;
	project: string;
	made: { running: Sent; draft: Sent };
	deployment: { web_experiments: StoredWebExperiment[]; flags: StoredFlag[] };
	visitors: Visitor[];
}

interface WireEvent {
	uuid: string;
	event: string;
	timestamp: string;
	properties: Json;
}

/** The posthog-js the adapters install: its web experiments are recorded again when it moves. */
const VERSION = (
	JSON.parse(readFileSync(join(import.meta.dirname, "adapters", "package.json"), "utf8")) as {
		dependencies: Record<string, string>;
	}
).dependencies["posthog-js"];

const recorded = JSON.parse(
	readFileSync(join(DIR, `posthog-js@${VERSION}.json`), "utf8"),
) as Recorded;

const { web_experiments: experiments, flags: storedFlags } = recorded.deployment;
const running = experiments.find(
	(one) => one.name === recorded.made.running.name,
) as StoredWebExperiment;
const draft = experiments.find(
	(one) => one.name === recorded.made.draft.name,
) as StoredWebExperiment;
const flagOf = (experiment: StoredWebExperiment) =>
	storedFlags.find((flag) => flag.id === experiment.feature_flag_id) as StoredFlag;

/** A request's events as posthog-js put them on the wire: gzipped, or a beacon's base64 form. */
function eventsOf(body: Buffer): WireEvent[] {
	let text = (body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body).toString("utf8");
	if (text.startsWith("data=")) {
		text = Buffer.from(decodeURIComponent(text.slice("data=".length)), "base64").toString("utf8");
	}
	const json = JSON.parse(text) as WireEvent[] | { batch?: WireEvent[] };
	return Array.isArray(json) ? json : (json.batch ?? [json as unknown as WireEvent]);
}

const isCapture = (request: RecordedRequest) =>
	request.method === "POST" && /^\/(e|i\/v0\/e|batch)\/?$/.test(request.path);
const answerTo = (visitor: Visitor, path: RegExp) =>
	visitor.requests.filter((request) => path.test(request.path));
const sentBy = (visitor: Visitor) =>
	visitor.requests
		.filter(isCapture)
		.flatMap((request) => eventsOf(Buffer.from(request.body as string, "base64")));

interface FlagsAnswer {
	flags: Record<string, Json & { variant?: string | null }>;
	errorsWhileComputingFlags: boolean;
	requestId: string;
	evaluatedAt: number;
}

/** The variant `/flags` gave a visitor of the running experiment's flag. */
function variantOf(visitor: Visitor): string {
	const [flags] = answerTo(visitor, /^\/flags\/?$/);
	const answer = JSON.parse(flags?.answer.body as string) as FlagsAnswer;
	return answer.flags[flagOf(running).key]?.variant as string;
}

/** A deployment reading the experiments and flags the store kept, as `definitionsOf` reads them. */
function deployment() {
	let now = 0;
	const port: FlagsPort = {
		definitions: async (at) => ({
			flags: storedFlags,
			cohorts: [],
			groupTypes: {},
			tallies: [],
			tallyZone: "UTC",
			surveys: [],
			surveysOptIn: false,
			webExperiments: sdkWebExperiments(experiments, storedFlags),
			revision: 1,
			read_at: at,
		}),
		person: async () => null,
		timezone: "UTC",
		geoip: {},
	};
	const sink = new MemorySink();
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === recorded.token
					? { project_id: recorded.project, enabled: true, quota: null }
					: null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink,
		meter: new NoopMeter(),
		clock: { now: () => now },
	};
	const send = (request: RecordedRequest) => {
		now = request.at;
		return handleRequest(
			new Request(`${HOST}/posthog${request.path}${request.query}`, {
				method: request.method,
				headers: request.headers,
				...(request.body === undefined ? {} : { body: Buffer.from(request.body, "base64") }),
			}),
			{ deps, flags: () => port },
		);
	};
	return { sink, send };
}

/** Every visitor's requests to `/flags`, `/api/web_experiments/` and capture, sent again in order. */
async function replayed() {
	const deployed = deployment();
	const answers = new Map<RecordedRequest, { status: number; body: string }>();
	for (const visitor of recorded.visitors) {
		for (const request of visitor.requests) {
			if (!isCapture(request) && !/^\/(flags|api\/web_experiments)\/?$/.test(request.path))
				continue;
			const response = await deployed.send(request);
			answers.set(request, { status: response.status, body: await response.text() });
		}
	}
	return { ...deployed, answers };
}

/** DRF's `DateTimeField` of a time: ISO 8601 in UTC, to the microsecond. */
const drfIso = (ms: number) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");

/**
 * PostHog's `web_experiments` view of these experiments: those not archived
 * or deleted, drafts and running, newest first, each as
 * `WebExperimentsAPISerializer` gives it, its variants `_get_corrected_variants`'s:
 * each of its flag's, in the flag's order, with the flag's share and the rest
 * of what the experiment keeps of it. Its flag's variants are here its
 * experiment rule's, each with its weight.
 */
function posthogWebExperiments() {
	return {
		experiments: experiments
			.filter((one) => one.archived !== true && one.deleted !== true && one.end_date === null)
			.sort((a, b) => b.created_at - a.created_at)
			.map((experiment) => {
				const flag = flagOf(experiment);
				const rule = flag.filters.rules.find(
					(one) => one.rule_type === "experiment" && one.id === experiment.flag_rule_id,
				);
				if (rule?.rule_type !== "experiment") throw new Error("no experiment rule");
				return {
					id: experiment.id,
					name: experiment.name,
					created_at: drfIso(experiment.created_at),
					feature_flag_key: flag.key,
					variants: Object.fromEntries(
						rule.variants.map((variant) => {
							const { rollout_percentage: _share, ...rest } =
								experiment.variants[variant.key] ?? {};
							return [variant.key, { rollout_percentage: variant.weight, ...rest }];
						}),
					),
				};
			}),
	};
}

/** What the page shows before posthog-js changes it. */
const ORIGINAL: Shown = {
	headline: { html: "Original headline", text: "Original headline" },
	lede: { text: "Original lede" },
	cta: { text: "Sign up", style: null },
};

/** The page's elements, by the selectors the experiments name. */
const ELEMENTS = { "#hero h1": "headline", ".lede": "lede", "#cta": "cta" } as const;

const textOf = (html: string) => html.replace(/<[^>]*>/g, "");

/**
 * posthog-js's `_applyTransforms`: nothing for the control; else, for each
 * change with a selector, every element it finds given the change's `html`
 * as its markup and its `css` as its style. Its `text` is never read.
 */
function applied(shown: Shown, variant: string, transforms: Transform[]): Shown {
	if (variant === "control") return shown;
	const next = structuredClone(shown);
	for (const transform of transforms) {
		const element = ELEMENTS[transform.selector as keyof typeof ELEMENTS];
		if (!transform.selector || !element) continue;
		if (transform.html) {
			if (element === "headline")
				next.headline = { html: transform.html, text: textOf(transform.html) };
			else if (element === "lede") next.lede = { text: textOf(transform.html) };
			else next.cta = { ...next.cta, text: textOf(transform.html) };
		}
		if (transform.css && element === "cta") next.cta = { ...next.cta, style: transform.css };
	}
	return next;
}

describe(`${recorded.sdk.name}@${recorded.sdk.version}, running web experiments in Chrome`, () => {
	const visitors = recorded.visitors.filter((visitor) => visitor.search === "");
	const preview = recorded.visitors.find((visitor) => visitor.search !== "") as Visitor;

	it("saw one visitor in each of the running experiment's variants, and a preview of the draft", () => {
		expect(new Set(visitors.map(variantOf))).toEqual(new Set(["control", "test"]));
		expect(new URLSearchParams(preview.search).get("__experiment_id")).toBe(String(draft.id));
		// The running one launched, its flag on; the draft not, its flag off.
		expect([running.start_date, flagOf(running).active]).toEqual([expect.any(Number), true]);
		expect([draft.start_date, flagOf(draft).active]).toEqual([null, false]);
	});

	it("was answered /api/web_experiments/ as PostHog's view answers it, the changes as they were made", async () => {
		const { answers } = await replayed();
		const expected = posthogWebExperiments();
		// The draft, newer, first; then the running one.
		expect(expected.experiments.map((one) => one.name)).toEqual([draft.name, running.name]);
		for (const [name, made] of [
			[running.name, recorded.made.running],
			[draft.name, recorded.made.draft],
		] as const) {
			const served = expected.experiments.find((one) => one.name === name);
			expect(served?.variants).toEqual(made.variants);
		}
		for (const visitor of recorded.visitors) {
			const asked = answerTo(visitor, /^\/api\/web_experiments\/?$/);
			expect(asked.length).toBeGreaterThan(0);
			for (const request of asked) {
				// posthog-js's `getWebExperiments`: by its token, with the time as `_`.
				expect(new URLSearchParams(request.query).get("token")).toBe(recorded.token);
				expect(request.answer.status).toBe(200);
				expect(JSON.parse(request.answer.body as string)).toEqual(expected);
				expect(answers.get(request)).toEqual({ status: 200, body: request.answer.body });
			}
		}
	});

	it("was answered /flags as PostHog's flags service answers posthog-js: its variant of the running experiment, and nothing of the draft", async () => {
		const { answers } = await replayed();
		const flag = flagOf(running);
		for (const visitor of recorded.visitors) {
			const [request] = answerTo(visitor, /^\/flags\/?$/);
			expect(request?.query).toBe("?v=2");
			const answer = JSON.parse(request?.answer.body as string) as FlagsAnswer;
			expect(answer).toEqual({
				flags: {
					[flag.key]: {
						key: flag.key,
						enabled: true,
						variant: variantOf(visitor),
						reason: {
							code: "condition_match",
							condition_index: 0,
							description: "Matched condition set 1",
						},
						metadata: {
							id: flag.id,
							version: flag.version,
							description: null,
							payload: null,
							has_experiment: true,
						},
					},
				},
				errorsWhileComputingFlags: false,
				requestId: expect.any(String),
				evaluatedAt: expect.any(Number),
			});
			// Answered so again: the same visitor, the same variant.
			const again = answers.get(request as RecordedRequest);
			const {
				requestId: _id,
				evaluatedAt: _at,
				...rest
			} = JSON.parse(again?.body as string) as FlagsAnswer;
			const { requestId: _id2, evaluatedAt: _at2, ...was } = answer;
			expect([again?.status, rest]).toEqual([200, was]);
		}
	});

	it("showed each visitor the page posthog-js makes of their variant", () => {
		const transforms = (experiment: StoredWebExperiment, variant: string) =>
			(experiment.variants[variant]?.transforms ?? []) as Transform[];
		for (const visitor of visitors) {
			const variant = variantOf(visitor);
			expect(visitor.showed, variant).toEqual(
				applied(ORIGINAL, variant, transforms(running, variant)),
			);
		}
		// The control's page as it was, though its variant keeps a change of its own.
		const control = visitors.find((visitor) => variantOf(visitor) === "control");
		expect(control?.showed).toEqual(ORIGINAL);
		expect(transforms(running, "control")).not.toEqual([]);
		// The test variant's: the headline's markup and the button's style changed, the
		// lede, which a change gives only text, not.
		const test = visitors.find((visitor) => variantOf(visitor) === "test");
		expect(test?.showed).toEqual({
			headline: { html: "Up, up <em>and</em> away!", text: "Up, up and away!" },
			lede: ORIGINAL.lede,
			cta: { text: "Sign up", style: "background-color: rgb(255, 94, 31); font-size: 20px;" },
		});
		// A preview: the draft's variant, over whatever the running experiment gave them.
		const variant = new URLSearchParams(preview.search).get("__experiment_variant") as string;
		const ran = applied(ORIGINAL, variantOf(preview), transforms(running, variantOf(preview)));
		expect(preview.showed).toEqual(applied(ran, variant, transforms(draft, variant)));
		expect(preview.showed.cta.text).toBe("Start free");
	});

	it("stores the $feature_flag_called posthog-js sent as it read each experiment's flag, with the variant", async () => {
		const { sink, answers } = await replayed();
		for (const [request, answer] of answers) {
			if (isCapture(request)) expect(answer).toEqual({ status: 200, body: '{"status":"Ok"}' });
		}
		for (const visitor of recorded.visitors) {
			const variant = variantOf(visitor);
			const sent = sentBy(visitor).filter((event) => event.event === "$feature_flag_called");
			// `getFeatureFlag` of each experiment with a flag: the running one's, and the draft's,
			// which `/flags` did not evaluate, so posthog-js reports it missing.
			expect(new Set(sent.map((event) => event.properties.$feature_flag))).toEqual(
				new Set([flagOf(draft).key, flagOf(running).key]),
			);
			expect(sent).toHaveLength(2);
			const stored = sink.events
				.filter((event) => event.distinct_id === visitor.distinct_id)
				.filter((event) => event.event === "$feature_flag_called")
				.map((event) => JSON.parse(event.properties) as Json);
			expect(stored).toHaveLength(sent.length);
			const ofRunning = stored.find((one) => one.$feature_flag === flagOf(running).key);
			expect(ofRunning).toMatchObject({
				$feature_flag_response: variant,
				$feature_flag_reason: "Matched condition set 1",
				$feature_flag_id: flagOf(running).id,
				$feature_flag_version: flagOf(running).version,
				$feature_flag_has_experiment: true,
				[`$feature/${flagOf(running).key}`]: variant,
			});
			const ofDraft = stored.find((one) => one.$feature_flag === flagOf(draft).key);
			expect(ofDraft).toMatchObject({ $feature_flag_error: "flag_missing" });
			expect(ofDraft).not.toHaveProperty("$feature_flag_response");
			// Each event sent once the flags were in carries the variant as `$feature/<flag>`,
			// and keeps it; the page view, sent before, none.
			const feature = `$feature/${flagOf(running).key}`;
			for (const event of sink.events.filter((one) => one.distinct_id === visitor.distinct_id)) {
				const properties = JSON.parse(event.properties) as Json;
				const sentAs = sentBy(visitor).find((one) => one.uuid === event.event_id);
				expect(properties[feature], event.event).toBe(sentAs?.properties[feature]);
				expect(properties[feature], event.event).toBe(
					event.event === "$pageview" ? undefined : variant,
				);
			}
		}
	});
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

describe.skipIf(!hasDuckDb())(
	`${recorded.sdk.name}@${recorded.sdk.version}'s web experiment, asked through the API`,
	() => {
		it("counts each visitor's flag call as an exposure to their variant", async () => {
			const { sink } = await replayed();
			const made: Made[] = sink.events.map((event) => ({
				person: event.distinct_id,
				event: event.event,
				at: new Date(event.timestamp).toISOString(),
				session: event.session_id,
				properties: JSON.parse(event.properties) as Json,
			}));
			const { engine, done } = madeEngine(made);
			cleanups.push(done);
			const now = recorded.recorded_at;
			// The experiment's flag as the store kept it, but its rules' ids and seeds,
			// which a store makes for itself and the exposures do not read.
			const store = new MemoryFlagStore();
			const flag = flagOf(running);
			const rules = flag.filters.rules.map((rule) =>
				Object.fromEntries(
					Object.entries(rule).filter(([field]) => !["id", "seed"].includes(field)),
				),
			);
			const created = await store.create(
				flag.key,
				{ name: flag.name, active: true, filters: { ...flag.filters, rules } },
				"admin",
				now,
			);
			expect(created).toHaveProperty("flag");
			const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
			const answer = await handleApi(
				new Request(`${HOST}/v0/query`, {
					method: "POST",
					headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
					body: JSON.stringify({
						kind: "experiment_exposures",
						flag: flag.key,
						window: { from: day(running.start_date as number), to: day(now) },
						// The page is served from localhost, a test host (API.md §5.16).
						filter_test_accounts: false,
					}),
				}),
				// The project `madeEngine` writes its events as.
				{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" },
				{
					tokens: new MemoryTokenStore(),
					flags: store,
					now: () => now,
					engine,
					build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				},
			);
			const body = (await answer?.json()) as {
				results: { total_exposures: Record<string, number> };
			};
			expect(answer?.status, JSON.stringify(body)).toBe(200);
			const expected = { control: 0, test: 0 } as Record<string, number>;
			for (const visitor of recorded.visitors) {
				const variant = variantOf(visitor);
				expected[variant] = (expected[variant] ?? 0) + 1;
			}
			expect(body.results.total_exposures).toEqual(expected);
		}, 60_000);
	},
);
