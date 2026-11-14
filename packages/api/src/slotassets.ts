/**
 * A slot's images (API.md §5.52, the internal plan's B5).
 *
 * - **`POST /v0/slots/assets`** (`experiment:write`, as a proposal is; the
 *   MCP server's `put_asset`): an image as base64 JSON, so an agent sends
 *   it as it sends anything, with its alt text and where it came from
 *   (`source`, and a generated image's `model` and `prompt_sha256`). Its
 *   type, width and height are read from its own bytes (`sniffImage`),
 *   SVG refused; it is kept immutable in the deployment's bucket under
 *   `assets/<project>/<sha256>.<ext>`, the first upload's alt text and
 *   provenance with it, and the same bytes again answer what is kept.
 * - **`GET /v0/slots/assets/{id}?token=`** needs no credential: its name is
 *   its bytes' SHA-256, which no one names without having them, and a
 *   launched variant's image is shown to every visitor anyway. A site's
 *   Worker (`@plovent/worker`) serves it at `/_p/a/<id>`, from here once a
 *   location, so visitors are never sent to the deployment.
 * - **A proposal's image props** (`withImageAssets`): each must name an
 *   image of this project at its own width and height; the variant's
 *   `assets` is filled from them, in the schema's order, so a slot defined
 *   with `lcp` preloads its first.
 * - **The provenance gate** (`imageLints`, a lint beside the brand pack's,
 *   `lint.image_provenance`): a generated image fails where the prop's
 *   schema does not allow one (`"x-plovent-generated": "allowed"`), as a
 *   generated picture of the product would be a claim about it; text in an
 *   image is policy, said in the check, as nothing here reads it reliably.
 */

