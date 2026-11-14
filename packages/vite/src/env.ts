/**
 * The plugin's settings from the environment: `PLOVENT_*` from the process,
 * else from the project's `.env` files, in the order Vite reads them
 * (`.env`, `.env.local`, `.env.[mode]`, `.env.[mode].local`, later first),
 * the process's winning, as with Vite's own variables. Only `PLOVENT_*` is
 * read; nothing here reaches the bundle.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Env = Record<string, string | undefined>;

const PREFIX = "PLOVENT_";

/** `KEY=value` lines: comments, `export`, and single, double or no quotes. */
export function parseDotenv(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const raw of text.split(/\r?\n/u)) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) continue;
		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
		if (!match) continue;
		let value = (match[2] as string).trim();
		const quote = value[0];
		if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) {
			value = value.slice(1, -1);
			if (quote === '"') value = value.replaceAll("\\n", "\n");
		} else {
			const comment = value.search(/\s#/u);
			if (comment !== -1) value = value.slice(0, comment).trim();
		}
		out[match[1] as string] = value;
	}
	return out;
}

function readEnvFile(path: string): Record<string, string> {
	try {
		return parseDotenv(readFileSync(path, "utf8"));
	} catch {
		return {};
	}
}

/**
 * Whether development has the site's Worker's proxy secret: in `env` (the
 * process and `.env` files), or in `.dev.vars`, where Wrangler keeps a
 * Worker's secrets for development. Never read beyond whether it is set.
 */
export function proxySecretSet(dir: string, env: Env): boolean {
	if (env.PLOVENT_PROXY_SECRET) return true;
	return Boolean(readEnvFile(join(dir, ".dev.vars")).PLOVENT_PROXY_SECRET);
}

/** `PLOVENT_*` for a build of `mode` from `dir`, the process's taking precedence. */
export function ploventEnv(dir: string, mode: string, processEnv: Env = process.env): Env {
	const files = [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`];
	const merged: Env = {};
	for (const file of files) {
		for (const [key, value] of Object.entries(readEnvFile(join(dir, file)))) {
			if (key.startsWith(PREFIX)) merged[key] = value;
		}
	}
	for (const [key, value] of Object.entries(processEnv)) {
		if (key.startsWith(PREFIX) && value !== undefined) merged[key] = value;
	}
	// git and CI variables the release reads, from the process only.
	for (const key of [
		"GITHUB_ACTIONS",
		"GITHUB_SHA",
		"GITHUB_REF_NAME",
		"GITHUB_REPOSITORY",
		"GITHUB_SERVER_URL",
		"VERCEL",
		"VERCEL_GIT_COMMIT_SHA",
		"VERCEL_GIT_COMMIT_REF",
		"VERCEL_GIT_REPO_SLUG",
		"VERCEL_GIT_REPO_OWNER",
		"VERCEL_GIT_PROVIDER",
		"WORKERS_CI_COMMIT_SHA",
		"WORKERS_CI_BRANCH",
		"CF_PAGES_COMMIT_SHA",
		"CF_PAGES_BRANCH",
		// And those a build's environment is read from, for its code references (§5.54).
		"CI",
		"GITHUB_EVENT_NAME",
		"VERCEL_ENV",
		"NETLIFY",
		"CONTEXT",
		"CF_PAGES",
		"WORKERS_CI",
		"GITLAB_CI",
		"CI_COMMIT_BRANCH",
		"CI_DEFAULT_BRANCH",
		"CI_PIPELINE_SOURCE",
		"STORYBOOK",
	]) {
		if (processEnv[key] !== undefined) merged[key] = processEnv[key];
	}
	return merged;
}
