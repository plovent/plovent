/**
 * The brand pack (API.md §5.53, the internal plan's B4): what
 * `PUT /v0/brand` takes and `GET /v0/brand` answers, for the OpenAPI
 * document. A pack is checked by `@plovent/schema/brand`'s `checkBrand`,
 * strictly; this describes it.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Json = v.record(v.string(), v.unknown());

const Problem = v.object({
	path: describe(v.string(), "A JSON Pointer into the pack"),
	message: v.string(),
});

export const BrandPack = v.object({
	$schema: v.optional(v.string()),
	format: describe(v.literal(1), "The pack's format: 1"),
	name: describe(v.string(), "The brand's name"),
	tokens: describe(
		Json,
		"A DTCG 2025.10 design tokens document (designtokens.org/TR/2025.10): colour, typography, spacing and radius, as `plovent brand extract` reads them from the site's stylesheets",
	),
	components: v.optional(describe(v.array(v.string()), "The slots it covers, by key")),
	voice: v.optional(
		describe(
			v.object({
				language: v.optional(describe(v.string(), "BCP 47; `en` unless set")),
				summary: v.optional(v.string()),
				samples: v.optional(
					describe(
						v.record(v.string(), v.array(v.string())),
						"Real copy by kind (a slot's key, or `headline`, `cta`, `body`): 5 to 10 a kind",
					),
				),
				do: v.optional(v.array(v.string())),
				dont: v.optional(v.array(v.string())),
				banned: v.optional(describe(v.array(v.string()), "Phrases a variant fails for")),
				claims: v.optional(
					v.object({
						defaults: v.optional(
							describe(
								v.boolean(),
								"Whether Plovent's own claims list is read too: true unless false",
							),
						),
						phrases: v.optional(
							describe(v.array(v.string()), "More phrases that need substantiation"),
						),
						substantiated: v.optional(
							v.array(v.object({ phrase: v.string(), evidence: v.string() })),
						),
					}),
				),
				reading_level: v.optional(
					v.object({
						max_grade: describe(v.number(), "The Flesch–Kincaid grade copy stays within"),
					}),
				),
			}),
			"How the brand writes",
		),
	),
	links: v.optional(
		v.object({
			allow: describe(
				v.array(v.string()),
				"Hosts a variant may link to beside the project's own: `acme.com`, `*.acme.com`, an origin",
			),
		}),
	),
	assets: v.optional(
		describe(
			v.record(
				v.string(),
				v.object({
					kind: v.picklist(["logo", "icon", "image", "font", "other"]),
					src: describe(v.string(), "A path in the repository, or an `https:` URL"),
					alt: v.optional(v.string()),
					sha256: v.optional(v.string()),
				}),
			),
			"Logos and other assets, by name",
		),
	),
	$extensions: v.optional(Json),
});

const Version = v.object({
	hash: v.string(),
	bytes: v.number(),
	uploaded_at: v.string(),
	uploaded_by: v.string(),
});

export const Brand = v.object({
	hash: describe(
		v.string(),
		"SHA-256 of the pack as canonical JSON (keys sorted), hex: its version",
	),
	current: describe(v.boolean(), "Whether it is the project's current pack"),
	uploaded_at: v.string(),
	uploaded_by: describe(v.string(), "The token that made it current, or `admin`"),
	bytes: v.number(),
	pack: BrandPack,
	enums: describe(
		v.record(v.string(), v.array(v.string())),
		"Each token type's paths, the deprecated left out: what a variant's colours and sizes may name",
	),
	warnings: describe(v.array(Problem), "What the pack lacks: too few samples, no logo"),
	versions: describe(v.array(Version), "Every pack kept, the current first, 20 at most"),
	changed: v.optional(
		describe(v.boolean(), "On an upload: false where it was the current pack already"),
	),
});

export const COMPONENTS = { BrandPack, Brand };

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string, schema?: Record<string, unknown>) => Doc;
}

type BrandOperation = Extract<OperationId, "brand" | "putBrand">;

/** What each of the brand pack's operations does, takes and answers. */
export function brandDocs(h: DocHelpers): Record<BrandOperation, Doc> {
	const { answer, body, failures, query } = h;
	return {
		brand: {
			summary:
				"The project's brand pack (§5.53): `plovent/brand.json` from the site's repository, its DTCG tokens, components, voice, link allow-list and assets, versioned by its hash; a kept one by `hash`. What a slot variant's lints hold it to",
			parameters: [query("hash", "A kept pack's hash; the current one unless sent")],
			responses: { "200": answer("The pack", "Brand"), ...failures(400, 401, 403, 404, 429) },
		},
		putBrand: {
			summary:
				"Upload the brand pack (§5.53), as `plovent brand push` does: checked strictly, every problem at its JSON Pointer (400 `invalid_brand`, `extra.problems`), and made the current one; the same pack again changes nothing",
			requestBody: { required: true, ...body("BrandPack") },
			responses: {
				"200": answer("Kept", "Brand"),
				...failures(400, 401, 403, 404, 413, 429),
			},
		},
	};
}
