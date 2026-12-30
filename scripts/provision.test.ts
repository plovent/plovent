import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { productsOf } from "../packages/schema/src/index.ts";
import {
	backupDaysOf,
	DESTINATIONS_EXPIRY,
	INGEST_EXPIRY,
	locationOf,
	provisionScript,
	TABLES,
	tablesFor,
	teardownScript,
	verifyScript,
} from "./provision.ts";
import { configsFor } from "./configure.ts";
import { MADE_UP } from "./made-up-deployment.ts";

/**
 * The deployment's config as a deployment named `plovent-test` has it: the
 * examples filled, as a deployment's own configs are untracked.
 */
const EDGE_CONFIG = configsFor(
	{ ...MADE_UP, name: "plovent-test", bucket: "plovent-test" },
	{
		edge: readFileSync(
			new URL("../apps/edge-self/wrangler.example.jsonc", import.meta.url),
			"utf8",
		),
		auth: readFileSync(new URL("../apps/auth/wrangler.example.jsonc", import.meta.url), "utf8"),
	},
	null,
).edge;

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
	writeFileSync(join(root, "apps", "edge-self", "wrangler.jsonc"), config(EDGE_CONFIG));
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

describe("adding products to an existing catalog", () => {
	it("plans only the extra tables and never prints a configured token", () => {
		const run = scripted({ "provision.sh": provisionScript() });
		const planned = run("provision.sh", ["--dry-run", "--products-only"], {
			CATALOG_TOKEN: "private-test-token",
		});
		expect(planned.status, planned.out).toBe(0);
		expect(planned.asked).toEqual(["wrangler whoami"]);
		expect(planned.out).not.toContain("private-test-token");
		expect(planned.out).toContain("--catalog-token <CATALOG_TOKEN>");
		expect(planned.out).not.toContain("r2 bucket");
		expect(planned.out.match(/Stream: .+/g)).toEqual([
			"Stream: person_distinct_ids",
			"Stream: person_event_revenue",
		]);
	});
	it("refuses an unknown option before any account calls", () => {
		const run = scripted({ "provision.sh": provisionScript() });
		const plan = run("provision.sh", ["--product-only"], {});
		expect(plan.status).toBe(2);
		expect(plan.asked).toEqual([]);
	});
});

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
		expect(without).toContain('echo "==> 1/41  Bucket"');
	});

	it("is made beside the tables' bucket, its rule put on afresh, and its binding printed", () => {
		const run = scripted({ "provision.sh": provisionScript(21) });
		const plan = run("provision.sh", ["--dry-run"], {});
		expect(plan.status, plan.out).toBe(0);
		expect(plan.out).toContain("Backup:  plovent-events-backup");
		const lines = plan.out.split("\n");
		const at = (text: string) => lines.findIndex((line) => line.includes(text));
		expect(at("==> 1/43  Bucket")).toBeLessThan(at("==> 2/43  Backup bucket"));
		expect(at("==> 3/43  Backup expiry")).toBeLessThan(at("==> 4/43  Recording expiry"));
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

	it("gives the tables' bucket the rules that delete what the ingest queue leaves, as the installer does", () => {
		const script = provisionScript(null, null);
		const worker = (file: string) =>
			readFileSync(new URL(`../apps/edge-self/src/${file}`, import.meta.url), "utf8");
		const release = readFileSync(new URL("./build-release.ts", import.meta.url), "utf8");
		// Each prefix and the dead batches' most days as the Worker has them, and the release's own rules.
		const spill = /export const SPILL_PREFIX = "([^"]+)";/.exec(worker("ingest-queue.ts"))?.[1];
		const dead = /export const DEAD_PREFIX = "([^"]+)";/.exec(worker("dead-letters.ts"))?.[1];
		const most = /export const MAX_DEAD_LETTER_DAYS = (\d+);/.exec(worker("dead-letters.ts"))?.[1];
		expect(INGEST_EXPIRY).toEqual([
			{ id: "ingest-spill", prefix: spill, days: 15 },
			{ id: "ingest-dead", prefix: dead, days: Number(most) },
		]);
		for (const rule of INGEST_EXPIRY) {
			expect(script).toContain(
				`run npx wrangler r2 bucket lifecycle add "$BUCKET" ${rule.id} ${rule.prefix} --expire-days ${rule.days} --force`,
			);
			expect(release).toContain(
				`{ id: "${rule.id}", prefix: "${rule.prefix}", days: ${rule.days} }`,
			);
		}
		// Asked of wrangler with the recordings' rules, before the catalog is enabled.
		const plan = scripted({ "provision.sh": script })("provision.sh", ["--dry-run"], {});
		expect(plan.out.indexOf("ingest-dead ingest/dead/ --expire-days 90")).toBeGreaterThan(
			plan.out.indexOf("recordings-30d"),
		);
		expect(plan.out.indexOf("ingest-dead ingest/dead/")).toBeLessThan(
			plan.out.indexOf("r2 bucket catalog enable"),
		);
	});

	it("has the ingest queue's rules checked by verify.sh, which says how to put on one that is missing", () => {
		const run = scripted({ "verify.sh": verifyScript(null) });
		const kept = run("verify.sh", [], {
			LIFECYCLE:
				"name:    ingest-spill\\nprefix:  ingest/spill/\\naction:  Expire objects after 15 days\\nname:    ingest-dead\\nprefix:  ingest/dead/\\naction:  Expire objects after 90 days\\n",
		});
		expect(kept.asked).toContain("wrangler r2 bucket lifecycle list plovent-events");
		expect(kept.out).toContain("ingest/spill/ expires");
		expect(kept.out).toContain("ingest/dead/ expires");
		// A bucket made before the rules were: said, with the command, and the check fails.
		const without = run("verify.sh", [], {
			LIFECYCLE: "name:    recordings-30d\\nprefix:  recordings/30d/\\n",
			CATALOG_TOKEN: "t",
		});
		expect(without.status).toBe(1);
		expect(without.out).toContain("NOTHING EXPIRES ingest/dead/");
		expect(without.out).toContain(
			"npx wrangler r2 bucket lifecycle add plovent-events ingest-dead ingest/dead/ --expire-days 90 --force",
		);
	});

	it("gives it the rules that delete what the destinations queue leaves, as the installer does, checked by verify.sh", () => {
		const script = provisionScript(null, null);
		const worker = (file: string) =>
			readFileSync(new URL(`../apps/edge-self/src/${file}`, import.meta.url), "utf8");
		const release = readFileSync(new URL("./build-release.ts", import.meta.url), "utf8");
		// The prefix as the Worker keeps them under, and the most days a dead one may be kept.
		const dead = /export const DESTINATIONS_DEAD_PREFIX = "([^"]+)";/.exec(
			worker("destination-dead-letters.ts"),
		)?.[1];
		const most = /export const MAX_DEAD_LETTER_DAYS = (\d+);/.exec(worker("dead-letters.ts"))?.[1];
		// And where an invocation too big for a message keeps its event, a day past its queues' 4 and 14.
		const spill = /export const DESTINATIONS_SPILL_PREFIX = "([^"]+)";/.exec(
			readFileSync(new URL("../packages/destinations/src/dispatch.ts", import.meta.url), "utf8"),
		)?.[1];
		const kept = (name: string) =>
			Number(new RegExp(`export const ${name} = (\\d+);`).exec(worker("dead-letters.ts"))?.[1]);
		expect(DESTINATIONS_EXPIRY).toEqual([
			{
				id: "destinations-spill",
				prefix: spill,
				days: kept("INGEST_QUEUE_KEPT_DAYS") + kept("DEAD_LETTER_QUEUE_KEPT_DAYS") + 1,
			},
			{ id: "destinations-dead", prefix: dead, days: Number(most) },
		]);
		expect(script).toContain(
			'run npx wrangler r2 bucket lifecycle add "$BUCKET" destinations-spill destinations/spill/ --expire-days 19 --force',
		);
		expect(release).toContain(
			'{ id: "destinations-spill", prefix: "destinations/spill/", days: 19 }',
		);
		const add =
			"wrangler r2 bucket lifecycle add plovent-events destinations-dead destinations/dead/ --expire-days 90 --force";
		expect(script).toContain(
			'run npx wrangler r2 bucket lifecycle add "$BUCKET" destinations-dead destinations/dead/ --expire-days 90 --force',
		);
		expect(release).toContain(
			'{ id: "destinations-dead", prefix: "destinations/dead/", days: 90 }',
		);
		// Asked of wrangler with the ingest queue's rules, before the catalog is enabled.
		const plan = scripted({ "provision.sh": script })("provision.sh", ["--dry-run"], {});
		expect(plan.out.indexOf("destinations-dead destinations/dead/")).toBeGreaterThan(
			plan.out.indexOf("ingest-dead ingest/dead/"),
		);
		expect(plan.out.indexOf("destinations-dead destinations/dead/")).toBeLessThan(
			plan.out.indexOf("r2 bucket catalog enable"),
		);

		const run = scripted({ "verify.sh": verifyScript(null) });
		const ingest =
			"name:    ingest-spill\\nprefix:  ingest/spill/\\nname:    ingest-dead\\nprefix:  ingest/dead/\\n";
		const all = run("verify.sh", [], {
			LIFECYCLE: `${ingest}name:    destinations-spill\\nprefix:  destinations/spill/\\nname:    destinations-dead\\nprefix:  destinations/dead/\\naction:  Expire objects after 90 days\\n`,
		});
		expect(all.out).toContain("destinations/spill/ expires");
		expect(all.out).toContain("destinations/dead/ expires");
		expect(all.out).not.toContain("NOTHING EXPIRES");
		// A bucket made before the rule was, the ingest queue's on it: said, with the command, and the check fails.
		const without = run("verify.sh", [], { LIFECYCLE: ingest, CATALOG_TOKEN: "t" });
		expect(without.status).toBe(1);
		expect(without.out).toContain("ingest/dead/ expires");
		expect(without.out).toContain(
			"NOTHING EXPIRES destinations/dead/, which holds visitors' events as they were to be sent on.",
		);
		expect(without.out).toContain(`npx ${add}`);
		expect(without.out).toContain(
			"npx wrangler r2 bucket lifecycle add plovent-events destinations-spill destinations/spill/ --expire-days 19 --force",
		);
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
		/"binding": "STREAM", "stream": "([0-9a-f]{32})"/.exec(EDGE_CONFIG)?.[1] ?? "";

	it("tells the scripts it runs that the bucket's name was typed, as neither deletes unasked", () => {
		const script = teardownScript();
		for (const name of ["drop-catalog.ts", "empty-bucket.ts"]) {
			expect(script).toContain(
				`scripts/${name} "$ACCOUNT" "$BUCKET" --confirmed "$BUCKET" || true`,
			);
		}
		// Only after its own question: the confirmation is not said before it is given.
		expect(script.indexOf('--confirmed "$BUCKET"')).toBeGreaterThan(
			script.indexOf("Type the bucket's name"),
		);
	});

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
