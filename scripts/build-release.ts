/**
 * Builds a release: what the installer behind "Sign in with Cloudflare"
 * puts in an account (apps/site/src/features/start/installer). Both Workers
 * are built as `wrangler deploy --dry-run --outfile` writes their uploads,
 * for a deployment of made-up names; every made-up value in their metadata
 * then becomes the placeholder the installer fills (`{{name}}`,
 * `{{stream:STREAM}}`), so the release names nothing of any account. With
 * them, auth's migrations and static files, the loop's tables and the
 * recordings' expiry rules.
 *
 *   node --experimental-strip-types scripts/build-release.ts \
 *     --image docker.io/<namespace>/plovent-daily@sha256:… [--version <v>] [--out <dir>]
 *
 * `--image` is the daily job's image, public on Docker Hub and pinned by its
 * digest. The release is written under `--out` (dist/release) as releases
 * are published (installer/release.ts, `latestRelease`): `<version>/`, its
 * `release.json` and each file at the key it names, and `latest.json`
 * naming it, so `--out` served as it is answers as the site's
 * `RELEASES_URL`; `scripts/publish-release.ts` publishes it.
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { EVENTS_NAMESPACE, productsOf, RETENTION_DAYS } from "../packages/schema/src/index.ts";
import {
	type Release,
	type ReleaseAsset,
	type ReleaseFile,
	VERSION,
	type WorkerBundle,
} from "../apps/site/src/features/start/installer/release.ts";
import { CONFIGS, configsFor, type Deployment } from "./configure.ts";
import { parseJsonc } from "./setup-access.ts";
import { mapWithoutComments } from "./strip-comments.ts";
import { checkReleaseProducts } from "./release-products.mjs";
import { DEFAULT_PRODUCTS, tablesFor } from "./provision.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The made-up deployment a release is built for, each value one no real one has. */
const NAME = "zzrelease";
const SUBDOMAIN = "zzsubdomain";
/** Its Analytics Engine datasets' prefix: its name made a table's, apart from it, so it is filled apart. */
const DATASETS = "zzdatasets";
const ACCOUNT = "f00dfacef00dfacef00dfacef00dface";
const PROJECT_TOKEN = `phc_${"Z".repeat(32)}`;
const DATABASE = "00000000-0000-4000-8000-0000000000d1";
const streamId = (index: number) => `5e${String(index).padStart(30, "0")}`;

/** Each made-up value, and the placeholder it becomes. Longest first, so none cuts another. */
function placeholders(streams: ReadonlyMap<string, string>): [string, string][] {
	return [
		...[...streams].map(([binding, id]): [string, string] => [id, `{{stream:${binding}}}`]),
		[ACCOUNT, "{{account}}"],
		[PROJECT_TOKEN, "{{projectToken}}"],
		[DATABASE, "{{database}}"],
		[SUBDOMAIN, "{{subdomain}}"],
		[DATASETS, "{{datasetPrefix}}"],
		[NAME, "{{name}}"],
	];
}

function option(name: string): string | undefined {
	const at = process.argv.indexOf(`--${name}`);
	return at >= 0 ? process.argv[at + 1] : undefined;
}

/** The parts of a multipart body wrangler wrote, as the API would read them. */
async function partsOf(file: string): Promise<FormData> {
	const bytes = readFileSync(file);
	const boundary = bytes.subarray(0, bytes.indexOf("\r\n")).toString().replace(/^--/u, "");
	return new Response(bytes, {
		headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
	}).formData();
}

/**
 * Wrangler's hash of a static file, by wrangler's own hasher: what its assets upload asks for
 * (BLAKE3 of the file's base64 and its extension, 32 hex digits). It is `@cloudflare/workers-utils`'
 * `asset-hash`, found beside the wrangler the site deploys with, so the two cannot differ; until
 * wrangler 4.169 this borrowed wrangler's `blake3-wasm`, which it no longer installs.
 */