import {
	ASSET_ID,
	ASSET_TYPES,
	type AssetExt,
	assetKey,
	type ConfigProblem,
	type FlagStore,
	imagesIn,
	type SniffedImage,
	slotEntry,
	sniffImage,
	type ValueAsset,
} from "@plovent/flags";
import * as v from "valibot";
import { ASSET_BASE64_CHARS, SlotAssetRequest } from "./assetschema.ts";
import { ApiError, invalid, json, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import type { LintFinding, SlotLint } from "./slotgates.ts";
import { deployedCatalogue, problemsError } from "./slots.ts";

type Json = Record<string, unknown>;

/** What is kept with an image: what it is, and where it came from. */
export interface AssetRecord extends SniffedImage {
	id: string;
	sha256: string;
	bytes: number;
	alt: string;
	source: "generated" | "uploaded";
	model: string | null;
	prompt_sha256: string | null;
	uploaded_at: number;
	/** The token that uploaded it first. */
	uploaded_by: string;
}

/** Where images are kept: the deployment's bucket, under `assets/<project>/`. */
export interface AssetStore {
	/** Keeps an image, unless one is kept under `key`. */
	put(key: string, bytes: Uint8Array, record: AssetRecord): Promise<void>;
	head(key: string): Promise<AssetRecord | null>;
	get(key: string): Promise<{ body: ReadableStream | Uint8Array; record: AssetRecord } | null>;
}

/** Images kept in memory: a test's, and a deployment's with no bucket bound in development. */
export class MemoryAssets implements AssetStore {
	readonly kept = new Map<string, { bytes: Uint8Array; record: AssetRecord }>();
	put(key: string, bytes: Uint8Array, record: AssetRecord): Promise<void> {
		if (!this.kept.has(key)) this.kept.set(key, { bytes: bytes.slice(), record: { ...record } });
		return Promise.resolve();
	}
	head(key: string): Promise<AssetRecord | null> {
		const had = this.kept.get(key);
		return Promise.resolve(had ? { ...had.record } : null);
	}
	get(key: string) {
		const had = this.kept.get(key);
		return Promise.resolve(had ? { body: had.bytes.slice(), record: { ...had.record } } : null);
	}
}

/** Whether an image is the project's, by its id: what a slot variant's launch asks of each it lists. */
export const assetExistsIn =
	(store: AssetStore, project: string) =>
	async (id: string): Promise<boolean> =>
		ASSET_ID.test(id) && (await store.head(assetKey(project, id))) !== null;

/** `POST /v0/slots/assets`' body at most: an image's base64, and room for its alt text and provenance. */
export const ASSET_BODY_BYTES = ASSET_BASE64_CHARS + 16 * 1024;

/** Where the site serves an image, and where the deployment does. */
export const siteUrl = (id: string): string => `/_p/a/${id}`;
export const apiUrl = (id: string, token: string | null): string =>
	`/v0/slots/assets/${id}${token ? `?token=${encodeURIComponent(token)}` : ""}`;

/** An image kept, as answered. */
export function assetJson(record: AssetRecord, token: string | null, existing: boolean): Json {
	return {
		id: record.id,
		sha256: record.sha256,
		w: record.w,
		h: record.h,
		type: record.type,
		bytes: record.bytes,
		alt: record.alt,
		source: record.source,
		model: record.model,
		prompt_sha256: record.prompt_sha256,
		uploaded_at: new Date(record.uploaded_at).toISOString(),
		url: siteUrl(record.id),
		api_url: apiUrl(record.id, token),
		existing,
		next: `Name it in an image prop of a variant's props: \`{"id": "${record.id}", "w": ${record.w}, "h": ${record.h}, "alt": "…"}\` (\`propose_variant\` fills the variant's \`assets\` in). It shows no text: copy is the props' own.`,
	};
}

const toHex = (bytes: Uint8Array) =>
	[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** Base64 (or base64url, with or without padding) as bytes; null for anything else. */
function fromBase64(text: string): Uint8Array | null {
	const clean = text
		.replace(/^data:[^,]*;base64,/u, "")
		.replace(/\s+/gu, "")
		.replace(/-/gu, "+")
		.replace(/_/gu, "/");
	if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(clean) || clean.length % 4 === 1) return null;
	try {
		const binary = atob(clean.padEnd(Math.ceil(clean.length / 4) * 4, "="));
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return bytes;
	} catch {
		return null;
	}
}

/** What `POST /v0/slots/assets` is given. */
export interface PutAssetAsked {
	store: AssetStore | undefined;
	project: string;
	/** The project's public token, which the deployment's own URL of it carries. */
	token: string | null;
	body: unknown;
	by: string;
	now: number;
}

/** `POST /v0/slots/assets`: an image read from its own bytes and kept by its hash. */
export async function putAsset(a: PutAssetAsked): Promise<Response> {
	if (!a.store) {
		throw new ApiError(501, {
			type: "server_error",
			code: "not_configured",
			detail:
				"this deployment keeps no slot images: bind an R2 bucket as SLOT_ASSETS (the deployment's own will do)",
		});
	}
	const parsed = v.safeParse(SlotAssetRequest, a.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "an image");
	const body = parsed.output;
	if (body.source === "generated" && (!body.model || !body.prompt_sha256)) {
		throw invalid(
			"required",
			"A generated image says where it came from: `model` and `prompt_sha256`, SHA-256 of its prompt.",
			body.model ? "prompt_sha256" : "model",
		);
	}
	if (body.data.length > ASSET_BASE64_CHARS + 4096) {
		throw new ApiError(413, {
			type: "invalid_request",
			code: "too_large",
			detail: "An image is at most 2 MiB (2,796,204 characters of base64).",
			attr: "data",
		});
	}
	const bytes = fromBase64(body.data);
	if (!bytes) throw invalid("invalid_value", "Not base64.", "data");
	const sniffed = sniffImage(bytes);
	if ("problem" in sniffed) throw invalid("invalid_value", sniffed.problem, "data");
	const sha256 = toHex(
		new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)),
	);
	const id = `${sha256}.${sniffed.ext}`;
	const key = assetKey(a.project, id);
	const kept = await a.store.head(key);
	if (kept) return json(assetJson(kept, a.token, true), 200);
	const record: AssetRecord = {
		...sniffed,
		id,
		sha256,
		bytes: bytes.length,
		alt: body.alt,
		source: body.source,
		model: body.model ?? null,
		prompt_sha256: body.prompt_sha256 ?? null,
		uploaded_at: a.now,
		uploaded_by: a.by,
	};
	await a.store.put(key, bytes, record);
	return json(assetJson(record, a.token, false), 201);
}

/** `GET /v0/slots/assets/{id}`: the project's image, to anyone naming its hash; immutable. */
export async function assetAnswer(
	store: AssetStore | undefined,
	project: string,
	name: string,
	method: string,
): Promise<Response> {
	const match = ASSET_ID.exec(name);
	if (!match) throw notFound("no such image: its name is its SHA-256 and its extension");
	if (!store) throw notFound("this deployment keeps no slot images");
	const kept = await store.get(assetKey(project, name));
	if (!kept) throw notFound("no such image in this project");
	return new Response(method === "HEAD" ? null : (kept.body as BodyInit), {
		headers: {
			"content-type": ASSET_TYPES[match[2] as AssetExt],
			"cache-control": "public, max-age=31536000, immutable",
			etag: `"${match[1]}"`,
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'; sandbox",
			"cross-origin-resource-policy": "cross-origin",
		},
	});
}

