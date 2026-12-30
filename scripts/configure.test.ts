/**
 * The examples against the configs they stand for: filled with a
 * deployment's own values, they are its live configs, so the examples cannot
 * drift from what a deployment runs; and they hold no value of its own.
 *
 * A deployment's own configs are untracked (`pnpm configure` writes them):
 * where this tree has a deployment's, they are read and compared;
 * elsewhere (a new clone, a worktree) the tests run against a made-up
 * deployment's, the examples filled.
 */

import { PRODUCTS } from "../packages/schema/src/index.ts";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	CONFIGS,
	configsFor,
	dataLocationOf,
	databaseIdOf,
	type Deployment,
	existingOf,
	fill,
	LOOP_STREAMS,
	streamsFor,
	newProjectToken,
	streamsOf,
	valueSpan,
	withVar,
} from "./configure.ts";
import { MADE_UP } from "./made-up-deployment.ts";
import { parseJsonc } from "./setup-access.ts";

const at = (path: string) => new URL(`../${path}`, import.meta.url);
const read = (path: string) => readFileSync(at(path), "utf8");

const examples = { edge: read(CONFIGS.edge.example), auth: read(CONFIGS.auth.example) };

/** Whether this tree has a deployment's own configs. */
const own = existsSync(at(CONFIGS.edge.config)) && existsSync(at(CONFIGS.auth.config));

const live = own
	? { edge: read(CONFIGS.edge.config), auth: read(CONFIGS.auth.config) }
	: configsFor(MADE_UP, examples, null);

/** What these tests read of a config. */
interface Config {
	name: string;
	vars: Record<string, string> & { PROJECTS?: Array<{ token: string }> };
	containers: Array<{ image: string }>;
	pipelines: Array<{ binding: string; stream: string }>;
	d1_databases: Array<{ database_id: string }>;
	queues: {
		producers: Array<{ binding: string; queue: string }>;
		consumers: Array<{ queue: string; dead_letter_queue?: string; retry_delay?: number }>;
	};
	services: unknown;
}
const edge = parseJsonc(live.edge) as Config;
const auth = parseJsonc(live.auth) as Config;
const written = (text: string) => parseJsonc(text) as Config;

/** The deployment the tests read, this tree's or the made-up one, as its configs say it. */
const TEST: Deployment = {
	products: edge.vars.PRODUCTS ?? "",
	name: edge.name,
	bucket: edge.vars.R2_SQL_BUCKET as string,
	url: edge.vars.PUBLIC_URL as string,
	authUrl: auth.vars.AUTH_URL as string,
	accountId: edge.vars.R2_SQL_ACCOUNT_ID as string,
	projectToken: edge.vars.PROJECT_TOKEN as string,
	image: edge.containers[0]?.image as string,
	d1Id: auth.d1_databases[0]?.database_id as string,
	streams: new Map(edge.pipelines.map((p) => [p.binding, p.stream])),
};