async function fileHasher(): Promise<(file: string) => string> {
	const wrangler = createRequire(join(ROOT, "apps/site/package.json")).resolve(
		"wrangler/package.json",
	);
	const module = join(dirname(wrangler), "../@cloudflare/workers-utils/dist/asset-hash.mjs");
	if (!existsSync(module))
		throw new Error(`wrangler's asset hasher isn't where it was: ${relative(ROOT, module)}`);
	const { createFileHasher } = (await import(pathToFileURL(module).href)) as {
		createFileHasher(): Promise<(file: string) => string>;
	};
	return createFileHasher();
}

const walk = (dir: string): string[] =>
	readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry);
		return statSync(path).isDirectory() ? walk(path) : [path];
	});

/** One Worker's dry-run upload, its made-up values made placeholders, its files written under `out`. */
async function bundle(
	app: "edge-self" | "auth" | "capture",
	configText: string,
	out: string,
	swaps: [string, string][],
): Promise<WorkerBundle> {
	const dir = join(ROOT, "apps", app);
	const temp = join(out, ".build", app);
	mkdirSync(temp, { recursive: true });
	const configFile = join(dir, "wrangler.release.jsonc");
	writeFileSync(configFile, configText);
	try {
		execFileSync(
			"pnpm",
			[
				"exec",
				"wrangler",
				"deploy",
				"--dry-run",
				"--config",
				configFile,
				"--outdir",
				join(temp, "out"),
				"--outfile",
				join(temp, "form.bin"),
			],
			{ cwd: dir, stdio: "inherit" },
		);
	} finally {
		rmSync(configFile, { force: true });
	}
	const form = await partsOf(join(temp, "form.bin"));
	const part = form.get("metadata");
	let text = typeof part === "string" ? part : ((await part?.text()) ?? "{}");
	for (const [made, placeholder] of swaps) text = text.replaceAll(made, placeholder);
	const metadata = JSON.parse(text) as Record<string, unknown>;
	// Each Worker's files under a folder of its own: auth's and capture's main modules are both `index.js`.
	const key = app === "edge-self" ? "edge" : app;
	const modules: ReleaseFile[] = [];
	for (const [name, value] of form) {
		if (name === "metadata" || typeof value === "string") continue;
		// A key any static host serves as written: wrangler names a wasm module `./<hash>-….wasm`.
		const file = `${key}/modules/${name.replace(/^[./]+/u, "").replaceAll(/[^\w.-]/gu, "_")}`;
		mkdirSync(dirname(join(out, file)), { recursive: true });
		const bytes = Buffer.from(await value.arrayBuffer());
		// A source map ships its sources: ours go without their comments (strip-comments.ts).
		writeFileSync(
			join(out, file),
			name.endsWith(".map") ? mapWithoutComments(bytes.toString("utf8")) : bytes,
		);
		modules.push({ name, key: file, type: value.type });
	}
	const result: WorkerBundle = { metadata, modules };
	const assets = metadata.assets as { config?: Record<string, unknown> } | undefined;
	if (app === "auth") {
		// The dry run says neither which files nor how they are served: both are read here,
		// as wrangler reads them. `_headers` and `_redirects` are rules, sent as the config.
		const root = join(dir, "dist/public");
		const RULES = ["_headers", "_redirects"];
		const config = Object.fromEntries(
			RULES.filter((rule) => existsSync(join(root, rule))).map((rule) => [
				rule,
				readFileSync(join(root, rule), "utf8"),
			]),
		);
		const served = walk(root).filter(
			(path) => ![...RULES, ".assetsignore"].includes(relative(root, path)),
		);
		const hashOf = await fileHasher();
		const files: ReleaseAsset[] = served.map((path) => {
			const contents = readFileSync(path);
			const name = `/${relative(root, path).split("\\").join("/")}`;
			const file = `${key}/assets${name}`;
			mkdirSync(dirname(join(out, file)), { recursive: true });
			writeFileSync(join(out, file), contents);
			return { name, key: file, hash: hashOf(path), size: contents.length };
		});
		// How they are served, as the config says: the dry run's metadata leaves it out, and
		// without `run_worker_first` the app's page would be served before its sign-in.
		const said = (parseJsonc(configText) as { assets?: Record<string, unknown> }).assets ?? {};
		const serving = Object.fromEntries(
			["html_handling", "not_found_handling", "run_worker_first"]
				.filter((name) => said[name] !== undefined)
				.map((name) => [name, said[name]]),
		);
		delete metadata.assets;
		result.assets = { files, config: { ...assets?.config, ...serving, ...config } };
	}
	const left = /\{\{[^}]*\}\}|zzrelease|zzsubdomain|zzdatasets/u.exec(
		JSON.stringify(metadata).replaceAll(/\{\{[a-zA-Z_:]+\}\}/gu, ""),
	);
	if (left) throw new Error(`${app}'s metadata still names ${left[0]}`);
	return result;
}

