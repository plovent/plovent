/**
 * Landing pages made without a merge (API.md §5.68): the Pages list's
 * statuses, waiting requests and the note where no landing route is
 * installed; the editor's section forms, added, moved and removed; Save
 * sending the version read and each section's props without its locked
 * ones; a failed check holding Submit back; Submit's note; Restore saving
 * from an older version and asking for it; and the preview framed through
 * an editor's session on the preview link.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
	const tag = document.createElement("meta");
	tag.name = "plovent-changes";
	tag.content = "slot_draft:write";
	document.head.appendChild(tag);
});

import type { SlotField } from "../../lib/api.ts";
import { button, click, renderApp, type Sent, type, until } from "../../lib/stand-in.tsx";

const ID = `pg_${"a".repeat(24)}`;
const SITE = "https://shop.example";

const field = (over: Partial<SlotField> & Pick<SlotField, "name" | "kind">): SlotField => ({
	path: `/${over.name}`,
	label: over.name[0]?.toUpperCase() + over.name.slice(1),
	required: false,
	locked: false,
	nullable: false,
	description: null,
	...over,
});

const SECTIONS = {
	landing: { routes: ["/lp/$slug"], prefix: "/lp" },
	sections: [
		{
			slot: "section.hero",
			version: 1,
			schema: {},
			locked: ["price"],
			fields: [
				field({ name: "headline", kind: "text", required: true, max_length: 80 }),
				field({ name: "price", kind: "text", locked: true }),
			],
		},
		{
			slot: "section.faq",
			version: 1,
			schema: {},
			locked: [],
			fields: [field({ name: "question", kind: "text", required: true })],
		},
	],
	brand: null,
};

const check = (status: "pass" | "warn" | "fail", id = "schema") => ({
	id,
	name: id === "schema" ? "Schema and locked props" : "Near duplicates",
	status,
	detail: status === "fail" ? "Says what another page says: `autumn` (0.92)" : "Fine.",
});

const version = (n: number, worst: "pass" | "warn" | "fail" = "pass") => ({
	version: n,
	hash: String(n).repeat(64).slice(0, 64),
	content: {
		title: "Spring sale",
		description: "",
		canonical: null,
		indexable: false,
		sections: [
			{ slot: "section.hero", props: { headline: "Ship faster" } },
			{ slot: "section.faq", props: { question: "Where is my data?" } },
		],
	},
	at: "2026-11-18T10:00:00Z",
	by: { id: "oauth:mia", label: "Mia" },
	note: null,
	checks: worst === "fail" ? [check("pass"), check("fail", "near_duplicate")] : [check(worst)],
	worst,
	from: null,
});

const PAGE = (worst: "pass" | "warn" | "fail" = "pass", latest = 2) => ({
	id: ID,
	slug: "spring",
	path: "/lp/spring",
	status: "changed",
	latest,
	live: 1,
	live_indexable: false,
	created_at: "2026-11-17T10:00:00Z",
	created_by: { id: "oauth:mia", label: "Mia" },
	updated_at: "2026-11-18T10:00:00Z",
	updated_by: { id: "oauth:mia", label: "Mia" },
	published_at: "2026-11-17T12:00:00Z",
	published_by: { id: "oauth:ed", label: "Ed" },
	request: null,
	version: version(latest, worst),
});

const LIST = (prefix: string | null = "/lp") => ({
	results: [
		{ ...PAGE(), version: undefined },
		{
			...PAGE(),
			id: `pg_${"b".repeat(24)}`,
			slug: "autumn",
			path: "/lp/autumn",
			status: "submitted",
			live: null,
			request: { id: 41, version: 1, approve_url: "https://app.example/approve?request=41" },
			version: undefined,
		},
	],
	landing: {
		routes: prefix ? ["/lp/$slug"] : [],
		prefix,
		sections: prefix ? ["section.faq", "section.hero"] : [],
	},
	routes: [],
	hosts: ["shop.example"],
});

let unmount: (() => void) | undefined;
afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

const text = () => document.body.textContent ?? "";
const disabled = (element: HTMLElement) =>
	element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true";
const labelled = (label: string) =>
	document.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement;
const inputOf = (label: string, nth = 0) => {
	const found = [...document.querySelectorAll("label")].filter(
		(one) => one.textContent?.startsWith(label) ?? false,
	)[nth];
	return document.getElementById(found?.htmlFor ?? "") as HTMLInputElement;
};

function answers(page = PAGE()) {
	return (sent: Sent): Response | undefined => {
		if (sent.path === "/pages/sections") return Response.json(SECTIONS);
		if (sent.path === "/pages") {
			if (sent.method === "POST") return Response.json({ ...page, id: ID }, { status: 201 });
			return Response.json(LIST());
		}
		if (sent.path === `/pages/${ID}`) return Response.json(page);
		if (sent.path === `/pages/${ID}/versions`) {
			if (sent.method === "POST") {
				const body = sent.body as { expected_version: number };
				if (body.expected_version !== page.latest) {
					return Response.json(
						{ type: "invalid_request", code: "page_stale", detail: "stale" },
						{ status: 409 },
					);
				}
				return Response.json({ ...page, latest: page.latest + 1 }, { status: 201 });
			}
			return Response.json({ results: [version(2), version(1)] });
		}
		if (sent.path === `/pages/${ID}/submit`) {
			return Response.json(
				{ approval_required: true, request: { id: 51, approve_url: null } },
				{ status: 202 },
			);
		}
		if (sent.path === `/pages/${ID}/preview`) {
			return Response.json(
				{
					url: `${SITE}/lp/spring?__plovent_page=pg1.token`,
					version: 2,
					hash: "2".repeat(64),
					expires_at: "2026-11-18T13:00:00Z",
				},
				{ status: 201 },
			);
		}
		if (sent.path === "/slots/edit_sessions") {
			const body = sent.body as { url: string };
			return Response.json(
				{
					url: `${body.url}&__plovent_preview=pe1.session`,
					editor_origin: window.location.origin,
					flag: null,
					variant: null,
					expires_at: "2026-11-18T12:15:00Z",
				},
				{ status: 201 },
			);
		}
		return undefined;
	};
}

describe("the Pages list", () => {
	it("shows each page's status, its live version and the request waiting on it", async () => {
		const app = await renderApp("/pages", answers());
		unmount = app.unmount;
		await until(() => text().includes("/lp/autumn"));
		expect(text()).toContain("live, with a newer draft");
		expect(text()).toContain("live at version 1, out of search");
		expect(text()).toContain("waiting for approval");
		const link = [...document.querySelectorAll("a")].find((one) =>
			one.textContent?.includes("#41"),
		);
		expect(link?.getAttribute("href")).toBe("https://app.example/approve?request=41");
		expect(text()).toContain("Pages are served at /lp/<slug>");
		// A new page by its slug and title, which the editor makes.
		type(inputOf("Slug"), "Bad Slug");
		await until(() => text().includes("Lowercase letters"));
		expect(disabled(button("New page"))).toBe(true);
		type(inputOf("Slug"), "spring");
		await until(() => text().includes("A page has this slug already"));
		type(inputOf("Slug"), "summer");
		type(inputOf("Title"), "Summer sale");
		await until(() => !disabled(button("New page")));
		await click(button("New page"));
		await until(() => app.router.state.location.pathname === "/pages/edit");
		expect(app.router.state.location.search).toMatchObject({
			slug: "summer",
			title: "Summer sale",
		});
	});

	it("says a developer installs the landing route first, where there is none", async () => {
		const app = await renderApp("/pages", (sent) =>
			sent.path === "/pages" ? Response.json({ ...LIST(null), results: [] }) : undefined,
		);
		unmount = app.unmount;
		await until(() => text().includes("No landing route yet"));
		expect(text()).toContain("building-landing-pages");
		expect(text()).not.toContain("New page");
	});
});

describe("the page editor", () => {
	it("draws each section's form, adds, moves and removes one, and saves over the version read without locked props", async () => {
		const app = await renderApp(`/pages/edit?id=${ID}`, answers());
		unmount = app.unmount;
		await until(() => labelled("Edit Hero, section 1") !== null);
		// Closed, each says its first words; open, its form.
		expect(text()).toContain("Where is my data?");
		await click(labelled("Edit Hero, section 1"));
		expect(text()).toContain("Set by the site's code");
		// Moved: the FAQ first, the focus kept on what moved it, or its handle at the end of its way.
		await click(labelled("Edit Faq, section 2"));
		await click(labelled("Move Faq, section 2 up"));
		await until(() => labelled("Edit Hero, section 2") !== null);
		expect(document.activeElement?.getAttribute("aria-label")).toContain("Move Faq, section 1:");
		await click(button("Done"));
		// Added: another hero, at the end, its required headline holding Save back until filled.
		await click(button("Add Hero"));
		expect(disabled(button("Save a new version"))).toBe(true);
		await click(button("Done"));
		expect(text()).toContain("1 field to fill in or fix");
		await click(labelled("Edit Hero, section 3"));
		await click(labelled("Remove Hero, section 3"));
		await click(button("Undo"));
		expect(labelled("Edit Hero, section 3")).not.toBeNull();
		await click(labelled("Edit Hero, section 3"));
		await click(labelled("Remove Hero, section 3"));
		expect(labelled("Edit Hero, section 3")).toBeNull();
		type(inputOf("Title"), "Spring sale, again");
		await until(() => !disabled(button("Save a new version")));
		await click(button("Save a new version"));
		await until(() =>
			app.sent.some((one) => one.path === `/pages/${ID}/versions` && one.method === "POST"),
		);
		const saved = app.sent.find(
			(one) => one.path === `/pages/${ID}/versions` && one.method === "POST",
		)?.body as Record<string, unknown>;
		expect(saved).toMatchObject({
			expected_version: 2,
			title: "Spring sale, again",
			canonical: null,
			indexable: false,
			sections: [
				{ slot: "section.faq", props: { question: "Where is my data?" } },
				{ slot: "section.hero", props: { headline: "Ship faster" } },
			],
		});
		const props = (saved.sections as Array<{ props: object }>)[1]?.props ?? {};
		expect(Object.keys(props)).not.toContain("price");
	});

	it("says to reload where a newer version was saved meanwhile", async () => {
		const stale = answers({ ...PAGE(), latest: 2 });
		const app = await renderApp(`/pages/edit?id=${ID}`, (sent) =>
			sent.path === `/pages/${ID}/versions` && sent.method === "POST"
				? Response.json(
						{ type: "invalid_request", code: "page_stale", detail: "stale" },
						{ status: 409 },
					)
				: stale(sent),
		);
		unmount = app.unmount;
		await until(() => text().includes("Save a new version"));
		await click(button("Save a new version"));
		await until(() => text().includes("Someone saved a newer version"));
		expect(text()).toContain("Reload this page");
	});

	it("holds Submit back while a check failed, and shows the failure first", async () => {
		const app = await renderApp(`/pages/edit?id=${ID}`, answers(PAGE("fail")));
		unmount = app.unmount;
		await until(() => text().includes("Submit for approval"));
		expect(text()).toContain("A check failed");
		expect(text()).toContain("Says what another page says");
		expect(disabled(button("Submit for approval"))).toBe(true);
	});

	it("submits the newest version with the person's note", async () => {
		const app = await renderApp(`/pages/edit?id=${ID}`, answers());
		unmount = app.unmount;
		await until(() => text().includes("Submit for approval"));
		type(inputOf("Note for whoever approves it"), "For the spring campaign");
		await click(button("Submit for approval"));
		await until(() => text().includes("Change request #51 made"));
		expect(app.sent.find((one) => one.path === `/pages/${ID}/submit`)?.body).toEqual({
			version: 2,
			note: "For the spring campaign",
		});
	});

	it("restores an older version by saving from it and asking for that", async () => {
		const app = await renderApp(`/pages/edit?id=${ID}`, answers());
		unmount = app.unmount;
		await until(() => labelled("Restore version 1") !== null);
		await click(labelled("Restore version 1"));
		await until(() => app.sent.some((one) => one.path === `/pages/${ID}/submit`));
		expect(
			app.sent.find((one) => one.path === `/pages/${ID}/versions` && one.method === "POST")?.body,
		).toMatchObject({ expected_version: 2, from: 1 });
		expect(app.sent.find((one) => one.path === `/pages/${ID}/submit`)?.body).toMatchObject({
			version: 3,
		});
	});

	it("frames the page's preview link through an editor's session", async () => {
		const app = await renderApp(`/pages/edit?id=${ID}`, answers());
		unmount = app.unmount;
		await until(() => text().includes("Preview version 2"));
		await click(button("Preview version 2"));
		await until(() => document.querySelector("iframe") !== null);
		expect(app.sent.find((one) => one.path === `/pages/${ID}/preview`)?.body).toEqual({
			version: 2,
			origin: SITE,
		});
		expect(app.sent.find((one) => one.path === "/slots/edit_sessions")?.body).toEqual({
			url: `${SITE}/lp/spring?__plovent_page=pg1.token`,
		});
		const frame = document.querySelector("iframe") as HTMLIFrameElement;
		expect(frame.getAttribute("src")).toBe(
			`${SITE}/lp/spring?__plovent_page=pg1.token&__plovent_preview=pe1.session`,
		);
		expect(frame.getAttribute("sandbox")).toBe(
			"allow-scripts allow-same-origin allow-forms allow-popups",
		);
	});

	it("makes a new page from its slug, title and sections", async () => {
		const app = await renderApp("/pages/edit?slug=summer&title=Summer%20sale", answers());
		unmount = app.unmount;
		await until(() => text().includes("Drag a section here"));
		expect(disabled(button("Save"))).toBe(true);
		await click(button("Add Hero"));
		type(inputOf("Headline"), "Summer");
		await until(() => !disabled(button("Save")));
		await click(button("Save"));
		await until(() => app.sent.some((one) => one.path === "/pages" && one.method === "POST"));
		expect(
			app.sent.find((one) => one.path === "/pages" && one.method === "POST")?.body,
		).toMatchObject({ slug: "summer", title: "Summer sale", indexable: false });
		await until(() => (app.router.state.location.search as { id?: string }).id === ID);
	});
});
