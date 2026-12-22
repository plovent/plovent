/*
 * Builds the recordings pages' script and styles (player/) into the auth
 * Worker's own assets, dist/public/, which Cloudflare serves from the
 * Worker's origin (wrangler.jsonc's `assets`), never a CDN:
 *
 *   assets/recordings.js    one module importing nothing: the player, with
 *                           rrweb's Replayer, the recorder's release, and
 *                           fflate's gunzip bundled in
 *   assets/still.js         the still: one moment of a recording, drawn whole,
 *                           which the app lays a variant's heatmap over
 *   assets/preview.js       the preview: a recording's most telling moment,
 *                           small, which the app's lists play on hover
 *   assets/recordings.css   its styles, rrweb's first
 *   _headers                what every asset is served with
 *
 *   node scripts/build-player.mjs
 *
 * wrangler runs it before `wrangler dev` and `wrangler deploy` (the config's
 * `build`), and the tests' config before they start, so the assets are never
 * older than the player.
 */

import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = path.join(ROOT, "dist/public");

/** rrweb's npm package carries no licence file: its notice, and fflate's, ride in the bundle. */
const BANNER = `/*! Plovent's recording player (Apache-2.0). Bundles rrweb 2.1.6, MIT, (c) 2018 Contributors (https://github.com/rrweb-io/rrweb/graphs/contributors) and SmartX Inc., and fflate 0.8.3, MIT, (c) Arjun Barrett. */`;

/**
 * Asset responses: never sniffed as another type, and loaded by this
 * origin's own pages alone. Workers Static Assets reads the file's rules.
 */
const HEADERS = `/assets/*
  X-Content-Type-Options: nosniff
  Cross-Origin-Resource-Policy: same-origin
`;

export async function buildPlayer() {
	rmSync(PUBLIC, { recursive: true, force: true });
	await esbuild.build({
		absWorkingDir: ROOT,
		entryPoints: [
			{ in: "player/main.ts", out: "recordings" },
			{ in: "player/still.ts", out: "still" },
			{ in: "player/preview.ts", out: "preview" },
			{ in: "player/recordings.css", out: "recordings" },
		],
		outdir: path.join(PUBLIC, "assets"),
		bundle: true,
		format: "esm",
		minify: true,
		// Browsers a person watches from: `:has()`, `color-mix()` and module scripts.
		target: ["es2022", "chrome111", "firefox121", "safari16.4"],
		banner: { js: BANNER },
		legalComments: "eof",
		logLevel: "warning",
	});
	writeFileSync(path.join(PUBLIC, "_headers"), HEADERS);
	return PUBLIC;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await buildPlayer();
}