async function main() {
	const image = option("image");
	if (!image?.startsWith("docker.io/"))
		throw new Error("--image: the daily job's image on Docker Hub, docker.io/…@sha256:…");
	const version =
		option("version") ??
		execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT }).toString().trim();
	if (!VERSION.test(version))
		throw new Error(`--version ${version}: lowercase letters, digits, dots and dashes`);
	const releases = option("out") ?? join(ROOT, "dist/release");
	const out = join(releases, version);
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });

	const tables = tablesFor(productsOf(DEFAULT_PRODUCTS));
	const streams = new Map(tables.map((table, i) => [table.binding, streamId(i + 1)]));
	const deployment: Deployment = {
		name: NAME,
		bucket: `${NAME}-events`,
		url: `https://${NAME}.${SUBDOMAIN}.workers.dev`,
		authUrl: `https://${NAME}.${SUBDOMAIN}.workers.dev`,
		accountId: ACCOUNT,
		projectToken: PROJECT_TOKEN,
		image,
		d1Id: DATABASE,
		streams,
		datasetPrefix: DATASETS,
	};
	const configs = configsFor(
		deployment,
		{
			edge: readFileSync(join(ROOT, CONFIGS.edge.example), "utf8"),
			auth: readFileSync(join(ROOT, CONFIGS.auth.example), "utf8"),
		},
		null,
	);
	const swaps = placeholders(streams);
	const edge = await bundle("edge-self", configs.edge, out, swaps);
	const auth = await bundle("auth", configs.auth, out, swaps);
	// Served from a site's own domain, bound to the deployment by its name.
	const capture = await bundle(
		"capture",
		readFileSync(join(ROOT, "apps/capture/wrangler.jsonc"), "utf8")
			.replace(/"name": "plovent-capture"/u, `"name": "${NAME}-capture"`)
			.replace(/"service": "plovent"/u, `"service": "${NAME}"`),
		out,
		swaps,
	);
	rmSync(join(out, ".build"), { recursive: true, force: true });

	const migrations = join(ROOT, "apps/auth/migrations");
	const release: Release = {
		version,
		license: "Apache-2.0",
		// The repository's own line: LICENSE opens with it.
		copyright: readFileSync(join(ROOT, "LICENSE"), "utf8").split("\n")[0]?.trim() ?? "",
		image,
		daily: { className: "DailyJob", instanceType: "standard-2" },
		edge,
		auth,
		capture,
		// A Worker's upload doesn't carry its schedules: the install sets them as wrangler's triggers do.
		crons: (parseJsonc(configs.edge) as { triggers?: { crons?: string[] } }).triggers?.crons ?? [],
		migrations: readdirSync(migrations)
			.filter((file) => file.endsWith(".sql"))
			.sort()
			.map((name) => ({ name, sql: readFileSync(join(migrations, name), "utf8") })),
		tables: tables.map((table) => ({
			binding: table.binding,
			table: table.table,
			namespace: EVENTS_NAMESPACE,
			fields: (
				JSON.parse(readFileSync(join(ROOT, "infra", table.schemaFile), "utf8")) as {
					fields: Release["tables"][number]["fields"];
				}
			).fields,
		})),
		expiry: [
			...Object.entries(RETENTION_DAYS).map(([period, days]) => ({
				id: `recordings-${period}`,
				prefix: `recordings/${period}/`,
				days,
			})),
			// An event too big for a queue message, kept until it is ingested: a day past the
			// dead-letter queue's 14, by when it is stored, or kept whole as a dead batch.
			{ id: "ingest-spill", prefix: "ingest/spill/", days: 15 }, // SPILL_PREFIX, ingest-queue.ts
			// A batch the ingest queue gave up on: the hourly cron deletes it after DEAD_LETTER_DAYS,
			// 28 unless set; this, the most that may be, should the cron stop.
			{ id: "ingest-dead", prefix: "ingest/dead/", days: 90 }, // DEAD_PREFIX, MAX_DEAD_LETTER_DAYS
			// An event too big for a destinations queue message, kept until it is sent on: a day past
			// the queue's 4 and its dead-letter queue's 14, by when it is run, or kept whole as dead.
			{ id: "destinations-spill", prefix: "destinations/spill/", days: 19 }, // DESTINATIONS_SPILL_PREFIX
			// What the destinations queue gave up on, kept to be queued again: the hourly cron deletes
			// it DEAD_LETTER_DAYS after it first died; this, the most that may be, should the cron stop.
			{ id: "destinations-dead", prefix: "destinations/dead/", days: 90 }, // DESTINATIONS_DEAD_PREFIX
		],
	};
	await checkReleaseProducts(release, out);
	firstRequired(release.tables);
	release.defaults = releasedDefaults(release);
	// What a release ships is licensed, and says so where it is read: the licence's name in
	// release.json, its text and the notices beside it, as the repository has them.
	for (const file of ["LICENSE", "NOTICE"])
		writeFileSync(join(out, file), readFileSync(join(ROOT, file)));
	writeFileSync(join(out, "release.json"), `${JSON.stringify(release, null, "\t")}\n`);
	writeFileSync(join(releases, "latest.json"), `${JSON.stringify({ version })}\n`);
	console.log(`release ${version} written to ${relative(ROOT, out)}, and named the latest`);
}

