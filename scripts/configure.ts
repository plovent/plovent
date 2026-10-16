/**
 * Writes a deployment's two Worker configs, `apps/edge-self/wrangler.jsonc`
 * and `apps/auth/wrangler.jsonc`, from the examples beside them
 * (`wrangler.example.jsonc`), with every value that is an account's own
 * filled in, so that a first deploy edits none of them by hand:
 *
 * - **The names**, from `--name`: the deployment's Worker; `<name>-auth`, the
 *   auth Worker and its D1 database; `<name>-destinations`, the queue; and
 *   each Workflow, `<name>-…`.
 * - **Where each is reached**: `--subdomain`, the account's workers.dev
 *   subdomain, for `https://<name>.<subdomain>.workers.dev` and its `-auth`
 *   twin; or `--url` and `--auth-url`, for custom domains.
 * - **The bucket**, `--bucket`, as `pnpm provision --bucket` made it.
 * - **The account**, `CLOUDFLARE_ACCOUNT_ID`, from the environment or `.env`.
 * - **The ids Cloudflare gave**: the loop's ten streams, found by the names
 *   `infra/provision.sh` gives them, and the auth Worker's D1 database,
 *   asked of wrangler (`pipelines streams list`, `d1 list`), which only read.
 * - **The project's public token**: a new `phc_` one, or `--project-token`.
 * - **The daily job's image**, named as `scripts/push-daily-image.sh` pushes
 *   it for this account: `registry.cloudflare.com/<account>/plovent-daily:<commit>`.
 *
 * Run again for the same Worker, it keeps what the deployment has made its
 * own since, its projects with their tokens and the image pushed, and writes
 * the rest from the examples again: that is how a binding an update adds
 * reaches a deployment, so make a lasting change of your own in the
 * examples. It replaces a config naming another Worker only with `--force`:
 * this repository's own are its test deployment's.
 *
 *   node --experimental-strip-types scripts/configure.ts --name <worker> --bucket <bucket> \
 *     (--subdomain <workers.dev subdomain> | --url <https://…> --auth-url <https://…>) \
 *     [--project-token phc_…] [--dry-run] [--force]
 *
 * `--dry-run` prints both configs and writes nothing.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { productsOf } from "../packages/schema/src/index.ts";
import { dailyImageInputs, pushedImageOf } from "./check-daily-image.ts";
import { tablesFor } from "./provision.ts";
import { accountId } from "./r2-sql-direct.ts";
import { parseJsonc } from "./setup-access.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The two configs, and the examples they are written from. */
export const CONFIGS = {
	edge: {
		example: "apps/edge-self/wrangler.example.jsonc",
		config: "apps/edge-self/wrangler.jsonc",
	},
	auth: { example: "apps/auth/wrangler.example.jsonc", config: "apps/auth/wrangler.jsonc" },
} as const;

/** The loop's streams, by the binding each is bound as: what `infra/provision.sh` makes by default. */
export const LOOP_STREAMS: ReadonlyMap<string, string> = new Map(
	tablesFor(productsOf("")).map((table) => [table.binding, table.stream]),
);

/** What a deployment's configs are filled with. */
export interface Deployment {
	name: string;
	bucket: string;
	url: string;
	authUrl: string;
	accountId: string;
	projectToken: string;
	image: string;
	d1Id: string;
	/** Each stream's id, by its binding. */
	streams: ReadonlyMap<string, string>;
}

/** An example with its values filled in: every `{{…}}` known, or it throws, naming what is not. */
export function fill(example: string, deployment: Deployment): string {
	const values: Record<string, string> = {
		name: deployment.name,
		bucket: deployment.bucket,
		url: deployment.url,
		auth_url: deployment.authUrl,
		account_id: deployment.accountId,
		project_token: deployment.projectToken,
		image: deployment.image,
		d1_id: deployment.d1Id,
	};
	const unknown = new Set<string>();
	// The example's own note on its placeholders is the example's alone.
	const body = example.replace(
		/^(\{\n)(?:\s*\/\/[^\n]*\{\{placeholder\}\}[^\n]*\n(?:\s*\/\/[^\n]*\n)*)/,
		"$1",
	);
	const filled = body.replaceAll(
		/\{\{([a-z0-9_]+)(?: ([A-Z_]+))?\}\}/g,
		(whole, key: string, binding?: string) => {
			const value = key === "stream" && binding ? deployment.streams.get(binding) : values[key];
			if (value === undefined) unknown.add(whole);
			return value ?? whole;
		},
	);
	if (unknown.size > 0) throw new Error(`nothing to fill ${[...unknown].join(", ")} with`);
	const left = /\{\{[^}]*\}\}/.exec(filled);
	if (left) throw new Error(`the example has ${left[0]}, which configure does not know`);
	return filled;
}

/** Where a string token that starts at `i` ends: past its closing quote. */
function stringEnd(text: string, i: number): number {
	let end = i + 1;
	while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
	return end + 1;
}

