/**
 * Deploys the deployment's Worker (`edge-self`) or the auth Worker (`auth`)
 * the safe way: the new version takes no traffic until it has answered.
 *
 * 1. Edge-self: the daily job's pushed image is current with its scripts
 *    (`scripts/check-daily-image.ts`). Auth: no D1 migration is waiting, or
 *    `--migrate` applies them first. Each is additive, so the running version
 *    reads the database as before.
 * 2. `wrangler versions upload`: the version, uploaded, serving nothing.
 * 3. `wrangler versions deploy <new>@0% <current>@100%`: in the deployment,
 *    still serving nothing, so that a version override can reach it.
 * 4. The quick checks (`scripts/smoke.ts`), every request sent to the new
 *    version, asked again for up to `--wait` seconds (180 unless said) while
 *    it reaches every location: first that the new version is the one that
 *    answers (each Worker names it in a response header, to anyone), since
 *    until it has reached a location the version before it answers there,
 *    and passes. With `--api-token-file`, a token that may read the
 *    deployment's health, they also ask what needs one.
 * 5. Passed: `wrangler versions deploy <new>@100%`, then the triggers (the
 *    hourly cron), which a version does not carry, and for edge-self the
 *    daily job's container where its image changed, which only `wrangler
 *    deploy` rolls out. Then the checks again, without the override, the new
 *    version expected to answer: failed then, the previous version is
 *    deployed again. Failed at 4, the previous version alone is deployed
 *    again, and the new one never served.
 *
 *    `wrangler deploy` uploads the Worker again and deploys that: the same
 *    code under a version id of its own, which is then the one expected to
 *    answer and the one the script names at its end. A previous version put
 *    back after it leaves the container on the new image, which no version
 *    carries; the script says so.
 *
 * What it cannot do: deploy a version that adds, renames or deletes a Durable
 * Object class. Cloudflare will not upload one as a version, and no rollback
 * goes back past one, so it says so and stops; deploy it alone, with nothing
 * else in it, by `pnpm --filter @plovent/<app> run deploy:direct`, then run
 * `pnpm check:deployment --quick`. The first deploy of a Worker is the same.
 *
 * To undo a deploy later: `wrangler rollback <version> --name <worker> -m
 * "<why>"` puts an earlier version back at once, its code and settings as they
 * were; the bindings' resources, the D1 databases and Durable Objects, stay
 * as they are (docs/recovery.md). The script prints the command.
 *
 *   node --experimental-strip-types scripts/deploy.ts <edge-self|auth> \
 *     [--api-token-file <file>] [--message <text>] [--wait <seconds>] [--migrate] [--dry-run]
 *
 * signed in as wrangler always is. `--dry-run` says what it would run, and runs
 * nothing.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { productsOf } from "../packages/schema/src/products.ts";
import { parseJsonc } from "./setup-access.ts";
import { type Check, type QuickOptions, quickChecks, report, untilPassing } from "./smoke.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** What each Worker is: its directory, the checks it takes, and where it is reached. */
export interface Target {
	app: "edge-self" | "auth";
	dir: string;
	kind: QuickOptions["kind"];
	products?: readonly string[];
	worker: string;
	url: string;
	/** The auth Worker's D1 database, by name. */
	database?: string;
	/** The daily job's container: its application's name, and the image the config names. */
	container?: { application: string; image: string };
}

interface Config {
	name?: string;
	vars?: { PRODUCTS?: string | readonly string[]; PUBLIC_URL?: string; AUTH_URL?: string };
	d1_databases?: Array<{ database_name?: string }>;
	containers?: Array<{ class_name?: string; image?: string }>;
}

/** A Worker, as its wrangler config says it. */
export function targetOf(app: string, configText: string): Target {
	if (app !== "edge-self" && app !== "auth")
		throw new Error(`there is no ${app} to deploy: edge-self or auth`);
	const config = parseJsonc(configText) as Config;
	const url = app === "auth" ? config.vars?.AUTH_URL : config.vars?.PUBLIC_URL;
	if (!config.name || !url)
		throw new Error(
			`apps/${app}/wrangler.jsonc names no Worker, or no ${app === "auth" ? "AUTH_URL" : "PUBLIC_URL"}`,
		);
	const container = config.containers?.[0];
	return {
		app,
		dir: `apps/${app}`,
		kind: app === "auth" ? "auth" : "api",
		...(app === "edge-self" ? { products: [...productsOf(config.vars?.PRODUCTS)] } : {}),
		worker: config.name,
		url: url.replace(/\/+$/, ""),
		...(app === "auth" && config.d1_databases?.[0]?.database_name
			? { database: config.d1_databases[0].database_name }
			: {}),
		...(container?.class_name && container.image
			? {
					container: {
						// As wrangler names a Durable Object's container application.
						application: `${config.name}-${container.class_name.toLowerCase()}`,
						image: container.image,
					},
				}
			: {}),
	};
}

