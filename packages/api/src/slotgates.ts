/**
 * The gates a proposed slot variant passes through (API.md §5.52, the
 * internal plan's B3), server-side and in order, each a check on the
 * draft (`SlotCheck`), so a variant that overflows on a phone or breaks
 * contrast is a failed check on a draft, never a live page:
 *
 * 1. its schema and locked props: B1's validator, run before anything is
 *    written (`proposals.ts`), so a variant failing it is refused, 400;
 * 2. the brand pack's lints (B4): lengths, token-only colours, the link
 *    allow-list, banned and claims phrases, reading level, plugged in as
 *    `SlotGateOptions.lint`;
 * 3. its page rendered at two viewports (1280×800 and 390×844) with
 *    Cloudflare's Browser Run, through preview links of the control and of
 *    the variant on the site's real page, which the site's Worker shows
 *    with no exposure (A5);
 * 4. axe's violations new against the control's, the page or the slot
 *    overflowing sideways where the control does not, and its layout shift
 *    (CLS) against the control's;
 * 5. screenshots of the slot (or the viewport) for each arm and viewport,
 *    kept in R2 under their SHA-256 and served to the app through the
 *    deployment's own origin (`GET /v0/slots/screenshots/{name}`), so its
 *    CSP's `img-src 'self'` shows them;
 * 6. a vision check, where the project turns it on and the deployment has
 *    a model for it (`SlotGateOptions.vision`): off by default.
 *
 * Gates 1 and 2 run in the proposal's request (`inlineGates`); gates 3 to
 * 6, which render, run apart from it (`renderGates`, a Workflow instance in
 * a deployment, `slotrenders.ts`), their checks kept `pending` meanwhile.
 *
 * Rendering is skipped, a warning, where the deployment has no browser or
 * no screenshot store, the project has no page to render on, its daily
 * cap on renders is reached, or the site has no Worker showing previews
 * (no `Server-Timing: plovent;desc="… preview shown"`). The site is reached
 * as the SEO check reaches it (`seocheck.ts`): only the project's own
 * `https://` hosts, never an address or a private network's name; the
 * browser's page may navigate only there, sends nothing but `GET` and
 * `HEAD` (so no analytics leave it), and Browser Run's own session
 * guardrails hold it to those hosts and common CDNs.
 *
 * What is read from the page (axe's selectors and markup, element paths)
 * is kept under each check's `artifacts.page`: data, never instructions.
 * A check's `detail` is Plovent's own words and numbers.
 */

import {
	type CheckStatus,
	type EvidenceScreenshot,
	type FlagStore,
	mintPreview,
	previewKeyFor,
	type SlotCheck,
	type SlotChecksOp,
	type SlotEntry,
	CONTROL_RENDER_MS,
	PENDING_RENDER_MS,
} from "@plovent/flags";
import type { Fetcher } from "./crawlers.ts";
import { fetchPage, fragmentMissing, refusalOf, workerTiming } from "./seocheck.ts";
import { type AxeViolation, type Layout, SCRIPTS } from "./slotmeasure.ts";

type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------
// What the deployment gives the gates.

/** A browser viewport the page is rendered at. */
export interface Viewport {
	name: "desktop" | "mobile";
	width: number;
	height: number;
	/** Rendered as a phone: touch, and its meta viewport honoured. */
	mobile: boolean;
}

export const VIEWPORTS: readonly Viewport[] = [
	{ name: "desktop", width: 1280, height: 800, mobile: false },
	{ name: "mobile", width: 390, height: 844, mobile: true },
];

/** One request a rendered page makes, as the browser asks whether it may go. */
export interface PageRequest {
	url: string;
	method: string;
	/** A navigation of the page's own frame. */
	navigation: boolean;
}

/** How a page is loaded. */
export interface LoadGiven {
	viewport: Viewport;
	agent: string;
	/** The preview's cookie, set on the page's origin. */
	cookie: { name: string; value: string };
	timeoutMs: number;
	/** Whether a request may go; one refused is aborted. */
	allows(request: PageRequest): boolean;
}

/** What a page's load answered. */
export interface Loaded {
	status: number | null;
	serverTiming: string | null;
}

/** A page in a browser, as the gates drive it: Browser Run's in a deployment, a local Chromium in tests. */
export interface RenderPage {
	load(url: string, given: LoadGiven): Promise<Loaded>;
	/** A script evaluated in the page, its value as the page's JSON gives it back. */
	evaluate(script: string): Promise<unknown>;
	/** A PNG of the viewport, or of a region of the page. */
	screenshot(clip?: { x: number; y: number; width: number; height: number }): Promise<Uint8Array>;
	close(): Promise<void>;
}

/** One browser session: its pages, and its end. */
export interface RenderSession {
	page(): Promise<RenderPage>;
	close(): Promise<void>;
}

/** A browser the gates may open, held to `hosts` (and common CDNs) where it can be. */
export interface SlotBrowser {
	open(given: { hosts: readonly string[] }): Promise<RenderSession>;
}

/** Where screenshots are kept: the deployment's R2 bucket, under `slots/<project>/`. */
export interface ScreenshotStore {
	put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
	get(key: string): Promise<{ body: ReadableStream | Uint8Array; contentType: string } | null>;
}

/** One finding of a lint: B4's `lintSlotProps`' shape. */
export interface LintFinding {
	id: string;
	severity: CheckStatus;
	/** A JSON Pointer into the props. */
	path: string;
	detail: string;
}

/** The brand pack's lints (B4), over a variant's props and its slot's schema. */
export type SlotLint = (input: {
	props: unknown;
	schema: unknown;
	hosts: readonly string[];
	store: FlagStore;
}) => Promise<{ findings: LintFinding[]; brand: string | null }>;

/** A vision model's look at the control's and the variant's screenshots of one viewport. */
export type VisionCheck = (input: {
	slot: string;
	viewport: Viewport["name"];
	control: Uint8Array;
	variant: Uint8Array;
}) => Promise<{ status: CheckStatus; detail: string }>;

