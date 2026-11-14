/**
 * A slot's images (API.md §5.52, the internal plan's B5): what
 * `POST /v0/slots/assets` takes and answers, and the image itself
 * (`GET /v0/slots/assets/{name}`), for the OpenAPI document and the MCP
 * server's `put_asset`.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

/** The base64 of an image at most 2 MiB: 4 characters for each 3 bytes. */
export const ASSET_BASE64_CHARS = Math.ceil((2 * 1024 * 1024) / 3) * 4;

export const SlotAssetRequest = v.strictObject({
	data: describe(
		v.pipe(v.string(), v.minLength(1), v.maxLength(ASSET_BASE64_CHARS + 4096)),
		"The image's bytes, base64: PNG, JPEG, WebP or AVIF, at most 2 MiB; SVG refused. Its type and size are read from them",
	),
	alt: describe(
		v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(300)),
		"What it shows, for those who cannot see it",
	),
	source: describe(
		v.picklist(["generated", "uploaded"]),
		"`generated` by a model, or `uploaded`: a person's photo, screenshot or design",
	),
	model: v.optional(
		describe(
			v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200)),
			"The model that made it: a generated image's, needed",
		),
	),
	prompt_sha256: v.optional(
		describe(
			v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
			"SHA-256 of the prompt it was made from, lowercase hex: a generated image's, needed",
		),
	),
});

export const SlotAsset = v.object({
	id: describe(v.string(), "`<sha256>.<ext>`: what an image prop's `id` names"),
	sha256: v.string(),
	w: describe(v.number(), "Its width in pixels, from its own bytes"),
	h: describe(v.number(), "Its height in pixels"),
	type: v.picklist(["image/png", "image/jpeg", "image/webp", "image/avif"]),
	bytes: v.number(),
	alt: v.string(),
	source: v.picklist(["generated", "uploaded"]),
	model: v.nullable(v.string()),
	prompt_sha256: v.nullable(v.string()),
	uploaded_at: v.string(),
	url: describe(v.string(), "Where the site serves it: `/_p/a/<id>`, through `@plovent/worker`"),
	api_url: describe(
		v.string(),
		"Where the deployment serves it, with the project's token: `/v0/slots/assets/<id>?token=…`",
	),
	existing: describe(v.boolean(), "Kept already: the same bytes, as first uploaded"),
	next: v.string(),
});

export const COMPONENTS = { SlotAssetRequest, SlotAsset };

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
}

type AssetOperation = Extract<OperationId, "putSlotAsset" | "slotAsset">;

/** What each operation does, takes and answers. */
export function assetDocs(h: DocHelpers): Record<AssetOperation, Doc> {
	const { answer, body, failures } = h;
	return {
		putSlotAsset: {
			summary:
				"An image for a slot variant (§5.52): PNG, JPEG, WebP or AVIF of at most 2 MiB, its type, width and height read from its own bytes, with its alt text and where it came from. Kept immutable by its SHA-256; the same bytes again answer the image kept. An image prop names it by `id`",
			requestBody: { required: true, ...body("SlotAssetRequest") },
			responses: {
				"201": answer("The image kept", "SlotAsset"),
				"200": answer("The same bytes, kept already", "SlotAsset"),
				...failures(400, 401, 403, 413, 429),
			},
		},
		slotAsset: {
			summary:
				"A slot's image (§5.52), by its id, `<sha256>.<ext>`, with the project's public token: what a site's Worker serves its visitors at `/_p/a/<id>`, immutable. Needs no credential: its name is its bytes' hash",
			security: [],
			parameters: [
				{
					name: "name",
					in: "path",
					required: true,
					schema: { type: "string", pattern: "^[0-9a-f]{64}\\.(?:png|jpg|webp|avif)$" },
				},
				{
					name: "token",
					in: "query",
					required: false,
					schema: { type: "string" },
					description: "The project's public token, as its SDKs send it",
				},
			],
			responses: {
				"200": {
					description: "The image",
					content: { "image/png": {}, "image/jpeg": {}, "image/webp": {}, "image/avif": {} },
				},
				...failures(404),
			},
		},
	};
}
