/*
 * The recordings pages in a real browser: the auth Worker under `wrangler
 * dev`, its D1 local, beside a stand-in of the deployment's API (`api.ts`)
 * holding real recordings, and Chromium, from the Playwright apps/site
 * installs, driving the page as a person would.
 *
 *   node apps/auth/tests/player/check.mjs [--keep]
 *
 * It signs in through the sign-in page and comes back to the recording; finds
 * the recorded page rebuilt in the replay's iframe, sandboxed with scripts
 * off; plays, pauses and moves through it by the controls and by the keys;
 * seeks from the timeline; follows a session of two windows from one to the
 * other, and skips the stretch of nothing between; lists the recordings; and
 * reads the player's assets as served. Every Content Security Policy report
 * the browser makes fails the check. Screenshots go to the scratch directory
 * it prints. Prints a JSON summary, and exits non-zero on a failure.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { buildPlayer } from "../../scripts/build-player.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUTH = path.resolve(HERE, "../..");
const ROOT = path.resolve(AUTH, "../..");
const PORT = Number(process.env.PLAYER_CHECK_PORT ?? 8931);
// Not wrangler's default inspector port, which another `wrangler dev` may hold.
const INSPECTOR = PORT + 500;
const ORIGIN = `http://127.0.0.1:${PORT}`;
// The stand-in's (`api.ts`).
const OWNER_TOKEN = "check-owner-token";
const WINDOWS_SESSION = "0199b2c8-0000-7000-8000-0000000000aa";
const LONG_SESSION = "0199b2c8-0000-7000-8000-0000000000bb";
const keep = process.argv.includes("--keep");

// Playwright is apps/site's, resolved from there: this Worker installs no browser driver.
const fromSite = createRequire(path.join(ROOT, "apps/site/package.json"));
const PLAYWRIGHT = "playwright";
// Chromium unless asked: `PLAYER_CHECK_BROWSER=webkit` or `firefox`, where Playwright's cache holds them.
const BROWSER = process.env.PLAYER_CHECK_BROWSER ?? "chromium";
const browserType = fromSite(PLAYWRIGHT)[BROWSER];

const scratch = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "plovent-player-check-"));
const results = [];
const check = (name, ok, detail) => {
	results.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** `m:ss` as seconds. */
const seconds = (text) => text.split(":").reduce((total, part) => total * 60 + Number(part), 0);

/** The Workers' configs, for this run alone: the auth Worker as deployed, its API the stand-in. */
function configs() {
	const auth = {
		name: "plovent-player-check-auth",
		main: path.join(AUTH, "src/index.ts"),
		compatibility_date: "2026-08-15",
		vars: {
			AUTH_URL: ORIGIN,
			MCP_RESOURCE: `${ORIGIN}/v0/mcp`,
			// Made for this run, and never kept: a local Worker's own signing secret.
			BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
			ALLOW_DYNAMIC_REGISTRATION: "false",
			// Email, as plovent-test's: wrangler dev keeps what it would send, sending nothing.
			EMAIL_FROM: "Plovent <alerts@example.com>",
		},
		send_email: [{ name: "EMAIL" }],
		d1_databases: [
			{
				binding: "AUTH_DB",
				database_name: "plovent-player-check-auth",
				database_id: "00000000-0000-4000-8000-000000000000",
				migrations_dir: path.join(AUTH, "migrations"),
			},
		],
		services: [{ binding: "API", service: "plovent-player-check-api" }],
		assets: { directory: path.join(AUTH, "dist/public"), binding: "ASSETS" },
	};
	const api = {
		name: "plovent-player-check-api",
		main: path.join(HERE, "api.ts"),
		compatibility_date: "2026-08-15",
		vars: { AUTH_ISSUER: `${ORIGIN}/api/auth`, MCP_RESOURCE: `${ORIGIN}/v0/mcp` },
		services: [{ binding: "AUTH", service: "plovent-player-check-auth" }],
	};
	const authPath = path.join(scratch, "auth.json");
	const apiPath = path.join(scratch, "api.json");
	writeFileSync(authPath, JSON.stringify(auth, null, 2));
	writeFileSync(apiPath, JSON.stringify(api, null, 2));
	return { authPath, apiPath };
}

