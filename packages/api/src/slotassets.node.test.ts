// A slot variant's images (API.md §5.52, the internal plan's B5),
// through the API: an image uploaded as base64, its type and size read from
// its own bytes and kept by its hash, SVG and a sender's word refused; read
// back by anyone naming it with the project's token, immutable; a proposal's
// image props each an image of the project's at its own size, the variant's
// `assets` filled from them; a generated image failing its provenance gate
// where the slot's schema does not allow one, which holds the launch; and a
// graduation's plan telling the agent to copy the winner's images into the
// repository with their alt text.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { AVIF, bytesOf, PNG, WEBP_LOSSY } from "../../flags/src/slotassets.fixture.ts";
import { handleApi } from "./api.ts";
import { type Json, libraryProject, type ProjectOptions } from "./library.fixture.ts";
import { MemoryAssets } from "./slotassets.ts";

const DAY = 86_400_000;

const canonical = (value: unknown): string => {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const object = value as Json;
		return `{${Object.keys(object)
			.filter((key) => object[key] !== undefined)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value ?? null);
};
const sha256 = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const hexOf = (base64: string) => createHash("sha256").update(bytesOf(base64)).digest("hex");

/** An image prop as Zod 4 writes `z.object({...}).meta(SLOT_IMAGE)`. */
const IMAGE = {
	type: "object",
	properties: {
		id: { type: "string", pattern: "^[0-9a-f]{64}\\.(?:png|jpg|webp|avif)$" },
		src: { type: "string" },
		w: { type: "integer", exclusiveMinimum: 0, maximum: 9007199254740991 },
		h: { type: "integer", exclusiveMinimum: 0, maximum: 9007199254740991 },
		alt: { type: "string", minLength: 1, maxLength: 300 },
	},
	required: ["w", "h", "alt"],
	additionalProperties: false,
	"x-plovent": "image",
};

const HERO_SCHEMA = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: {
		headline: { type: "string", maxLength: 80 },
		image: IMAGE,
		art: { ...IMAGE, "x-plovent-generated": "allowed" },
	},
	required: ["headline"],
};

const CATALOGUE = {
	format: 1,
	build_id: "build-1",
	release: { name: "shop", version: "abc123" },
	slots: [
		{
			key: "hero",
			version: 1,
			schema: HERO_SCHEMA,
			schema_hash: sha256(HERO_SCHEMA),
			locked: [],
			migrate: false,
			file: "src/hero.tsx",
			line: 4,
			routes: ["/"],
		},
	],
	routes: { "/": ["hero"] },
};

const UPLOADED = { data: WEBP_LOSSY, alt: "The team at a desk", source: "uploaded" };
const GENERATED = {
	data: AVIF,
	alt: "An abstract wave",
	source: "generated",
	model: "@cf/black-forest-labs/flux-2-klein",
	prompt_sha256: "c".repeat(64),
};

async function setup(options: ProjectOptions = {}) {
	const assets = new MemoryAssets();
	const p = libraryProject(nodeSql(), {
		slotAssets: assets,
		experimentPoints: { start: async () => {} },
		env: { PROJECT_TOKEN: "phc_shop" },
		...options,
	});
	expect((await p.call("POST", "/v0/slots/catalogue", CATALOGUE)).status).toBe(200);
	const put = (body: Json, token?: string) => p.call("POST", "/v0/slots/assets", body, token);
	const propose = (body: Json, token?: string) =>
		p.call("POST", "/v0/slots/hero/proposals", { rationale: "a photo converts", ...body }, token);
	return { ...p, assets, put, propose };
}

const checkOf = (answer: Json, id: string) =>
	((answer.checks as Json).checks as Json[]).find((one) => one.id === id) as Json | undefined;

describe("an image uploaded", () => {
	it("is read from its own bytes and kept by its hash, the same bytes answering what is kept", async () => {
		const p = await setup();
		const sha = hexOf(WEBP_LOSSY);
		const made = await p.put(UPLOADED);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({
			id: `${sha}.webp`,
			sha256: sha,
			w: 37,
			h: 21,
			type: "image/webp",
			bytes: bytesOf(WEBP_LOSSY).length,
			alt: "The team at a desk",
			source: "uploaded",
			model: null,
			url: `/_p/a/${sha}.webp`,
			api_url: `/v0/slots/assets/${sha}.webp?token=phc_shop`,
			existing: false,
		});
		expect([...p.assets.kept.keys()]).toEqual([`assets/test/${sha}.webp`]);
		// The same bytes again, another alt: what was kept first, unchanged.
		const again = await p.put({ ...UPLOADED, alt: "Something else" });
		expect(again.status).toBe(200);
		expect(again.body).toMatchObject({ existing: true, alt: "The team at a desk" });
		// A data URL's prefix is taken off.
		expect((await p.put({ ...UPLOADED, data: `data:image/png;base64,${PNG}` })).body).toMatchObject(
			{
				type: "image/png",
				w: 37,
			},
		);
	});

	it("refuses SVG, a sender's size, a generated image saying nothing of where it came from, a missing alt, and too much", async () => {
		const p = await setup();
		const svg = await p.put({
			...UPLOADED,
			data: btoa('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
		});
		expect(svg.status).toBe(400);
		expect(svg.body).toMatchObject({
			attr: "data",
			detail: expect.stringMatching(/SVG is refused/),
		});
		expect((await p.put({ ...UPLOADED, w: 4000 })).status).toBe(400);
		expect((await p.put({ ...UPLOADED, data: "not base64!" })).body).toMatchObject({
			attr: "data",
		});
		const { model: _model, ...unsaid } = GENERATED;
		expect((await p.put(unsaid)).body).toMatchObject({ attr: "model" });
		expect((await p.put({ ...UPLOADED, alt: "  " })).status).toBe(400);
		expect((await p.put({ ...UPLOADED, data: "A".repeat(2_900_000) })).status).toBe(413);
		expect(p.assets.kept.size).toBe(0);
	});

	it("is a write of experiments' scope, and refused where the deployment keeps none", async () => {
		const p = await setup();
		const reader = (
			await p.call("POST", "/v0/tokens", { label: "reader", scopes: ["experiment:read"] })
		).body.token as string;
		expect((await p.put(UPLOADED, reader)).status).toBe(403);
		const writer = (
			await p.call("POST", "/v0/tokens", { label: "agent", scopes: ["experiment:write"] })
		).body.token as string;
		expect((await p.put(UPLOADED, writer)).status).toBe(201);
		const none = libraryProject(nodeSql());
		expect((await none.call("POST", "/v0/slots/assets", UPLOADED)).status).toBe(501);
	});

	it("is read by anyone naming it with the project's token, immutable, and by no other name", async () => {
		const p = await setup();
		const id = (await p.put(UPLOADED)).body.id as string;
		// No credential at all, and a deployment with no ADMIN_TOKEN: its name is its credential.
		const read = async (path: string) =>
			(await handleApi(
				new Request(`https://example.com${path}`),
				{ PROJECT_ID: "test", PROJECT_TOKEN: "phc_shop" },
				{ slotAssets: p.assets },
			)) as Response;
		const answered = await read(`/v0/slots/assets/${id}?token=phc_shop`);
		expect(answered.status).toBe(200);
		expect(new Uint8Array(await answered.arrayBuffer())).toEqual(bytesOf(WEBP_LOSSY));
		expect(answered.headers.get("content-type")).toBe("image/webp");
		expect(answered.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(answered.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
		expect((await read(`/v0/slots/assets/${id}`)).status).toBe(200);
		// A `HEAD` is the `GET` without its body: a browser's, a CDN's or a link checker's.
		const head = (await handleApi(
			new Request(`https://example.com/v0/slots/assets/${id}?token=phc_shop`, { method: "HEAD" }),
			{ PROJECT_ID: "test", PROJECT_TOKEN: "phc_shop" },
			{ slotAssets: p.assets },
		)) as Response;
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
		expect(head.headers.get("content-type")).toBe("image/webp");
		expect(head.headers.get("etag")).toBe(answered.headers.get("etag"));
		const missing = (await handleApi(
			new Request(`https://example.com/v0/slots/assets/${"f".repeat(64)}.webp?token=phc_shop`, {
				method: "HEAD",
			}),
			{ PROJECT_ID: "test", PROJECT_TOKEN: "phc_shop" },
			{ slotAssets: p.assets },
		)) as Response;
		expect(missing.status).toBe(404);
		// Any other method is still refused, and told what it may ask.
		const put = (await handleApi(
			new Request(`https://example.com/v0/slots/assets/${id}`, { method: "PUT" }),
			{ PROJECT_ID: "test", PROJECT_TOKEN: "phc_shop" },
			{ slotAssets: p.assets },
		)) as Response;
		expect(put.status).toBe(405);
		expect(put.headers.get("allow")).toBe("GET, HEAD");
		expect((await read(`/v0/slots/assets/${id}?token=phc_other`)).status).toBe(404);
		expect((await read(`/v0/slots/assets/${"f".repeat(64)}.webp?token=phc_shop`)).status).toBe(404);
		expect((await read("/v0/slots/assets/..%2F..%2Fsecrets")).status).toBe(404);
		// Another project's image is not this one's.
		const other = await handleApi(
			new Request(`https://example.com/v0/slots/assets/${id}`),
			{ PROJECT_ID: "other", PROJECT_TOKEN: "phc_other" },
			{ slotAssets: p.assets },
		);
		expect(other?.status).toBe(404);
	});
});

