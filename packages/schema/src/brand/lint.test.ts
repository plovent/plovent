/**
 * `lintSlotProps`: each lint over a hero slot's props, beside its JSON
 * Schema (as Zod 4's `toJSONSchema` writes one) and the Acme pack.
 */

import { describe, expect, it } from "vitest";
import { ACME_PACK } from "./brand.fixture.ts";
import { prepareBrand } from "./format.ts";
import { type Finding, LINT_IDS, lintSlotProps, phraseAt, normalise, worstOf } from "./lint.ts";
import { readability, syllables } from "./readability.ts";

const BRAND = prepareBrand(ACME_PACK);
const HOSTS = ["www.acme.com", "shop.acme.com"];

const HERO = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: {
		headline: { type: "string", maxLength: 40 },
		sub: { type: "string", minLength: 10, maxLength: 140 },
		body: { type: "string" },
		cta: {
			type: "object",
			properties: {
				label: { type: "string", maxLength: 20 },
				href: { type: "string", format: "uri-reference" },
			},
		},
		tone: { type: "string", enum: ["calm", "#ff0000 best"] },
		background: { type: "string" },
		className: { type: "string" },
		badges: { type: "array", items: { $ref: "#/$defs/badge" } },
		image: {
			anyOf: [
				{ type: "null" },
				{
					type: "object",
					properties: { src: { type: "string" }, alt: { type: "string", maxLength: 80 } },
				},
			],
		},
	},
	$defs: {
		badge: {
			type: "object",
			properties: { text: { type: "string", maxLength: 12 }, colour: { type: "string" } },
		},
	},
};

const CLEAN = {
	headline: "Analytics in your own account",
	sub: "Every event lands in your Cloudflare bucket, priced as Cloudflare prices it.",
	cta: { label: "Start free", href: "/start" },
	tone: "calm",
	background: "brand",
	className: "bg-ink text-accent/80 px-4 rounded-lg",
	badges: [{ text: "New", colour: "{color.ink}" }],
	image: { src: "https://www.acme.com/hero.png", alt: "The dashboard" },
};

const lint = (props: unknown, schema: unknown = HERO) =>
	lintSlotProps({ props, schema, brand: BRAND, hosts: HOSTS });
const said = (findings: Finding[]) =>
	findings
		.filter((f) => f.severity !== "pass")
		.map((f) => `${f.severity} ${f.id} ${f.path}: ${f.detail}`);