const wrangler = path.join(ROOT, "node_modules/.bin/wrangler");

async function untilUp() {
	for (let i = 0; i < 240; i++) {
		try {
			if ((await fetch(`${ORIGIN}/api/auth/jwks`)).ok) return;
		} catch {
			// not up yet
		}
		await sleep(500);
	}
	throw new Error("wrangler dev did not start");
}

/** The posthog-js recording's session, as its fixture names it. */
function posthogSession() {
	const fixture = JSON.parse(
		readFileSync(path.join(ROOT, "conformance/session-replay/posthog-js@1.435.6.json"), "utf8"),
	);
	const body = Buffer.from(fixture.requests[0].body, "base64");
	const events = JSON.parse((body[0] === 0x1f ? gunzipSync(body) : body).toString("utf8"));
	return events[0].properties.$session_id;
}

async function main() {
	await buildPlayer();
	const { authPath, apiPath } = configs();
	const state = path.join(scratch, "state");
	mkdirSync(state, { recursive: true });
	const migrated = spawnSync(
		wrangler,
		["d1", "migrations", "apply", "AUTH_DB", "--local", "-c", authPath, "--persist-to", state],
		{ cwd: scratch, encoding: "utf8", env: { ...process.env, CI: "1" } },
	);
	if (migrated.status !== 0) throw new Error(`migrations: ${migrated.stderr || migrated.stdout}`);
	const dev = spawn(
		wrangler,
		[
			"dev",
			"-c",
			authPath,
			"-c",
			apiPath,
			"--ip",
			"127.0.0.1",
			"--port",
			String(PORT),
			"--inspector-port",
			String(INSPECTOR),
			"--persist-to",
			state,
			"--show-interactive-dev-session=false",
		],
		{ cwd: scratch, env: { ...process.env, CI: "1" }, stdio: ["ignore", "pipe", "pipe"] },
	);
	let devLog = "";
	dev.stdout.on("data", (chunk) => (devLog += chunk));
	dev.stderr.on("data", (chunk) => (devLog += chunk));
	let browser;
	let finished = false;
	try {
		await untilUp();
		const session = posthogSession();

		// An account that may watch recordings, made as the deployment's admin would.
		const email = "watcher@example.com";
		const password = "a-password-of-twelve";
		const made = await fetch(`${ORIGIN}/api/auth/accounts`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: ORIGIN },
			body: JSON.stringify({
				token: OWNER_TOKEN,
				email,
				name: "Grace",
				password,
				scopes: ["session_recording:read"],
				projects: ["*"],
			}),
		});
		check("an account is made", made.ok, made.ok ? undefined : await made.text());

		browser = await browserType.launch({ headless: true });
		const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
		// Every long task a page runs, where the browser reports them (Chromium).
		await context.addInitScript(() => {
			window.__longTasks = [];
			try {
				new PerformanceObserver((list) => {
					for (const entry of list.getEntries()) window.__longTasks.push(entry.duration);
				}).observe({ type: "longtask", buffered: true });
			} catch {
				// Not reported here.
			}
		});
		const page = await context.newPage();
		const reports = [];
		page.on("console", (message) => {
			const text = message.text();
			if (/Content Security Policy|Refused to/i.test(text)) reports.push(text);
		});
		page.on("pageerror", (error) => reports.push(`page error: ${error.message}`));

		// Signing in, and back.
		await page.goto(`${ORIGIN}/recordings/${session}?project=default`);
		check(
			"an anonymous visit is sent to sign in",
			new URL(page.url()).pathname === "/sign-in",
			page.url(),
		);
		// A way back for a forgotten password or a lost passkey: a link emailed, where the Worker sends email.
		await page.click("summary:has-text('Lost your passkey or password?')");
		check("a sign-in link is offered by email", await page.isVisible("#email-link button"));
		await page.screenshot({ path: path.join(scratch, "sign-in.png"), fullPage: true });
		await page.fill("#email", email);
		await page.fill("#pw", password);
		await Promise.all([
			page.waitForURL(`${ORIGIN}/recordings/${session}?project=default`),
			page.click("#password button"),
		]);
		check(
			"signing in comes back to the recording",
			page.url().endsWith(`/recordings/${session}?project=default`),
		);

		// The recorded page, rebuilt.
		await page.waitForFunction(() => !document.getElementById("play")?.disabled, null, {
			timeout: 20_000,
		});
		const frame = await page.waitForFunction(
			() => {
				const iframe = document.querySelector(".frame:not(.inactive) iframe");
				return iframe?.contentDocument?.body?.innerText.includes("Some text to record.")
					? true
					: null;
			},
			null,
			{ timeout: 20_000 },
		);
		check("the recorded page is rebuilt in the replay's frame", Boolean(await frame.jsonValue()));
		const iframe = await page.evaluate(() => {
			const element = document.querySelector(".frame:not(.inactive) iframe");
			return {
				sandbox: element?.getAttribute("sandbox"),
				title: element?.getAttribute("title"),
				tabIndex: element?.tabIndex,
				scripts: element?.contentDocument?.querySelectorAll("script").length,
				noscripts: element?.contentDocument?.querySelectorAll("noscript").length,
			};
		});
		check(
			"the replay's frame is sandboxed with scripts off",
			iframe.sandbox === "allow-same-origin",
			iframe,
		);
		check(
			"the recorded page's scripts are inert",
			iframe.scripts === 0 && iframe.noscripts > 0,
			iframe,
		);
		check(
			"the frame is titled and kept out of the tab order",
			iframe.title === "The recorded page" && iframe.tabIndex === -1,
			iframe,
		);
		await page.screenshot({ path: path.join(scratch, "player.png"), fullPage: true });

		// Labels.
		const labelled = await page.evaluate(() =>
			["seek", "speed", "skip"].map(
				(id) => document.querySelector(`label[for="${id}"]`)?.textContent,
			),
		);
		check(
			"the controls are labelled",
			labelled.join("|") === "Position|Speed|Skip inactivity",
			labelled,
		);

		// Playing, by the button.
		const time = () => page.textContent("#time");
		const startTime = await time();
		await page.click("#play");
		await sleep(2500);
		const played = await time();
		check("Play plays", played !== startTime && (await page.textContent("#play")) === "Pause", {
			startTime,
			played,
		});

		// By the keys.
		await page.click("h1");
		await page.keyboard.press("k");
		check("K pauses", (await page.textContent("#play")) === "Play");
		await page.keyboard.press("Home");
		const home = await time();
		check("Home goes to the start", home?.startsWith("0:00 /"), home);
		await page.keyboard.press("ArrowRight");
		const right = await time();
		check("→ moves five seconds", right?.startsWith("0:05 /"), right);
		await page.keyboard.press("End");
		const end = await time();
		const [at, total] = (end ?? "").split(" / ");
		check("End goes to the end", at === total, end);
		await page.keyboard.press("Home");
		await page.focus("#seek");
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("ArrowRight");
		const slid = await time();
		check("the position takes the arrow keys, a second each", slid?.startsWith("0:02 /"), slid);
		await page.keyboard.press("Space");
		await sleep(600);
		check("Space on the position plays", (await page.textContent("#play")) === "Pause");
		await page.keyboard.press("Space");
		await page.selectOption("#speed", "4");
		check("speed is chosen", (await page.inputValue("#speed")) === "4");

		// The timeline, beside it.
		const entries = await page.locator("#timeline .entry").count();
		check("the timeline lists what happened", entries >= 3, entries);
		const error = page.locator("#timeline .entry", { hasText: "Console error" }).first();
		const errorAt = (await error.locator(".at").textContent()) ?? "";
		await error.click();
		const sought = (await time())?.split(" / ")[0] ?? "";
		check(
			"an entry seeks the player to a second before it",
			seconds(sought) === Math.max(0, seconds(errorAt) - 1),
			{ errorAt, sought },
		);
		check(
			"the entry reached is marked current",
			(await page.locator('#timeline .entry[aria-current="true"]').count()) === 1,
		);

		check(
			"an error opens its issue in the app",
			(await page
				.locator("#timeline a", { hasText: "Open the issue" })
				.first()
				.getAttribute("href")) === "/errors/issue-1?project=default",
		);
		const flags = await page.locator("#timeline .entry", { hasText: "new-checkout: true" }).count();
		check("a flag says its answer", flags > 0, flags);
		await page.click(".filters button:has-text('Problems')");
		const visible = () => page.locator("#timeline li:not([hidden]) .kind").allTextContents();
		const problems = await visible();
		check(
			"the panel narrows to its problems",
			problems.length > 0 && problems.every((kind) => /Error|error/.test(kind)),
			problems,
		);
		await page.fill("#timeline input[type=search]", "no such thing");
		check("a search of nothing says so", await page.isVisible("#timeline-none"));
		await page.fill("#timeline input[type=search]", "");
		await page.click(".filters button:has-text('All')");
		check("the track marks what happened", (await page.locator("#track .marks i").count()) > 0);
		check(
			"the page's address is said",
			/^https?:/.test((await page.textContent("#address")) ?? ""),
			await page.textContent("#address"),
		);
		await page.hover("#track", { position: { x: 200, y: 14 } });
		check("the track says the moment under the pointer", await page.isVisible("#track .tip"));
		await page.keyboard.press("?");
		check("? lists the keys", await page.isVisible("#keys"));
		await page.keyboard.press("Escape");
		await page.click("#over");
		check("a click on the picture plays it", (await page.textContent("#play")) === "Pause");
		await page.click("#over");
		check("and pauses it", (await page.textContent("#play")) === "Play");

		// The second page of the recording: its own full snapshot, rebuilt as the clock passes it.
		await page.keyboard.press("End");
		const second = await page.evaluate(() => {
			const iframe = document.querySelector(".frame:not(.inactive) iframe");
			return iframe?.contentDocument?.body?.innerText.includes("Some text to record.");
		});
		check("the last page is shown at the end", second);

		// Two windows, and the stretch of nothing between.
		await page.goto(`${ORIGIN}/recordings/${WINDOWS_SESSION}?project=default`);
		await page.waitForFunction(() => !document.getElementById("play")?.disabled, null, {
			timeout: 20_000,
		});
		const shown = () =>
			page.evaluate(
				() =>
					document.querySelector(".frame:not(.inactive) iframe")?.contentDocument?.body
						?.innerText ?? "",
			);
		await page.waitForFunction(
			() =>
				document
					.querySelector(".frame:not(.inactive) iframe")
					?.contentDocument?.body?.innerText.includes("Window"),
			null,
			{ timeout: 20_000 },
		);
		check("the first window is shown first", (await shown()).includes("Window A"), await shown());
		await page.click("h1");
		await page.keyboard.press("ArrowRight");
		await sleep(300);
		check("the window active then is shown", (await shown()).includes("Window B"), await shown());
		check("which window is said", (await page.textContent("#window")) === "Window 2 of 2");
		const titles = await page.evaluate(() =>
			[...document.querySelectorAll(".frame iframe")].map((frame) => frame.title),
		);
		check(
			"each window's frame is titled by its place",
			titles.join("|") === "The recorded page, window 1 of 2|The recorded page, window 2 of 2",
			titles,
		);
		await page.keyboard.press("Home");
		// The speed chosen above is remembered: played at 1× here, so that skipping shows.
		await page.selectOption("#speed", "1");
		await page.check("#skip");
		await page.click("#play");
		// 42 s long, with 33 s of nothing in it: skipped, it ends in about 10.
		const started = Date.now();
		await page.waitForFunction(
			() => document.getElementById("play")?.textContent === "Replay",
			null,
			{ timeout: 40_000 },
		);
		const took = Date.now() - started;
		check(
			"skipping inactivity jumps the stretch of nothing",
			took > 5000 && took < 20_000,
			`${took} ms for ${await time()}`,
		);
		await page.screenshot({ path: path.join(scratch, "windows.png"), fullPage: true });

		// From the app's list: back to it, and on to the next, which plays.
		await page.evaluate(
			(ids) =>
				sessionStorage.setItem(
					"plovent.replays",
					JSON.stringify({ project: "default", back: "/replays?project=default&range=30d", ids }),
				),
			[session, WINDOWS_SESSION],
		);
		await page.goto(`${ORIGIN}/recordings/${session}?project=default`);
		await page.waitForFunction(
			() => document.getElementById("play")?.textContent === "Pause",
			null,
			{
				timeout: 20_000,
			},
		);
		check("opened from the list, it plays", true);
		check(
			"and goes back to the list as it was",
			(await page.getAttribute("#list", "href")) === "/replays?project=default&range=30d",
		);
		check("its place in the list is said", (await page.textContent("#place")) === "1 of 2");
		await Promise.all([page.waitForURL(new RegExp(WINDOWS_SESSION)), page.click("#next")]);
		check("Next opens the next recording", (await page.textContent("#place")) === "2 of 2");
		await page.setViewportSize({ width: 390, height: 844 });
		await sleep(500);
		const sideways = await page.evaluate(
			() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
		);
		check("a phone shows it without scrolling sideways", sideways <= 0, sideways);
		await page.screenshot({ path: path.join(scratch, "phone.png"), fullPage: true });
		await page.emulateMedia({ colorScheme: "dark" });
		await page.setViewportSize({ width: 1360, height: 900 });
		await sleep(300);
		await page.screenshot({ path: path.join(scratch, "dark.png"), fullPage: true });
		await page.emulateMedia({ colorScheme: "light" });
		await page.evaluate(() => sessionStorage.clear());

		// The preview the app's lists frame: a moment at rest, which plays when asked and rests again.
		await page.setViewportSize({ width: 288, height: 162 });
		await page.goto(`${ORIGIN}/recordings/${session}?project=default&preview=1`);
		await page.waitForFunction(
			() => document.getElementById("recording")?.dataset.state === "ready",
			null,
			{ timeout: 20_000 },
		);
		const buttons = await page.frameLocator(".replayer-wrapper iframe").locator("button").count();
		check("a preview shows the recorded page", buttons > 0, buttons);
		await page.screenshot({ path: path.join(scratch, "preview.png") });
		check(
			"and is dark where the page doesn't fill it",
			(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)) ===
				"rgb(17, 17, 17)",
		);
		const ask = (play) =>
			page.evaluate(
				(to) => postMessage({ type: "plovent:preview", play: to }, location.origin),
				play,
			);
		const pointer = () =>
			page.evaluate(() => document.querySelector(".replayer-mouse")?.getAttribute("style"));
		const rested = await pointer();
		await ask(true);
		await page.waitForFunction(
			(was) => document.querySelector(".replayer-mouse")?.getAttribute("style") !== was,
			rested,
			{ timeout: 5000 },
		);
		check(
			"it plays when asked",
			(await page.getAttribute("#recording", "data-playing")) === "true",
		);
		await ask(false);
		await sleep(200);
		check("and rests again", (await page.getAttribute("#recording", "data-playing")) === "false");
		await page.setViewportSize({ width: 1360, height: 900 });

		// A long recording: playing before it has all arrived, and never holding the page up as it does.
		const opened = Date.now();
		await page.goto(`${ORIGIN}/recordings/${LONG_SESSION}?project=default`);
		await page.waitForFunction(() => !document.getElementById("play")?.disabled, null, {
			timeout: 30_000,
		});
		const readyIn = Date.now() - opened;
		const stillLoading = (await page.getAttribute("#recording", "data-state")) === "loading";
		await page.selectOption("#speed", "1");
		await page.click("#play");
		await sleep(1500);
		const early = await time();
		check(
			"a long recording plays before it has all arrived",
			stillLoading && !early?.startsWith("0:00 /"),
			{ readyIn, stillLoading, early },
		);
		await page.waitForFunction(
			() => document.getElementById("recording")?.dataset.state === "loaded",
			null,
			{ timeout: 120_000 },
		);
		const loadedIn = Date.now() - opened;
		await page.keyboard.press("k");
		await page.keyboard.press("End");
		await sleep(300);
		await page.keyboard.press("Home");
		await sleep(300);
		const longest = await page.evaluate(() => Math.max(0, ...(window.__longTasks ?? [])));
		check(
			"no task holds the page up for long while it loads and seeks",
			BROWSER !== "chromium" || longest < 400,
			{
				readyIn,
				loadedIn,
				longestTaskMs: Math.round(longest),
				blocks: await page.evaluate(
					() => JSON.parse(document.getElementById("recording")?.dataset.blocks ?? "[]").length,
				),
			},
		);

		// The list.
		await page.goto(`${ORIGIN}/recordings?project=default`);
		const listed = await page.locator("table.recordings tbody tr").count();
		check("the list shows the recordings", listed === 3, listed);
		await page.screenshot({ path: path.join(scratch, "list.png"), fullPage: true });
		await Promise.all([
			page.waitForURL(/\/recordings\/.+/),
			page.locator("table.recordings a").first().click(),
		]);
		check(
			"a recording's link opens its player",
			/\/recordings\/[^/?]+\?project=default$/.test(page.url()),
			page.url(),
		);

		// The assets, as served.
		const script = await page.request.get(`${ORIGIN}/assets/recordings.js`);
		const headers = script.headers();
		check(
			"the player's script is the Worker's own asset",
			script.ok() && /javascript/.test(headers["content-type"] ?? ""),
			headers["content-type"],
		);
		check(
			"its assets are not sniffed, and are this origin's",
			headers["x-content-type-options"] === "nosniff" &&
				headers["cross-origin-resource-policy"] === "same-origin",
			headers,
		);
		const rules = await page.request.get(`${ORIGIN}/_headers`);
		check("the assets' header rules are read, not served", rules.status() === 404, rules.status());
		const styles = await page.request.get(`${ORIGIN}/assets/recordings.css`);
		check(
			"its styles too",
			styles.ok() && /text\/css/.test(styles.headers()["content-type"] ?? ""),
		);

		check("no Content Security Policy report, and no page error", reports.length === 0, reports);
		finished = true;
	} finally {
		await browser?.close();
		dev.kill("SIGINT");
		await sleep(500);
		if (!dev.killed) dev.kill("SIGKILL");
		if (!finished || results.some((result) => !result.ok)) console.error(devLog.slice(-4000));
		if (!keep) rmSync(path.join(scratch, "state"), { recursive: true, force: true });
	}
}

try {
	await main();
} catch (error) {
	check("the check ran", false, String(error?.stack ?? error));
}
console.log(
	JSON.stringify(
		{ browser: BROWSER, scratch, passed: results.every((result) => result.ok), results },
		null,
		2,
	),
);
process.exitCode = results.every((result) => result.ok) ? 0 : 1;
