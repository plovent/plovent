/**
 * What a proposed slot variant's gates are given in this deployment (API.md
 * §5.52, the internal plan's B3): Cloudflare's Browser Run through the
 * `BROWSER` binding and `@cloudflare/puppeteer`, the `SCREENSHOTS` bucket
 * under `slots/<project>/`, and axe-core's own source to inject into each
 * page. Each is optional: the gates warn where one is missing.
 *
 * One browser session a proposal, each page in a browser context of its
 * own so nothing one arm's page set reaches the other's, closed once its pages are measured (a
 * minute's idle at most, Browser Run's default), held by the session's own
 * guardrails to the project's hosts and common CDNs, and its pages to the
 * gates' `allows`: no navigation off the project's hosts, nothing but `GET`
 * and `HEAD`, so no analytics leave a rendered page.
 *
 * The render runs apart from the proposal's request, as a Workflow instance
 * a proposal (`SLOT_RENDERS`, `SlotRenderWorkflow`), named by its checks' id and deadline.
 */

import { type BrowserWorker, launch, type Page } from "@cloudflare/puppeteer";
import {
	type LoadGiven,
	type RenderPage,
	type RenderSession,
	runSlotRender,
	type ScreenshotStore,
	type SlotBrowser,
	type SlotGateOptions,
	type SlotRenderKit,
	type SlotRenderParams,
	type SlotRenders,
} from "@plovent/api";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

/** The page's hosts a session may reach: Browser Run takes 50 at most, beside its CDN preset. */
const MOST_HOSTS = 48;

/** One puppeteer page as the gates' `RenderPage`. */
export function renderPage(page: Page): RenderPage {
	return {
		async load(url: string, given: LoadGiven) {
			await page.setViewport({
				width: given.viewport.width,
				height: given.viewport.height,
				deviceScaleFactor: 1,
				isMobile: given.viewport.mobile,
				hasTouch: given.viewport.mobile,
			});
			await page.setUserAgent({ userAgent: given.agent });
			// On the page's own context, as puppeteer 25 has cookies set: a `domain` without a
			// leading dot is a host-only cookie in Chrome, the origin's alone, as the gates ask.
			await page.browserContext().setCookie({
				name: given.cookie.name,
				value: given.cookie.value,
				domain: new URL(url).hostname,
				path: "/",
				httpOnly: true,
				secure: true,
			});
			await page.setRequestInterception(true);
			page.on("request", (request) => {
				if (request.isInterceptResolutionHandled()) return;
				const navigation = request.isNavigationRequest() && request.frame() === page.mainFrame();
				if (given.allows({ url: request.url(), method: request.method(), navigation })) {
					void request.continue();
				} else {
					void request.abort("blockedbyclient");
				}
			});
			const response = await page.goto(url, { waitUntil: "load", timeout: given.timeoutMs });
			return {
				status: response?.status() ?? null,
				serverTiming: response?.headers()["server-timing"] ?? null,
			};
		},
		evaluate: (script: string) => page.evaluate(script),
		screenshot: (clip) => page.screenshot({ type: "png", ...(clip ? { clip } : {}) }),
		close: () => page.close(),
	};
}

/** Browser Run, through the deployment's `BROWSER` binding. */
export function browserRun(binding: BrowserWorker): SlotBrowser {
	return {
		async open({ hosts }): Promise<RenderSession> {
			const browser = await launch(binding, {
				keep_alive: 60_000,
				guardrails: {
					allowedDomains: hosts.slice(0, MOST_HOSTS),
					allowedDomainSets: ["common-cdns"],
				},
			});
			return {
				// Each page in a context of its own: the control's cookies and storage (a visitor id,
				// a consent choice, the preview's own cookie) never carry into the variant's load.
				page: async () => {
					const context = await browser.createBrowserContext();
					const page = renderPage(await context.newPage());
					return {
						...page,
						close: async () => {
							await page.close().catch(() => undefined);
							await context.close();
						},
					};
				},
				close: () => browser.close(),
			};
		},
	};
}

/** The `SCREENSHOTS` bucket, as the gates keep screenshots in it: by their SHA-256, never twice. */
export function bucketScreenshots(bucket: R2Bucket): ScreenshotStore {
	return {
		async put(key, bytes, contentType) {
			if (await bucket.head(key)) return;
			await bucket.put(key, bytes, { httpMetadata: { contentType } });
		},
		async get(key) {
			const object = await bucket.get(key);
			return object
				? {
						body: object.body,
						contentType: object.httpMetadata?.contentType ?? "image/png",
					}
				: null;
		},
	};
}

/**
 * axe-core's own minified file, as text (wrangler's `Text` rule for it), read
 * once an isolate first renders. Never run here: axe needs a page's
 * `window`, so it is evaluated only in the page.
 */
let axeSource: Promise<string> | null = null;
const axe = () => {
	axeSource ??= import("axe-core/axe.min.js").then((module) => {
		// Bundled as JavaScript where the rule does not match: axe's object, which no page can run.
		const source: unknown = module.default;
		if (typeof source !== "string") {
			throw new Error(
				"axe-core/axe.min.js was bundled as JavaScript, not text: check wrangler's Text rule",
			);
		}
		return source;
	});
	return axeSource;
};

/** What the gates are given from this deployment's bindings; nothing where neither is bound. */
export function slotGatesOf(env: {
	BROWSER?: BrowserWorker;
	SCREENSHOTS?: R2Bucket;
}): SlotGateOptions | undefined {
	if (!env.BROWSER && !env.SCREENSHOTS) return undefined;
	return {
		...(env.BROWSER ? { browser: browserRun(env.BROWSER), axe } : {}),
		...(env.SCREENSHOTS ? { screenshots: bucketScreenshots(env.SCREENSHOTS) } : {}),
	};
}

/** The Workflow class a Worker exports, given what a project's render is run with. */
export function slotRenderWorkflow<Env>(kit: (env: Env, project: string) => SlotRenderKit) {
	return class SlotRenderWorkflow extends WorkflowEntrypoint<Env, SlotRenderParams> {
		override async run(event: WorkflowEvent<SlotRenderParams>, step: WorkflowStep): Promise<void> {
			const params = event.payload;
			await runSlotRender(
				{ do: (name, config, run) => step.do(name, config as never, run as never) as never },
				kit(this.env, params.project),
				params,
			);
		}
	};
}

/**
 * How long Cloudflare keeps an instance's params and steps' answers: what
 * the render measured is kept with the checks, so a week is for looking
 * into one that failed.
 */
const RENDER_RETENTION = { successRetention: "1 day", errorRetention: "7 days" } as const;

/**
 * How the API starts a render: one instance a proposal, named by its checks'
 * id and its deadline, as a variant proposed again unchanged keeps its id.
 */
export function workflowRenders(workflow: Workflow<SlotRenderParams>): SlotRenders {
	return {
		async start(params) {
			await workflow.create({
				id: `slot-${params.id}-${params.deadline}`,
				params,
				retention: RENDER_RETENTION,
			});
		},
	};
}
