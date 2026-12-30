/** Run a trusted local release against a test bucket. Local state only.
 * The SQL credential stays outside the Worker. Catalog, Stripe and Turnstile are fixtures. */
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { formMarkup, DEFAULT_SUCCESS_MESSAGE } from "../packages/schema/src/forms.ts";
import { handle } from "../packages/worker/dist/index.js";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { option, r2sql } from "./r2-sql-direct.ts";
import { checkReleaseProducts } from "./release-products.mjs";
const usage =
	"pnpm e2e:release --release <local release directory> --bucket <test bucket> --token-file <R2 SQL token file>";
const dir = resolve(option("release", usage));
const bucket = option("bucket", usage);
if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(bucket)) throw new Error("Invalid test bucket");
const direct = r2sql(bucket, option("token-file", usage));
await checkReleaseProducts(JSON.parse(readFileSync(join(dir, "release.json"), "utf8")), dir, {
	basin: direct,
	checkForm,
});

// Leave the old HTML open in Chrome across a schema change. Submit both
// versions through the built site's middleware and the release's Site binding.
async function checkForm(site, call, projectToken, layout) {
	const browser = await chromium.launch({ channel: "chrome" });
	try {
		const page = await browser.newPage();
		let form = await call("/v0/forms", { id: "signup", name: "Signup", layout: layout("email") });
		const siteKey = "test-widget";
		const secret = "test-secret";
		const token = "test-response";
		let verified = false;
		const action = "/_p/f/signup";
		const origin = "https://shop.test";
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
		await page.locator("[name=cf-turnstile-response]").evaluate((input) => input.remove());
		assert.equal(await submit(), 403);
		assert.equal(verified, false);
		await page.goto(address);
		await page.locator("[name=work_email]").fill("ada@example.com");
		assert.equal(await submit(), 303);
		assert.equal(verified, true);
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