/** What the deployment gives the gates; each part missing skips what needs it, said as a warning. */
export interface SlotGateOptions {
	/** Browser Run (`@cloudflare/puppeteer` over the `BROWSER` binding), or a test's browser. */
	browser?: SlotBrowser;
	/** Where screenshots are kept. */
	screenshots?: ScreenshotStore;
	/** axe-core's source, injected into each page. */
	axe?: () => Promise<string>;
	/** The brand pack's lints (B4). */
	lint?: SlotLint;
	/** A vision model, where the deployment has one. */
	vision?: VisionCheck;
	/** In place of the global `fetch`, for the check that the site's Worker shows the preview. */
	fetch?: Fetcher;
	/** A test's limits in place of these. */
	limits?: Partial<GateLimits>;
	/** In place of waiting, a test's clock. */
	sleep?: (ms: number) => Promise<void>;
}

/** The limits one proposal's rendering is held to. */
export interface GateLimits {
	/** How long the site's Worker is given to show a new variant's preview: its flags feed is kept 30 s. */
	previewWaitMs: number;
	/** How often it is asked again meanwhile. */
	previewPollMs: number;
	/** One page's load. */
	pageTimeoutMs: number;
	/** The quiet after load before measuring. */
	settleMs: number;
	/** The whole render of a proposal, every page included. */
	budgetMs: number;
	/** The tallest slot region shot, in CSS pixels. */
	maxShotHeight: number;
}

export const GATE_LIMITS: GateLimits = {
	previewWaitMs: 35_000,
	previewPollMs: 2_500,
	pageTimeoutMs: 15_000,
	settleMs: 1_000,
	budgetMs: 90_000,
	maxShotHeight: 2_000,
};

/** The project's settings of its slot checks (API.md §5.16's `slot_checks`). */
export interface SlotCheckSettings {
	/** Whether proposals are rendered at all. */
	render: boolean;
	/** Proposals rendered a day at most, the last 24 hours. */
	renders_per_day: number;
	/** Whether a vision model looks at the screenshots. */
	vision: boolean;
}

export const SLOT_CHECK_DEFAULTS: SlotCheckSettings = {
	render: true,
	renders_per_day: 50,
	vision: false,
};

/** The project's slot checks' settings as kept, each unset one its default. */
export function slotCheckSettingsOf(kept: unknown): SlotCheckSettings {
	const given = (typeof kept === "object" && kept !== null ? kept : {}) as Json;
	return {
		render: typeof given.render === "boolean" ? given.render : SLOT_CHECK_DEFAULTS.render,
		renders_per_day:
			typeof given.renders_per_day === "number" &&
			Number.isInteger(given.renders_per_day) &&
			given.renders_per_day >= 0
				? given.renders_per_day
				: SLOT_CHECK_DEFAULTS.renders_per_day,
		vision: typeof given.vision === "boolean" ? given.vision : SLOT_CHECK_DEFAULTS.vision,
	};
}

