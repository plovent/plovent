// The README's pictures, taken from the site itself so they are what a visitor
// sees: the wordmark, the button that starts an install, the dashboard in the
// hero, the price comparison, and the diagram of what an install makes; and
// one drawn here in the site's type, the loop. Each
// is written twice to docs/images, for a light page and a dark one, with
// nothing behind it, so GitHub's own page shows through.
//
// It needs the site's dev server, walking the stand-in Cloudflare (no account
// is signed in to, nothing is installed):
//
//   CLOUDFLARE_INCLUDE_PROCESS_ENV=true FAKE_CLOUDFLARE=1 pnpm dev --port 4391
//   pnpm readme-art [--url http://localhost:4391]
//   pnpm readme-art --drawn            only the wordmark and the loop, which need no server
//
// Run it again when the prices, the diagram or the button change (the
// dashboard's counts tick, so its picture differs every time). Nothing but
// the dev server is asked: every other request is refused, capture included.

import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";

import { chromium } from "playwright";

import { HEIGHT, LETTERS, ORB, VIEWBOX, WIDTH } from "../src/components/wordmark.gen.ts";

const flag = process.argv.indexOf("--url");
const origin = (flag === -1 ? "http://localhost:4391" : process.argv[flag + 1]).replace(/\/$/u, "");
/** Only what is drawn here: the wordmark and the loop. */
const drawnOnly = process.argv.includes("--drawn");
const here = (path) => new URL(path, import.meta.url);
const out = here("../../../docs/images/");
await mkdir(out, { recursive: true });

/** The button's words in the README: the site's says "Sign in with Cloudflare". */
const DEPLOY = "Deploy Plovent to your Cloudflare account";

/** The ink the wordmark's letters take on GitHub's light page and its dark one. */
const INK = { light: "#151414", dark: "#fffbf5" };

/** The loop's four steps, and what each is in a few words. */
const LOOP = [
	["👀", "Observe", "what visitors do"],
	["🔎", "Diagnose", "where it goes wrong"],
	["🚀", "Act", "ship it behind a flag"],
	["✅", "Prove", "measure what it did"],
];
/** The loop's colours on each page: its words, the quieter ones, a step's edge and its fill. */
const LOOP_TONES = {
	light: { ink: "#151414", muted: "#6b6460", line: "#d9d2cc", fill: "#faf7f4" },
	dark: { ink: "#fffbf5", muted: "#a39a94", line: "#3a3533", fill: "#1c1a19" },
};
const ACCENT = "#ff5e1f";

/** The loop: four steps in a row, and the way back from the last to the first. */
const loopHtml = (theme, font) => {
	const tone = LOOP_TONES[theme];
	const steps = LOOP.map(
		([emoji, name, what]) =>
			`<div class="step"><b>${emoji} ${name}</b><small>${what}</small></div>`,
	).join('<span class="arrow">→</span>');
	return `<!doctype html><meta charset="utf-8">
		<style>
			@font-face { font-family: "Inter Tight"; src: url(${font}) format("woff2"); font-weight: 100 900; }
			html, body { margin: 0; background: transparent; }
			main { width: 760px; padding: 8px; font-family: "Inter Tight", sans-serif; color: ${tone.ink}; }
			.row { display: flex; align-items: stretch; justify-content: space-between; }
			.step { box-sizing: border-box; width: 160px; padding: 14px 10px; border: 1.5px solid ${tone.line}; border-radius: 12px; background: ${tone.fill}; text-align: center; }
			b { display: block; font-size: 19px; font-weight: 600; letter-spacing: -0.01em; }
			small { display: block; margin-top: 4px; font-size: 13px; white-space: nowrap; color: ${tone.muted}; }
			.arrow { align-self: center; font-size: 22px; color: ${ACCENT}; }
			svg { display: block; }
		</style>
		<main>
			<div class="row">${steps}</div>
			<svg width="760" height="44" viewBox="0 0 760 44" fill="none">
				<path d="M680 2V22Q680 34 668 34H92Q80 34 80 22V10" stroke="${ACCENT}" stroke-width="1.5" stroke-dasharray="4 4"/>
				<path d="M74 14L80 5L86 14" stroke="${ACCENT}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
			</svg>
		</main>`;
};

/**
 * What a picture has no use for: the weather behind the page and its veil,
 * the bar across the top, and the toasts of the page's own events (which say
 * where this machine is).
 */
const STILL = `
	html, body { background: transparent !important; }
	.weather-hero, .hero-veil::before, .hero-veil::after, .hero-veil-centre::before, .frame-foot { display: none !important; }
	header.nav-glass, .toast { display: none !important; }
	.enter, .enter-materialize { animation: none !important; opacity: 1 !important; filter: none !important; transform: none !important; }
	.reveal > * { opacity: 1 !important; translate: none !important; transition: none !important; }
`;

