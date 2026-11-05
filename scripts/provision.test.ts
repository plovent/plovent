import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { productsOf } from "../packages/schema/src/index.ts";
import {
	backupDaysOf,
	locationOf,
	provisionScript,
	TABLES,
	tablesFor,
	teardownScript,
	verifyScript,
} from "./provision.ts";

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
 * A generated script, run by bash in a temporary copy of the repository's
 * shape, with an `npx` that records what it is asked and answers `whoami`,
 * a stream's `get` and a bucket's lifecycle rules as wrangler would.
 */
function scripted(
	scripts: Record<string, string>,
	config = (text: string) => text,
): (
	script: string,
	args: string[],
	env: Record<string, string>,
	typed?: string,
) => { status: number | null; out: string; asked: string[] } {
	const root = mkdtempSync(join(tmpdir(), "plovent-infra-"));
	mkdirSync(join(root, "infra"));
	mkdirSync(join(root, "apps", "edge-self"), { recursive: true });
	mkdirSync(join(root, "bin"));
	for (const [name, text] of Object.entries(scripts))
		writeFileSync(join(root, "infra", name), text, { mode: 0o755 });
	writeFileSync(
		join(root, "apps", "edge-self", "wrangler.jsonc"),
		config(readFileSync(new URL("../apps/edge-self/wrangler.jsonc", import.meta.url), "utf8")),
	);
	writeFileSync(
		join(root, "bin", "npx"),
		[
			"#!/usr/bin/env bash",
			'echo "$*" >> "$NPX_LOG"',
			'if [ "$2" = "whoami" ]; then echo "Account ID 0123456789abcdef0123456789abcdef"; fi',
			'if [ "$2 $3 $4" = "pipelines streams get" ]; then printf \'{"id": "%s"}\\n\' "$STREAM_ID"; fi',
			'if [ "$2 $3 $4 $5" = "r2 bucket lifecycle list" ]; then printf "%b" "${LIFECYCLE:-}"; fi',
			"exit 0",
		].join("\n"),
		{ mode: 0o755 },
	);
	const log = join(root, "npx.log");
	return (script, args, env, typed = "") => {
		rmSync(log, { force: true });
		const done = spawnSync("bash", [join(root, "infra", script), ...args], {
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

describe("where the buckets are placed", () => {
	it("is R2's location hint, --location, and nowhere chosen without it", () => {
		expect(locationOf(["node", "provision.ts", "--bucket", "my-events"])).toBeNull();
		expect(locationOf(["node", "provision.ts", "--location", "weur"])).toBe("weur");
		expect(() => locationOf(["node", "provision.ts", "--location", "eu"])).toThrow(
			"--location eu: one of wnam, enam, weur, eeur, apac, oc",
		);
		expect(() => locationOf(["node", "provision.ts", "--location"])).toThrow(/one of/);
		expect(() => locationOf(["node", "provision.ts", "--location", "toString"])).toThrow(/one of/);
	});

	it("is asked of wrangler for both buckets, the tables' and the backup's", () => {
		const run = scripted({ "provision.sh": provisionScript(14, "eeur") });
		const made = run("provision.sh", ["--backup-only"], { BUCKET: "my-events" });
		expect(made.status, made.out).toBe(0);
		expect(made.asked[0]).toBe("wrangler r2 bucket create my-events-backup --location eeur");
		const plan = run("provision.sh", ["--dry-run"], {});
		expect(plan.out).toContain("npx wrangler r2 bucket create plovent-events --location eeur");
		expect(plan.out).toContain("Bucket, in Eastern Europe (eeur)");
		expect(provisionScript(null, null)).toContain(
			'run npx wrangler r2 bucket create "$BUCKET" || echo',
		);
	});
});

describe("the daily backup's bucket", () => {
	it("is made only with --backup, its copies lasting the days given: 21 unless a number follows, and at most", () => {
		expect(backupDaysOf(["node", "provision.ts", "--bucket", "my-events"])).toBeNull();
		expect(backupDaysOf(["node", "provision.ts", "--backup"])).toBe(21);
		expect(backupDaysOf(["node", "provision.ts", "--backup", "--bucket", "my-events"])).toBe(21);
		expect(backupDaysOf(["node", "provision.ts", "--backup", "14"])).toBe(14);
		expect(() => backupDaysOf(["node", "provision.ts", "--backup", "30"])).toThrow(
			'BACKUP_RETENTION_DAYS is "30"',
		);
		const without = provisionScript(null);
		expect(without).not.toContain("BACKUP");
		expect(without).toContain('echo "==> 1/35  Bucket"');
	});

	it("is made beside the tables' bucket, its rule put on afresh, and its binding printed", () => {
		const run = scripted({ "provision.sh": provisionScript(21) });
		const plan = run("provision.sh", ["--dry-run"], {});
		expect(plan.status, plan.out).toBe(0);
		expect(plan.out).toContain("Backup:  plovent-events-backup");
		const lines = plan.out.split("\n");
		const at = (text: string) => lines.findIndex((line) => line.includes(text));
		expect(at("==> 1/37  Bucket")).toBeLessThan(at("==> 2/37  Backup bucket"));
		expect(at("==> 3/37  Backup expiry")).toBeLessThan(at("==> 4/37  Recording expiry"));
		expect(plan.out).toContain(
			"npx wrangler r2 bucket lifecycle add plovent-events-backup backup-expiry --expire-days 21 --force",
		);
		// A dry run asks wrangler for the account alone.
		expect(plan.asked).toEqual(["wrangler whoami"]);
	});

	it("is made alone for a deployment made before, with no catalog token", () => {
		const run = scripted({ "provision.sh": provisionScript(14) });
		const made = run("provision.sh", ["--backup-only"], { BUCKET: "my-events" });
		expect(made.status, made.out).toBe(0);
		expect(made.asked).toEqual([
			"wrangler r2 bucket create my-events-backup",
			"wrangler r2 bucket lifecycle remove my-events-backup --name backup-expiry",
			"wrangler r2 bucket lifecycle add my-events-backup backup-expiry --expire-days 14 --force",
		]);
		expect(made.out).toContain('{ "binding": "BACKUP", "bucket_name": "my-events-backup" }');
		expect(made.out).toContain('"BACKUP_RETENTION_DAYS": 14');
	});

	it("is never the tables' own bucket, whose tables its rule would delete", () => {
		const run = scripted({ "provision.sh": provisionScript(21) });
		for (const args of [["--backup-only"], ["--dry-run"]]) {
			const refused = run("provision.sh", args, {
				BUCKET: "my-events",
				BACKUP_BUCKET: "my-events",
			});
			expect(refused.status).toBe(1);
			expect(refused.out).toContain("REFUSED: the backup's bucket is the tables' own");
			expect(refused.asked).toEqual([]);
		}
	});

	it("has its expiry checked by verify.sh, which fails without it", () => {
		const run = scripted({ "verify.sh": verifyScript(21) });
		const kept = run("verify.sh", [], {
			LIFECYCLE:
				"name:    backup-expiry\\nenabled: Yes\\nprefix:  (all prefixes)\\naction:  Expire objects after 21 days\\n",
		});
		expect(kept.out).toContain(
			"plovent-events-backup: each copy deleted 21 days after it was written",
		);
		expect(kept.asked).toContain("wrangler r2 bucket lifecycle list plovent-events-backup");
		const unkept = run("verify.sh", [], { LIFECYCLE: "" });
		expect(unkept.status).toBe(1);
		expect(unkept.out).toContain("THE BACKUP'S COPIES DO NOT EXPIRE AFTER 21 DAYS.");
		expect(verifyScript(null)).not.toContain("Backup expiry");
	});
});

/**
 * The teardown script, run by bash in a copy of the repository's shape: the
 * test deployment's own config, and an `npx` that records what it is asked
 * and answers `whoami` and a stream's `get` as wrangler would.
 */
describe("the teardown script", () => {
	/** A stream's id the test deployment's config binds, read from it, so a stream made again doesn't stale it. */
	const BOUND_STREAM =
		/"binding": "STREAM", "stream": "([0-9a-f]{32})"/.exec(
			readFileSync(new URL("../apps/edge-self/wrangler.jsonc", import.meta.url), "utf8"),
		)?.[1] ?? "";

	it("refuses a live deployment's backup bucket as it refuses the bucket, bound yet or not", () => {
		const bound = sandbox()({ BUCKET: "plovent-test-backup", WORKER: "old-worker" });
		expect(bound.status).toBe(1);
		expect(bound.out).toContain("REFUSED: the bucket plovent-test-backup is bound by");
		// A config that names no backup: its bucket's backup is refused all the same.
		const unbound = scripted({ "teardown.sh": teardownScript() }, (text) =>
			text.replace(/^.*"binding": "BACKUP".*\n/m, ""),
		)("teardown.sh", [], { BUCKET: "plovent-test-backup", WORKER: "old-worker" });
		expect(unbound.status).toBe(1);
		expect(unbound.out).toContain(
			"REFUSED: the bucket plovent-test-backup is the backup of plovent-test, which apps/edge-self/wrangler.jsonc binds",
		);
		expect(unbound.asked).toEqual([]);
		// A torn-down deployment's own backup stays, and says so.
		const old = sandbox()({ BUCKET: "old-bucket", WORKER: "old-worker" }, "old-bucket\n");
		expect(old.status, old.out).toBe(0);
		expect(old.out).toContain("It leaves its backup's bucket, old-bucket-backup, if it has one");
		expect(old.asked.some((line) => line.includes("old-bucket-backup"))).toBe(false);
	});

	function sandbox() {
		const run = scripted({ "teardown.sh": teardownScript() });
		return (env: Record<string, string>, typed = "") => run("teardown.sh", [], env, typed);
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