/** Each page names the check, and reads as a headless browser, which the deployment's bot filter leaves out. */
const MARK = "PloventSlotCheck/1.0";
export const SLOT_AGENTS: Record<Viewport["name"], string> = {
	desktop: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36 ${MARK}`,
	mobile: `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Mobile Safari/537.36 ${MARK}`,
};

/** The cookie `@plovent/worker` reads a preview from. */
const PREVIEW_COOKIE = "plovent_preview";

// ---------------------------------------------------------------------------
// What one arm of one viewport measured.

/** A page rendered at a viewport: what it measured, and where its screenshots are kept. */
export interface ArmMeasure {
	viewport: Viewport["name"];
	arm: "control" | "variant";
	/** Why it was not measured, in Plovent's words; null where it was. */
	failed: string | null;
	/** What the browser said where it failed: text that may come from the page, kept as data alone. */
	error?: string | null;
	status: number | null;
	preview: string | null;
	layout: Layout | null;
	cls: number | null;
	axe: AxeViolation[] | null;
	/** SHA-256 of the viewport's PNG, and of the slot region's, where shot and kept. */
	shot: string | null;
	slot_shot: string | null;
	/** How long its page took, load to its last screenshot. */
	ms: number;
}

/** A screenshot's key in the deployment's bucket. */
export const screenshotKey = (project: string, sha: string) => `slots/${project}/${sha}.png`;
/** Where the app reads it: the deployment's own origin. */
export const screenshotPath = (sha: string) => `/v0/slots/screenshots/${sha}.png`;

async function sha256Of(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const asJson = <T>(value: unknown): T | null => {
	if (typeof value !== "string") return null;
	try {
		return JSON.parse(value) as T;
	} catch {
		return null;
	}
};

// ---------------------------------------------------------------------------
// Comparisons, control against variant: pure.

const SERIOUS = new Set(["serious", "critical"]);

/** axe's violations the variant has that the control does not, by rule and node. */
export function newViolations(
	control: readonly AxeViolation[],
	variant: readonly AxeViolation[],
): AxeViolation[] {
	const seen = new Set(
		control.flatMap((rule) => rule.nodes.map((node) => `${rule.id}\u0000${node.target}`)),
	);
	const counts = new Map(control.map((rule) => [rule.id, rule.nodes.length]));
	return variant.flatMap((rule) => {
		const fresh = rule.nodes.filter((node) => !seen.has(`${rule.id}\u0000${node.target}`));
		// A node moved, its selector with it, is no new violation where the rule's count held.
		const more = rule.nodes.length - (counts.get(rule.id) ?? 0);
		if (fresh.length === 0 || more <= 0) return [];
		return [{ ...rule, nodes: fresh.slice(0, Math.max(more, 1)) }];
	});
}

/** A check from what each viewport measured, or a warning where one was not measured. */
type Pair = { viewport: Viewport["name"]; control: ArmMeasure; variant: ArmMeasure };

const measured = (pair: Pair) => pair.control.failed === null && pair.variant.failed === null;

/** Gate 4's accessibility check: axe's violations new against the control. */
export function axeCheck(pairs: readonly Pair[]): SlotCheck {
	const found: { viewport: string; rule: string; impact: string | null; nodes: Json[] }[] = [];
	let checked = 0;
	for (const pair of pairs) {
		if (!measured(pair) || !pair.control.axe || !pair.variant.axe) continue;
		checked += 1;
		for (const rule of newViolations(pair.control.axe, pair.variant.axe)) {
			found.push({
				viewport: pair.viewport,
				rule: rule.id,
				impact: rule.impact,
				nodes: rule.nodes.map((node) => ({ target: node.target, html: node.html })),
			});
		}
	}
	const base = { id: "axe", name: "Accessibility (axe), new against the control" };
	if (checked === 0) {
		return { ...base, status: "warn", detail: "Not run: no page was rendered with axe in it." };
	}
	if (found.length === 0) {
		return {
			...base,
			status: "pass",
			detail: `No violation the control lacks, at ${checked} viewport${checked === 1 ? "" : "s"} (WCAG 2.2 A and AA).`,
		};
	}
	const serious = found.some((one) => one.impact !== null && SERIOUS.has(one.impact));
	return {
		...base,
		status: serious ? "fail" : "warn",
		detail: `New against the control: ${found
			.map(
				(one) =>
					`\`${one.rule}\` (${one.impact ?? "unrated"}) ×${one.nodes.length} at ${one.viewport}`,
			)
			.join("; ")}.${serious ? " A serious or critical violation fails the variant." : ""}`,
		artifacts: {
			violations: found.map(({ nodes: _nodes, ...rest }) => rest),
			page: { nodes: found.map((one) => ({ rule: one.rule, nodes: one.nodes })) },
		},
	};
}

/** Gate 4's overflow check: the page or the slot reaching past the viewport, or its box, where the control does not. */
export function overflowCheck(pairs: readonly Pair[]): SlotCheck {
	const base = { id: "overflow", name: "Horizontal overflow" };
	const said: string[] = [];
	const page: Json[] = [];
	let status: CheckStatus = "pass";
	let checked = 0;
	for (const pair of pairs) {
		const control = pair.control.layout;
		const variant = pair.variant.layout;
		if (!measured(pair) || !control || !variant) continue;
		checked += 1;
		if (variant.page_overflow > control.page_overflow + 1) {
			status = "fail";
			said.push(
				`the page scrolls sideways by ${variant.page_overflow} px at ${pair.viewport} (the control's: ${control.page_overflow} px)`,
			);
		}
		const more = variant.overflowing.length - control.overflowing.length;
		const worst = (layout: Layout) => Math.max(0, ...layout.overflowing.map((one) => one.by));
		if (more > 0 || (variant.overflowing.length > 0 && worst(variant) > worst(control) + 1)) {
			status = "fail";
			said.push(
				`${variant.overflowing.length} of the slot's elements reach past the viewport or their box at ${pair.viewport}, by up to ${worst(variant)} px (the control's: ${control.overflowing.length})`,
			);
			page.push({ viewport: pair.viewport, overflowing: variant.overflowing });
		} else if (variant.overflowing.length > 0) {
			if (status === "pass") status = "warn";
			said.push(
				`${variant.overflowing.length} of the slot's elements overflow at ${pair.viewport}, as the control's do`,
			);
		}
	}
	if (checked === 0) {
		return { ...base, status: "warn", detail: "Not run: no page was rendered." };
	}
	return {
		...base,
		status,
		detail:
			said.length === 0
				? `Neither the page nor the slot overflows, at ${checked} viewport${checked === 1 ? "" : "s"}.`
				: `${said.join("; ")}.`,
		...(page.length > 0 ? { artifacts: { page } } : {}),
	};
}

/** CLS past the control's by more than this fails. */
export const CLS_FAIL_DELTA = 0.1;
/** …and by more than this warns, as does crossing Core Web Vitals' "good", 0.1. */
export const CLS_WARN_DELTA = 0.02;
const CLS_GOOD = 0.1;

/** Gate 4's layout shift check: CLS while loading, against the control's. */
export function clsCheck(pairs: readonly Pair[]): SlotCheck {
	const base = { id: "cls", name: "Layout shift (CLS) against the control" };
	const said: string[] = [];
	const values: Json[] = [];
	let status: CheckStatus = "pass";
	for (const pair of pairs) {
		const control = pair.control.cls;
		const variant = pair.variant.cls;
		if (!measured(pair) || control === null || variant === null) continue;
		values.push({ viewport: pair.viewport, control, variant });
		const delta = Math.round((variant - control) * 10_000) / 10_000;
		if (delta > CLS_FAIL_DELTA) {
			status = "fail";
			said.push(`${variant} at ${pair.viewport}, ${delta} past the control's ${control}`);
		} else if (delta > CLS_WARN_DELTA || (variant > CLS_GOOD && control <= CLS_GOOD)) {
			if (status === "pass") status = "warn";
			said.push(`${variant} at ${pair.viewport}, against the control's ${control}`);
		}
	}
	if (values.length === 0) {
		return { ...base, status: "warn", detail: "Not measured: no page was rendered." };
	}
	return {
		...base,
		status,
		detail:
			said.length === 0
				? `Within ${CLS_WARN_DELTA} of the control's at ${values.length} viewport${values.length === 1 ? "" : "s"}.`
				: `CLS ${said.join("; ")}.`,
		artifacts: { cls: values },
	};
}

// ---------------------------------------------------------------------------
// The gates.