const written = [];
const save = async (target, name, theme) => {
	const file = `${name}-${theme}.png`;
	await target.screenshot({ path: new URL(file, out).pathname, type: "png", omitBackground: true });
	written.push(`docs/images/${file}`);
};
/** A picture of all an element draws, what runs past its own box included. */
const saveAll = async (page, selector, name, theme) => {
	const clip = await page.evaluate((selector) => {
		const root = document.querySelector(selector);
		let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
		for (const element of [root, ...root.querySelectorAll("*")]) {
			const box = element.getBoundingClientRect();
			if (box.width === 0 || box.height === 0) continue;
			left = Math.min(left, box.left);
			top = Math.min(top, box.top);
			right = Math.max(right, box.right);
			bottom = Math.max(bottom, box.bottom);
		}
		const pad = 8;
		return {
			x: Math.max(0, left + scrollX - pad),
			y: Math.max(0, top + scrollY - pad),
			width: right - left + pad * 2,
			height: bottom - top + pad * 2,
		};
	}, selector);
	const file = `${name}-${theme}.png`;
	await page.screenshot({
		path: new URL(file, out).pathname,
		type: "png",
		omitBackground: true,
		fullPage: true,
		clip,
	});
	written.push(`docs/images/${file}`);
};

const font = `data:font/woff2;base64,${(
	await readFile(
		createRequire(import.meta.url).resolve(
			"@fontsource-variable/inter-tight/files/inter-tight-latin-wght-normal.woff2",
		),
	)
).toString("base64")}`;

const browser = await chromium.launch().catch(() => chromium.launch({ channel: "chrome" }));
try {
	for (const theme of ["light", "dark"]) {
		const context = await browser.newContext({
			viewport: { width: 1180, height: 1000 },
			deviceScaleFactor: 2,
			colorScheme: theme,
			reducedMotion: "reduce",
		});
		// Only the dev server answers, and not its capture path: a picture is not a visit.
		await context.route(
			(url) => url.origin !== origin || url.pathname.startsWith("/_p"),
			(route) => route.abort(),
		);
		const page = await context.newPage();

		// The wordmark, drawn as the unfurl picture draws it (og.mjs).
		const mark = `data:image/png;base64,${(await readFile(here("../public/mark.png"))).toString("base64")}`;
		const { cx, cy, r } = ORB;
		await page.setContent(`<!doctype html><meta charset="utf-8">
			<style>html, body { margin: 0; background: transparent; } svg { display: block; font-size: 112px; color: ${INK[theme]}; overflow: visible; margin: 12px; }</style>
			<svg viewBox="${VIEWBOX}" width="${WIDTH}" height="${HEIGHT}">
				<path d="${LETTERS}" fill="currentColor"/>
				<circle cx="${cx}" cy="${cy}" r="${r}" fill="#ff8a3d"/>
				<image href="${mark}" x="${cx - r}" y="${cy - r}" width="${2 * r}" height="${2 * r}"/>
			</svg>`);
		await save(page.locator("svg"), "wordmark", theme);

		await page.setContent(loopHtml(theme, font));
		await page.evaluate(() => document.fonts.ready);
		await save(page.locator("main"), "loop", theme);
		if (drawnOnly) {
			await context.close();
			continue;
		}

		// The landing page: its sign-in button under the README's words, the hero's dashboard, the prices.
		await page.goto(`${origin}/`, { waitUntil: "networkidle" });
		await page.addStyleTag({ content: STILL });
		await page.evaluate(() => document.fonts.ready);
		const button = page.locator('a[href="/auth/cloudflare"]').first();
		await button.evaluate((link, words) => {
			for (const node of link.childNodes)
				if (node.nodeType === Node.TEXT_NODE) node.textContent = "";
			link.append(words);
		}, DEPLOY);
		await save(button, "deploy", theme);

		await save(page.locator(".hero-product").first(), "dashboard", theme);

		const prices = page.locator("#cost .frame").first();
		await prices.scrollIntoViewIfNeeded();
		// The rest of the products are a click away on the site, and no click works in a picture.
		await prices.locator('[aria-controls="more-products"]').evaluate((more) => {
			(more.parentElement ?? more).style.display = "none";
		});
		await save(prices, "prices", theme);

		// What an install makes: the stand-in's first account, which has no deployment yet.
		await page.goto(`${origin}/start`, { waitUntil: "networkidle" });
		await page.locator('a[href="/auth/cloudflare"]').first().click();
		await page.waitForURL(/\/start/u);
		await page.goto(`${origin}/start/acc-new`, { waitUntil: "networkidle" });
		await page.addStyleTag({ content: STILL });
		await page.evaluate(() => document.fonts.ready);
		await saveAll(page, "figure.install-scene", "install", theme);

		await context.close();
	}
} finally {
	await browser.close();
}
console.log(written.join("\n"));
