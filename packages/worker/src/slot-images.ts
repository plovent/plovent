/**
 * Generative Slots' images (the internal plan's B5): what a slot's
 * image prop holds, where a site serves an uploaded image from, and what
 * `<link rel="preload">` its Worker writes for a slot whose image is the
 * page's largest paint. Pure, and shared: `@plovent/vite/slots` and
 * `@plovent/astro/slots` re-export it for a slot's component, and the
 * site's Worker reads it for each page.
 *
 * - **An image prop** is `{ id?, src?, w, h, alt }`: a variant's names an
 *   image uploaded to the project (`POST /v0/slots/assets`, the MCP
 *   server's `put_asset`) by its `id`, `<sha256>.<ext>`, with its own width
 *   and height in pixels and its alt text; the code's own props may name a
 *   file of the site's by `src` instead, which a variant never may. Its
 *   schema carries `SLOT_IMAGE` (`"x-plovent": "image"`), which a slot's
 *   JSON Schema keeps, so the deployment knows the prop for an image:
 *   Zod 4's `.meta(SLOT_IMAGE)`, Valibot's `v.metadata(SLOT_IMAGE)`; a
 *   schema whose `id` is held to `SLOT_IMAGE_ID` (`.regex(SLOT_IMAGE_ID)`)
 *   is read as one too, for a library whose JSON Schema keeps no metadata.
 *   `SLOT_IMAGE_GENERATED` lets a generated image stand there: without it,
 *   only an image a person uploaded may, as a generated picture of the
 *   product would be a claim about it.
 * - **Served from the site**, never from the deployment: at
 *   `SLOT_ASSET_PATH` (`/_p/a/<id>`), which `@plovent/worker` answers from
 *   the deployment once a location and keeps for a year, immutable, the
 *   name being its bytes' SHA-256. With `widths`, the image is asked of
 *   Cloudflare Images transformations (`/cdn-cgi/image/…`) at each width
 *   no wider than its own, for a zone that has them turned on.
 * - **Preloaded** for a slot defined with `lcp`: the Worker writes
 *   `<link rel="preload" as="image" fetchpriority="high">` for the image of
 *   the variant a page shows into its `<head>` (`slotImagePreloads`), so a
 *   variant's hero is asked for as soon as the head is read.
 */

/** Where a site serves its slots' uploaded images: `/_p/a/<sha256>.<ext>`. */
export const SLOT_ASSET_PATH = "/_p/a/";

/** The image types a slot's asset may be, by its file's extension. */
export const SLOT_IMAGE_TYPES = {
	png: "image/png",
	jpg: "image/jpeg",
	webp: "image/webp",
	avif: "image/avif",
} as const;

/**
 * An uploaded image's id: its bytes' SHA-256 in lowercase hex, and its
 * type's extension. No flags, as Valibot's JSON Schema refuses a pattern
 * with any: `.regex(SLOT_IMAGE_ID)` writes this as the id's `pattern`.
 */
export const SLOT_IMAGE_ID = /^[0-9a-f]{64}\.(?:png|jpg|webp|avif)$/;

/** An image's alt text at most, in characters. */
export const SLOT_IMAGE_ALT_MAX = 300;

/** The JSON Schema marker an image prop's schema carries: `.meta(SLOT_IMAGE)`, `v.metadata(SLOT_IMAGE)`. */
export const SLOT_IMAGE = { "x-plovent": "image" } as const;

/**
 * An image prop that may hold a generated image too: decorative, never the
 * product. Without it only an uploaded image may stand there.
 */
export const SLOT_IMAGE_GENERATED = {
	"x-plovent": "image",
	"x-plovent-generated": "allowed",
} as const;

/** An image prop: an uploaded image by `id`, or the code's own file by `src`. */
export interface SlotImage {
	/** An uploaded image's id, `<sha256>.<ext>`: a variant's. */
	readonly id?: string | undefined;
	/** The code's own image's URL: never a variant's. */
	readonly src?: string | undefined;
	/** Its width and height in pixels, which the page reserves, so it shifts nothing as it loads. */
	readonly w: number;
	readonly h: number;
	/** What it shows, for those who cannot see it. Empty only where it is decorative. */
	readonly alt: string;
}

/** How a slot's image is asked for: at `widths` through Cloudflare Images, and how wide it is shown. */
export interface SlotImageOptions {
	/**
	 * Widths in pixels to have Cloudflare Images make of it
	 * (`/cdn-cgi/image/width=…`), each no wider than the image: for a zone
	 * with Images transformations on (free up to a monthly quota, then paid).
	 * None: the image as uploaded.
	 */
	readonly widths?: readonly number[] | undefined;
	/** `sizes`, where `widths` are given: how wide it is shown. `100vw` unless said. */
	readonly sizes?: string | undefined;
}

/** Where the site serves an uploaded image; undefined for an id that is none. */
export function slotAssetUrl(id: string): string | undefined {
	return SLOT_IMAGE_ID.test(id) ? `${SLOT_ASSET_PATH}${id}` : undefined;
}

