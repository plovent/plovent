// The mark's pictures, from lib/mark.ts: public/mark.png, 96 px, the wordmark's o until the
// worker draws and the tab's icon (96 is three times the o at its largest, and a multiple of
// 48, which Google Search asks of a favicon), copied to the dashboard's own public folder; and
// public/mark-512.webp, which the hero shows large until its canvas has drawn.
//
//   pnpm mark
//
// orb3d's `poster` draws them, its first frame, in a browser with no window: Playwright's
// Chromium, or the machine's Chrome where that isn't installed. Run it after changing the
// mark, and after every @orb3d/core bump.
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { markOrb } from "../src/lib/mark.ts";

const require = createRequire(import.meta.url);
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
// The package's entry is dist/index.js; its bin is beside dist.
const bin = join(require.resolve("@orb3d/core"), "../../bin/orb3d.mjs");
// The bin launches Chromium by Playwright's default; fall back as scripts/og.mjs does.
const { chromium } = createRequire(bin)("playwright");
const launch = chromium.launch.bind(chromium);
chromium.launch = (options = {}) =>
	launch(options).catch(() => launch({ ...options, channel: "chrome" }));

const folder = await mkdtemp(join(tmpdir(), "plovent-mark-"));
try {
	const config = join(folder, "mark.json");
	await writeFile(config, JSON.stringify(markOrb()));
	for (const [size, out] of [
		[96, "../public/mark.png"],
		[512, "../public/mark-512.webp"],
	]) {
		process.argv = [
			process.argv[0],
			bin,
			"poster",
			"--config",
			config,
			"--size",
			String(size),
			"--quality",
			"0.9",
			"--out",
			here(out),
		];
		// The bin runs on import, once a URL: a query makes each a new one.
		await import(`${pathToFileURL(bin).href}?size=${size}`);
	}
	await copyFile(here("../public/mark.png"), here("../../app/public/mark.png"));
} finally {
	await rm(folder, { recursive: true, force: true });
}