/** Where the value of the first `"key":` outside comments starts, or -1. */
function keyAt(text: string, key: string): number {
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
		} else if (text[i] === "/" && text[i + 1] === "*") {
			const close = text.indexOf("*/", i + 2);
			i = close < 0 ? text.length : close + 1;
		} else if (text[i] === '"') {
			const end = stringEnd(text, i);
			const colon = /^\s*:/.exec(text.slice(end));
			if (text.slice(i, end) === JSON.stringify(key) && colon) return end + colon[0].length;
			i = end - 1;
		}
	}
	return -1;
}

/** Where a key's JSON value sits in a JSONC text, `[start, end)`: strings, brackets and comments read as JSONC has them. */
export function valueSpan(text: string, key: string): [number, number] | null {
	let i = keyAt(text, key);
	if (i < 0) return null;
	while (/\s/.test(text[i] ?? "")) i++;
	const start = i;
	let depth = 0;
	for (; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			i = stringEnd(text, i) - 1;
			if (depth === 0) return [start, i + 1];
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
		} else if (c === "[" || c === "{") {
			depth++;
		} else if (c === "]" || c === "}") {
			depth--;
			if (depth === 0) return [start, i + 1];
		} else if (depth === 0 && (c === "," || c === "\n")) {
			return [start, i];
		}
	}
	return null;
}

/** `text` with `key`'s value replaced by `from`'s, where both have it. */
function carried(text: string, from: string, key: string): string {
	const into = valueSpan(text, key);
	const kept = valueSpan(from, key);
	if (!into || !kept) return text;
	return `${text.slice(0, into[0])}${from.slice(kept[0], kept[1])}${text.slice(into[1])}`;
}

interface Config {
	name?: string;
	vars?: { PROJECT_TOKEN?: string };
}

/** What a config already there means for the one written over it. */
export function existingOf(
	text: string | null,
	name: string,
	account: string,
): { sameWorker: boolean; worker?: string; projectToken?: string; image?: string } {
	if (text === null) return { sameWorker: false };
	const config = parseJsonc(text) as Config;
	if (config.name !== name)
		return { sameWorker: false, ...(config.name ? { worker: config.name } : {}) };
	const pushed = pushedImageOf(text);
	return {
		sameWorker: true,
		worker: name,
		...(config.vars?.PROJECT_TOKEN ? { projectToken: config.vars.PROJECT_TOKEN } : {}),
		...(pushed?.image.startsWith(`registry.cloudflare.com/${account}/`)
			? { image: pushed.image }
			: {}),
	};
}

/** Both configs, written from their examples; the edge-self one keeping the projects of `existing`, the same Worker's config. */
export function configsFor(
	deployment: Deployment,
	examples: { edge: string; auth: string },
	existing: string | null,
): { edge: string; auth: string } {
	let edge = fill(examples.edge, deployment);
	if (existing !== null && (parseJsonc(existing) as Config).name === deployment.name) {
		for (const key of ["PROJECT_ID", "PROJECTS"]) edge = carried(edge, existing, key);
	}
	return { edge, auth: fill(examples.auth, deployment) };
}

/** A new project token: `phc_` and 32 letters and digits, as the deployment's tokens are written. */
export function newProjectToken(): string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
	let token = "phc_";
	for (let i = 0; i < 32; i++) token += alphabet[randomInt(alphabet.length)];
	return token;
}

/** The stream ids `wrangler pipelines streams list --json` gives, by the loop's bindings; and which are missing. */
export function streamsOf(output: string): { streams: Map<string, string>; missing: string[] } {
	let listed: Array<{ id?: unknown; name?: unknown }> = [];
	try {
		listed = JSON.parse(output.slice(output.indexOf("["))) as typeof listed;
	} catch {
		listed = [];
	}
	const byName = new Map(listed.map((stream) => [String(stream.name), String(stream.id)]));
	const streams = new Map<string, string>();
	const missing: string[] = [];
	for (const [binding, name] of LOOP_STREAMS) {
		const id = byName.get(name);
		if (id) streams.set(binding, id);
		else missing.push(name);
	}
	return { streams, missing };
}

/** A D1 database's id, from `wrangler d1 list --json`, by its name. */
export function databaseIdOf(output: string, name: string): string | null {
	try {
		const listed = JSON.parse(output.slice(output.indexOf("["))) as Array<{
			uuid?: unknown;
			name?: unknown;
		}>;
		const found = listed.find((database) => database.name === name);
		return typeof found?.uuid === "string" ? found.uuid : null;
	} catch {
		return null;
	}
}

const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

function option(name: string): string | undefined {
	const at = process.argv.indexOf(`--${name}`);
	return at >= 0 ? process.argv[at + 1] : undefined;
}