/** The version `wrangler versions upload` made, from what it printed. */
export function uploadedVersion(output: string): string | null {
	return (
		/Worker Version ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(
			output,
		)?.[1] ?? null
	);
}

/** The version `wrangler deploy` made and deployed, from what it printed. */
export function deployedVersion(output: string): string | null {
	return (
		/Current Version ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(
			output,
		)?.[1] ?? null
	);
}

/** The version serving most of the traffic now, from `wrangler deployments status --json`. */
export function servingVersion(output: string): string | null {
	try {
		const deployment = JSON.parse(output.slice(output.indexOf("{"))) as {
			versions?: Array<{ version_id?: string; percentage?: number }>;
		};
		const versions = [...(deployment.versions ?? [])].sort(
			(a, b) => (b.percentage ?? 0) - (a.percentage ?? 0),
		);
		return versions[0]?.version_id ?? null;
	} catch {
		return null;
	}
}

/**
 * Whether an upload was refused for changing a Durable Object class, which a
 * version cannot: wrangler's own refusal (4.158, `versions upload`), or the
 * API's. Nothing looser: a config that binds Durable Objects names them in
 * whatever else wrangler prints, and an upload that failed for a network
 * error or a bad token was told to deploy directly, unchecked.
 */
export const changesObjectClasses = (output: string): boolean =>
	/pending Durable Object migration|Durable Object migrations must be applied with|change Durable Object class lifecycle cannot be uploaded/i.test(
		output,
	);

/**
 * Whether `wrangler deployments status` said the Worker has no deployment to
 * keep beside a new version: deployed never, or not there at all. Any other
 * failure to read one is not this.
 */
export const neverDeployed = (output: string): boolean =>
	/has no deployments|does not exist on your account|code: 10007/i.test(output);

/** Whether `wrangler d1 migrations list` found any waiting. */
export const migrationsWaiting = (output: string): boolean =>
	!/no migrations to apply/i.test(output);

/** The daily job's container application's image now, from `wrangler containers list --json`. */
export function runningImage(output: string, application: string): string | null {
	try {
		const apps = JSON.parse(output.slice(output.indexOf("["))) as Array<{
			name?: string;
			image?: string;
		}>;
		return apps.find((app) => app.name === application)?.image ?? null;
	} catch {
		return null;
	}
}

export interface Options {
	message?: string;
	apiToken?: string;
	waitMs: number;
	migrate: boolean;
	dryRun: boolean;
}

/** What the deploy runs commands and checks through: a shell's in the script, stand-ins in a test. */
export interface Io {
	/** Wrangler, in the app's directory: its exit code and everything it printed. */
	wrangler(dir: string, args: string[]): Promise<{ code: number; out: string }>;
	/** `scripts/check-daily-image.ts`. */
	dailyImage(): Promise<{ code: number; out: string }>;
	checks(options: QuickOptions): Promise<Check[]>;
	sleep(ms: number): Promise<void>;
	now(): number;
	log(line: string): void;
}