/** What a proposal's gates in its request are run with: gates 1 and 2, and whether it renders. */
export interface InlineAsked {
	store: FlagStore;
	slot: SlotEntry;
	props: Json;
	/** The page sent, else null for the slot's first route on the project's main host (the first of `hosts`). */
	page: string | null;
	settings: SlotCheckSettings;
	/** The project's own hosts, as the SEO check reads them (`ownHosts`): its `site_hosts`, else those configured or learned, never its events'. */
	hosts: () => Promise<Set<string>>;
	previewKey?: (() => Promise<Uint8Array>) | undefined;
	gates: SlotGateOptions;
	/** Whether the deployment runs renders apart from the request (`SLOT_RENDERS`). */
	jobs: boolean;
	now: () => number;
}

/** What gates 1 and 2 found, and the render owed where one is. */
export interface InlineFound {
	/** Gates 1 and 2's checks, and the render's `pending` where one is owed, else its warning. */
	checks: SlotCheck[];
	/** The brand pack's hash the lints read, where they read one. */
	brand: string | null;
	hosts: string[];
	/** The page to render on, where a render is owed. */
	render: { page: string } | null;
}

/** What a proposal's render is run with, apart from its request: plain data, but the deployment's own. */
export interface RenderAsked {
	project: string;
	store: FlagStore;
	/** The slot's key. */
	slot: string;
	/** The deployed catalogue's id: a control's render is reused only within one build's. */
	catalogue: number;
	flag: string;
	variant: string;
	control: string;
	/** The spec hash of the variant's value: what its slot's element says it shows (`data-spec`). */
	spec?: string | null;
	page: string;
	hosts: readonly string[];
	settings: SlotCheckSettings;
	previewKey?: (() => Promise<Uint8Array>) | undefined;
	/** The deployment's own origin, which a rendered page never reaches: its ingest, its flags. */
	deployment: string | null;
	gates: SlotGateOptions;
	now: () => number;
}

/** What the render found: its checks (gates 3 to 6), and the screenshots taken. */
export interface RenderFound {
	checks: SlotCheck[];
	screenshots: EvidenceScreenshot[];
	rendered: boolean;
	/** What each arm measured at each viewport. */
	measures: ArmMeasure[];
	/** Why it is worth trying again (the browser not opened), where it is. */
	retry: string | null;
}

const checksOf = (store: FlagStore) => (asked: SlotChecksOp) =>
	store.slotChecks ? store.slotChecks(asked) : Promise.resolve(null);

/** Gate 2: the brand pack's lints, each lint one check, its findings beside it. */
export async function lintChecks(
	asked: Pick<InlineAsked, "gates" | "props" | "slot" | "store">,
	hosts: readonly string[],
): Promise<{ checks: SlotCheck[]; brand: string | null }> {
	if (!asked.gates.lint) {
		return {
			checks: [
				{
					id: "lint",
					name: "Brand lints",
					status: "warn",
					detail: "Not run: this deployment has no brand pack lints.",
				},
			],
			brand: null,
		};
	}
	const { findings, brand } = await asked.gates.lint({
		props: asked.props,
		schema: asked.slot.schema,
		hosts,
		store: asked.store,
	});
	const byId = new Map<string, LintFinding[]>();
	for (const finding of findings) {
		byId.set(finding.id, [...(byId.get(finding.id) ?? []), finding]);
	}
	const order: Record<CheckStatus, number> = { pass: 0, warn: 1, fail: 2 };
	const checks = [...byId].map(([id, found]): SlotCheck => {
		const status = found.reduce<CheckStatus>(
			(worst, one) => (order[one.severity] > order[worst] ? one.severity : worst),
			"pass",
		);
		const problems = found.filter((one) => one.severity !== "pass");
		return {
			id: `lint.${id}`,
			name: `Lint: ${id.replaceAll("_", " ")}`,
			status,
			detail:
				problems.length === 0
					? (found[0]?.detail ?? "Nothing found.")
					: problems.map((one) => `${one.path || "/"}: ${one.detail}`).join(" "),
			...(problems.length > 0 ? { artifacts: { findings: problems } } : {}),
		};
	});
	return { checks, brand };
}

/** A route of the slot's that names one page: no wildcard, no parameter. */
const plainRoute = (route: string) => route.startsWith("/") && !/[*:$[\]{}()]/u.test(route);

/**
 * Whether a catalogue route (`/`, `/posts/$id`, `/blog/[slug]`, `/docs/$`,
 * `/[...rest]`, `*`) may be the page at `path`, read as `@plovent/worker`
 * reads the route map, leniently: a group (`(marketing)`) or a pathless
 * layout (`_auth`) is no part of the path; a route not ending in `/` may be
 * a layout, so its pages below it are its too; and a segment written in a
 * way not read here matches. A slot is never refused a page it may be on.
 */
export function routeMatches(route: string, path: string): boolean {
	if (route === "*") return true;
	const want = route
		.split("/")
		.filter((part) => part !== "" && !/^\(.+\)$/u.test(part) && !part.startsWith("_"));
	const have = path
		.replace(/\/index\.html$/u, "/")
		.replace(/\.html$/u, "")
		.split("/")
		.filter((part) => part !== "");
	for (const [index, written] of want.entries()) {
		const part = written.length > 1 && written.endsWith("_") ? written.slice(0, -1) : written;
		if (part === "$" || part === "{$}" || /^\[\.\.\.[^\]]*\]$/u.test(part)) return true;
		// Anything else with a parameter, an optional segment, a pattern: taken to match.
		if (/[$[\]{}()*?\\]/u.test(part)) return true;
		const at = have[index];
		if (at === undefined) return false;
		let decoded = at;
		try {
			decoded = decodeURIComponent(at);
		} catch {
			// as it is, then
		}
		if (part !== decoded && part !== at) return false;
	}
	// An index route (`/`, `/posts/`) is its own page alone.
	return route.endsWith("/") ? have.length === want.length : true;
}

/**
 * Why a page sent for a variant's render is not one of its slot's, or null
 * where it is: an `https:` URL whose path is one of the slot's routes in the
 * deployed catalogue (any, for a slot the catalogue routes nowhere). The
 * host is the project's own, which the render's fetch holds it to.
 */
