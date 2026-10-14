/**
 * Refreshes the LLM price table from PostHog.
 *
 * `packages/ai-costs/src/providers/llm-costs.json` is PostHog's generated
 * snapshot of OpenRouter's catalog, copied byte for byte so that refreshing it
 * is a diff rather than a merge. Prices move — a provider reprices, a model
 * appears or is retired — and a stale table quietly prices a customer's
 * dashboard at last quarter's rates.
 *
 * So this fetches the file from PostHog at a commit or branch, says exactly
 * what changed, and writes it only when asked:
 *
 *   pnpm refresh-ai-costs                 # against PostHog's master, report only
 *   pnpm refresh-ai-costs --ref <sha>     # against a pinned commit
 *   pnpm refresh-ai-costs --write         # write the new table
 *
 * It exits 1 when the table has changed and `--write` was not given, so a
 * scheduled job can open a pull request on the diff. Nothing here reads
 * OpenRouter directly: PostHog's generator owns the provider-key
 * normalization, which is the part with all the special cases.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TABLE = join(ROOT, "packages/ai-costs/src/providers/llm-costs.json");

const PATH_IN_POSTHOG = "nodejs/src/ingestion/pipelines/ai/costs/providers/llm-costs.json";

interface Row {
	model: string;
	cost: Record<string, Record<string, number> | undefined>;
}

function arg(name: string): string | undefined {
	const index = process.argv.indexOf(`--${name}`);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

const ref = arg("ref") ?? "master";
const write = process.argv.includes("--write");

const url = `https://raw.githubusercontent.com/PostHog/posthog/${ref}/${PATH_IN_POSTHOG}`;
const response = await fetch(url);
if (!response.ok) {
	console.error(`PostHog answered ${response.status} for ${url}`);
	process.exit(2);
}
const fetched = await response.text();
const current = readFileSync(TABLE, "utf8");

if (fetched === current) {
	console.log(`Unchanged against PostHog@${ref}: ${rowsOf(current).length} models.`);
	process.exit(0);
}

const before = new Map(rowsOf(current).map((row) => [row.model, row]));
const after = new Map(rowsOf(fetched).map((row) => [row.model, row]));

const added = [...after.keys()].filter((model) => !before.has(model));
const removed = [...before.keys()].filter((model) => !after.has(model));
const repriced = [...after.keys()].filter(
	(model) =>
		before.has(model) && JSON.stringify(before.get(model)) !== JSON.stringify(after.get(model)),
);

console.log(`Against PostHog@${ref}:`);
console.log(`  ${added.length} added, ${removed.length} removed, ${repriced.length} repriced`);
for (const model of repriced.slice(0, 20)) {
	console.log(`  repriced  ${model}`);
	console.log(`    was ${JSON.stringify(before.get(model)?.cost.default)}`);
	console.log(`    now ${JSON.stringify(after.get(model)?.cost.default)}`);
}
if (repriced.length > 20) console.log(`  … and ${repriced.length - 20} more`);
for (const model of added.slice(0, 20)) console.log(`  added     ${model}`);
for (const model of removed.slice(0, 20)) console.log(`  removed   ${model}`);

if (!write) {
	console.log("\nRun again with --write to take it, and check the tests still pass.");
	process.exit(1);
}

writeFileSync(TABLE, fetched);
console.log(`\nWrote ${TABLE}. Run pnpm vitest run packages/ai-costs.`);

function rowsOf(text: string): Row[] {
	const parsed: unknown = JSON.parse(text);
	return Array.isArray(parsed) ? (parsed as Row[]) : [];
}