await main();

/**
 * Every plain value the Workers have shipped with, release after release, in
 * `infra/released-defaults.json`, this release's added, to commit with it:
 * an update keeps a deployment's value only where it's none of them, so a
 * setting the person changed stays and one they never touched follows the
 * release (apps/site/src/features/start/installer/update.ts).
 */
function releasedDefaults(release: Release): NonNullable<Release["defaults"]> {
	const file = join(ROOT, "infra/released-defaults.json");
	const known = (
		existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { edge: {}, auth: {} }
	) as { edge: Record<string, unknown[]>; auth: Record<string, unknown[]> };
	for (const worker of ["edge", "auth"] as const)
		for (const binding of (release[worker].metadata.bindings ?? []) as {
			type: string;
			name: string;
			text?: unknown;
			json?: unknown;
		}[]) {
			if (binding.type !== "plain_text" && binding.type !== "json") continue;
			const value = binding.type === "json" ? binding.json : binding.text;
			const seen = (known[worker][binding.name] ??= []);
			if (!seen.some((one) => JSON.stringify(one) === JSON.stringify(value))) seen.push(value);
		}
	writeFileSync(file, `${JSON.stringify(known, null, "\t")}\n`);
	return known;
}

/**
 * A column added to a table after its first release is optional: a reinstall
 * that kept its data carries the old table on, which Iceberg widens only with
 * optional columns (apps/site/src/features/start/installer/history.ts).
 * `infra/released-columns.json` keeps each table's required columns as first
 * released; a table new to it is added there, to commit with the release.
 */
function firstRequired(tables: Release["tables"]) {
	const file = join(ROOT, "infra/released-columns.json");
	const released = JSON.parse(readFileSync(file, "utf8")) as Record<string, string[]>;
	let added = false;
	for (const table of tables) {
		const required = table.fields.filter((field) => field.required).map((field) => field.name);
		const first = released[table.table];
		if (!first) {
			released[table.table] = required;
			added = true;
			continue;
		}
		const late = required.filter((name) => !first.includes(name));
		if (late.length > 0)
			throw new Error(
				`${table.table}: ${late.join(", ")} came after its first release, so must be optional`,
			);
	}
	if (added) writeFileSync(file, `${JSON.stringify(released, null, "\t")}\n`);
}
