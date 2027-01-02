/** Run a trusted local release against a test bucket. Local state only.
 * The SQL credential stays outside the Worker. Catalog and Stripe use fixtures. Turnstile can use public test keys. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { APP_CALLS, callAt } from "../packages/api/src/app-calls.ts";
import { PRODUCTS } from "../packages/schema/src/products.ts";
import { chromium } from "playwright";
import { formMarkup, DEFAULT_SUCCESS_MESSAGE } from "../packages/schema/src/forms.ts";
import { handle } from "../packages/worker/dist/index.js";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { text } from "node:stream/consumers";
import { flag, option, r2sql } from "./r2-sql-direct.ts";
import { checkReleaseProducts } from "./release-products.mjs";
const usage =
	"pnpm e2e:release --release <local release directory> --bucket <test bucket> --token-file <R2 SQL token file> [--live-turnstile]";
const dir = resolve(option("release", usage));
const bucket = option("bucket", usage);
if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(bucket)) throw new Error("Invalid test bucket");
const direct = r2sql(bucket, option("token-file", usage));
const release = JSON.parse(readFileSync(join(dir, "release.json"), "utf8"));
const deliveries = [];
const receiver = createServer((request, response) => {
	void text(request)
		.then((body) => {
			deliveries.push({ method: request.method, body });
			response.writeHead(200).end("ok");
		})
		.catch(() => {
			response.destroy();
		});
});
receiver.listen(0, "127.0.0.1");
await once(receiver, "listening");
try {
	await checkReleaseProducts(release, dir, {
		checkDashboard,
		basin: direct,
		checkForm,
		webhook: async (request) =>
			fetch(`http://127.0.0.1:${receiver.address().port}/errors`, {
				method: request.method,
				body: await request.text(),
			}),
	});
	assert.equal(deliveries.length, 1);
	assert.equal(deliveries[0].method, "POST");
	assert.match(deliveries[0].body, /\[TEST\]/u);
	console.log("Private HTTP receiver got one test notification");
} finally {
	receiver.close();
}

// Leave the old HTML open in Chrome across a schema change. Submit both
// versions through the built site's middleware and the release's Site binding.
async function checkForm(site, call, projectToken, layout) {
	const browser = await chromium.launch({ channel: "chrome" });
	try {
		const page = await browser.newPage();
		let form = await call("/v0/forms", { id: "signup", name: "Signup", layout: layout("email") });
		// Cloudflare's public testing keys always return example.com from Siteverify.
		const live = flag("live-turnstile");
		const siteKey = live ? "1x00000000000000000000AA" : "test-widget";
		const secret = live ? "1x0000000000000000000000000000000AA" : "test-secret";
		const token = "test-response";
		let verified = false;
		const action = "/_p/f/signup";
		const origin = live ? "https://example.com" : "https://shop.test";
		const address = origin + "/join";
		await page.route("**/*", async (route) => {
			const req = route.request();
			if (req.url() === address)
				return route.fulfill({
					contentType: "text/html",
					body: formMarkup(
						form.layout,
						action,
						form.turnstile === "required" ? siteKey : undefined,
					),
				});
			if (live && new URL(req.url()).origin === "https://challenges.cloudflare.com")
				return route.continue();
			if (req.url() === "https://challenges.cloudflare.com/turnstile/v0/api.js")
				return route.fulfill({
					contentType: "application/javascript",
					body: `
					const widget = document.querySelector(".cf-turnstile");
					if (widget?.dataset.sitekey === "${siteKey}") {
						const input = document.createElement("input");
						input.type = "hidden";
						input.name = "cf-turnstile-response";
						input.value = "${token}";
						widget.append(input);
					}
				`,
				});
			if (!req.url().startsWith(origin + action)) return route.abort();
			const request = new Request(req.url(), {
				method: req.method(),
				headers: req.headers(),
				body: req.postDataBuffer(),
			});
			const result = await handle(request, () => new Response(null, { status: 404 }), {
				projectToken,
				host: "https://app.test",
				consent: false,
				env: { TURNSTILE_SECRET_KEY: secret },
				forms: {
					siteverify: async (url, init) => {
						if (live) {
							const response = await fetch(url, init);
							verified = (await response.clone().json()).success === true;
							return response;
						}
						const body = JSON.parse(init.body);
						verified =
							url === "https://challenges.cloudflare.com/turnstile/v0/siteverify" &&
							body.secret === secret &&
							body.response === token;
						return Response.json({ success: verified, hostname: "shop.test" });
					},
				},
				fetch: (input, init) => site.fetch(input, init),
			});
			await route.fulfill({
				status: result.status,
				headers: Object.fromEntries(result.headers),
				body: await result.text(),
			});
		});
		await page.goto(address);
		await page.locator("[name=email]").fill("ada@example.com");
		form = await call("/v0/forms/signup", { layout: layout("work_email") }, "PATCH");
		const submit = async () => {
			const [response] = await Promise.all([
				page.waitForResponse((r) => r.request().method() === "POST" && r.url() === origin + action),
				page.locator("button").click(),
			]);
			return response.status();
		};
		assert.equal(await submit(), 400);
		assert(!(await page.locator("body").innerText()).includes(DEFAULT_SUCCESS_MESSAGE));
		assert.equal((await call("/v0/forms/submissions")).results.length, 0);
		form = await call("/v0/forms/signup", { turnstile: "required" }, "PATCH");
		await page.goto(address);
		await page.locator("[name=work_email]").fill("ada@example.com");
		const ready = () =>
			page.waitForFunction(() =>
				Boolean(document.querySelector("[name=cf-turnstile-response]")?.value),
			);
		await ready();
		await page.locator("[name=cf-turnstile-response]").evaluate((input) => input.remove());
		assert.equal(await submit(), 403);
		assert.equal(verified, false);
		await page.goto(address);
		await page.locator("[name=work_email]").fill("ada@example.com");
		await ready();
		assert.equal(await submit(), 303);
		assert.equal(verified, true);
		if (live) console.log("Cloudflare test widget and live Siteverify passed");
		await page.waitForURL(origin + action + "/sent");
		await page.reload();
		assert((await page.locator("body").innerText()).includes(DEFAULT_SUCCESS_MESSAGE));
		const { results } = await call("/v0/forms/submissions");
		assert.equal(results.length, 1);
		assert.deepEqual((await call("/v0/forms/submissions/" + results[0].id)).values, {
			work_email: "ada@example.com",
		});
		console.log(
			"Chrome rejected stale HTML and missing Turnstile, saved the updated form once and confirmed it after reload",
		);
	} finally {
		await browser.close();
	}
}

