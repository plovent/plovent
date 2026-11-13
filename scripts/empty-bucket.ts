/**
 * Empties an R2 bucket so it can be deleted.
 *
 * R2 refuses to delete a bucket that holds anything, and wrangler cannot list
 * a bucket's objects, let alone delete them in bulk: `r2 object delete` takes
 * one key you already know. The R2 REST API can do both, with a Cloudflare API
 * token that may write R2. `infra/teardown.sh` runs this before deleting the
 * bucket; it prints counts, never the token.
 *
 *   CLOUDFLARE_API_TOKEN=... node --experimental-strip-types scripts/empty-bucket.ts <account> <bucket> \
 *     [--confirmed <bucket>] [--bound]
 *
 * The token is read from `CLOUDFLARE_API_TOKEN`, as wrangler reads it.
 *
 * It deletes nothing on a guess, as `infra/teardown.sh` does not (`confirmBucket`,
 * which `scripts/drop-catalog.ts` asks too):
 * - It refuses a bucket a Worker config in this repository binds (each app's
 *   `wrangler.jsonc` under `apps/` and `commercial/`), and such a
 *   bucket's backup: what a config binds, a deployment runs on. `--bound` says
 *   it is that deployment's on purpose.
 * - It names the account and the bucket, then deletes only once the bucket's
 *   name is typed. `--confirmed <bucket>` says it was typed already, which is
 *   how `infra/teardown.sh`, having asked, runs this unasked.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** A bucket's name as R2 takes one, and as `infra/teardown.sh` checks it: nothing a pattern reads as its own. */
const BUCKET = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The Worker configs in this repository, by path: what they bind, a deployment runs on. */
export function localConfigs(root: string = ROOT): Record<string, string> {
	const configs: Record<string, string> = {};
	for (const group of ["apps", "commercial"]) {
		const dir = join(root, group);
		if (!existsSync(dir)) continue;
		for (const app of readdirSync(dir)) {
			const path = join(dir, app, "wrangler.jsonc");
			if (existsSync(path)) configs[`${group}/${app}/wrangler.jsonc`] = readFileSync(path, "utf8");
		}
	}
	return configs;
}

/**
 * The configs that bind `bucket`, as a bucket or as R2 SQL's, or whose
 * bucket it is the backup of (`<bucket>-backup`), whether or not they bind
 * the backup yet: `infra/teardown.sh`'s own reading of them.
 */
export function boundBy(bucket: string, configs: Record<string, string>): string[] {
	if (!BUCKET.test(bucket)) throw new Error(`${bucket} is not a bucket's name`);
	const names = [bucket, ...(bucket.endsWith("-backup") ? [bucket.slice(0, -7)] : [])];
	const binds = names.map(
		(name) => new RegExp(`"(bucket_name|R2_SQL_BUCKET)"\\s*:\\s*"${name}"`, "u"),
	);
	return Object.entries(configs)
		.filter(([, text]) => binds.some((bind) => bind.test(text)))
		.map(([path]) => path)
		.sort();
}

/** What a confirmation asks and says through: a terminal's in the scripts, stand-ins in a test. */
export interface Asking {
	configs: Record<string, string>;
	/** A line typed in answer to `prompt`; empty where nobody is there to type one. */
	ask(prompt: string): Promise<string>;
	say(line: string): void;
}

/**
 * Whether to go on with `what`, which destroys what `bucket` holds: never
 * for a bucket a config here binds, unless `--bound` is given; and only once
 * the bucket's name is typed, or `--confirmed <bucket>` says it was.
 */
export async function confirmBucket(
	what: string,
	account: string,
	bucket: string,
	argv: readonly string[],
	io: Asking,
): Promise<boolean> {
	const by = boundBy(bucket, io.configs);
	if (by.length > 0 && !argv.includes("--bound")) {
		io.say(
			`REFUSED: the bucket ${bucket} is bound by ${by.join(", ")}, or is the backup of one that is, so a deployment runs on it. ` +
				"Take it out of that config first, or say --bound where it is that deployment's on purpose.",
		);
		return false;
	}
	const at = argv.indexOf("--confirmed");
	if (at >= 0) {
		if (argv[at + 1] === bucket) return true;
		io.say(`REFUSED: --confirmed names ${argv[at + 1] ?? "no bucket"}, not ${bucket}.`);
		return false;
	}
	const typed = await io.ask(
		`This will ${what} the bucket ${bucket} of account ${account}. Type the bucket's name, ${bucket}, to go on: `,
	);
	if (typed.trim() === bucket) return true;
	io.say("Nothing deleted.");
	return false;
}

/** `confirmBucket` at a terminal, with this repository's configs: the scripts' own. */
export async function confirmAtTerminal(
	what: string,
	account: string,
	bucket: string,
	argv: readonly string[] = process.argv.slice(2),
): Promise<boolean> {
	return confirmBucket(what, account, bucket, argv, {
		configs: localConfigs(),
		ask: async (prompt) => {
			const lines = createInterface({ input: process.stdin, output: process.stdout });
			try {
				return await lines.question(prompt);
			} catch {
				// Nobody there to type: the input ended.
				return "";
			} finally {
				lines.close();
			}
		},
		say: (line) => console.error(line),
	});
}

interface Page {
	success: boolean;
	errors?: Array<{ message?: string }>;
	result?: Array<{ key: string }>;
	result_info?: { cursor?: string; is_truncated?: boolean };
}

async function main(): Promise<void> {
	const [account, bucket] = process.argv.slice(2);
	const token = process.env.CLOUDFLARE_API_TOKEN;
	if (!account || !bucket || !token) {
		console.error(
			"usage: CLOUDFLARE_API_TOKEN=... empty-bucket.ts <account> <bucket> [--confirmed <bucket>] [--bound]",
		);
		process.exit(2);
	}
	if (!(await confirmAtTerminal("delete every object in", account, bucket))) process.exit(1);

	const base = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}/objects`;
	const headers = { authorization: `Bearer ${token}` };

	async function list(): Promise<string[]> {
		const keys: string[] = [];
		let cursor = "";
		do {
			const url = `${base}?per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
			const page = (await (await fetch(url, { headers })).json()) as Page;
			if (!page.success)
				throw new Error(`listing ${bucket}: ${page.errors?.map((e) => e.message).join("; ")}`);
			for (const object of page.result ?? []) keys.push(object.key);
			cursor = page.result_info?.is_truncated ? (page.result_info.cursor ?? "") : "";
		} while (cursor);
		return keys;
	}

	async function remove(key: string): Promise<void> {
		const response = await fetch(`${base}/${encodeURIComponent(key)}`, {
			method: "DELETE",
			headers,
		});
		if (!response.ok && response.status !== 404) {
			throw new Error(`deleting an object from ${bucket}: HTTP ${response.status}`);
		}
	}

	// Nothing writes to the bucket by now, so one pass should do; a second
	// listing says whether it did rather than assuming it.
	let deleted = 0;
	for (let pass = 0; pass < 3; pass++) {
		const keys = await list();
		if (keys.length === 0) break;
		for (let i = 0; i < keys.length; i += 16) {
			await Promise.all(keys.slice(i, i + 16).map(remove));
		}
		deleted += keys.length;
	}
	const left = (await list()).length;
	console.log(`    ${deleted} objects deleted from ${bucket}; ${left} left`);
	process.exit(left === 0 ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