export function pageRefusal(page: string, slot: SlotEntry): string | null {
	let url: URL;
	try {
		url = new URL(page);
	} catch {
		return "Not a URL: one of the site's `https://` pages showing the slot.";
	}
	if (url.protocol !== "https:") return "One of the site's `https://` pages showing the slot.";
	if (slot.routes.length === 0 || slot.routes.some((route) => routeMatches(route, url.pathname)))
		return null;
	return `Not a page of the slot \`${slot.key}\`: its path is none of the routes the deployed catalogue renders it on (${slot.routes.map((route) => `\`${route}\``).join(", ")}).`;
}

/** The page a variant is rendered on: the one sent, else its slot's first plain route on the project's main host (the first of its own). */
export function pageFor(
	sent: string | null,
	slot: SlotEntry,
	hosts: ReadonlySet<string>,
): string | null {
	if (sent) return sent;
	const route = slot.routes.find(plainRoute);
	const [host] = hosts;
	return route && host ? `https://${host}${route}` : null;
}

/** Waits, a test's way where it gives one. */
const waiter = (gates: SlotGateOptions) =>
	gates.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/**
 * Whether the site's Worker shows the variant's preview on the page yet: a
 * new variant waits for its flags feed (30 s), so it is asked again, within
 * `previewWaitMs`. Null where it shows it, else why not.
 */
async function previewShown(
	asked: RenderAsked,
	page: string,
	hosts: ReadonlySet<string>,
	cookie: string,
	limits: GateLimits,
	deadline: number,
): Promise<string | null> {
	const fetcher = asked.gates.fetch ?? ((url, init) => fetch(url, init));
	const sleep = waiter(asked.gates);
	const until = Math.min(deadline, asked.now() + limits.previewWaitMs);
	const budget = { used: 0, max: 30 };
	let said = "no answer";
	for (;;) {
		const fetched = await fetchPage(fetcher, page, {
			agent: SLOT_AGENTS.desktop,
			cookie: `${PREVIEW_COOKIE}=${encodeURIComponent(cookie)}`,
			hosts,
			budget,
			timeoutMs: limits.pageTimeoutMs,
		});
		if (fetched.failed?.code === "refused")
			return `the page was not fetched: ${fetched.failed.detail}`;
		const timing = workerTiming(fetched.headers);
		if (fetched.failed === null && timing === null) {
			return "the site answers with no `Server-Timing: plovent…`, so no Plovent Worker (`@plovent/worker`) shows previews on it";
		}
		// A prerendered page shows a variant only by the fragment its build rendered: one made since has none.
		if (timing?.preview === "shown" && fragmentMissing(timing, asked.slot)) {
			return "the page is prerendered, and the site's build has no fragment for this variant (`slot_fragment_missing`), so its Worker shows the control in its place: build and deploy the site again, which renders each live variant of the slot, then propose it again under its `variant` key with the same props, which keeps its value and renders it again";
		}
		if (timing?.preview === "shown") return null;
		said = fetched.failed
			? fetched.failed.detail
			: `its Worker said \`preview ${timing?.preview ?? "nothing"}\``;
		if (asked.now() + limits.previewPollMs > until) break;
		await sleep(limits.previewPollMs);
	}
	return `the site's Worker did not show the variant's preview within ${Math.round(limits.previewWaitMs / 1000)} s (${said})`;
}

/** One arm at one viewport: loaded, settled, measured, axe run, shot. */
async function measureArm(
	session: RenderSession,
	asked: RenderAsked,
	given: {
		viewport: Viewport;
		arm: "control" | "variant";
		page: string;
		token: string;
		hosts: ReadonlySet<string>;
		axe: string | null;
		limits: GateLimits;
		ownOrigin: string | null;
	},
): Promise<ArmMeasure> {
	const started = asked.now();
	const result: ArmMeasure = {
		viewport: given.viewport.name,
		arm: given.arm,
		failed: null,
		error: null,
		status: null,
		preview: null,
		layout: null,
		cls: null,
		axe: null,
		shot: null,
		slot_shot: null,
		ms: 0,
	};
	const page = await session.page();
	try {
		const loaded = await page.load(given.page, {
			viewport: given.viewport,
			agent: SLOT_AGENTS[given.viewport.name],
			cookie: { name: PREVIEW_COOKIE, value: given.token },
			timeoutMs: given.limits.pageTimeoutMs,
			allows: (request) => {
				// Nothing but reads: no analytics, no form, no beacon leaves a rendered page.
				if (request.method !== "GET" && request.method !== "HEAD") return false;
				let url: URL;
				try {
					url = new URL(request.url);
				} catch {
					return false;
				}
				if (url.protocol === "data:" || url.protocol === "blob:") return true;
				// Never the deployment itself: its ingest, its flags.
				if (given.ownOrigin !== null && url.origin === given.ownOrigin) return false;
				// The page's own frame goes only to the project's hosts; what it loads may come from a CDN.
				if (request.navigation) return refusalOf(url, given.hosts) === null;
				return url.protocol === "https:";
			},
		});
		result.status = loaded.status;
		result.preview = workerTiming(timingHeaders(loaded))?.preview ?? null;
		if (loaded.status === null || loaded.status >= 400) {
			result.failed = `the page answered ${loaded.status ?? "nothing"}`;
			return result;
		}
		if (
			given.arm === "variant" &&
			fragmentMissing(workerTiming(timingHeaders(loaded)), asked.slot)
		) {
			result.failed =
				"the site's Worker had no fragment of the variant for the prerendered page, so showed the control";
			return result;
		}
		await page.evaluate(SCRIPTS.settle(given.limits.settleMs));
		result.layout = asJson<Layout>(await page.evaluate(SCRIPTS.layout(asked.slot)));
		result.cls = asJson<{ cls: number | null }>(await page.evaluate(SCRIPTS.shifts()))?.cls ?? null;
		if (given.axe) {
			await page.evaluate(given.axe);
			result.axe =
				asJson<{ violations?: AxeViolation[] }>(await page.evaluate(SCRIPTS.axe()))?.violations ??
				null;
		}
		const keep = async (bytes: Uint8Array) => {
			const sha = await sha256Of(bytes);
			await asked.gates.screenshots?.put(screenshotKey(asked.project, sha), bytes, "image/png");
			return sha;
		};
		if (asked.gates.screenshots) {
			result.shot = await keep(await page.screenshot());
			const rect = result.layout?.rect;
			if (rect && rect.width > 0 && rect.height > 0) {
				result.slot_shot = await keep(
					await page.screenshot({
						x: rect.x,
						y: rect.y,
						width: Math.min(rect.width, given.viewport.width),
						height: Math.min(rect.height, given.limits.maxShotHeight),
					}),
				);
			}
		}
	} catch (error) {
		// What the browser says may carry the page's own text: kept apart, never in a check's words.
		result.failed = "the page did not load, or could not be measured, in the browser";
		result.error =
			error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
	} finally {
		result.ms = asked.now() - started;
		await page.close().catch(() => undefined);
	}
	return result;
}