/** An image prop's path as a JSON Pointer: `.cards[1].image` → `/cards/1/image`. */
const pointerOf = (path: string): string =>
	path
		.replace(/\[(\d+)\]/gu, ".$1")
		.split(".")
		.filter((part) => part !== "")
		.map((part) => `/${part.replace(/~/gu, "~0").replace(/\//gu, "~1")}`)
		.join("");

/** The images a variant's props name, each with what is kept of it; those named but not kept apart. */
async function keptImages(
	store: AssetStore | undefined,
	project: string,
	schema: unknown,
	props: unknown,
) {
	const images = imagesIn(schema, props);
	const found: Array<{
		path: string;
		generated: boolean;
		value: Json;
		record: AssetRecord | null;
	}> = [];
	for (const image of images) {
		const value = image.value;
		if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
		const id = (value as Json).id;
		const record =
			store && typeof id === "string" && ASSET_ID.test(id)
				? await store.head(assetKey(project, id))
				: null;
		found.push({ path: image.path, generated: image.generated, value: value as Json, record });
	}
	return found;
}

/** What a proposal's images are checked with. */
export interface ImageAssetsAsked {
	store: AssetStore | undefined;
	flags: FlagStore;
	project: string;
	/** The slot's key: the path's. */
	key: string;
}

/**
 * A proposal's body with its variant's `assets` filled from its image
 * props (B5): each must name an image of this project, by `id`, at its own
 * width and height, else 400 at the prop, nothing written. The assets are
 * listed in the schema's order, the first a slot's `lcp` image, and any the
 * body sent beside them kept after. The body as sent where the slot is not
 * deployed (the proposal says so) or has no image props.
 */
export async function withImageAssets(body: unknown, a: ImageAssetsAsked): Promise<unknown> {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
	const sent = body as Json;
	const entry = slotEntry(await deployedCatalogue(a.flags), a.key);
	if (!entry || typeof sent.props !== "object" || sent.props === null) return body;
	const images = await keptImages(a.store, a.project, entry.schema, sent.props);
	if (images.length === 0) return body;
	const problems: ConfigProblem[] = [];
	const assets: ValueAsset[] = [];
	for (const image of images) {
		const at = `props${image.path}`;
		const id = image.value.id;
		if (typeof id !== "string" || !ASSET_ID.test(id)) continue; // the value's own check says so
		if (!image.record) {
			problems.push({
				code: "invalid",
				attr: `${at}.id`,
				detail: a.store
					? "No such image in this project: upload it first (`put_asset`, `POST /v0/slots/assets`) and name the `id` it answers."
					: "This deployment keeps no slot images (no SLOT_ASSETS bucket), so no image prop can name one.",
			});
			continue;
		}
		// Listed at its own size, which the value's own check holds the prop's `w` and `h` to.
		const { w, h } = image.record;
		if (!assets.some((one) => one.id === id)) {
			assets.push({ id, sha256: image.record.sha256, w, h });
		}
	}
	if (problems.length > 0) throw problemsError(problems);
	const others = Array.isArray(sent.assets)
		? sent.assets.filter(
				(one) =>
					typeof one !== "object" ||
					one === null ||
					!assets.some((kept) => kept.id === (one as Json).id),
			)
		: [];
	return { ...sent, assets: [...assets, ...others] };
}

/**
 * The brand pack's lints (`lint`) with the provenance of each image the
 * props name beside them (`image_provenance`): a generated image fails
 * where its prop's schema does not allow one, passes where it does, the
 * policy said; an uploaded one passes.
 */
export function imageLints(
	lint: SlotLint,
	store: AssetStore | undefined,
	project: string,
): SlotLint {
	return async (input) => {
		const [linted, images] = await Promise.all([
			lint(input),
			keptImages(store, project, input.schema, input.props),
		]);
		const findings: LintFinding[] = [];
		for (const image of images) {
			const path = pointerOf(image.path);
			if (!image.record) continue; // the proposal refused it before any gate
			if (image.record.source === "uploaded") {
				findings.push({
					id: "image_provenance",
					severity: "pass",
					path,
					detail: "Uploaded, not generated. It should show no text: copy is the props' own.",
				});
			} else if (image.generated) {
				findings.push({
					id: "image_provenance",
					severity: "pass",
					path,
					detail: `Generated (${image.record.model ?? "a model"}), where the slot's schema allows one: it must not depict the product, nor carry text; the approver checks the screenshots.`,
				});
			} else {
				findings.push({
					id: "image_provenance",
					severity: "fail",
					path,
					detail: `A generated image (${image.record.model ?? "a model"}) where the slot's schema allows only an uploaded one: a generated picture of the product is a claim about it. Use an image a person uploaded, or have the code allow generated images for this prop (\`SLOT_IMAGE_GENERATED\`).`,
				});
			}
		}
		return { findings: [...linted.findings, ...findings], brand: linted.brand };
	};
}
