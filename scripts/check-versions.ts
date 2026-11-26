/**
 * One version of everything, wherever it is written down: part of
 * `pnpm verify`.
 *
 * A version drifts when it is written in more than one place and one copy
 * moves: the Spark scripts' test ran Spark 3.5 while the job ran 4.1, until
 * 2026-09-26. So each version has one home, and this refuses a copy that
 * disagrees with it:
 *
 * - **JavaScript**: `catalog:` in `pnpm-workspace.yaml`, exact. Every
 *   workspace package says `catalog:` or `workspace:`, nothing else. The
 *   lockfile follows from it (`pnpm install --frozen-lockfile`, in `verify`).
 *   One exception: a package packed for sites outside the repository (one
 *   with `publishConfig`) gives its `peerDependencies` caret ranges, because
 *   packing writes `catalog:` out as an exact version no site could meet.
 *   Each such peer is also its `catalog:` dev dependency, which the repository
 *   tests against, and its range admits the catalog's version.
 * - **Spark and Iceberg**: the daily job's `containers/daily/Dockerfile`,
 *   which is what runs. Each script's own `pyspark` pin, and the Iceberg jars
 *   `r2_spark.py` fetches when run by hand, must be the image's.
 * - **Java and Python**: the image's too — its base is Java 21 on Ubuntu
 *   24.04, whose Python is 3.12. Local runs must match: `java` on the PATH,
 *   and `.python-version`, which uv honours; so must each Spark script's
 *   `requires-python`, and the Python ruff lints for.
 * - **ruff**: `required-version` in `.ruff.toml`, exact, which ruff itself
 *   enforces and `scripts/ruff.sh` runs.
 * - **Node**: `devEngines.runtime` in the root `package.json`, exact, which
 *   Vite+ runs and pnpm enforces (`onFail: "error"`); and `@types/node` of the
 *   same line.
 * - **DuckDB**, which the answer tests run: `DUCKDB` below.
 * - **The Workers' runtime**: every Worker config's `compatibility_date`, the
 *   tests' among them, one date, and none past what the oldest workerd a test
 *   or build runs supports (the test pool's, or the one the Astro adapter's
 *   Vite plugin pins) — past it, a runtime quietly runs its own, older date. And the
 *   test pool on the catalog's wrangler and that wrangler's own miniflare,
 *   through `pnpm-workspace.yaml`'s overrides, as its own pins are older.
 * - **The release-age guard**: `minimumReleaseAge` — a week — in both pnpm
 *   workspaces and each Spark script's uv `exclude-newer`; and no exception
 *   but one that names the advisory it fixes, a requested first-party release,
 *   or a release a person asked for once (REQUESTED, dated).
 *
 * `scripts/update-versions.ts` moves each of these to its newest, within
 * what holds it: `pnpm check:latest`, `pnpm update:latest`.
 *
 * `conformance/adapters` is apart on purpose: it records traffic from exact
 * SDK builds, with its own exact pins and lockfile. It is held to those.
 *
 * Usage: node --experimental-strip-types scripts/check-versions.ts
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/**
 * The DuckDB the answer tests are checked with: major and minor, as a patch
 * release does not change the SQL they write. Moving it is a decision: run
 * `pnpm verify` on the new one first.
 */
const DUCKDB = "2.0";

/** An Ubuntu release's own Python, for the image's base. */
const UBUNTU_PYTHON: Record<string, string> = { jammy: "3.10", noble: "3.12" };

const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

const problems: string[] = [];
const problem = (text: string) => problems.push(text);

// ---------------------------------------------------------------------------
// JavaScript: one catalog, exact.

function workspacePackages(): string[] {
	const globs = [...read("pnpm-workspace.yaml").matchAll(/^\s+-\s+"([^"]+)"$/gm)].map(
		(m) => m[1] as string,
	);
	const found: string[] = ["package.json"];
	for (const glob of globs) {
		if (glob.endsWith("/*")) {
			const dir = glob.slice(0, -2);
			for (const name of existsSync(join(ROOT, dir)) ? readdirSync(join(ROOT, dir)) : []) {
				if (existsSync(join(ROOT, dir, name, "package.json")))
					found.push(`${dir}/${name}/package.json`);
			}
		} else if (existsSync(join(ROOT, glob, "package.json"))) {
			found.push(`${glob}/package.json`);
		}
	}
	return found;
}