/** Deploys `target`: 0 where the new version serves and answers, else 1. */
export async function deploy(target: Target, options: Options, io: Io): Promise<number> {
	const { log } = io;
	const wrangler = async (args: string[]) => {
		log(`$ wrangler ${args.join(" ")}`);
		if (options.dryRun) return { code: 0, out: "" };
		const run = await io.wrangler(target.dir, args);
		if (run.out.trim()) log(run.out.trimEnd().replace(/^/gm, "  "));
		return run;
	};
	const stop = (why: string) => {
		log(`STOPPED: ${why}`);
		return 1;
	};
	const message = options.message ?? `scripts/deploy.ts ${target.app}`;
	// The version every request is sent to, before it serves; or the one expected to answer, once
	// it does: none named where the one serving could not be read, and whichever answers is checked.
	const checked = (version: string | null, sent: "override" | "serving", waitMs: number) =>
		untilPassing(
			() =>
				io.checks({
					kind: target.kind,
					products: target.products,
					url: target.url,
					...(options.apiToken ? { apiToken: options.apiToken } : {}),
					...(version === null
						? {}
						: sent === "override"
							? { override: { worker: target.worker, version } }
							: { expect: version }),
				}),
			{ waitMs, now: io.now, sleep: io.sleep, log },
		);

	if (target.app === "edge-self" && !options.dryRun) {
		const image = await io.dailyImage();
		if (image.code !== 0)
			return stop(`the daily job's image is older than its scripts:\n${image.out.trim()}`);
	}

	if (options.dryRun) log(`DRY RUN: nothing below is run.`);
	if (target.kind === "api" && !options.apiToken) {
		log(
			"No --api-token-file: the checks ask which version answers, and only what else needs no token. A token with `project:read` on every project will do.",
		);
	}
	const status = await wrangler(["deployments", "status", "--json"]);
	const current = options.dryRun ? "<current>" : servingVersion(status.out);
	// Not read is not none: wrangler signed out, or the API down, is no first deploy.
	if (!current && !neverDeployed(status.out)) {
		return stop(
			`${target.worker}'s deployment could not be read (wrangler exited ${status.code}): nothing was uploaded. Put that right and run this again; only a Worker never deployed needs \`deploy:direct\`.`,
		);
	}
	if (!current) {
		return stop(
			`${target.worker} has no deployment to keep beside the new version: its first deploy is \`pnpm --filter @plovent/${target.app} run deploy:direct\`.`,
		);
	}
	log(`serving now: ${current}`);

	if (target.database) {
		const waiting = await wrangler(["d1", "migrations", "list", target.database, "--remote"]);
		if (waiting.code !== 0) return stop(`its D1 migrations could not be listed`);
		if (!options.dryRun && migrationsWaiting(waiting.out)) {
			if (!options.migrate)
				return stop(
					"D1 migrations are waiting, which the new version needs: run again with --migrate to apply them first (they add, so the running version is unaffected)",
				);
			const applied = await wrangler(["d1", "migrations", "apply", target.database, "--remote"]);
			if (applied.code !== 0)
				return stop("a D1 migration failed; it was rolled back, and nothing is deployed");
		}
	}

	const upload = await wrangler(["versions", "upload", "--message", message]);
	const version = options.dryRun ? "<new>" : uploadedVersion(upload.out);
	if (upload.code !== 0 || !version) {
		if (changesObjectClasses(upload.out)) {
			return stop(
				"this version adds, renames or deletes a Durable Object class, which Cloudflare deploys only whole, with no rollback past it. " +
					`Deploy it alone: \`pnpm --filter @plovent/${target.app} run deploy:direct\`, then \`pnpm check:deployment --quick --url ${target.url}\`.`,
			);
		}
		return stop("the version was not uploaded");
	}
	log(`uploaded: ${version}`);

	const staged = await wrangler([
		"versions",
		"deploy",
		`${version}@0%`,
		`${current}@100%`,
		"--yes",
		"--message",
		`${message}: checking`,
	]);
	if (staged.code !== 0)
		return stop(`the new version could not join the deployment; ${current} serves as before`);

	log(`checking ${version}, every request sent to it, for up to ${options.waitMs / 1000} s:`);
	const before = options.dryRun
		? { ok: true, checks: [] }
		: await checked(version, "override", options.waitMs);
	if (before.checks.length > 0) log(report(before.checks));
	if (!before.ok) {
		await wrangler([
			"versions",
			"deploy",
			`${current}@100%`,
			"--yes",
			"--message",
			`${message}: failed its checks`,
		]);
		return stop(`${version} failed its checks and never served; ${current} serves alone again`);
	}

	const promoted = await wrangler([
		"versions",
		"deploy",
		`${version}@100%`,
		"--yes",
		"--message",
		message,
	]);
	if (promoted.code !== 0) {
		await wrangler([
			"versions",
			"deploy",
			`${current}@100%`,
			"--yes",
			"--message",
			`${message}: not deployed`,
		]);
		return stop(`${version} could not take the traffic; ${current} serves alone again`);
	}

	// What a version does not carry: the container, where its image changed, and the triggers.
	let rolledOut = false;
	// The version expected to answer from here on: the one uploaded; or, the container rolled
	// out, the one `wrangler deploy` made of the same code and deployed in its place.
	let serving: string | null = version;
	if (target.container && options.dryRun) {
		log(
			`$ wrangler deploy, if ${target.container.application} runs another image than the config's`,
		);
	} else if (target.container) {
		const listed = await wrangler(["containers", "list", "--json"]);
		const running = runningImage(listed.out, target.container.application);
		if (running === null) {
			log(
				`could not read ${target.container.application}'s image: deploy it with \`wrangler deploy\` if it changed`,
			);
		} else if (running !== target.container.image) {
			log(`the daily job's image changes: ${running ?? "?"} → ${target.container.image}`);
			const rollout = await wrangler(["deploy", "--message", `${message}: the daily job's image`]);
			if (rollout.code !== 0)
				log("the container was not rolled out: deploy it with `wrangler deploy`");
			rolledOut = rollout.code === 0;
			if (rolledOut) {
				serving =
					deployedVersion(rollout.out) ??
					servingVersion((await wrangler(["deployments", "status", "--json"])).out);
				log(
					serving
						? `the rollout deployed the same code as ${serving}, in ${version}'s place`
						: `the rollout deployed the same code as a version of its own, in ${version}'s place, which could not be read: whichever answers is checked`,
				);
			}
		}
	}
	if (!rolledOut) await wrangler(["triggers", "deploy"]);

	log("checking what now serves:");
	const after = options.dryRun
		? { ok: true, checks: [] }
		: await checked(serving, "serving", options.waitMs);
	if (after.checks.length > 0) log(report(after.checks));
	if (!after.ok) {
		await wrangler([
			"versions",
			"deploy",
			`${current}@100%`,
			"--yes",
			"--message",
			`${message}: rolled back`,
		]);
		if (rolledOut && target.container) {
			log(
				`${target.container.application} still runs ${target.container.image}, which ${current} was not deployed with: \`wrangler deploy\` from the commit that named its image puts that back.`,
			);
		}
		return stop(
			`${serving ?? "the version the rollout made"} failed its checks once it served, so ${current} serves again`,
		);
	}
	log(
		`${target.worker} serves ${serving ?? "the version the rollout made"}. To put ${current} back:`,
	);
	log(`  pnpm --filter @plovent/${target.app} exec wrangler rollback ${current} --message "<why>"`);
	return 0;
}