describe("a proposal's images", () => {
	it("fills the variant's assets from its image props, each the project's at its own size", async () => {
		const p = await setup();
		const photo = (await p.put(UPLOADED)).body;
		const made = await p.propose({
			props: {
				headline: "Ship today",
				image: { id: photo.id, w: 37, h: 21, alt: "The team at a desk" },
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect((made.body.value as Json).assets).toEqual([
			{ id: photo.id, sha256: photo.sha256, w: 37, h: 21 },
		]);
		expect(checkOf(made.body, "lint.image_provenance")).toMatchObject({ status: "pass" });
	});

	it("keeps its checks against its images as well as its props, and holds a launch whose image is gone", async () => {
		const p = await setup();
		const photo = (await p.put(UPLOADED)).body;
		const other = (await p.put({ ...UPLOADED, data: PNG })).body;
		const image = { id: photo.id, w: 37, h: 21, alt: "The team at a desk" };
		const made = await p.propose({ props: { headline: "Ship today", image } });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = (made.body.experiment as Json).id as number;
		const value = made.body.value as Json;
		const current = async () =>
			(((await p.call("GET", "/v0/slots/hero")).body.variants as Json[])[0]?.checks as Json | null)
				?.current;
		expect(await current()).toBe(true);
		// The same props, another image listed beside: what was checked is no longer what it is.
		const listed = [
			...(value.assets as Json[]),
			{ id: other.id, sha256: other.sha256, w: 37, h: 21 },
		];
		const patched = await p.call("PATCH", `/v0/experiments/${id}`, {
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{
					key: "variant_1",
					rollout_percentage: 50,
					props: value.props,
					assets: listed,
					checks: value.checks,
				},
			],
		});
		expect(patched.status, JSON.stringify(patched.body)).toBe(200);
		expect(await current()).toBe(false);
		// Put back as checked, and its image gone since: a launch is refused, whoever asks.
		await p.call("PATCH", `/v0/experiments/${id}`, {
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{
					key: "variant_1",
					rollout_percentage: 50,
					props: value.props,
					assets: value.assets,
					checks: value.checks,
				},
			],
		});
		expect(await current()).toBe(true);
		p.assets.kept.delete(`assets/test/${photo.id as string}`);
		const launch = await p.call("POST", `/v0/experiments/${id}/launch`, {
			acknowledge_unrendered: true,
		});
		expect(launch.status, JSON.stringify(launch.body)).toBe(409);
		expect(launch.body.detail).toMatch(
			/its image `[0-9a-f]{64}\.webp` is not one the project keeps/,
		);
	});

	it("refuses an image this project has not, one at another size, and the code's own `src`, writing nothing", async () => {
		const p = await setup();
		const photo = (await p.put(UPLOADED)).body;
		const missing = await p.propose({
			props: { headline: "Hi", image: { id: `${"e".repeat(64)}.png`, w: 1, h: 1, alt: "x" } },
		});
		expect(missing.status).toBe(400);
		expect(missing.body).toMatchObject({
			attr: "props.image.id",
			detail: expect.stringMatching(/upload it first/),
		});
		const resized = await p.propose({
			props: { headline: "Hi", image: { id: photo.id, w: 1200, h: 630, alt: "x" } },
		});
		expect(resized.body).toMatchObject({
			attr: "props.image",
			detail: expect.stringMatching(/37×21/),
		});
		const src = await p.propose({
			props: {
				headline: "Hi",
				image: { src: "https://elsewhere.example/a.png", w: 1, h: 1, alt: "x" },
			},
		});
		expect(src.status).toBe(400);
		expect(src.body.attr).toBe("props.image.src");
		expect((await p.flags.experiments({ op: "list" })).experiments).toEqual([]);
	});

	it("fails a generated image where the slot allows only an uploaded one, which holds its launch, and passes it where allowed", async () => {
		const p = await setup();
		const wave = (await p.put(GENERATED)).body;
		const image = { id: wave.id, w: 37, h: 21, alt: "An abstract wave" };
		const held = await p.propose({ props: { headline: "Hi", image } });
		expect(held.status, JSON.stringify(held.body)).toBe(201);
		expect(checkOf(held.body, "lint.image_provenance")).toMatchObject({
			status: "fail",
			detail: expect.stringMatching(/a generated picture of the product is a claim/),
		});
		expect((held.body.checks as Json).status).toBe("fail");
		const id = (held.body.experiment as Json).id;
		const launch = await p.call("POST", `/v0/experiments/${String(id)}/launch`, {});
		expect(launch.status).toBe(409);
		expect(launch.body.code).toBe("slot_checks_failed");
		const allowed = await p.propose({
			props: { headline: "Hi", art: image },
			variant: "variant_1",
		});
		expect(checkOf(allowed.body, "lint.image_provenance")).toMatchObject({
			status: "pass",
			detail: expect.stringMatching(/must not depict the product, nor carry text/),
		});
	});
});

describe("a slot winner's graduation", () => {
	it("tells the agent to copy its images into the repository, with their alt text", async () => {
		const p = await setup();
		const photo = (await p.put(UPLOADED)).body;
		const image = { id: photo.id, w: 37, h: 21, alt: "The team at a desk" };
		const made = await p.call("POST", "/v0/experiments", {
			name: "Hero photo",
			type: "slot",
			slot: "hero",
			feature_flag_key: "hero-photo",
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{
					key: "photo",
					rollout_percentage: 50,
					props: { headline: "Ship today", image },
					assets: [{ id: photo.id, sha256: photo.sha256, w: 37, h: 21 }],
				},
			],
			metrics: [{ type: "mean", source: { event: "purchase" }, name: "Purchases" }],
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		expect((await p.call("POST", `/v0/experiments/${id}/launch`, {})).status).toBe(200);
		const shipped = await p.call("POST", `/v0/experiments/${id}/ship_variant`, {
			variant_key: "photo",
			release_to_everyone: true,
		});
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
		p.later(8 * DAY);
		const plan = (await p.call("GET", "/v0/flags/hero-photo/graduation")).body;
		expect(plan.assets).toEqual([
			{
				id: photo.id,
				w: 37,
				h: 21,
				alt: "The team at a desk",
				url: `/v0/slots/assets/${String(photo.id)}?token=phc_shop`,
			},
		]);
		const brief = (plan.brief as string[]).join("\n");
		expect(brief).toMatch(/Copy each image the winner names/);
		expect(brief).toContain(`\`${String(photo.id)}\` from /v0/slots/assets/`);
		expect(brief).toContain('alt "The team at a desk"');
		expect(brief).toMatch(/by `src`.*in place of `id`, keeping its `w`, `h` and `alt`/u);
	});
});