describe("lintSlotProps", () => {
	it("passes a variant inside its schema and the brand, one pass a lint", () => {
		const findings = lint(CLEAN);
		expect(said(findings)).toEqual([]);
		expect(findings.map((f) => f.id)).toEqual([...LINT_IDS]);
		expect(worstOf(findings)).toBe("pass");
	});

	it("fails text past its schema's maximum, or under its minimum, in code points, through $ref", () => {
		const findings = lint({
			...CLEAN,
			headline: "é".repeat(41),
			sub: "Too short",
			badges: [{ text: "Brand new today" }],
		});
		expect(said(findings)).toEqual([
			"fail text_length /headline: 41 characters, past the slot's 40",
			"fail text_length /sub: 9 characters, under the slot's 10",
			"fail text_length /badges/0/text: 15 characters, past the slot's 12",
		]);
		expect(said(lint({ ...CLEAN, headline: "😀".repeat(40) }))).toEqual([]);
	});

	it("warns of copy no maximum holds, and of no schema at all", () => {
		expect(said(lint({ ...CLEAN, body: "Some longer copy here" }))).toEqual([
			"warn text_length /body: 21 characters, and the slot's schema sets no maxLength to hold it",
		]);
		expect(said(lintSlotProps({ props: { headline: "Hi there" }, brand: BRAND }))).toEqual([
			"warn text_length : no schema: no text's length was checked",
		]);
	});

	it("fails a colour that is no token, warns of a token's value written out, and reads class lists", () => {
		const findings = lint({
			...CLEAN,
			background: "#ff0000",
			badges: [
				{ text: "New", colour: "#FF5E1F" },
				{ text: "Old", colour: "var(--color-ghost)" },
			],
			className: "bg-red-500 text-[#123456] border-[var(--color-brand)] text-lg hover:bg-brand",
		});
		expect(said(findings)).toEqual([
			"fail colour_token /background: `#ff0000` is not one of the brand's 4 colour tokens",
			"fail colour_token /className: `bg-red-500` is Tailwind's `red-500`, not one of the brand's colour tokens",
			"fail colour_token /className: `text-[#123456]` is not one of the brand's 4 colour tokens",
			"warn colour_token /badges/0/colour: `#FF5E1F` is the value of `color.brand`: name the token, so a change to the brand reaches it",
			"fail colour_token /badges/1/colour: `var(--color-ghost)` is no colour token",
		]);
		expect(worstOf(findings)).toBe("fail");
		expect(said(lint({ ...CLEAN, background: "seafoam" }))).toEqual([
			"fail colour_token /background: `seafoam` is not one of the brand's colour tokens",
		]);
		// A token by its path, its alias, its variable and under `color`: all one token.
		for (const name of [
			"color.ink",
			"ink",
			"{color.accent}",
			"var(--color-brand)",
			"var(--brand)",
		]) {
			expect(said(lint({ ...CLEAN, background: name })), name).toEqual([]);
		}
	});

	it("reads a colour the schema enumerates as the code's, and a copy that names a token as copy", () => {
		expect(said(lint({ ...CLEAN, tone: "#ff0000 best" }))).toEqual([]);
		expect(said(lint({ ...CLEAN, headline: "ink" }))).toEqual([]);
	});

	it("fails links off the project's hosts and the allow-list, and schemes that are never links", () => {
		const findings = lint({
			...CLEAN,
			cta: { label: "Go", href: "https://evil.example/login" },
			image: { src: "//cdn.evil.example/x.png", alt: "x" },
			sub: "Read more at https://docs.acme.dev/start, or www.other.example today.",
			badges: [{ text: "x", colour: "brand" }],
		});
		expect(said(findings)).toEqual([
			"fail link_allowed /sub: `www.other.example` is neither the project's host nor in the brand's links.allow",
			"fail link_allowed /cta/href: `evil.example` is neither the project's host nor in the brand's links.allow",
			"fail link_allowed /image/src: `cdn.evil.example` is neither the project's host nor in the brand's links.allow",
		]);
		expect(said(lint({ ...CLEAN, cta: { label: "Go", href: "javascript:alert(1)" } }))).toEqual([
			"fail link_allowed /cta/href: `javascript:` links are never allowed in a variant",
		]);
		// A scheme other than http(s) is refused even to an allowed host.
		expect(said(lint({ ...CLEAN, cta: { label: "Go", href: "ftp://acme.com/file" } }))).toEqual([
			"fail link_allowed /cta/href: `ftp:` links are never allowed in a variant",
		]);
		const schemes = [
			"javascript:alert(1)",
			" java\tscript:alert(1)",
			"data:text/html,x",
			"/\\evil.example",
		];
		for (const href of schemes) {
			expect(said(lint({ ...CLEAN, cta: { label: "Go", href } }))[0], href).toMatch(
				/^fail link_allowed/u,
			);
		}
		for (const href of [
			"/pricing",
			"pricing#plans",
			"?ref=hero",
			"https://shop.acme.com/x",
			"https://a.b.acme.dev",
			"tel:+44123",
			"mailto:hi@acme.com",
		]) {
			expect(said(lint({ ...CLEAN, cta: { label: "Go", href } })), href).toEqual([]);
		}
		expect(said(lint({ ...CLEAN, cta: { label: "Go", href: "http://acme.com" } }))).toEqual([
			"warn link_allowed /cta/href: `http://acme.com` is not https",
		]);
		expect(said(lint({ ...CLEAN, cta: { label: "Go", href: "mailto:x@gmail.com" } }))[0]).toMatch(
			/^warn link_allowed/u,
		);
		// `acme.dev` itself is not `*.acme.dev`.
		expect(said(lint({ ...CLEAN, cta: { label: "Go", href: "https://acme.dev" } }))[0]).toMatch(
			/^fail/u,
		);
		expect(said(lintSlotProps({ props: { href: "https://acme.com" }, schema: HERO }))[0]).toMatch(
			/no host is allowed/u,
		);
	});

	it("fails banned phrases as whole words, case, quotes and spacing aside", () => {
		expect(
			said(
				lint({
					...CLEAN,
					headline: "A  REVOLUTIONARY dashboard",
					sub: "No more synergy’s fog here, today.",
				}),
			),
		).toEqual([
			"fail banned_phrase /headline: `revolutionary` is banned by the brand",
			"fail banned_phrase /sub: `synergy` is banned by the brand",
		]);
		expect(said(lint({ ...CLEAN, headline: "Counter-revolutionaryish" }))).toEqual([]);
		expect(said(lint({ ...CLEAN, headline: "Counterrevolutionary tools" }))).toEqual([]);
		expect(said(lint({ ...CLEAN, headline: "World‐class tools" }))).toEqual([
			"fail banned_phrase /headline: `world-class` is banned by the brand",
		]);
	});

	it("warns of claims that need substantiation, ranks, certainty, superlatives and prices, but not a substantiated one", () => {
		const findings = lint({
			...CLEAN,
			headline: "The #1 fastest analytics",
			sub: "Guaranteed uptime. Now $9/mo, or save 20% yearly. Carbon neutral.",
			cta: { label: "50% off today", href: "/" },
		});
		expect(said(findings)).toEqual([
			"warn claim_phrase /headline: `#1` is a rank: it needs substantiation, or the brand's claims.substantiated",
			"warn claim_phrase /headline: `fastest` is a superlative: it needs substantiation, or the brand's claims.substantiated",
			"warn claim_phrase /sub: `guaranteed` is a certainty: it needs substantiation, or the brand's claims.substantiated",
			"warn claim_phrase /sub: `$9` is a price or a discount: it needs substantiation, or the brand's claims.substantiated",
			"warn claim_phrase /sub: `save 20%` is a price or a discount: it needs substantiation, or the brand's claims.substantiated",
			"warn claim_phrase /sub: `carbon neutral` is a claim the brand lists: it needs substantiation, or the brand's claims.substantiated",
			"warn claim_phrase /cta/label: `50% off` is a price or a discount: it needs substantiation, or the brand's claims.substantiated",
		]);
		expect(worstOf(findings)).toBe("warn");
		expect(
			said(lint({ ...CLEAN, sub: "We are SOC 2 Type II certified, audited yearly." })),
		).toEqual([]);
		expect(
			said(lint({ ...CLEAN, sub: "We are certified, audited yearly by someone." }))[0],
		).toMatch(/`certified` is a certainty/u);
		// `#10` and `bestow` are no claims.
		expect(said(lint({ ...CLEAN, headline: "Release #10 bestows calm" }))).toEqual([]);
		const quiet = prepareBrand({
			...ACME_PACK,
			voice: { ...ACME_PACK.voice, claims: { defaults: false } },
		});
		expect(
			said(
				lintSlotProps({
					props: { ...CLEAN, headline: "The best" },
					schema: HERO,
					brand: quiet,
					hosts: HOSTS,
				}),
			),
		).toEqual([]);
	});

	it("warns of copy past the brand's reading level, and judges no grade under 20 words or in another language", () => {
		const hard =
			"Organisations operationalising heterogeneous observability infrastructure systematically underestimate administrative complexity. Comprehensive instrumentation necessitates considerable organisational commitment.";
		expect(said(lint({ ...CLEAN, sub: hard.slice(0, 140), body: hard }))).toEqual([
			expect.stringMatching(/^warn text_length \/body/u),
			expect.stringMatching(
				/^warn reading_level : Flesch–Kincaid grade \d+(\.\d)? over \d+ words, past the brand's 8$/u,
			),
		]);
		expect(lint(CLEAN).find((f) => f.id === "reading_level")?.detail).toMatch(
			/^Flesch–Kincaid grade \d+(\.\d)? over 2\d words, within the brand's 8$/u,
		);
		expect(lint({ headline: "Start here" }).find((f) => f.id === "reading_level")?.detail).toBe(
			"not judged: 2 words, under the 20 a grade needs",
		);
		const german = prepareBrand({ ...ACME_PACK, voice: { ...ACME_PACK.voice, language: "de" } });
		const findings = lintSlotProps({
			props: { body: hard },
			schema: HERO,
			brand: german,
			hosts: HOSTS,
		});
		expect(findings.find((f) => f.id === "reading_level")?.detail).toMatch(/not measured/u);
	});

	it("lints without a brand: colours only warned, nothing banned, links held to the project's hosts", () => {
		const findings = lintSlotProps({
			props: { ...CLEAN, background: "#fff" },
			schema: HERO,
			hosts: HOSTS,
		});
		expect(said(findings)).toEqual([
			"warn colour_token /background: a colour, with no brand pack to hold it to",
			"warn colour_token /badges/0/colour: a colour, with no brand pack to hold it to",
		]);
	});
});

describe("the helpers", () => {
	it("matches phrases as whole words in normalised text", () => {
		expect(phraseAt(normalise("Best-in-class, bestow"), "best")).toEqual([[0, 4]]);
		expect(phraseAt(normalise("#1 and #10"), "#1")).toEqual([[0, 2]]);
		expect(phraseAt("anything", "")).toEqual([]);
	});

	it("counts syllables by rule, and grades as Flesch–Kincaid does", () => {
		expect(
			["cat", "table", "make", "wanted", "jumped", "boxes", "beautiful", "yellow"].map(syllables),
		).toEqual([1, 2, 1, 2, 1, 2, 3, 2]);
		// 6 words, 1 sentence, 6 syllables: 0.39 × 6 + 11.8 × 1 − 15.59.
		expect(readability(["The cat sat on the mat."])).toEqual({
			words: 6,
			sentences: 1,
			syllables: 6,
			grade: -1.4,
		});
		// A headline with no full stop is a sentence of its own.
		expect(readability(["Start free", "Read the docs. Then ship."]).sentences).toBe(3);
	});
});
