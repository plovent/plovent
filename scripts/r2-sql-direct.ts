/**
 * R2 SQL, asked directly, for the scripts that check a deployment against it:
 * `check-r2-sql.ts` and `check-deployment.ts`. Reads its token from a file,
 * and prints no secret.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** `--name value` from the command line, or the usage and exit. */
export function option(name: string, usage: string): string {
	const at = process.argv.indexOf(`--${name}`);
	const value = at >= 0 ? process.argv[at + 1] : undefined;
	if (!value) {
		console.error(`usage: ${usage}\nmissing --${name}`);
		process.exit(2);
	}
	return value;
}

/** Whether `--name` was given. */
export function flag(name: string): boolean {
	return process.argv.includes(`--${name}`);
}

export function accountId(): string {
	if (process.env.CLOUDFLARE_ACCOUNT_ID) return process.env.CLOUDFLARE_ACCOUNT_ID;
	const file = join(ROOT, ".env");
	if (existsSync(file)) {
		for (const line of readFileSync(file, "utf8").split("\n")) {
			const [key, ...rest] = line.split("=");
			if (key?.trim() === "CLOUDFLARE_ACCOUNT_ID") return rest.join("=").trim();
		}
	}
	console.error("CLOUDFLARE_ACCOUNT_ID is not set, in the environment or .env");
	process.exit(2);
}

export interface Answer {
	ok: boolean;
	/** The answer as it came. */
	text: string;
	error: string;
	schema: Array<{ name: string }>;
	rows: Array<Record<string, unknown>>;
	bytes: number;
}

/** A function that asks R2 SQL a query over one bucket's catalog. */
export function r2sql(bucket: string, tokenFile: string): (sql: string) => Promise<Answer> {
	const token = readFileSync(tokenFile, "utf8").trim();
	const url = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${accountId()}/r2-sql/query/${bucket}`;
	return async (sql) => {
		const response = await fetch(url, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ query: sql }),
		});
		const text = await response.text();
		let body: {
			success?: boolean;
			errors?: Array<{ message?: string }>;
			result?: {
				schema?: Array<{ name: string }>;
				rows?: Array<Record<string, unknown>>;
				metrics?: { bytes_scanned?: number };
			};
		} = {};
		try {
			body = JSON.parse(text);
		} catch {
			// Not JSON: its text is the error.
		}
		return {
			ok: body.success === true,
			text,
			error: body.errors?.map((e) => e.message ?? "").join("; ") ?? text.slice(0, 200),
			schema: body.result?.schema ?? [],
			rows: body.result?.rows ?? [],
			bytes: body.result?.metrics?.bytes_scanned ?? 0,
		};
	};
}
