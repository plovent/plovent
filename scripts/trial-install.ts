/**
 * Runs the installer behind "Sign in with Cloudflare" from here, against a
 * real account, with an API token in place of the person's sign-in: the
 * same steps, in the same order, as an install's Durable Object runs them
 * (apps/site/src/features/start/installer), reading a release built by
 * `pnpm release` from disk. For trying the installer before its OAuth
 * client exists; `--uninstall` removes what it made.
 *
 *   node --experimental-strip-types scripts/trial-install.ts \
 *     --token-file <file> --release dist/release/<version> [--name plovent-trial] [--location auto]
 *   node --experimental-strip-types scripts/trial-install.ts \
 *     --token-file <file> --release dist/release/<version> --uninstall [--delete-data]
 *
 * `--carry-on` goes on from a trial that stopped, as the site's Try again
 * does: without the check for room, which the trial's own tables now fill.
 * `--owner-link <email>` asks the new deployment, with its ADMIN_TOKEN, for
 * its first owner's account and one-time sign-in link, as the site's "Open
 * dashboard" does, and writes the link to `--owner-link-file` (mode 600),
 * never to the terminal: it signs in, once, within fifteen minutes.
 * `--send <n>` sends n events once installed; `--wait-rows <n>` then waits
 * until the events table holds at least n rows.
 *
 * The token file holds the token alone; it needs what an install's consent
 * asks for, Account API Tokens Write among it. The account is .env's
 * CLOUDFLARE_ACCOUNT_ID. Nothing secret is printed or written: what
 * Cloudflare shows once is held in memory and gone when it ends.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { preflight } from "../apps/site/src/features/start/cloudflare-api.ts";
import {
	advance,
	currentStep,
	installOf,
	newInstall,
} from "../apps/site/src/features/start/installer/engine.ts";
import type { Release, ReleaseStore } from "../apps/site/src/features/start/installer/release.ts";
import { rest } from "../apps/site/src/features/start/installer/rest.ts";
import { type Kept, nothingMade } from "../apps/site/src/features/start/installer/steps.ts";
import { uninstall } from "../apps/site/src/features/start/installer/uninstall.ts";
import { partsOf } from "../apps/site/src/features/start/install.ts";
import { LOCATIONS, type Location } from "../apps/site/src/features/start/journey.ts";

const option = (name: string) => {
	const at = process.argv.indexOf(`--${name}`);
	return at >= 0 ? process.argv[at + 1] : undefined;
};
const flag = (name: string) => process.argv.includes(`--${name}`);
const began = Date.now();
const elapsed = () => `${Math.round((Date.now() - began) / 1000)}s`;

function accountId() {
	const line = readFileSync(".env", "utf8")
		.split("\n")
		.find((one) => one.startsWith("CLOUDFLARE_ACCOUNT_ID="));
	const id = line?.slice("CLOUDFLARE_ACCOUNT_ID=".length).replaceAll(/^"|"$/gu, "").trim();
	if (!id) throw new Error(".env has no CLOUDFLARE_ACCOUNT_ID");
	return id;
}

async function main() {
	const tokenFile = option("token-file");
	const releaseDir = option("release");
	if (!tokenFile || !releaseDir) throw new Error("--token-file and --release are needed");
	const token = readFileSync(tokenFile, "utf8").trim();
	const name = option("name") ?? "plovent-trial";
	const location = (LOCATIONS.find((one) => one.id === option("location"))?.id ??
		"auto") as Location;
	const store: ReleaseStore = {
		release: async () =>
			JSON.parse(readFileSync(join(releaseDir, "release.json"), "utf8")) as Release,
		file: async (key) => new Blob([readFileSync(join(releaseDir, key))]),
	};
	const release = await store.release();
	// Each refusal said, as Cloudflare put it: what to make the installer expect.
	const said: typeof fetch = async (input, init) => {
		const response = await fetch(input, init);
		if (!response.ok) {
			const body = (await response
				.clone()
				.json()
				.catch(() => null)) as { errors?: { code: number; message: string }[] } | null;
			const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
			console.log(
				`  ${elapsed()} ${init?.method ?? "GET"} ${path.replace(/^.*\/accounts\/[^/]+/u, "")}: ${response.status} ${JSON.stringify(body?.errors ?? [])}`,
			);
		}
		return response;
	};
	const api = rest(token, accountId(), said);

	if (flag("uninstall")) {
		const removed = await uninstall(api, {
			name,
			tables: release.tables,
			data: flag("delete-data"),
		});
		for (const what of removed) console.log(`removed ${what}`);
		console.log(removed.length ? `uninstalled ${name}` : `nothing of ${name} left to remove`);
		return;
	}

	if (!flag("carry-on")) await preflight(api, name, release);
	const state = newInstall({
		id: "trial",
		accountId: api.accountId,
		name,
		location,
		release: releaseDir,
		made: nothingMade(),
		now: Date.now(),
	});
	const kept: Kept = {};
	let shown = "";
	for (;;) {
		const next = await advance(
			state,
			{
				api,
				install: { id: state.id, name, location },
				release,
				store,
				kept,
				mayMakeTokens: true,
				save: async () => {},
				fetch,
			},
			Date.now,
		);
		const now = installOf(state)
			.steps.map((step) => `${step.id}:${step.state}${step.error ? ` (${step.error})` : ""}`)
			.join("  ");
		if (now !== shown) console.log(`${elapsed()} ${now}`);
		shown = now;
		if (next === null) break;
		await new Promise((resolve) => setTimeout(resolve, Math.max(0, next - Date.now())));
	}
	const stopped = currentStep(state);
	const install = installOf(state);
	console.log(
		stopped
			? `stopped at ${stopped}: ${state.steps[stopped].error ?? state.steps[stopped].state}`
			: `installed ${name}: ${install.url}\n  tables: ${install.steps.find((step) => step.id === "tables")?.detail}`,
	);
	if (stopped) {
		process.exitCode = 1;
		return;
	}
	const owner = option("owner-link");
	if (owner) {
		const file = option("owner-link-file");
		const admin = kept.secrets?.ADMIN_TOKEN;
		if (!file) throw new Error("--owner-link needs --owner-link-file");
		if (!admin) throw new Error("the install kept no ADMIN_TOKEN to ask with");
		const origin = new URL(install.dashboard ?? install.url).origin;
		const response = await fetch(`${origin}/api/auth/owner-link`, {
			method: "POST",
			headers: { "content-type": "application/json", origin },
			body: JSON.stringify({ token: admin, email: owner, name: owner }),
		});
		const body = (await response.json().catch(() => null)) as {
			url?: string;
			message?: string;
		} | null;
		if (!response.ok || !body?.url) {
			throw new Error(`no owner link: ${response.status} ${body?.message ?? ""}`);
		}
		writeFileSync(file, `${body.url}\n`, { mode: 0o600 });
		console.log(`${elapsed()} the owner's link is in ${file}, good for fifteen minutes`);
	}
	const sending = Number(option("send") ?? 0);
	if (sending > 0) {
		const response = await fetch(`${install.url}/posthog/batch/`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				api_key: kept.projectToken,
				batch: Array.from({ length: sending }, (_, i) => ({
					event: "trial",
					distinct_id: `trial-${i}`,
					properties: { at: Date.now() },
				})),
			}),
		});
		console.log(`${elapsed()} sent ${sending} events: ${response.status}`);
	}
	const rows = Number(option("wait-rows") ?? 0);
	if (rows > 0) {
		const events = release.tables.find((table) => table.table === "events");
		if (!events || !kept.tablesToken) return;
		// Counted by R2 SQL: after a reinstall carries a table on, its sink's snapshot
		// summaries count only the rows it wrote.
		const sql = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${api.accountId}/r2-sql/query/${partsOf(name).bucket}`;
		for (let shown = ""; ;) {
			const answer = (await (
				await fetch(sql, {
					method: "POST",
					headers: {
						authorization: `Bearer ${kept.tablesToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						query: `SELECT COUNT(*) AS n FROM ${events.namespace}.${events.table}`,
					}),
				})
			).json()) as { success?: boolean; result?: { rows?: { n: number }[] } };
			const total = Number(answer.result?.rows?.[0]?.n ?? 0);
			const said = answer.success ? `events holds ${total} rows` : "no events table yet";
			if (said !== shown) console.log(`${elapsed()} ${said}`);
			shown = said;
			if (total >= rows) break;
			if (Date.now() - began > 15 * 60_000) throw new Error(`${said} after fifteen minutes`);
			await new Promise((resolve) => setTimeout(resolve, 15_000));
		}
	}
}

await main();