/** A URL of the site's own image at `width`, made by Cloudflare Images. */
export function transformedUrl(path: string, width: number): string {
	return `/cdn-cgi/image/width=${Math.round(width)},fit=scale-down,format=auto${path.startsWith("/") ? "" : "/"}${path}`;
}

/** The widths worth asking for: whole, positive, no wider than the image, each once, smallest first. */
function widthsFor(image: Pick<SlotImage, "w">, widths: readonly number[] | undefined): number[] {
	if (!widths) return [];
	const kept = widths
		.map((one) => Math.round(one))
		.filter((one) => Number.isFinite(one) && one > 0 && one <= image.w);
	return [...new Set(kept)].sort((a, b) => a - b);
}

/** The attributes an `<img>` of a slot's image is written with: HTML's names. */
export interface SlotImageAttributes {
	readonly src: string;
	readonly width: number;
	readonly height: number;
	readonly alt: string;
	readonly srcset?: string;
	readonly sizes?: string;
	readonly loading: "eager" | "lazy";
	readonly decoding: "async";
	readonly fetchpriority?: "high";
}

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/**
 * An `<img>`'s attributes for a slot's image: its source (the uploaded
 * image's path on the site, else the code's own `src`), its width and
 * height, so the page reserves its box and nothing shifts as it loads, its
 * alt text, and with `widths` a `srcset` of Cloudflare Images' sizes.
 * `priority` for the page's largest paint: loaded eagerly, asked for first;
 * else lazily. Undefined where the image names neither source.
 */
export function slotImage(
	image: SlotImage | null | undefined,
	options: SlotImageOptions & { readonly priority?: boolean | undefined } = {},
): SlotImageAttributes | undefined {
	if (!image || !positive(image.w) || !positive(image.h)) return undefined;
	const uploaded = typeof image.id === "string" ? slotAssetUrl(image.id) : undefined;
	const src =
		uploaded ?? (typeof image.src === "string" && image.src !== "" ? image.src : undefined);
	if (!src) return undefined;
	// Only an uploaded image is the site's own path to transform; the code's own may be anywhere.
	const widths = uploaded ? widthsFor(image, options.widths) : [];
	return {
		src,
		width: Math.round(image.w),
		height: Math.round(image.h),
		alt: typeof image.alt === "string" ? image.alt : "",
		...(widths.length > 0
			? {
					srcset: widths.map((w) => `${transformedUrl(src, w)} ${w}w`).join(", "),
					sizes: options.sizes ?? "100vw",
				}
			: {}),
		loading: options.priority ? "eager" : "lazy",
		decoding: "async",
		...(options.priority ? { fetchpriority: "high" as const } : {}),
	};
}

const escapeAttribute = (value: string): string =>
	value.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;");

/**
 * The `<link rel="preload" as="image" fetchpriority="high">` for an
 * uploaded image, as a slot defined with `lcp` renders it: with the same
 * `imagesrcset` and `imagesizes` as its `<img>`, so the browser asks for
 * the one it then shows. Undefined for an asset that is none.
 */
export function slotImagePreload(
	asset: { readonly id: string; readonly w: number },
	options: SlotImageOptions = {},
): string | undefined {
	const href = slotAssetUrl(asset.id);
	if (!href || !positive(asset.w)) return undefined;
	const widths = widthsFor(asset, options.widths);
	const set =
		widths.length > 0
			? ` imagesrcset="${escapeAttribute(widths.map((w) => `${transformedUrl(href, w)} ${w}w`).join(", "))}" imagesizes="${escapeAttribute(options.sizes ?? "100vw")}"`
			: "";
	return `<link rel="preload" as="image" href="${href}"${set} fetchpriority="high">`;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The preload links for the slots a page shows whose definition says
 * `lcp` (`lcp`, by slot key, each its image options): for each, the
 * experiment of the view whose value names the slot (the first by flag
 * key, as `resolveSlot` picks) and that value's first asset, its image
 * props' first in its schema's order. None for the control (`{ slot }`),
 * whose image is the code's own, nor for a slot `onRoute` leaves out.
 */
export function slotImagePreloads(
	experiments: Readonly<Record<string, { readonly value: unknown }>>,
	lcp: Readonly<Record<string, SlotImageOptions>>,
	onRoute?: ReadonlySet<string>,
): string[] {
	const links: string[] = [];
	const flags = Object.keys(experiments).sort();
	for (const slot of Object.keys(lcp).sort()) {
		if (onRoute && !onRoute.has(slot)) continue;
		const flag = flags.find((key) => {
			const value = experiments[key]?.value;
			return isObject(value) && value.slot === slot;
		});
		const value = flag === undefined ? undefined : experiments[flag]?.value;
		const first = isObject(value) && Array.isArray(value.assets) ? value.assets[0] : undefined;
		if (!isObject(first) || typeof first.id !== "string" || !positive(first.w)) continue;
		const link = slotImagePreload({ id: first.id, w: first.w }, lcp[slot]);
		if (link && !links.includes(link)) links.push(link);
	}
	return links;
}
