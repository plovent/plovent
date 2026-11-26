/**
 * A slot's images as a site renders them (API.md §5.52): an `<img>`'s attributes,
 * width and height always set; Cloudflare Images' sizes only of an
 * uploaded image and never wider than it; and the preload a slot defined
 * with `lcp` gets for the variant its page shows, none for the control.
 */

import { isImageSchema } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import {
	SLOT_IMAGE,
	SLOT_IMAGE_ID,
	slotAssetUrl,
	slotImage,
	slotImagePreload,
	slotImagePreloads,
} from "./slot-images.ts";

const ID = `${"a".repeat(64)}.webp`;
const OTHER = `${"b".repeat(64)}.avif`;

describe("a slot's <img>", () => {
	it("is the uploaded image's path on the site, its box reserved, loaded lazily unless it is the page's largest paint", () => {
		expect(slotImage({ id: ID, w: 1200, h: 630, alt: "A desk" })).toEqual({
			src: `/_p/a/${ID}`,
			width: 1200,
			height: 630,
			alt: "A desk",
			loading: "lazy",
			decoding: "async",
		});
		expect(slotImage({ id: ID, w: 1200, h: 630, alt: "" }, { priority: true })).toMatchObject({
			loading: "eager",
			fetchpriority: "high",
		});
	});

	it("is the code's own `src` where it names no uploaded image, and nothing where it names neither or has no size", () => {
		expect(slotImage({ src: "/hero.jpg", w: 800, h: 400, alt: "x" })?.src).toBe("/hero.jpg");
		// An id that is no asset's never becomes a path.
		expect(slotImage({ id: "../../etc", src: "/hero.jpg", w: 1, h: 1, alt: "" })?.src).toBe(
			"/hero.jpg",
		);
		expect(slotImage({ w: 1, h: 1, alt: "" })).toBeUndefined();
		expect(slotImage({ id: ID, w: 0, h: 1, alt: "" })).toBeUndefined();
		expect(slotImage(null)).toBeUndefined();
		expect(slotAssetUrl("x.png")).toBeUndefined();
	});

	it("asks Cloudflare Images for each width no wider than the image, of an uploaded image alone", () => {
		const shown = slotImage(
			{ id: ID, w: 1000, h: 500, alt: "" },
			{ widths: [1600, 480, 960, 480], sizes: "50vw" },
		);
		expect(shown).toMatchObject({
			srcset: `/cdn-cgi/image/width=480,fit=scale-down,format=auto/_p/a/${ID} 480w, /cdn-cgi/image/width=960,fit=scale-down,format=auto/_p/a/${ID} 960w`,
			sizes: "50vw",
		});
		expect(
			slotImage({ src: "https://cdn.example/x.jpg", w: 1000, h: 500, alt: "" }, { widths: [480] }),
		).not.toHaveProperty("srcset");
	});

	it("is an image prop by the same pattern the deployment reads", () => {
		expect(
			isImageSchema({ type: "object", properties: { id: { pattern: SLOT_IMAGE_ID.source } } }),
		).toBe(true);
		expect(isImageSchema({ type: "object", ...SLOT_IMAGE })).toBe(true);
	});
});

describe("a slot's preload", () => {
	it("names the uploaded image, with the same sizes as its <img> asks for", () => {
		expect(slotImagePreload({ id: ID, w: 1200 })).toBe(
			`<link rel="preload" as="image" href="/_p/a/${ID}" fetchpriority="high">`,
		);
		expect(slotImagePreload({ id: ID, w: 1200 }, { widths: [640, 1280], sizes: '100vw"><x' })).toBe(
			`<link rel="preload" as="image" href="/_p/a/${ID}" imagesrcset="/cdn-cgi/image/width=640,fit=scale-down,format=auto/_p/a/${ID} 640w" imagesizes="100vw&quot;>&lt;x" fetchpriority="high">`,
		);
		expect(slotImagePreload({ id: "nope", w: 1 })).toBeUndefined();
	});

	it("is the variant a page's view shows of each lcp slot, its first asset; none for the control, another slot, or a slot off the route", () => {
		const bold = {
			slot: "hero",
			assets: [
				{ id: ID, sha256: "a".repeat(64), w: 1200, h: 630 },
				{ id: OTHER, w: 10, h: 10 },
			],
		};
		const experiments = {
			"z-hero": { value: { slot: "hero", assets: [{ id: OTHER, w: 5, h: 5 }] } },
			"a-hero": { value: bold },
			pricing: { value: { slot: "pricing", assets: [{ id: OTHER, w: 5, h: 5 }] } },
			copy: { value: "plain" },
		};
		expect(slotImagePreloads(experiments, { hero: {} })).toEqual([
			`<link rel="preload" as="image" href="/_p/a/${ID}" fetchpriority="high">`,
		]);
		expect(slotImagePreloads({ hero: { value: { slot: "hero" } } }, { hero: {} })).toEqual([]);
		expect(slotImagePreloads(experiments, { hero: {} }, new Set(["pricing"]))).toEqual([]);
		expect(slotImagePreloads(experiments, {})).toEqual([]);
	});
});
