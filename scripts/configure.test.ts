/**
 * The examples against the configs they stand for: filled with the test
 * deployment's own values, they are its live configs, so the examples cannot
 * drift from what a deployment runs; and they hold no value of its own.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	CONFIGS,
	configsFor,
	databaseIdOf,
	type Deployment,
	existingOf,
	fill,
	LOOP_STREAMS,
	newProjectToken,
	streamsOf,
	valueSpan,
} from "./configure.ts";
import { parseJsonc } from "./setup-access.ts";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const live = { edge: read(CONFIGS.edge.config), auth: read(CONFIGS.auth.config) };
const examples = { edge: read(CONFIGS.edge.example), auth: read(CONFIGS.auth.example) };

/** What these tests read of a config. */
interface Config {
	name: string;
	vars: Record<string, string> & { PROJECTS?: Array<{ token: string }> };
	containers: Array<{ image: string }>;
	pipelines: Array<{ binding: string; stream: string }>;
	d1_databases: Array<{ database_id: string }>;
	queues: { producers: Array<{ queue: string }> };
	services: unknown;
}
const edge = parseJsonc(live.edge) as Config;
const auth = parseJsonc(live.auth) as Config;
const written = (text: string) => parseJsonc(text) as Config;

/** The test deployment, as its configs say it. */
const TEST: Deployment = {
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
	it("are the test deployment's configs, filled with its own values", () => {
		const configs = configsFor(TEST, examples, live.edge);
		const expected = structuredClone(edge);
		// How far back the rollup first reached is the test deployment's alone.
		delete expected.vars.ROLLUP_START_BEHIND_MS;
		// So is its email: a sender on a domain it onboarded, off in the example.
		delete expected.vars.EMAIL_FROM;
		delete (expected as Partial<Config> & { send_email?: unknown }).send_email;
		expect(written(configs.edge)).toEqual(expected);
		expect(written(configs.auth)).toEqual(auth);
	});

	it("hold no value of the test deployment's own", () => {
		const own = [
			TEST.name,
			"example",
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
		expect([...TEST.streams.keys()]).toEqual([...LOOP_STREAMS.keys()]);
	});

	it("give a new deployment one project, the default, with its new token", () => {
		const token = newProjectToken();
		const shop = written(
			configsFor({ ...TEST, name: "shop", projectToken: token }, examples, null).edge,
		);
		expect(shop.name).toBe("shop");
		expect(shop.vars.PROJECT_TOKEN).toBe(token);
		expect(shop.vars.PROJECTS).toEqual([{ id: "default", token }]);
		expect(shop.queues.producers[0]?.queue).toBe("shop-destinations");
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