const catalogBlock = /^catalog:\n((?:[ \t]+.*\n)+)/m.exec(read("pnpm-workspace.yaml"))?.[1] ?? "";
const catalog = new Map(
	[...catalogBlock.matchAll(/^\s+"?([^":]+)"?:\s*(\S+)\s*$/gm)].map((m) => [
		m[1] as string,
		m[2] as string,
	]),
);
if (catalog.size === 0) problem("pnpm-workspace.yaml has no `catalog:`");
for (const [name, version] of catalog) {
	if (!EXACT.test(version))
		problem(`the catalog's ${name} is ${version}: an exact version, not a range`);
}
/** Whether `version`, exact, is within `range`, a caret range such as `^8.0.0`. */
function admits(range: string, version: string): boolean {
	const base = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range);
	const exact = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
	if (!base || !exact) return false;
	const [from, at] = [base.slice(1).map(Number), exact.slice(1).map(Number)];
	const [major, minor, patch] = from as [number, number, number];
	const [x, y, z] = at as [number, number, number];
	if (x !== major) return false;
	// Below 1.0.0 a caret holds the minor too, as npm's ranges do.
	if (major === 0 && y !== minor) return false;
	return y > minor || (y === minor && z >= patch);
}

const used = new Set<string>();
for (const file of workspacePackages()) {
	const manifest = JSON.parse(read(file)) as Record<string, Record<string, string> | undefined>;
	const packed = manifest.publishConfig !== undefined;
	for (const kind of [
		"dependencies",
		"devDependencies",
		"optionalDependencies",
		"peerDependencies",
	]) {
		for (const [name, spec] of Object.entries(manifest[kind] ?? {})) {
			if (spec.startsWith("workspace:")) continue;
			if (packed && kind === "peerDependencies" && spec !== "catalog:") {
				const pinned = catalog.get(name);
				if (manifest.devDependencies?.[name] !== "catalog:" || pinned === undefined) {
					problem(
						`${file}: the peer ${name} is "${spec}", and is not also a "catalog:" dev dependency, which the repository tests against`,
					);
				} else if (!admits(spec, pinned)) {
					problem(
						`${file}: the peer ${name} is "${spec}", a caret range that must admit the catalog's ${pinned}`,
					);
				}
				used.add(name);
				continue;
			}
			if (spec !== "catalog:") {
				problem(
					`${file}: ${name} is "${spec}"; write its version in pnpm-workspace.yaml's catalog, and "catalog:" here`,
				);
			} else if (!catalog.has(name)) {
				problem(`${file}: ${name} is "catalog:", and the catalog has no ${name}`);
			}
			used.add(name);
		}
	}
}
for (const name of catalog.keys()) {
	if (!used.has(name)) problem(`the catalog's ${name} is not used by any package: remove it`);
}

// The recording harness: exact pins, and a lockfile.
{
	const adapters = "conformance/adapters/package.json";
	const manifest = JSON.parse(read(adapters)) as Record<string, Record<string, string> | undefined>;
	for (const kind of ["dependencies", "devDependencies"]) {
		for (const [name, spec] of Object.entries(manifest[kind] ?? {})) {
			if (!EXACT.test(spec)) problem(`${adapters}: ${name} is ${spec}, not an exact version`);
		}
	}
	if (!existsSync(join(ROOT, "conformance/adapters/pnpm-lock.yaml")))
		problem("conformance/adapters has no lockfile");
}

// ---------------------------------------------------------------------------
// Spark, Iceberg, Java and Python: the daily job's image.

