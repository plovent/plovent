/**
 * The props editor (API.md §5.67): the site's page framed with a session the
 * API made for the person, sandboxed, the frame heard only from its own
 * window and the site's origin; a slot's form drawn from its fields, each
 * kind, its counters and limits holding Save back; a save sent as the
 * slot's draft and the frame opened again on it; the draft submitted for
 * approval; a request sent to the agent; and the Slots page's pages,
 * drafts and requests.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
	const tag = document.createElement("meta");
	tag.name = "plovent-changes";
	tag.content = "slot_draft:write";
	document.head.appendChild(tag);
});

import { button, click, renderApp, type Sent, type, until } from "../../lib/stand-in.tsx";
import { frameMessage, highlight, pageUrlOf } from "./frame.ts";
import { problemOf, problemsOf, propsOf, valuesOf } from "./values.ts";
import type { SlotField } from "../../lib/api.ts";

const SITE = "https://shop.example";
const APP_ORIGIN = window.location.origin;

const field = (over: Partial<SlotField> & Pick<SlotField, "name" | "kind">): SlotField => ({
	path: `/${over.name}`,
	label: over.name[0]?.toUpperCase() + over.name.slice(1),
	required: false,
	locked: false,
	nullable: false,
	description: null,
	...over,
});

const FIELDS: SlotField[] = [
	field({ name: "headline", kind: "text", max_length: 20, required: true }),
	field({ name: "body", kind: "textarea", max_length: 400 }),
	field({
		name: "tone",
		kind: "enum",
		options: [
			{ value: "default", label: "default" },
			{ value: "bold", label: "bold" },
		],
	}),
	field({
		name: "accent",
		kind: "token",
		token_type: "color",
		options: [{ value: "color.brand", label: "color.brand" }],
	}),
	field({ name: "image", kind: "image", generated_allowed: false }),
	field({ name: "banner", kind: "boolean" }),
	field({ name: "stars", kind: "number", minimum: 0, maximum: 5 }),
	field({
		name: "cta",
		kind: "group",
		fields: [field({ name: "label", kind: "text", path: "/cta/label", max_length: 24 })],
	}),
	field({
		name: "bullets",
		kind: "list",
		item: field({ name: "[]", kind: "text", path: "/bullets/-" }),
		max_items: 3,
	}),
	field({ name: "layout", kind: "unsupported", why: "It is one of several shapes." }),
	field({ name: "price", kind: "text", locked: true }),
];

const FORM = {
	slot: "hero",
	version: 1,
	schema_hash: "a".repeat(64),
	fields: FIELDS,
	locked: ["price"],
	routes: ["/"],
	brand: { hash: "b".repeat(64), enums: { color: ["color.brand"] } },
	experiment: null as unknown,
	requests_open: 0,
	editor: true,
};

const DRAFT = {
	id: 7,
	name: "Slot hero",
	status: "draft",
	flag: "slot-hero",
	variants: [
		{ key: "control", control: true, props: null, checks: null },
		{
			key: "variant_1",
			control: false,
			props: { headline: "Ship today" },
			checks: {
				id: "chk_1",
				status: "warn",
				current: true,
				by: "oauth:mia",
				at: "2026-11-18T10:00:00Z",
			},
		},
	],
	requests: [],
};

let unmount: (() => void) | undefined;
afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

const text = () => document.body.textContent ?? "";
const iframe = () => document.querySelector("iframe");

function answers(form: typeof FORM = FORM) {
	let sessions = 0;
	return (sent: Sent): Response | undefined => {
		if (sent.path === "/slots/edit_sessions") {
			sessions++;
			const body = sent.body as { variant?: string };
			return Response.json(
				{
					url: `${SITE}/?__plovent_preview=pe1.session${sessions}${body.variant ? `.${body.variant}` : ""}`,
					editor_origin: APP_ORIGIN,
					flag: body.variant ? "slot-hero" : null,
					variant: body.variant ?? null,
					expires_at: "2026-11-18T12:15:00Z",
				},
				{ status: 201 },
			);
		}
		if (sent.path === "/slots/hero/form") return Response.json(form);
		if (sent.path === "/slots/hero/drafts") {
			return Response.json(
				{
					variant: "variant_1",
					checks: { status: "warn", checks: [] },
					preview_url: null,
					next: "",
				},
				{ status: 201 },
			);
		}
		if (sent.path === "/slots/hero/drafts/submit") {
			return Response.json(
				{ approval_required: true, request: { id: 12, approve_url: null } },
				{ status: 202 },
			);
		}
		if (sent.path === "/slots/requests" && sent.method === "POST") {
			return Response.json({ id: "sr_1", status: "open" }, { status: 201 });
		}
		return undefined;
	};
}

describe("the props editor", () => {
	it("frames the site's page with the person's session, sandboxed, and draws each field kind", async () => {
		const app = await renderApp(
			`/slots/edit?page=${encodeURIComponent(`${SITE}/`)}&slot=hero`,
			answers(),
		);
		unmount = app.unmount;
		await until(() => iframe() !== null && text().includes("Headline"));
		const frame = iframe() as HTMLIFrameElement;
		const columns = frame.closest(".grid-cols-editor");
		expect(columns?.children).toHaveLength(2);
		expect(columns?.querySelector(":scope > .col-span-full")).toBeNull();
		expect(frame.getAttribute("src")).toBe(`${SITE}/?__plovent_preview=pe1.session1`);
		// Never navigating the app away, nor opening it as its own origin's.
		expect(frame.getAttribute("sandbox")).toBe(
			"allow-scripts allow-same-origin allow-forms allow-popups",
		);
		expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
		expect(app.sent).toContainEqual(
			expect.objectContaining({
				method: "POST",
				path: "/slots/edit_sessions",
				body: { url: `${SITE}/`, slot: "hero" },
			}),
		);
		for (const label of [
			"Body",
			"Tone",
			"Accent",
			"Alt text",
			"Banner",
			"Stars",
			"Cta",
			"Bullets",
		]) {
			expect(text(), label).toContain(label);
		}
		// A required text empty says so; a text's counter against its limit.
		expect(text()).toContain("HeadlineRequired");
		expect(text()).toContain("0/400");
		expect(text()).toContain("New variant");
		expect(text()).toContain("One of the brand's color tokens.");
		expect(text()).toContain("Not editable here. It is one of several shapes.");
		expect(text()).toContain("Set by the site's code");
	});

	it("holds Save back past a limit, saves the draft, and opens the frame again on it", async () => {
		const app = await renderApp(
			`/slots/edit?page=${encodeURIComponent(`${SITE}/`)}&slot=hero`,
			answers(),
		);
		unmount = app.unmount;
		await until(() => text().includes("0/20"));
		const headline = [...document.querySelectorAll("input")].find(
			(one) => one.closest("label, div")?.textContent?.includes("Headline") && one.type === "text",
		) as HTMLInputElement;
		type(headline, "x".repeat(25));
		await until(() => text().includes("5 over the 20-character limit"));
		const save = button("Save as a new variant");
		expect(save.hasAttribute("disabled") || save.getAttribute("aria-disabled") === "true").toBe(
			true,
		);
		type(headline, "Ship today");
		await until(() => text().includes("10/20"));
		await click(button("Save as a new variant"));
		await until(() => app.sent.some((one) => one.path === "/slots/hero/drafts"));
		const saved = app.sent.find((one) => one.path === "/slots/hero/drafts");
		expect(saved?.body).toMatchObject({
			props: { headline: "Ship today", banner: false },
			page: `${SITE}/`,
		});
		// The locked prop and the one it does not draw are never sent.
		const sentProps = (saved?.body as { props?: object } | undefined)?.props ?? {};
		expect(Object.keys(sentProps)).not.toContain("price");
		expect(Object.keys(sentProps)).not.toContain("layout");
		await until(() => (iframe()?.getAttribute("src") ?? "").includes("variant_1"));
		const sessions = app.sent.filter((one) => one.path === "/slots/edit_sessions");
		expect(sessions[sessions.length - 1]?.body).toEqual({
			url: `${SITE}/`,
			slot: "hero",
			variant: "variant_1",
		});
	});

	it("hears its frame alone, from the site's origin, and outlines the slot picked", async () => {
		const app = await renderApp(`/slots/edit?page=${encodeURIComponent(`${SITE}/`)}`, answers());
		unmount = app.unmount;
		await until(() => iframe() !== null);
		const frame = iframe() as HTMLIFrameElement;
		const posted: unknown[] = [];
		const target = frame.contentWindow as Window;
		target.postMessage = ((message: unknown, origin: string) => {
			posted.push({ message, origin });
		}) as Window["postMessage"];
		const tell = (data: unknown, origin: string, source: unknown) =>
			window.dispatchEvent(new MessageEvent("message", { data, origin, source: source as Window }));
		const slots = {
			source: "plovent-editor",
			type: "slots",
			path: "/",
			slots: [{ slot: "hero", spec: "x", top: 0, height: 100 }],
		};
		// Another origin, or another window, is not heard.
		tell(slots, "https://evil.example", target);
		tell(slots, SITE, window);
		await until(() => true);
		expect(text()).not.toContain("hero");
		tell(slots, SITE, target);
		tell({ source: "plovent-editor", type: "ready", path: "/" }, SITE, target);
		await until(() =>
			[...document.querySelectorAll("button")].some((one) => one.textContent === "hero"),
		);
		tell({ source: "plovent-editor", type: "select", slot: "hero" }, SITE, target);
		await until(() => text().includes("Headline"));
		await until(() => posted.length > 0);
		expect(posted.at(-1)).toEqual({
			message: { source: "plovent-editor", type: "highlight", slot: "hero" },
			origin: SITE,
		});
	});

	it("submits the draft for approval and asks the agent what the form can't do", async () => {
		const form = { ...FORM, experiment: DRAFT };
		const app = await renderApp(
			`/slots/edit?page=${encodeURIComponent(`${SITE}/`)}&slot=hero&variant=variant_1`,
			answers(form),
		);
		unmount = app.unmount;
		await until(() => text().includes("Submit for approval"));
		// Its page was not rendered: launching it unseen is said by the person.
		await click(
			[...document.querySelectorAll("button, input")].find((one) =>
				(one.closest("label")?.textContent ?? "").includes("not rendered against the control"),
			) as HTMLElement,
		);
		await click(button("Submit for approval"));
		await until(() => text().includes("Change request #12 made"));
		expect(app.sent.find((one) => one.path === "/slots/hero/drafts/submit")?.body).toEqual({
			acknowledge_unrendered: true,
		});
		const label = [...document.querySelectorAll("label")].find((one) =>
			(one.textContent ?? "").includes("the form can't do"),
		);
		const ask = document.getElementById(label?.htmlFor ?? "") as HTMLTextAreaElement;
		type(ask, "Put the price beside the button");
		await click(button("Send to the agent"));
		await until(() => text().includes("Asked."));
		expect(
			app.sent.find((one) => one.path === "/slots/requests" && one.method === "POST")?.body,
		).toMatchObject({
			slot: "hero",
			note: "Put the price beside the button",
			page: `${SITE}/`,
			variant: "variant_1",
		});
	});
});

describe("the Slots page", () => {
	it("opens each page on the project's host, lists drafts with their checks, and the agent's queue", async () => {
		const app = await renderApp("/slots", (sent) => {
			if (sent.path === "/slots/drafts") {
				return Response.json({
					results: [
						{
							slot: "hero",
							experiment: {
								...DRAFT,
								requests: [
									{
										id: 12,
										status: "pending",
										at: "2026-11-18T10:00:00Z",
										asked_by: "Mia",
										approve_url: null,
									},
								],
							},
						},
					],
					routes: { "/": ["hero"], "/blog/$slug": ["hero"] },
					hosts: ["shop.example"],
				});
			}
			if (sent.path === "/slots/requests") {
				return Response.json({
					results: [
						{
							id: "sr_1",
							slot: "hero",
							page: null,
							variant: null,
							note: "Put the price beside the button",
							status: "done",
							asked_by: { id: "oauth:mia", label: "Mia" },
							asked_at: "2026-11-18T09:00:00Z",
							claimed_by: null,
							claim_until: null,
							link: "https://github.com/acme/shop/pull/7",
							answer: "A price prop",
							finished_at: "2026-11-18T11:00:00Z",
						},
					],
					open: 0,
				});
			}
			return undefined;
		});
		unmount = app.unmount;
		await until(() => text().includes("Drafts"));
		const [first, second] = [...document.querySelectorAll("a")].filter(
			(a) => a.textContent === "Edit",
		);
		expect(decodeURIComponent(first?.getAttribute("href") ?? "")).toContain(
			"page=https://shop.example/",
		);
		// A route with a parameter has no one page: the editor asks for its address.
		expect(second?.getAttribute("href") ?? "").not.toContain("page=");
		expect(text()).toContain("checks passed, with warnings");
		expect(text()).toContain("Waiting for approval (#12)");
		expect(text()).toContain("Put the price beside the button");
		expect(
			[...document.querySelectorAll("a")].some(
				(a) => a.getAttribute("href") === "https://github.com/acme/shop/pull/7",
			),
		).toBe(true);
	});
});

describe("the Slots page, where the project names no host", () => {
	const inputOf = (label: string) => {
		const found = [...document.querySelectorAll("label")].find(
			(one) => one.textContent?.startsWith(label) ?? false,
		);
		return document.getElementById(found?.htmlFor ?? "") as HTMLInputElement | null;
	};
	const edits = () =>
		[...document.querySelectorAll("a")]
			.filter((a) => a.textContent === "Edit")
			.map((a) => decodeURIComponent(a.getAttribute("href") ?? ""));
	const render = (hosts: string[]) =>
		renderApp("/slots", (sent) => {
			if (sent.path === "/slots/drafts") {
				return Response.json({
					results: [],
					routes: { "/": ["hero"], "/pricing": ["plans"], "/blog/$slug": ["hero"] },
					hosts,
				});
			}
			if (sent.path === "/slots/requests") return Response.json({ results: [], open: 0 });
			return undefined;
		});

	it("takes the site typed, opens each page on it, and says which setting names the site's hosts", async () => {
		const app = await render([]);
		unmount = app.unmount;
		await until(() => text().includes("Drafts"));
		// No host to open a page on: said, with the setting that names one, and a field to type it.
		expect(text()).toContain("site_hosts");
		const site = inputOf("Site");
		expect(site).not.toBeNull();
		expect(edits().some((href) => href.includes("page="))).toBe(false);
		type(site as HTMLInputElement, "https://shop.example");
		await until(() => edits().some((href) => href.includes("page=")));
		const [home, pricing, post] = edits();
		expect(home).toContain("page=https://shop.example/");
		expect(pricing).toContain("page=https://shop.example/pricing");
		// A route with a parameter has no one page, whatever the site.
		expect(post).not.toContain("page=");
		// A host alone is the site's, on https; a path typed with it is left off.
		type(site as HTMLInputElement, "www.shop.example/sale");
		await until(() => (edits()[1] ?? "").includes("page=https://www.shop.example/pricing"));
		// What is no site opens none, and says so.
		type(site as HTMLInputElement, "http://shop.example");
		await until(() => !edits().some((href) => href.includes("page=")));
		expect(text()).toContain("https://");
	});

	it("asks for none where the project names its hosts", async () => {
		const app = await render(["shop.example"]);
		unmount = app.unmount;
		await until(() => text().includes("Drafts"));
		expect(inputOf("Site")).toBeNull();
		expect(text()).not.toContain("site_hosts");
		expect(edits()[0]).toContain("page=https://shop.example/");
	});
});

describe("the frame's messages", () => {
	const frame = {};
	const ok = { source: "plovent-editor", type: "select", slot: "hero" };
	it("are heard from the frame's own window, the site's origin, in the script's shape", () => {
		expect(frameMessage({ source: frame, origin: SITE, data: ok }, frame, SITE)).toEqual({
			type: "select",
			slot: "hero",
		});
		expect(frameMessage({ source: {}, origin: SITE, data: ok }, frame, SITE)).toBeNull();
		expect(
			frameMessage({ source: frame, origin: "https://a.example", data: ok }, frame, SITE),
		).toBeNull();
		expect(
			frameMessage({ source: frame, origin: SITE, data: { ...ok, source: "x" } }, frame, SITE),
		).toBeNull();
		expect(
			frameMessage({ source: frame, origin: SITE, data: { ...ok, slot: "<b>" } }, frame, SITE),
		).toBeNull();
		expect(frameMessage({ source: frame, origin: SITE, data: ok }, null, SITE)).toBeNull();
	});

	it("are said to the site's origin alone", () => {
		const said: unknown[] = [];
		highlight({ postMessage: (message, origin) => said.push([message, origin]) }, SITE, "hero");
		expect(said).toEqual([[{ source: "plovent-editor", type: "highlight", slot: "hero" }, SITE]]);
	});

	it("open only a whole https page, or this machine's", () => {
		expect(pageUrlOf("https://shop.example/a")?.href).toBe("https://shop.example/a");
		expect(pageUrlOf("http://localhost:5173/")?.href).toBe("http://localhost:5173/");
		expect(pageUrlOf("/pricing", "shop.example")?.href).toBe("https://shop.example/pricing");
		for (const bad of [
			"http://shop.example/",
			// A script's address, written so no linter takes it for one.
			["javascript", "alert(1)"].join(":"),
			"https://a:b@shop.example/",
			"",
		]) {
			expect(pageUrlOf(bad), bad).toBeNull();
		}
	});
});

describe("the form's values", () => {
	it("start from the variant's props or the defaults, and send none of the locked", () => {
		const values = valuesOf(FIELDS, { headline: "Hi", price: "$1", cta: { label: "Go" } });
		expect(values).toMatchObject({
			headline: "Hi",
			banner: false,
			bullets: [],
			cta: { label: "Go" },
		});
		expect(values).not.toHaveProperty("price");
		// A locked prop given anyway is never sent, nor one the editor does not draw.
		expect(propsOf(FIELDS, { headline: "Hi", price: "$1", layout: { a: "x" } })).toEqual({
			headline: "Hi",
		});
		expect(propsOf(FIELDS, { ...values, stars: "4", body: "" })).toEqual({
			headline: "Hi",
			banner: false,
			stars: 4,
			cta: { label: "Go" },
			bullets: [],
		});
	});

	it("say what the form can see is wrong before it is sent", () => {
		const [headline] = FIELDS;
		expect(problemOf(headline as SlotField, "")).toBe("Required");
		expect(problemOf(headline as SlotField, "x".repeat(21))).toBe("1 over the 20-character limit");
		expect(problemOf(FIELDS[6] as SlotField, 9)).toBe("At most 5");
		expect(problemOf(FIELDS[4] as SlotField, { id: "a.png", w: 1, h: 1, alt: " " })).toBe(
			"Alt text is required",
		);
		expect(
			problemsOf(FIELDS, { headline: "ok", cta: { label: "y".repeat(30) } }).get("/cta/label"),
		).toBe("6 over the 24-character limit");
	});
});