describe("the examples", () => {
	it("wires all the new deployment's products and their queues and streams", () => {
		const config = written(configsFor(MADE_UP, examples, null).edge);
		expect(new Set(config.vars.PRODUCTS?.split(","))).toEqual(new Set(PRODUCTS));
		expect(new Set(config.pipelines.map((p) => p.binding))).toEqual(
			new Set(streamsFor("all").keys()),
		);
		expect(config.queues.producers).toContainEqual({
			binding: "EVALUATIONS_QUEUE",
			queue: MADE_UP.name + "-evaluations",
		});
		expect(config.queues.consumers).toContainEqual({
			queue: MADE_UP.name + "-evaluations",
			max_batch_size: 100,
			max_batch_timeout: 2,
			max_retries: 3,
		});
	});
	it.each(PRODUCTS)("can offer just %s and keep that choice on reconfiguration", (product) => {
		const first = configsFor({ ...MADE_UP, products: product }, examples, null).edge;
		const config = written(configsFor(MADE_UP, examples, first).edge);
		expect(config.vars.PRODUCTS).toEqual(product);
		expect(new Set(config.pipelines.map((p) => p.binding))).toEqual(
			new Set(streamsFor(product).keys()),
		);
		expect(config.queues.producers.some((q) => q.binding === "EVALUATIONS_QUEUE")).toBe(
			product === "evaluations",
		);
		expect(config.queues.consumers.some((q) => q.queue.endsWith("-evaluations"))).toBe(
			product === "evaluations",
		);
	});
	it.skipIf(!own)("are this tree's deployment's configs, filled with its own values", () => {
		const configs = configsFor({ ...TEST, products: undefined }, examples, live.edge);
		const expected = structuredClone(edge);
		// How far back the rollup first reached is a running deployment's alone.
		delete expected.vars.ROLLUP_START_BEHIND_MS;
		// So is its email, either Worker's: a sender on a domain it onboarded, off in the example.
		delete expected.vars.EMAIL_FROM;
		delete (expected as Partial<Config> & { send_email?: unknown }).send_email;
		// So is the switch that lets a test ask as from another country (API.md §5.46).
		delete expected.vars.PLOVENT_TEST_COUNTRY_HEADER;
		// And the Analytics Engine datasets off in the example: its errors' backstop and product
		// metrics. Pages served is on in both, its dataset named alike.
		const datasets = expected as Config & {
			analytics_engine_datasets?: Array<{ binding: string; dataset: string }>;
		};
		datasets.analytics_engine_datasets = datasets.analytics_engine_datasets?.filter(
			(one) => one.binding === "PAGE_TALLIES",
		);
		expect(written(configs.edge)).toEqual(expected);
		const expectedAuth = structuredClone(auth);
		delete expectedAuth.vars.EMAIL_FROM;
		delete (expectedAuth as Partial<Config> & { send_email?: unknown }).send_email;
		expect(written(configs.auth)).toEqual(expectedAuth);
	});

	it("name a deployment's datasets as the SQL API reads a table, with `_` for its name's `-`", () => {
		const shop = written(
			configsFor({ ...TEST, name: "my-shop" }, examples, null).edge,
		) as Config & {
			analytics_engine_datasets: Array<{ binding: string; dataset: string }>;
		};
		expect(shop.analytics_engine_datasets).toEqual([
			{ binding: "PAGE_TALLIES", dataset: "my_shop_page_tallies" },
		]);
		expect(shop.vars.PAGE_TALLIES_DATASET).toBe("my_shop_page_tallies");
	});

	it("hold no value of the deployment's own", () => {
		const own = [
			TEST.name,
			// The account's workers.dev subdomain.
			new URL(TEST.url).hostname.split(".").at(-3) as string,
			TEST.accountId,
			TEST.d1Id,
			...TEST.streams.values(),
			...(edge.vars.PROJECTS ?? []).map((project) => project.token),
		];
		for (const text of [examples.edge, examples.auth]) {
			for (const value of own) expect(text).not.toContain(value);
		}
	});

	it("bind the loop's streams, each by the binding provision.sh makes it for", () => {
		expect(new Set(TEST.streams.keys())).toEqual(new Set(streamsFor(TEST.products ?? "").keys()));
	});

	it("give a new deployment one project, the default, with its new token", () => {
		const token = newProjectToken();
		const shop = written(
			configsFor({ ...TEST, name: "shop", products: "", projectToken: token }, examples, null).edge,
		);
		expect(shop.name).toBe("shop");
		expect(shop.vars.PROJECT_TOKEN).toBe(token);
		expect(shop.vars.PROJECTS).toEqual([{ id: "default", token }]);
		expect(shop.queues.producers).toEqual([
			{ binding: "INGEST_QUEUE", queue: "shop-ingest" },
			{ binding: "INGEST_URGENT", queue: "shop-ingest-urgent" },
			{ binding: "DESTINATIONS_QUEUE", queue: "shop-destinations" },
		]);
		expect(shop.queues.consumers.map((one) => [one.queue, one.dead_letter_queue])).toEqual([
			["shop-ingest", "shop-ingest-dlq"],
			["shop-ingest-urgent", "shop-ingest-dlq"],
			["shop-ingest-dlq", undefined],
			["shop-destinations", "shop-destinations-dlq"],
			["shop-destinations-dlq", undefined],
		]);
		// A dead-letter queue has none behind it: a batch its consumer never answered for waits an hour.
		expect(
			shop.queues.consumers.filter((one) => one.retry_delay !== undefined).map((one) => one.queue),
		).toEqual(["shop-ingest-dlq", "shop-destinations-dlq"]);
		expect(shop.queues.consumers.map((one) => one.retry_delay ?? 0)).toEqual([0, 0, 3600, 0, 3600]);
		expect(shop.services).toEqual([{ binding: "AUTH", service: "shop-auth" }]);
	});

	it("leave out their own note on the placeholders", () => {
		const configs = configsFor(TEST, examples, null);
		for (const text of [configs.edge, configs.auth]) {
			expect(text).not.toContain("{{");
			expect(text.startsWith('{\n  "$schema"')).toBe(true);
		}
	});
});