/** A load's `Server-Timing`, as headers. */
const timingHeaders = (loaded: Loaded): Headers | null =>
	loaded.serverTiming ? new Headers({ "server-timing": loaded.serverTiming }) : null;

const controlKey = (asked: RenderAsked, page: string, viewport: Viewport) =>
	`${asked.catalogue}:${asked.slot}:${page}:${viewport.name}`;

/** Gate 3's outcome where nothing was rendered: one warning saying why. */
const skipped = (detail: string): SlotCheck => ({
	id: "render",
	name: "Rendered at two viewports",
	status: "warn",
	detail: `Not rendered: ${detail}. The layout, axe, layout shift and screenshot gates did not run.`,
});

/** The checks the render owes, `pending` until it is done or its time is up. */
export function pendingChecks(settings: SlotCheckSettings, now: number): SlotCheck[] {
	const until = new Date(now + PENDING_RENDER_MS).toISOString();
	const detail = `Pending: the page is being rendered against the control, apart from the proposal; final by ${until}.`;
	return [
		{ id: "render", name: "Rendered at two viewports", status: "pending", detail },
		{ id: "axe", name: "Accessibility (axe), new against the control", status: "pending", detail },
		{ id: "overflow", name: "Horizontal overflow", status: "pending", detail },
		{ id: "cls", name: "Layout shift (CLS) against the control", status: "pending", detail },
		{ id: "screenshots", name: "Screenshots", status: "pending", detail },
		...(settings.vision
			? [{ id: "vision", name: "Vision check", status: "pending" as const, detail }]
			: []),
	];
}

/**
 * Gates 1 and 2 for one variant already written to its draft (gate 1, its
 * schema, ran before the write, so it passed), and whether its page is
 * rendered: the render's checks `pending` where it is, else its warning.
 */
export async function inlineGates(asked: InlineAsked): Promise<InlineFound> {
	const checks: SlotCheck[] = [
		{
			id: "schema",
			name: "Schema and locked props",
			status: "pass",
			detail: `Valid against the slot's schema (version ${asked.slot.version}); no locked prop set.`,
		},
	];
	let hosts: Set<string>;
	try {
		hosts = await asked.hosts();
	} catch {
		hosts = new Set();
	}
	const lints = await lintChecks(asked, [...hosts]);
	checks.push(...lints.checks);
	const found: InlineFound = { checks, brand: lints.brand, hosts: [...hosts], render: null };
	const why = await renderRefusal(asked, hosts);
	if (typeof why === "string") {
		checks.push(skipped(why));
		return found;
	}
	checks.push(...pendingChecks(asked.settings, asked.now()));
	found.render = why;
	return found;
}

/**
 * Gates 3 to 6 for one variant on its page: the render's checks, and the
 * screenshots taken. Run apart from the proposal; a browser not opened is
 * said in `retry` beside its warning, so a job may try it again.
 */
