import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { productsOf } from "../packages/schema/src/index.ts";
import { TABLES, tablesFor, teardownScript } from "./provision.ts";

const bindings = (products: string) => tablesFor(productsOf(products)).map((t) => t.binding);

describe("what provisioning makes", () => {
	it("is the loop's tables alone where no parked product is offered", () => {
		expect(bindings("")).toEqual([
			"STREAM",
			"OVERRIDES",
			"PERSONS",
			"GROUPS",
			"ROLLUP",
			"COUNTS",
			"FIRSTS",
			"RECORDINGS",
			"CONSOLE_LOGS",
			"HEATMAPS",
		]);
	});

	it("is every table for `all`", () => {
		expect(tablesFor(productsOf("all"))).toEqual(TABLES);
	});

	it("adds a parked product's tables where it is offered, and a shared one for either", () => {
		expect(bindings("logs")).toEqual(expect.arrayContaining(["LOGS", "LOG_ATTRIBUTES"]));
		expect(bindings("logs")).not.toContain("METRICS");
		// Spans' attributes are counted in log_attributes.
		expect(bindings("tracing")).toEqual(expect.arrayContaining(["TRACES", "LOG_ATTRIBUTES"]));
		expect(bindings("tracing")).not.toContain("LOGS");
		expect(bindings("metrics")).toEqual(expect.arrayContaining(["METRICS", "METRIC_ATTRIBUTES"]));
		expect(bindings("batch_exports")).toContain("PERSON_DISTINCT_IDS");
		expect(bindings("revenue_analytics")).toContain("REVENUE_EVENTS");
	});

	it("names only parked products on the tables it may leave out", () => {
		for (const table of TABLES) {
			for (const product of table.products ?? [])
				expect(productsOf(product).has(product)).toBe(true);
		}
	});
});

/**
 * The teardown script, run by bash in a copy of the repository's shape: the
 * test deployment's own config, and an `npx` that records what it is asked
 * and answers `whoami` and a stream's `get` as wrangler would.
 */
describe("the teardown script", () => {
	/** A stream's id the test deployment's config binds. */
	const BOUND_STREAM = "00000000000000000000000000000000";

	function sandbox() {
		const root = mkdtempSync(join(tmpdir(), "plovent-teardown-"));
		mkdirSync(join(root, "infra"));
		mkdirSync(join(root, "apps", "edge-self"), { recursive: true });
		mkdirSync(join(root, "bin"));
		writeFileSync(join(root, "infra", "teardown.sh"), teardownScript());
		copyFileSync(
			new URL("../apps/edge-self/wrangler.jsonc", import.meta.url),
			join(root, "apps", "edge-self", "wrangler.jsonc"),
		);
		writeFileSync(
			join(root, "bin", "npx"),
			[
				"#!/usr/bin/env bash",
				'echo "$*" >> "$NPX_LOG"',
				'if [ "$2" = "whoami" ]; then echo "Account ID 0123456789abcdef0123456789abcdef"; fi',
				'if [ "$2 $3 $4" = "pipelines streams get" ]; then printf \'{"id": "%s"}\\n\' "$STREAM_ID"; fi',
				"exit 0",
			].join("\n"),
			{ mode: 0o755 },
		);
		const log = join(root, "npx.log");
		return (env: Record<string, string>, typed = "") => {
			const done = spawnSync("bash", [join(root, "infra", "teardown.sh")], {
				encoding: "utf8",
				input: typed,
				// Nothing of the caller's: no API or catalog token reaches the script.
				env: {
					PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
					HOME: root,
					NPX_LOG: log,
					STREAM_ID: "ffffffffffffffffffffffffffffffff",
					...env,
				},
			});
			const asked = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
			return { status: done.status, out: `${done.stdout}${done.stderr}`, asked };
		};
	}

	it("names no bucket or Worker by default: it asks for both, and asks wrangler nothing", () => {
		const run = sandbox();
		for (const env of [{}, { BUCKET: "old-bucket" }, { WORKER: "old-worker" }]) {
			const { status, out, asked } = run(env);
			expect(status).not.toBe(0);
			expect(out).toContain("There is no default");
			expect(asked).toEqual([]);
		}
	});

	it("refuses a bucket or a Worker a config here binds, before asking wrangler anything", () => {
		const run = sandbox();
		const bucket = run({ BUCKET: "plovent-test", WORKER: "old-worker" });
		expect(bucket.status).toBe(1);
		expect(bucket.out).toContain(
			"the bucket plovent-test is bound by apps/edge-self/wrangler.jsonc, so a deployment runs on it",
		);
		const worker = run({ BUCKET: "old-bucket", WORKER: "plovent-test" });
		expect(worker.status).toBe(1);
		expect(worker.out).toContain("plovent-test is named by apps/edge-self/wrangler.jsonc");
		expect(worker.asked).toEqual([]);
		expect(run({ BUCKET: "Not_A_Bucket", WORKER: "old-worker" }).out).toContain("is not a bucket");
	});

	it("refuses where a config here binds a stream it would delete: a live deployment on the account", () => {
		const run = sandbox();
		const { status, out, asked } = run({
			BUCKET: "old-bucket",
			WORKER: "old-worker",
			STREAM_ID: BOUND_STREAM,
		});
		expect(status).toBe(1);
		expect(out).toContain(`(${BOUND_STREAM}) is bound by apps/edge-self/wrangler.jsonc`);
		expect(asked.some((line) => line.includes("delete"))).toBe(false);
	});

	it("deletes nothing until the bucket's name is typed, and then everything it listed", () => {
		const run = sandbox();
		const wrong = run({ BUCKET: "old-bucket", WORKER: "old-worker" }, "plovent-test\n");
		expect(wrong.status).toBe(1);
		expect(wrong.out).toContain("Nothing deleted.");
		expect(wrong.asked.some((line) => line.includes("delete"))).toBe(false);

		const typed = run({ BUCKET: "old-bucket", WORKER: "old-worker" }, "old-bucket\n");
		expect(typed.status, typed.out).toBe(0);
		expect(typed.asked).toContain("wrangler delete old-worker --force");
		expect(typed.asked).toContain("wrangler pipelines streams delete plovent_events --force");
		expect(typed.asked).toContain("wrangler r2 bucket delete old-bucket");
	});
});
