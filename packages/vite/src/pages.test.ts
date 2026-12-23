// A landing page made without a merge, rendered by the site's own landing route
// (API.md §5.68): each section checked again against its slot's schema as
// built, a section that does not pass skipped and said once, never half
// rendered; locked props the code's; the head's canonical, title and
// `noindex`; React's `<LandingSections>` rendering each through its slot. And
// pages from a table, held to required and unique fields, slugs and near
// duplicates before any is built, out of search until reviewed.

import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type LandingContent, landingHead, landingSections } from "./pages.ts";
import { defineSlot as defineReactSlot, LandingSections } from "./react.ts";
import { defineSlot } from "./slots.ts";
import { TablePagesError, tablePages } from "./tables.ts";

const hero = defineSlot<"section.hero", { headline: string; cta: string; price: string }>({
	key: "section.hero",
	version: 1,
	schema: z.object({ headline: z.string().max(80), cta: z.enum(["Start free", "Book a demo"]) }),
	locked: ["price"],
});
const faq = defineSlot({
	key: "section.faq",
	version: 1,
	schema: z.object({ items: z.array(z.object({ q: z.string(), a: z.string() })).max(8) }),
});

const page = (sections: LandingContent["sections"], extra: Partial<LandingContent> = {}) => ({
	title: "Spring sale",
	description: "",
	canonical: null,
	indexable: false,
	sections,
	...extra,
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a landing page's sections", () => {
	it("renders a saved form layout safely and disables it in preview", () => {
		const content = page([
			{
				slot: "$form",
				props: {
					form: "waitlist",
					layout: {
						blocks: [{ type: "paragraph", text: "<script>Oops</script>" }],
						button: "Join",
					},
				},
			},
		]);
		const html = renderToString(
			createElement(LandingSections, { content, sections: [], firstPartyPath: "/stats" }),
		);
		expect(html).toContain('action="/stats/f/waitlist"');
		expect(html).toContain("&lt;script&gt;Oops&lt;/script&gt;");
		const preview = renderToString(
			createElement(LandingSections, { content, sections: [], preview: true }),
		);
		expect(preview).toContain("<fieldset disabled");
		expect(preview).not.toContain("<form");
	});
	it("are the page's, in its order, checked against the schemas as built, the rest skipped and said once", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const content = page([
			{ slot: "section.hero", props: { headline: "Ship faster", cta: "Start free" } },
			{ slot: "section.gone", props: {} },
			{ slot: "section.hero", props: { headline: "x".repeat(81), cta: "Start free" } },
			{ slot: "section.hero", props: { headline: "Cheap", cta: "Start free", price: "$0" } },
			{ slot: "section.faq", props: { items: [{ q: "Where?", a: "Yours." }] } },
		]);
		const { sections, skipped } = landingSections(content, [hero, faq], {
			"section.hero": { price: "$9 a month" },
		});
		expect(sections.map((one) => [one.index, one.slot])).toEqual([
			[0, "section.hero"],
			[4, "section.faq"],
		]);
		expect(sections[0]?.props).toEqual({
			headline: "Ship faster",
			cta: "Start free",
			price: "$9 a month",
		});
		expect(skipped.map((one) => [one.index, one.reason])).toEqual([
			[1, "the landing route renders no such section"],
			[2, "its props do not pass the schema"],
			[3, "it sets a locked prop"],
		]);
		const told = warn.mock.calls.length;
		expect(told).toBe(3);
		landingSections(content, [hero, faq]);
		expect(warn.mock.calls.length).toBe(told);
	});

	it("skip a schema that validates asynchronously, as a slot variant is", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const slow = defineSlot({
			key: "section.slow",
			version: 1,
			schema: z.object({ text: z.string().refine(async () => true) }),
		});
		const { skipped } = landingSections(page([{ slot: "section.slow", props: { text: "a" } }]), [
			slow,
		]);
		expect(skipped[0]?.reason).toBe("the schema validates asynchronously");
	});
});

describe("a landing page's head", () => {
	it("names its own URL canonical, no query, and keeps out of search unless indexable", () => {
		const content = page([]);
		expect(
			landingHead({ content, indexable: false }, "https://shop.example/lp/spring?utm_source=x"),
		).toEqual({
			title: "Spring sale",
			description: null,
			canonical: "https://shop.example/lp/spring",
			robots: "noindex",
		});
		const named = landingHead(
			{ content: { ...content, canonical: "/pricing", description: "Off." }, indexable: true },
			"https://shop.example/lp/spring",
		);
		expect(named).toMatchObject({
			canonical: "https://shop.example/pricing",
			robots: null,
			description: "Off.",
		});
	});
});