function main(): number {
	const usage =
		"usage: node --experimental-strip-types scripts/configure.ts --name <worker> --bucket <bucket> (--subdomain <workers.dev subdomain> | --url <https://…> --auth-url <https://…>) [--project-token phc_…] [--dry-run] [--force]";
	const name = option("name");
	const bucket = option("bucket");
	const subdomain = option("subdomain");
	const url = (
		option("url") ?? (subdomain ? `https://${name}.${subdomain}.workers.dev` : "")
	).replace(/\/+$/, "");
	const authUrl = (
		option("auth-url") ?? (subdomain ? `https://${name}-auth.${subdomain}.workers.dev` : "")
	).replace(/\/+$/, "");
	if (!name || !bucket || !url || !authUrl) {
		console.error(usage);
		return 2;
	}
	if (!WORKER_NAME.test(name)) {
		console.error(
			`--name ${name}: a Worker's name, lowercase letters, digits and dashes, at most 40 so that its Workflows' names fit`,
		);
		return 2;
	}
	if (!BUCKET_NAME.test(bucket)) {
		console.error(
			`--bucket ${bucket}: an R2 bucket's name, 3 to 63 lowercase letters, digits and dashes`,
		);
		return 2;
	}
	for (const [flag, given] of [
		["url", url],
		["auth-url", authUrl],
	] as const) {
		if (!/^https:\/\/[^/]+$/.test(given)) {
			console.error(`--${flag} ${given}: an https origin, with no path`);
			return 2;
		}
	}
	const account = accountId();
	const read = (path: string) => {
		try {
			return readFileSync(`${ROOT}${path}`, "utf8");
		} catch {
			return null;
		}
	};
	const current = read(CONFIGS.edge.config);
	const existing = existingOf(current, name, account);
	if (current !== null && !existing.sameWorker && !process.argv.includes("--force")) {
		console.error(
			`${CONFIGS.edge.config} is ${existing.worker ?? "another Worker"}'s config, not ${name}'s. In a copy of plovent's repository it is the test deployment's: run again with --force to replace it, and the auth Worker's beside it.`,
		);
		return 1;
	}

	// What wrangler knows of the account: read only, from the root, away from any config.
	const wrangler = (args: string[]) => {
		const done = spawnSync("pnpm", ["exec", "wrangler", ...args], {
			cwd: ROOT,
			encoding: "utf8",
			env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: account, WRANGLER_SEND_METRICS: "false" },
		});
		return { code: done.status ?? 1, out: `${done.stdout ?? ""}${done.stderr ?? ""}` };
	};
	const listed = wrangler(["pipelines", "streams", "list", "--json", "--per-page", "100"]);
	const { streams, missing } = streamsOf(listed.out);
	if (listed.code !== 0 || missing.length > 0) {
		console.error(
			listed.code !== 0
				? `wrangler could not list the account's streams:\n${listed.out.trim()}`
				: `the account has no stream ${missing.join(", ")}: make them with ./infra/provision.sh (pnpm provision --bucket ${bucket} writes it)`,
		);
		return 1;
	}
	const database = `${name}-auth`;
	const d1Id = databaseIdOf(wrangler(["d1", "list", "--json"]).out, database);
	if (!d1Id) {
		console.error(
			`the account has no D1 database ${database}: make it with \`pnpm --filter @plovent/auth exec wrangler d1 create ${database}\``,
		);
		return 1;
	}
	const inputs = dailyImageInputs(read("containers/daily/Dockerfile") ?? "");
	const commit = execFileSync("git", ["log", "-1", "--format=%h", "--", ...inputs], {
		cwd: ROOT,
		encoding: "utf8",
	}).trim();
	const image = existing.image ?? `registry.cloudflare.com/${account}/plovent-daily:${commit}`;
	const projectToken = option("project-token") ?? existing.projectToken ?? newProjectToken();

	const deployment: Deployment = {
		name,
		bucket,
		url,
		authUrl,
		accountId: account,
		projectToken,
		image,
		d1Id,
		streams,
	};
	const examples = {
		edge: read(CONFIGS.edge.example) ?? "",
		auth: read(CONFIGS.auth.example) ?? "",
	};
	const written = configsFor(deployment, examples, existing.sameWorker ? current : null);
	if (process.argv.includes("--dry-run")) {
		console.log(
			`// ${CONFIGS.edge.config}\n${written.edge}\n// ${CONFIGS.auth.config}\n${written.auth}`,
		);
		return 0;
	}
	writeFileSync(`${ROOT}${CONFIGS.edge.config}`, written.edge);
	writeFileSync(`${ROOT}${CONFIGS.auth.config}`, written.auth);
	console.log(
		[
			`Wrote ${CONFIGS.edge.config} and ${CONFIGS.auth.config}:`,
			`  the deployment      ${name}, at ${url}`,
			`  the auth Worker     ${name}-auth, at ${authUrl}, on D1 ${database}`,
			`  the bucket          ${bucket}, and the loop's ${streams.size} streams`,
			`  the project token   ${projectToken} (public: it ships in every page)`,
			`  the daily job       ${image}${existing.image ? "" : ", not pushed yet: sh scripts/push-daily-image.sh"}`,
			"",
			'Next, README.md\'s "Deploy your own": the queue, the image, the secrets, then the first deploy.',
		].join("\n"),
	);
	return 0;
}

if (import.meta.main) process.exit(main());
