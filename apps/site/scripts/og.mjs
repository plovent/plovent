// The picture a link to the site unfurls with: the wordmark and one line,
// 1200 by 630, written to public/og.png. `pnpm og` draws it again; change
// LINE here when the site's line changes.
//
// Drawn in a browser so the type is the site's own: Playwright's Chromium,
// or the machine's Chrome where that isn't installed.

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

import { chromium } from "playwright";

import { HEIGHT, LETTERS, ORB, VIEWBOX, WIDTH } from "../src/components/wordmark.gen.ts";

const LINE = "Growth, analytics, and self-improving Cloudflare sites.";
// Set with hyphens that hold a word together: "self-" never ends a line.

const require = createRequire(import.meta.url);
const here = (path) => new URL(path, import.meta.url);
const dataUrl = async (file, type) =>
	`data:${type};base64,${(await readFile(file)).toString("base64")}`;

const font = await dataUrl(
	require.resolve("@fontsource-variable/inter-tight/files/inter-tight-latin-wght-normal.woff2"),
	"font/woff2",
);
const mark = await dataUrl(here("../public/mark.png"), "image/png");
const { cx, cy, r } = ORB;

const html = `<!doctype html>
<meta charset="utf-8">
<style>
	@font-face { font-family: "Inter Tight"; src: url(${font}) format("woff2"); font-weight: 100 900; }
	html, body { margin: 0; }
	body {
		width: 1200px; height: 630px; box-sizing: border-box; padding: 88px 96px;
		display: flex; flex-direction: column; justify-content: space-between;
		font-family: "Inter Tight", sans-serif; color: #fffbf5;
		background:
			radial-gradient(900px 520px at 88% 112%, rgb(255 94 31 / 0.42), transparent 70%),
			radial-gradient(700px 420px at 100% 100%, rgb(255 138 61 / 0.28), transparent 72%),
			#151414;
	}
	svg { font-size: 132px; overflow: visible; display: block; }
	p { margin: 0; max-width: 880px; font-size: 54px; line-height: 1.12; font-weight: 560; letter-spacing: -0.02em; text-wrap: balance; }
	small { display: block; margin-top: 22px; font-size: 28px; font-weight: 500; color: #c9bdb8; }
</style>
<svg viewBox="${VIEWBOX}" width="${WIDTH}" height="${HEIGHT}">
	<path d="${LETTERS}" fill="currentColor"/>
	<circle cx="${cx}" cy="${cy}" r="${r}" fill="#ff8a3d"/>
	<image href="${mark}" x="${cx - r}" y="${cy - r}" width="${2 * r}" height="${2 * r}"/>
</svg>
<div>
	<p>${LINE.replaceAll("-", "\u2011")}</p>
	<small>plovent.com</small>
</div>`;

const browser = await chromium.launch().catch(() => chromium.launch({ channel: "chrome" }));
try {
	const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
	await page.setContent(html);
	await page.evaluate(() => document.fonts.ready);
	await page.screenshot({ path: here("../public/og.png").pathname, type: "png" });
} finally {
	await browser.close();
}
console.log("public/og.png");