describe("filling an example", () => {
	it("refuses to leave a placeholder it has nothing for", () => {
		const streams = new Map(TEST.streams);
		streams.delete("HEATMAPS");
		expect(() => fill(examples.edge, { ...TEST, streams })).toThrow("{{stream HEATMAPS}}");
		expect(() => fill('{ "x": "{{colour}}" }', TEST)).toThrow("{{colour}}");
	});

	it("finds a key's value, whatever it spans", () => {
		const text =
			'{\n  "a": "x, y", // "b": 1\n  // "PROJECTS": [{ "id": "old" }],\n  /* "c": 3 */\n  "PROJECTS": [\n    { "id": "a" }, // one\n  ],\n  "c": 2,\n}';
		const span = valueSpan(text, "PROJECTS") as [number, number];
		expect(text.slice(...span)).toBe('[\n    { "id": "a" }, // one\n  ]');
		const a = valueSpan(text, "a") as [number, number];
		expect(text.slice(...a)).toBe('"x, y"');
		const c = valueSpan(text, "c") as [number, number];
		expect(text.slice(...c)).toBe("2");
		// A key in a comment, or a value that says its name, is not the key.
		expect(valueSpan(text, "b")).toBeNull();
		expect(valueSpan('{ "a": "PROJECTS" }', "PROJECTS")).toBeNull();
		expect(valueSpan(text, "missing")).toBeNull();
	});
});

describe("where the data is kept", () => {
	const shop = { ...TEST, name: "shop" };

	it("says nothing where nothing is chosen, as the test deployment", () => {
		const configs = written(configsFor(shop, examples, null).edge);
		expect(configs.vars.JURISDICTION).toBeUndefined();
		expect(configs.vars.DATA_LOCATION).toBeUndefined();
	});

	it("sets JURISDICTION where the example leaves it commented, and says both in DATA_LOCATION", () => {
		const text = configsFor({ ...shop, jurisdiction: "eu", location: "weur" }, examples, null).edge;
		const configs = written(text);
		expect(configs.vars.JURISDICTION).toBe("eu");
		expect(configs.vars.DATA_LOCATION).toBe(
			"Western Europe for the tables (R2 location hint weur, best effort), and the EU for everything else (Cloudflare's eu jurisdiction for Durable Objects)",
		);
		// Once, in place of the example's commented line.
		expect(text.match(/"JURISDICTION"/g)).toHaveLength(1);
	});

	it("keeps the same Worker's own when run again without them", () => {
		const first = configsFor(
			{ ...shop, jurisdiction: "eu", location: "eeur" },
			examples,
			null,
		).edge;
		const again = written(configsFor(shop, examples, first).edge);
		expect(again.vars.JURISDICTION).toBe("eu");
		expect(again.vars.DATA_LOCATION).toBe(written(first).vars.DATA_LOCATION);
		// Another Worker's are not its own.
		expect(written(configsFor(TEST, examples, first).edge).vars.JURISDICTION).toBeUndefined();
	});

	it("says what holds where for each of the two chosen", () => {
		expect(dataLocationOf(undefined, undefined)).toBeNull();
		expect(dataLocationOf("enam", undefined)).toBe(
			"Eastern North America for the tables (R2 location hint enam, best effort), and wherever Cloudflare places everything else",
		);
		expect(dataLocationOf(undefined, "fedramp")).toBe(
			"FedRAMP for everything else (Cloudflare's fedramp jurisdiction for Durable Objects), and wherever Cloudflare places the tables",
		);
	});

	it("sets a var in place, or where it is commented out, and refuses one the example lacks", () => {
		const text = '{\n  "vars": {\n    "A": "x",\n    // "B": "example",\n  },\n}';
		expect(withVar(text, "A", "y")).toContain('"A": "y",');
		expect(withVar(text, "B", "it's $` safe")).toContain('    "B": "it\'s $` safe",\n');
		expect(() => withVar(text, "C", "z")).toThrow("the example has no C to set");
	});
});