const dockerfile = read("containers/daily/Dockerfile");
const pyspark = /pyspark==([\d.]+)/.exec(dockerfile)?.[1];
if (!pyspark) problem("containers/daily/Dockerfile installs no pyspark==version");
for (const file of readdirSync(join(ROOT, "scripts")).filter((name) => name.endsWith(".py"))) {
	const header = /# \/\/\/ script\n([\s\S]*?)# \/\/\//.exec(read(`scripts/${file}`))?.[1];
	if (!header) continue;
	const pinned = /pyspark==([\d.]+)/.exec(header)?.[1];
	if (header.includes("pyspark") && pinned !== pyspark) {
		problem(
			`scripts/${file} pins pyspark ${pinned ?? "without a version"}; the job runs ${pyspark}`,
		);
	}
}
const jars = [...dockerfile.matchAll(/org\/apache\/iceberg\/([\w.-]+)\/([\d.]+)\/\1-\2\.jar/g)].map(
	(m) => `${m[1]}:${m[2]}`,
);
const fetched = (/ICEBERG = \(([\s\S]*?)\)/.exec(read("scripts/r2_spark.py"))?.[1] ?? "")
	.match(/org\.apache\.iceberg:([\w.-]+):([\d.]+)/g)
	?.map((coordinate) => coordinate.replace("org.apache.iceberg:", ""));
if (jars.length === 0) problem("containers/daily/Dockerfile fetches no Iceberg jar");
if (JSON.stringify([...(fetched ?? [])].sort()) !== JSON.stringify([...jars].sort())) {
	problem(
		`scripts/r2_spark.py fetches ${JSON.stringify(fetched)}; the job's image has ${JSON.stringify(jars)}`,
	);
}
for (const jar of jars) {
	const [artifact, version] = jar.split(":");
	if (!dockerfile.includes(`/opt/jars/${artifact}-${version}.jar`)) {
		problem(`the Dockerfile's ICEBERG_JARS does not name the ${artifact} ${version} it fetches`);
	}
}
const base = /ARG BASE=\S*?:(\d+)-\w+-(\w+)@/.exec(dockerfile);
const javaWanted = base?.[1];
const pythonWanted = base ? UBUNTU_PYTHON[base[2] as string] : undefined;
if (!javaWanted || !pythonWanted) {
	problem(
		"containers/daily/Dockerfile's base is not an eclipse-temurin:<java>-<jre|jdk>-<ubuntu> this knows the Python of",
	);
}

/** A tool's version, from what it prints: some print it to stderr, `java -version` among them. */
function versionOf(command: string, args: string[], pattern: RegExp): string | null {
	const run = spawnSync(command, args, { encoding: "utf8" });
	if (run.error) return null;
	return pattern.exec(`${run.stdout ?? ""}${run.stderr ?? ""}`)?.[1] ?? null;
}

const java = versionOf("java", ["-version"], /version "(\d+)/);
if (javaWanted && java !== javaWanted) {
	problem(`java on the PATH is ${java ?? "missing"}; the daily job runs Java ${javaWanted}`);
}
const pythonFile = existsSync(join(ROOT, ".python-version"))
	? read(".python-version").trim()
	: null;
if (pythonWanted && pythonFile !== pythonWanted) {
	problem(
		`.python-version is ${pythonFile ?? "missing"}; the daily job's Python is ${pythonWanted}`,
	);
}
// The Spark scripts run on the image's Python, and ruff lints them for it: a
// fix it suggests for a newer Python would break the job.
for (const file of readdirSync(join(ROOT, "scripts")).filter((name) => name.endsWith(".py"))) {
	const header = /# \/\/\/ script\n([\s\S]*?)# \/\/\//.exec(read(`scripts/${file}`))?.[1];
	const python = header && /requires-python\s*=\s*"([^"]+)"/.exec(header)?.[1];
	if (header && pythonWanted && python !== `>=${pythonWanted}`) {
		problem(
			`scripts/${file} asks for Python ${python ?? "of any version"}; the daily job runs ${pythonWanted}`,
		);
	}
}
const ruffToml = existsSync(join(ROOT, ".ruff.toml")) ? read(".ruff.toml") : "";
const ruff = /^required-version\s*=\s*"==(\d+\.\d+\.\d+)"$/m.exec(ruffToml)?.[1];
if (!ruff) problem('.ruff.toml does not pin ruff exactly: required-version = "==x.y.z"');
const ruffPython = /^target-version\s*=\s*"py(\d)(\d+)"$/m.exec(ruffToml);
if (pythonWanted && `${ruffPython?.[1]}.${ruffPython?.[2]}` !== pythonWanted) {
	problem(
		`.ruff.toml lints for Python ${ruffPython ? `${ruffPython[1]}.${ruffPython[2]}` : "unset"}; the daily job runs ${pythonWanted}`,
	);
}