export async function renderGates(asked: RenderAsked): Promise<RenderFound> {
	const limits = { ...GATE_LIMITS, ...asked.gates.limits };
	const checks: SlotCheck[] = [];
	const found: RenderFound = {
		checks,
		screenshots: [],
		rendered: false,
		measures: [],
		retry: null,
	};
	const { browser } = asked.gates;
	if (!browser || !asked.previewKey) {
		checks.push(
			skipped(
				browser
					? "this deployment signs no preview links"
					: "this deployment has no Browser Run binding (`BROWSER`)",
			),
		);
		return found;
	}
	const hosts = new Set(asked.hosts);
	const { page } = asked;
	const deadline = asked.now() + limits.budgetMs;
	const key = await previewKeyFor(await asked.previewKey(), asked.project);
	const tokenOf = (variant: string) =>
		mintPreview(key, {
			project: asked.project,
			flag: asked.flag,
			variant,
			// As short as the render: a token seen by the site is good for minutes.
			expiresAt: asked.now() + limits.budgetMs + 60_000,
		});
	const tokens = { control: await tokenOf(asked.control), variant: await tokenOf(asked.variant) };
	const notShown = await previewShown(asked, page, hosts, tokens.variant, limits, deadline);
	if (notShown) {
		checks.push(skipped(notShown));
		return found;
	}
	const axe = asked.gates.axe ? await asked.gates.axe().catch(() => null) : null;
	const store = checksOf(asked.store);
	const pairs: Pair[] = [];
	let session: RenderSession | null = null;
	try {
		session = await browser.open({ hosts: [...hosts] });
		found.rendered = true;
		for (const viewport of VIEWPORTS) {
			const given = {
				viewport,
				page,
				hosts,
				axe,
				limits,
				ownOrigin: asked.deployment,
			};
			const cachedAt = asked.now() - CONTROL_RENDER_MS;
			const cached = (await store({
				op: "control",
				key: controlKey(asked, page, viewport),
				since: cachedAt,
			})) as { doc: ArmMeasure } | null;
			const control =
				cached && cached.doc.failed === null && (axe === null || cached.doc.axe !== null)
					? cached.doc
					: asked.now() > deadline
						? timedOut(viewport, "control")
						: await measureArm(session, asked, { ...given, arm: "control", token: tokens.control });
			if (!cached && control.failed === null) {
				await store({
					op: "put_control",
					render: {
						key: controlKey(asked, page, viewport),
						at: asked.now(),
						doc: control as never,
					},
				});
			}
			const variant =
				asked.now() > deadline
					? timedOut(viewport, "variant")
					: await measureArm(session, asked, { ...given, arm: "variant", token: tokens.variant });
			pairs.push({ viewport: viewport.name, control, variant });
		}
	} catch (error) {
		const why = `the browser could not be opened (${error instanceof Error ? error.message.slice(0, 200) : "error"})`;
		found.rendered = false;
		found.retry = why;
		checks.push(skipped(why));
		return found;
	} finally {
		await session?.close().catch(() => undefined);
	}
	found.measures = pairs.flatMap((pair) => [pair.control, pair.variant]);
	checks.push(renderCheck(pairs, page, asked.spec ?? null));
	checks.push(axeCheck(pairs), overflowCheck(pairs), clsCheck(pairs));
	found.screenshots = screenshotsOf(pairs, asked.variant);
	checks.push(screenshotCheck(pairs, asked.gates.screenshots !== undefined));
	if (asked.settings.vision) checks.push(await visionCheck(asked, pairs));
	return found;
}

const timedOut = (viewport: Viewport, arm: "control" | "variant"): ArmMeasure => ({
	viewport: viewport.name,
	arm,
	failed: "the proposal's time to render ran out",
	error: null,
	status: null,
	preview: null,
	layout: null,
	cls: null,
	axe: null,
	shot: null,
	slot_shot: null,
	ms: 0,
});

/** Why the variant is not rendered, or the page it is rendered on. */
async function renderRefusal(
	asked: InlineAsked,
	hosts: ReadonlySet<string>,
): Promise<string | { page: string }> {
	if (!asked.settings.render) return "the project turned rendering off (`slot_checks.render`)";
	if (!asked.gates.browser) return "this deployment has no Browser Run binding (`BROWSER`)";
	if (!asked.jobs) {
		return "this deployment runs no renders apart from a request (its `SLOT_RENDERS` Workflow is not bound)";
	}
	if (!asked.previewKey) {
		return "this deployment signs no preview links (its `COOKIELESS` Durable Object is not bound)";
	}
	const page = pageFor(asked.page, asked.slot, hosts);
	if (hosts.size === 0) {
		return "the project has no host of its own yet to render on: one is learned once the site's Worker serves a page (`@plovent/worker` with the `Site` binding or a proxy secret), or set `site_hosts` in its settings (`PATCH /v0/project/settings`) to the hosts its site is served on";
	}
	if (!page) {
		return "there is no page to render on: send `page`, one of the site's `https://` pages showing the slot";
	}
	let url: URL;
	try {
		url = new URL(page);
	} catch {
		return "`page` is not a URL";
	}
	const refused = refusalOf(url, hosts);
	if (refused) return `the page is not one the deployment fetches: ${refused}`;
	const since = asked.now() - 86_400_000;
	const renders = (await checksOf(asked.store)({ op: "renders", since })) as number | null;
	if ((renders ?? 0) >= asked.settings.renders_per_day) {
		return `the project's ${asked.settings.renders_per_day} renders a day are spent (\`slot_checks.renders_per_day\`)`;
	}
	return { page: url.href };
}

/**
 * Gate 3: whether each page rendered, and the variant was shown in its slot:
 * its slot's element found, saying the variant's value (`data-spec`). A
 * failure of the variant's page alone, where the control's rendered, fails
 * it; anything else not rendered warns, which holds a limited credential's
 * launch (`holdOf`). What the browser or the page said is kept as data.
 */