describe("<LandingSections>", () => {
	it("renders each section through its slot, the skipped ones nowhere", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const Hero = defineReactSlot({
			key: "section.hero",
			version: 1,
			schema: z.object({
				headline: z.string().max(80),
				cta: z.enum(["Start free", "Book a demo"]),
			}),
			locked: ["price"],
			Default: ({ headline, cta, price }: { headline: string; cta: string; price: string }) =>
				createElement("h1", null, `${headline} · ${cta} · ${price}`),
		});
		const html = renderToString(
			createElement(LandingSections, {
				content: page([
					{ slot: "section.hero", props: { headline: "Ship faster", cta: "Start free" } },
					{ slot: "section.gone", props: { headline: "<script>" } },
				]),
				sections: [Hero],
				defaults: { "section.hero": { price: "$9" } },
			}),
		);
		expect(html).toContain('<plovent-slot data-slot="section.hero"');
		expect(html).toContain("Ship faster · Start free · $9");
		expect(html).not.toContain("script");
	});
});

describe("pages from a table", () => {
	interface Row {
		tool: string;
		headline: string;
		summary: string;
		reviewed?: boolean;
	}
	const own = (tool: string, summary: string, reviewed = false): Row => ({
		tool,
		headline: `Plovent or ${tool}`,
		summary,
		reviewed,
	});
	const options = {
		slug: (row: Row) => row.tool.toLowerCase(),
		required: ["summary"] as const,
		unique: ["tool", "headline"] as const,
		text: (row: Row) => `${row.headline}. ${row.summary}`,
		reviewed: (row: Row) => row.reviewed === true,
	};

	it("are each a row's page, out of search until a person reviewed it", () => {
		const pages = tablePages(
			[
				own(
					"Mixpanel",
					"Mixpanel charges by tracked users and keeps your events in its own cloud.",
					true,
				),
				own("Heap", "Heap records every click for you and lets you define events after the fact."),
			],
			options,
		);
		expect(pages.map((one) => [one.slug, one.indexable])).toEqual([
			["mixpanel", true],
			["heap", false],
		]);
	});

	it("are not built where a row lacks a required field, shares a unique one, or has no slug", () => {
		const thrown = (() => {
			try {
				tablePages(
					[
						own("Mixpanel", "Its own words about Mixpanel's pricing and where data lives."),
						{ ...own("Amplitude", ""), headline: "Plovent or Mixpanel" },
						own("Has Space", "Another page with words of its own, about a tool with a space."),
					],
					options,
				);
			} catch (error) {
				return error;
			}
			return null;
		})();
		expect(thrown).toBeInstanceOf(TablePagesError);
		const problems = (thrown as TablePagesError).problems.join("\n");
		expect(problems).toContain('row 2 ("amplitude"): `summary` is required, and empty');
		expect(problems).toContain('row 2 ("amplitude"): `headline` is row 1 ("mixpanel")\'s too');
		expect(problems).toContain('row 3 ("has space"): its slug is one path segment');
	});

	it("fail a name swapped into the same words, and warn where two are near", () => {
		const same =
			"is an analytics tool you can compare with Plovent, which runs analytics, flags and experiments on your own Cloudflare account so your data stays yours";
		expect(() =>
			tablePages([own("Mixpanel", `Mixpanel ${same}.`), own("Amplitude", `Amplitude ${same}.`)], {
				...options,
				unique: ["tool"],
				text: (row) => row.summary,
			}),
		).toThrow(/say the same at/u);
		const warned: string[] = [];
		const pages = tablePages(
			[
				own("Mixpanel", `Mixpanel ${same}.`),
				own("Amplitude", `Amplitude ${same}, but priced by events.`),
			],
			{
				...options,
				unique: ["tool"],
				text: (row) => row.summary,
				nearDuplicates: { warn: 0.5, fail: 0.95 },
				warn: (message) => warned.push(message),
			},
		);
		expect(pages).toHaveLength(2);
		expect(warned[0]).toMatch(/row 1 \("mixpanel"\) and row 2 \("amplitude"\) say the same/u);
	});
});