function option(name: string): string | undefined {
	const at = process.argv.indexOf(`--${name}`);
	return at >= 0 ? process.argv[at + 1] : undefined;
}

function main(): void {
	const app = process.argv[2] ?? "";
	const tokenFile = option("api-token-file");
	let target: Target;
	try {
		target = targetOf(app, readFileSync(`${ROOT}apps/${app}/wrangler.jsonc`, "utf8"));
	} catch (error) {
		console.error(
			`${error instanceof Error ? error.message : String(error)}\nusage: node --experimental-strip-types scripts/deploy.ts <edge-self|auth> [--api-token-file <file>] [--message <text>] [--wait <seconds>] [--migrate] [--dry-run]`,
		);
		process.exit(2);
	}
	const run = (command: string, args: string[], cwd: string) => {
		const done = spawnSync(command, args, {
			cwd,
			encoding: "utf8",
			env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
		});
		return Promise.resolve({
			code: done.status ?? 1,
			out: `${done.stdout ?? ""}${done.stderr ?? ""}`,
		});
	};
	void deploy(
		target,
		{
			...(option("message") ? { message: option("message") as string } : {}),
			...(tokenFile ? { apiToken: readFileSync(tokenFile, "utf8").trim() } : {}),
			waitMs: Number(option("wait") ?? 180) * 1000,
			migrate: process.argv.includes("--migrate"),
			dryRun: process.argv.includes("--dry-run"),
		},
		{
			wrangler: (dir, args) => run("pnpm", ["exec", "wrangler", ...args], `${ROOT}${dir}`),
			dailyImage: () =>
				run(
					"node",
					["--experimental-strip-types", "--no-warnings", "scripts/check-daily-image.ts"],
					ROOT,
				),
			checks: quickChecks,
			sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
			now: Date.now,
			log: (line) => console.log(line),
		},
	).then((code) => process.exit(code));
}

if (import.meta.main) main();