// ---------------------------------------------------------------------------
// Node, DuckDB and the Workers.

const runtime = (
	JSON.parse(read("package.json")) as {
		devEngines?: { runtime?: { name?: string; version?: string; onFail?: string } };
	}
).devEngines?.runtime;
const typesNode = catalog.get("@types/node");
if (typesNode && typesNode.split(".")[0] !== runtime?.version?.split(".")[0]) {
	problem(
		`@types/node is ${typesNode}: the types of another Node than the ${runtime?.version} the project runs`,
	);
}
if (process.versions.node !== runtime?.version) {
	problem(
		`Node is ${process.versions.node}; package.json's devEngines.runtime says ${runtime?.version ?? "nothing"}`,
	);
}
if (runtime?.onFail !== "error") {
	problem(
		`package.json's devEngines.runtime.onFail is ${runtime?.onFail ?? "unset"}: pnpm would install on the wrong Node`,
	);
}
// The release-age guard: one age, everywhere a release is chosen.
const age = Number(/^minimumReleaseAge:\s*(\d+)$/m.exec(read("pnpm-workspace.yaml"))?.[1] ?? 0);
if (!age) {
	problem(
		"pnpm-workspace.yaml does not set minimumReleaseAge: releases would install the hour they appear",
	);
}
const adaptersAge = Number(
	/^minimumReleaseAge:\s*(\d+)$/m.exec(read("conformance/adapters/pnpm-workspace.yaml"))?.[1] ?? 0,
);
if (adaptersAge !== age) {
	problem(
		`conformance/adapters waits ${adaptersAge} minutes for a release; the project waits ${age}`,
	);
}
// Exceptions name their advisory, a requested first-party release, or a release
// a person asked for once (REQUESTED, dated, with its reason; update:latest
// drops it once it is a week old). pnpm's bare exceptions remain refused.
const excepted = /^minimumReleaseAgeExclude:\n((?:[ \t]+-.*\n)*)/m.exec(
	read("pnpm-workspace.yaml"),
)?.[1];
for (const line of (excepted ?? "").split("\n").filter((l) => l.trim())) {
	const firstParty =
		/^\s*- "[^"\s#]+@\d[^"\s#]*" # (FIRST-PARTY|REQUESTED \d{4}-\d{2}-\d{2}): .+/.test(line);
	if (
		!firstParty &&
		!/-\s+"?[^"\s#]+@\d[^"\s#]*"?\s+#\s*(GHSA|MAL|PYSEC|CVE|OSV|RUSTSEC)-/.test(line)
	) {
		problem(
			`an exception to the release age without a named advisory, FIRST-PARTY or REQUESTED <date>: ${line.trim()}. pnpm update:latest makes and drops these`,
		);
	}
}
const days = age / 1440;
// Every uv script: the Spark scripts' tests, and the conformance recorder and
// the Python SDK's adapter, which pull in PostHog's harness and SDK.
const uvScripts = [
	...readdirSync(join(ROOT, "scripts"))
		.filter((name) => name.endsWith(".py"))
		.map((name) => `scripts/${name}`),
	"conformance/record.py",
	"conformance/adapters/python/adapter.py",
	"conformance/adapters/python/prompts.py",
];
for (const file of uvScripts) {
	const header = /# \/\/\/ script\n([\s\S]*?)# \/\/\//.exec(read(file))?.[1];
	if (!header) continue;
	const newer = /exclude-newer\s*=\s*"([^"]+)"/.exec(header)?.[1];
	if (newer !== `${days} days`) {
		problem(
			`${file} lets uv take releases ${newer ? `from ${newer}` : "of any age"}; the project waits ${days} days`,
		);
	}
}
if (!/^engineStrict:\s*true$/m.test(read("pnpm-workspace.yaml"))) {
	problem(
		"pnpm-workspace.yaml does not set engineStrict: pnpm would install packages that say they don't run on our Node",
	);
}
const duckdb = versionOf("duckdb", ["--version"], /v?(\d+\.\d+)\.\d+/);
if (duckdb !== DUCKDB)
	problem(`DuckDB is ${duckdb ?? "missing"}; the answer tests are checked with ${DUCKDB}`);