describe("what is already there", () => {
	it("is kept for the same Worker: its token, and an image pushed for its account", () => {
		expect(existingOf(live.edge, TEST.name, TEST.accountId)).toEqual({
			sameWorker: true,
			worker: TEST.name,
			projectToken: TEST.projectToken,
			image: TEST.image,
		});
		expect(existingOf(live.edge, TEST.name, "another-account").image).toBeUndefined();
	});

	it("is another Worker's, said by name, or nothing", () => {
		expect(existingOf(live.edge, "shop", TEST.accountId)).toEqual({
			sameWorker: false,
			worker: TEST.name,
		});
		expect(existingOf(null, "shop", TEST.accountId)).toEqual({ sameWorker: false });
	});
});

describe("what wrangler says", () => {
	it("gives the loop's streams by binding, and names those missing", () => {
		const listed = [...LOOP_STREAMS.values()]
			.filter((name) => name !== "plovent_heatmaps")
			.map((name, i) => ({ id: `${i}`.padStart(32, "0"), name, http: { enabled: false } }));
		const { streams, missing } = streamsOf(`\n${JSON.stringify(listed)}`);
		expect(streams.get("STREAM")).toBe("0".repeat(32));
		expect(missing).toEqual(["plovent_heatmaps"]);
		expect(streamsOf("✘ [ERROR] Not logged in").missing).toHaveLength(LOOP_STREAMS.size);
	});

	it("requires ids for the selected optional streams", () => {
		const listed = [...streamsFor("all")].map(([binding, name]) => ({
			name,
			id: LOOP_STREAMS.has(binding) ? "id" : undefined,
		}));
		const out = JSON.stringify(listed);
		expect(streamsOf(out, "surveys").missing).toEqual([]);
		for (const [product, binding] of [
			["batch_exports", "PERSON_DISTINCT_IDS"],
			["revenue_analytics", "REVENUE_EVENTS"],
		] as const) {
			expect(streamsOf(out, product).missing).toEqual([streamsFor(product).get(binding)]);
		}
	});
	it("gives a D1 database's id by its name", () => {
		const out = JSON.stringify([
			{ uuid: "3ef1df8f-0000-4000-8000-000000000000", name: "shop-auth" },
		]);
		expect(databaseIdOf(out, "shop-auth")).toBe("3ef1df8f-0000-4000-8000-000000000000");
		expect(databaseIdOf(out, "blog-auth")).toBeNull();
	});
});

describe("a new project token", () => {
	it("is phc_ and 32 letters and digits, new each time", () => {
		const token = newProjectToken();
		expect(token).toMatch(/^phc_[A-Za-z0-9]{32}$/);
		expect(newProjectToken()).not.toBe(token);
	});
});
