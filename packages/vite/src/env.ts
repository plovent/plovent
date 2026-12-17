/**
 * The plugin's settings from the environment, read as `@plovent/cli` reads
 * a build's (`ploventEnv`), and whether development has the proxy secret.
 */

import { join } from "node:path";
import { type Env, readEnvFile } from "@plovent/cli";

export { type Env, parseDotenv, ploventEnv } from "@plovent/cli";

/**
 * Whether development has the site's Worker's proxy secret: in `env` (the
 * process and `.env` files), or in `.dev.vars`, where Wrangler keeps a
 * Worker's secrets for development. Never read beyond whether it is set.
 */
export function proxySecretSet(dir: string, env: Env): boolean {
	if (env.PLOVENT_PROXY_SECRET) return true;
	return Boolean(readEnvFile(join(dir, ".dev.vars")).PLOVENT_PROXY_SECRET);
}