// Every Worker config, the tests' and the examples a deployment's are written
// from among them, on one date (a deployment's own two are written by `pnpm
// configure` and not in the repository: checked where they are, as the
// examples they come from always are); and none past what the oldest workerd a test
// or build runs supports, or they run an older runtime than production does: a
// runtime falls back to its own date, quietly.
const workers = [
	"apps/auth/wrangler.jsonc",
	"apps/auth/wrangler.example.jsonc",
	"apps/edge-self/wrangler.jsonc",
	"apps/edge-self/wrangler.example.jsonc",
	"commercial/edge-hosted/wrangler.jsonc",
	...readdirSync(join(ROOT, "packages"))
		.map((name) => `packages/${name}/wrangler.jsonc`)
		.filter((file) => existsSync(join(ROOT, file))),
].filter((file) => existsSync(join(ROOT, file)));
const dates = workers.map((file) => ({
	file,
	date: /"compatibility_date":\s*"([\d-]+)"/.exec(read(file))?.[1] ?? "",
}));
if (new Set(dates.map((d) => d.date)).size !== 1) {
	problem(
		`the Workers' compatibility dates differ: ${dates.map((d) => `${d.file} ${d.date}`).join(", ")}`,
	);
}
const store = join(ROOT, "node_modules/.pnpm");
const runtimes: string[] = [];
for (const entry of existsSync(store) ? readdirSync(store) : []) {
	if (!entry.startsWith("workerd@")) continue;
	try {
		const main = join(store, entry, "node_modules/workerd/lib/main.js");
		runtimes.push(((await import(main)) as { compatibilityDate: string }).compatibilityDate);
	} catch {
		// A runtime for another platform.
	}
}
const poolDate = runtimes.sort()[0];
if (poolDate && dates.some((d) => d.date > poolDate)) {
	problem(
		`the compatibility date is past ${poolDate}, the newest the oldest workerd a test or build runs supports: they would run an older runtime than production`,
	);
}

// The test pool on the catalog's wrangler and that wrangler's own miniflare:
// the pool pins older ones of its own, and a wrangler moved without the
// override would give the tests an older runtime again, quietly.
{
	const overrides = /^overrides:\n((?:[ \t]+.*\n)+)/m.exec(read("pnpm-workspace.yaml"))?.[1] ?? "";
	const pinned = (key: string) =>
		new RegExp(`^\\s+"${key.replace(/[/.]/g, "\\$&")}":\\s*"?([^"\\s]+)"?\\s*$`, "m").exec(
			overrides,
		)?.[1];
	if (pinned("@cloudflare/vitest-pool-workers>wrangler") !== "catalog:") {
		problem(
			`pnpm-workspace.yaml's overrides do not give the test pool the catalog's wrangler: "@cloudflare/vitest-pool-workers>wrangler": "catalog:"`,
		);
	}
	const wrangler = catalog.get("wrangler");
	const installed =
		wrangler && existsSync(store)
			? readdirSync(store).find((entry) => entry.startsWith(`wrangler@${wrangler}`))
			: undefined;
	if (installed) {
		const wanted = (
			JSON.parse(read(`node_modules/.pnpm/${installed}/node_modules/wrangler/package.json`)) as {
				dependencies?: Record<string, string>;
			}
		).dependencies?.miniflare;
		const pool = pinned("@cloudflare/vitest-pool-workers>miniflare");
		if (wanted && pool !== wanted) {
			problem(
				`the test pool's miniflare is ${pool ?? "its own"}, and wrangler ${wrangler} runs ${wanted}: set "@cloudflare/vitest-pool-workers>miniflare" to ${wanted} in pnpm-workspace.yaml's overrides`,
			);
		}
	}
}

if (problems.length > 0) {
	console.error(`versions: ${problems.length} out of line\n  ${problems.join("\n  ")}`);
	process.exit(1);
}
console.log(
	`versions: one of each — ${catalog.size} packages from the catalog; Spark ${pyspark}, Iceberg ${jars.map((j) => j.split(":")[1]).join("/")}, Java ${javaWanted}, Python ${pythonWanted}, ruff ${ruff}; Node ${runtime?.version}; DuckDB ${DUCKDB}`,
);
