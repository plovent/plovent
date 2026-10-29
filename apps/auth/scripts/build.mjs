/*
 * Builds the auth Worker's assets, dist/public/: the recordings player
 * (`build-player.mjs`) under assets/, and the app (`apps/app`), built by
 * Vite and copied in at the root, its files under _app/.
 *
 *   node scripts/build.mjs
 *
 * wrangler runs it before `wrangler dev` and `wrangler deploy` (the config's
 * `build`), and so before `pnpm release` reads this Worker's files.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildPlayer } from "./build-player.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = path.resolve(ROOT, "../app");

/** The app's files: named by their hash, so kept as long as a browser will. */
const HEADERS = `/_app/*
  X-Content-Type-Options: nosniff
  Cross-Origin-Resource-Policy: same-origin
  Cache-Control: public, max-age=31536000, immutable
`;

const PUBLIC = await buildPlayer();
execFileSync("pnpm", ["exec", "vite", "build", "--logLevel", "warn"], {
	cwd: APP,
	stdio: "inherit",
});
// The player's files and the app's never share a name.
if (existsSync(path.join(APP, "dist/assets"))) throw new Error("the app built files under assets/");
cpSync(path.join(APP, "dist"), PUBLIC, { recursive: true });
appendFileSync(path.join(PUBLIC, "_headers"), HEADERS);