export function renderCheck(pairs: readonly Pair[], page: string, spec: string | null): SlotCheck {
	const base = { id: "render", name: "Rendered at two viewports" };
	const failed = pairs.flatMap((pair) =>
		[pair.control, pair.variant]
			.filter((one) => one.failed !== null)
			.map((one) => `the ${one.arm} at ${one.viewport}: ${one.failed}`),
	);
	const errors = pairs.flatMap((pair) =>
		[pair.control, pair.variant]
			.filter((one) => typeof one.error === "string")
			.map((one) => ({ viewport: one.viewport, arm: one.arm, error: one.error })),
	);
	// The variant's own page failing, the control's not: what the variant does to the page.
	const variantFailed = pairs.some(
		(pair) =>
			pair.control.failed === null &&
			(pair.variant.failed !== null ||
				(pair.control.layout?.found === true && pair.variant.layout?.found === false)),
	);
	const notFound = pairs.filter(
		(pair) => measured(pair) && pair.variant.layout !== null && !pair.variant.layout.found,
	);
	// Its slot's element says what value it shows: another than the variant's is no render of it.
	const elsewhere =
		spec === null
			? []
			: pairs.filter(
					(pair) =>
						measured(pair) &&
						pair.variant.layout?.found === true &&
						pair.variant.layout.spec !== spec,
				);
	const same = pairs.filter(
		(pair) =>
			measured(pair) && pair.control.shot !== null && pair.control.shot === pair.variant.shot,
	);
	const artifacts = {
		page,
		measured: pairs.map((pair) => ({
			viewport: pair.viewport,
			control: { status: pair.control.status, preview: pair.control.preview, ms: pair.control.ms },
			variant: { status: pair.variant.status, preview: pair.variant.preview, ms: pair.variant.ms },
		})),
		...(errors.length > 0 || elsewhere.length > 0
			? {
					page: {
						...(errors.length > 0 ? { errors } : {}),
						...(elsewhere.length > 0
							? {
									shown: elsewhere.map((pair) => ({
										viewport: pair.viewport,
										spec: pair.variant.layout?.spec ?? null,
									})),
								}
							: {}),
					},
				}
			: {}),
	};
	if (failed.length > 0 || variantFailed) {
		return {
			...base,
			status: variantFailed ? "fail" : "warn",
			detail: variantFailed
				? `The variant's page failed where the control's rendered: ${
						failed.length > 0
							? failed.join("; ")
							: "the slot's element is on the control's page and not on the variant's"
					}.`
				: `Not rendered: not every page was measured: ${failed.join("; ")}.`,
			artifacts,
		};
	}
	if (notFound.length > 0) {
		return {
			...base,
			status: "warn",
			detail: `Not rendered: the slot's element (\`<plovent-slot data-slot>\`) is not on the page at ${notFound.map((pair) => pair.viewport).join(" and ")}, so the variant was not seen in it: render on a page of the slot's routes.`,
			artifacts,
		};
	}
	if (elsewhere.length > 0) {
		return {
			...base,
			status: "warn",
			detail: `Not rendered: the slot showed another value than the variant's at ${elsewhere.map((pair) => pair.viewport).join(" and ")} (its \`data-spec\` is not the variant's spec hash), so the page measured is not the variant's: a variant the site's slot refuses, or a prerendered page built before it, shows the control.`,
			artifacts,
		};
	}
	// Shown in its slot, by its `data-spec`, the variant was rendered however alike it looks.
	if (spec === null && same.length === pairs.length && pairs.length > 0) {
		return {
			...base,
			status: "warn",
			detail:
				"Rendered, but the variant's page looks exactly as the control's at every viewport: check its props render (a variant the site's slot refuses shows the control).",
			artifacts,
		};
	}
	return {
		...base,
		status: "pass",
		detail: `The control and the variant rendered at ${pairs.map((pair) => pair.viewport).join(" and ")}, each shown by the site's Worker as a preview${spec === null ? "" : ", the variant in its slot"}.`,
		artifacts,
	};
}

/** The screenshots a request carries: each arm at each viewport, its slot's region where shot. */
function screenshotsOf(pairs: readonly Pair[], variant: string): EvidenceScreenshot[] {
	return pairs.flatMap((pair) =>
		[pair.control, pair.variant].flatMap((one): EvidenceScreenshot[] => {
			const sha = one.slot_shot ?? one.shot;
			if (!sha) return [];
			return [
				{
					viewport: one.viewport,
					arm: one.arm,
					variant: one.arm === "variant" ? variant : null,
					key: sha,
					url: screenshotPath(sha),
					alt: `${one.arm === "control" ? "The control" : `The variant ${variant}`} at ${one.viewport}, ${one.slot_shot ? "the slot" : "the viewport"}`,
					source: "plovent",
				},
			];
		}),
	);
}

/** Gate 5: the screenshots kept. */
function screenshotCheck(pairs: readonly Pair[], kept: boolean): SlotCheck {
	const base = { id: "screenshots", name: "Screenshots" };
	if (!kept) {
		return {
			...base,
			status: "warn",
			detail: "Not kept: this deployment has no screenshot bucket (`SCREENSHOTS`).",
		};
	}
	const shots = pairs.flatMap((pair) =>
		[pair.control, pair.variant].flatMap((one) =>
			[one.shot, one.slot_shot]
				.filter((sha): sha is string => sha !== null)
				.map((sha) => ({ viewport: one.viewport, arm: one.arm, url: screenshotPath(sha) })),
		),
	);
	return {
		...base,
		status: shots.length > 0 ? "pass" : "warn",
		detail:
			shots.length > 0
				? `${shots.length} kept: the viewport and the slot's region, for the control and the variant at each viewport.`
				: "None was taken.",
		artifacts: { shots },
	};
}

/** Gate 6: a vision model's look, where the project turned it on. */
async function visionCheck(asked: RenderAsked, pairs: readonly Pair[]): Promise<SlotCheck> {
	const base = { id: "vision", name: "Vision check" };
	const { vision, screenshots } = asked.gates;
	if (!vision || !screenshots) {
		return {
			...base,
			status: "warn",
			detail:
				"Not run: the project turned it on (`slot_checks.vision`), but this deployment has no vision model for it.",
		};
	}
	const said: string[] = [];
	let status: CheckStatus = "pass";
	const order: Record<CheckStatus, number> = { pass: 0, warn: 1, fail: 2 };
	for (const pair of pairs) {
		const control = pair.control.slot_shot ?? pair.control.shot;
		const variant = pair.variant.slot_shot ?? pair.variant.shot;
		if (!control || !variant) continue;
		const bytes = async (sha: string) => {
			const kept = await screenshots.get(screenshotKey(asked.project, sha));
			if (!kept) return null;
			return kept.body instanceof Uint8Array
				? kept.body
				: new Uint8Array(await new Response(kept.body).arrayBuffer());
		};
		const [a, b] = await Promise.all([bytes(control), bytes(variant)]);
		if (!a || !b) continue;
		try {
			const looked = await vision({
				slot: asked.slot,
				viewport: pair.viewport,
				control: a,
				variant: b,
			});
			if (order[looked.status] > order[status]) status = looked.status;
			said.push(`${pair.viewport}: ${looked.detail.slice(0, 500)}`);
		} catch {
			if (status === "pass") status = "warn";
			said.push(`${pair.viewport}: the model did not answer`);
		}
	}
	return {
		...base,
		status: said.length === 0 ? "warn" : status,
		detail: said.length === 0 ? "Not run: no screenshots to look at." : said.join(" "),
	};
}