// Exercise the files that ship with auth against a fresh, local API.
// Keep the test token outside the page, and enforce the dashboard route list.
async function checkDashboard(dispatch) {
	const files = new Map(release.auth.assets.files.map((file) => [file.name, file.key]));
	const origin = "https://app.test";
	const browser = await chromium.launch({ channel: "chrome" });
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(15000);
		const failures = [];
		page.on("pageerror", (e) => failures.push(e.message));
		await page.route("**/*", async (route) => {
			const request = route.request();
			const u = new URL(request.url());
			if (u.origin !== origin) return route.abort();
			if (u.pathname === "/v0" || u.pathname.startsWith("/v0/")) {
				const path = u.pathname.slice(3);
				const allowed = callAt(APP_CALLS, request.method(), path);
				if (
					!allowed ||
					(allowed.fields &&
						Object.keys(request.postDataJSON() ?? {}).some((key) => !allowed.fields.includes(key)))
				) {
					failures.push("Not in app proxy: " + path);
					return route.fulfill({ status: 403, body: "{}" });
				}
				const headers = request.headers();
				// Force a second page with just the seed note and the browser's new one.
				if (path === "/notebooks" && request.method() === "GET") u.searchParams.set("limit", "1");
				const r = await dispatch(u.pathname + u.search, {
					method: request.method(),
					headers: {
						"content-type": "application/json",
						...(headers["x-plovent-project"]
							? { "x-plovent-project": headers["x-plovent-project"] }
							: {}),
					},
					body: request.postData() ?? undefined,
				});
				const body = await r.text();
				if (!r.ok) failures.push(path + " " + r.status);
				return route.fulfill({ status: r.status, contentType: "application/json", body });
			}
			const key = files.get(request.isNavigationRequest() ? "/index.html" : u.pathname);
			if (!key) return route.abort();
			return route.fulfill({ path: join(dir, key) });
		});
		const sql = "SELECT event FROM events LIMIT 10";
		const editors = {
			data_modeling: ["SQL · last 7 days", sql, "Save view"],
			early_access_features: ["Description", "Try a new report", "Add concept"],
			endpoints: ["SQL · last 7 days", sql, "Create endpoint"],
			evaluations: ["Hog expression", "return true", "Save disabled evaluation"],
			prompts: ["Prompt", "Welcome back", "Publish prompt"],
			surveys: ["Question", "How was checkout?", "Draft survey"],
		};
		await page.goto(origin + "/products");
		for (const product of PRODUCTS) {
			try {
				await page
					.locator('a[href^="/products/' + product + '"]')
					.first()
					.click();
				await page.getByRole("button", { name: "Refresh", exact: true }).waitFor();
				if (product === "batch_exports") {
					const job = page.locator("article").filter({ hasText: "Events" });
					await job.getByRole("button", { name: "Pause", exact: true }).click();
					await job.getByText(/Paused ·/u).waitFor();
				}
				if (editors[product]) {
					const [field, value, submit] = editors[product];
					const title = "browser_" + product;
					await page.getByRole("button", { name: "New", exact: true }).click();
					await page.getByLabel("Name", { exact: true }).fill(title);
					await page.getByLabel(field, { exact: true }).fill(value);
					await page.getByRole("button", { name: submit, exact: true }).click();
					await page.getByText(title, { exact: true }).first().waitFor();
				}
				if (product === "subscriptions") {
					await page.getByRole("button", { name: "New", exact: true }).click();
					await page.getByText("Choose an insight", { exact: true }).first().click();
					await page.getByRole("option", { name: "Pageviews" }).click();
					await page
						.locator('input[type="datetime-local"]')
						.fill(new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 16));
					await page.getByRole("button", { name: "Schedule daily delivery" }).click();
					await page.getByText("Saved", { exact: true }).first().waitFor();
					await page.locator("article").nth(1).waitFor();
				}
				if (product === "notebooks") {
					await page.getByRole("button", { name: "New", exact: true }).click();
					await page.getByLabel("Name", { exact: true }).fill("Browser note");
					await page.getByLabel("Markdown", { exact: true }).fill("Persisted through Chrome");
					await page.getByRole("button", { name: "Save notebook" }).click();
					await page.getByText("Browser note", { exact: true }).first().waitFor();
					await page.reload();
					await page.getByRole("button", { name: "Load more" }).click();
					await page.locator("article").nth(1).waitFor();
					await page
						.locator("article")
						.filter({ hasText: "Browser note" })
						.getByRole("button", { name: "Read" })
						.click();
					await page.getByText("Persisted through Chrome", { exact: false }).first().waitFor();
				}
				if (product === "endpoints") {
					await page
						.locator("article")
						.filter({ hasText: "pageviews" })
						.getByRole("button", { name: "Run" })
						.click();
					await page.locator("article pre:visible").first().waitFor();
				}
				assert.deepEqual(failures, []);
				console.log("Dashboard passed", product);
				await page.goto(origin + "/products");
			} catch (error) {
				console.error(
					"Dashboard failed",
					product,
					failures,
					(await page.locator("body").innerText()).split("Details")[0].slice(-300),
				);
				throw error;
			}
		}
	} finally {
		await browser.close();
	}
}
