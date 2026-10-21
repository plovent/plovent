/**
 * Starts the dogfood deployment and keeps it up until Ctrl-C, to point an
 * agent or a person at by hand: `pnpm dogfood:serve [--port N] [--token-file
 * PATH]`. It prints the MCP endpoint, and writes the agent's token to a file
 * only its owner reads (mode 0600), never to the terminal.
 */

import { chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { startDeployment } from "./deployment.ts";
import { placeholders } from "./world.ts";

const { values } = parseArgs({
	options: {
		port: { type: "string" },
		"token-file": { type: "string" },
	},
});

const started = Date.now();
const deployment = await startDeployment(values.port ? { port: Number(values.port) } : {});
const tokenFile = values["token-file"] ?? join(tmpdir(), "plovent-dogfood.token");
// Its owner's alone before the token is in it, a file already there among them.
writeFileSync(tokenFile, "", { mode: 0o600 });
chmodSync(tokenFile, 0o600);
writeFileSync(tokenFile, `${deployment.token}\n`);

const dates = placeholders(deployment.now);
console.log(`plovent dogfood deployment, up in ${Date.now() - started} ms`);
console.log(`  MCP:    ${deployment.mcpUrl}`);
console.log(`  API:    ${deployment.url}/v0`);
console.log(`  token:  written to ${tokenFile} (the agent template's; send it as a bearer token)`);
console.log(`  dates:  today ${dates.today}, signups dropped ${dates.drop_day}`);
console.log("Ctrl-C stops it; nothing it holds outlives it.");

const stop = async () => {
	await deployment.close();
	process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
