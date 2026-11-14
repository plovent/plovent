/**
 * Generative Slots' catalogue (API.md §5.52, the internal plan's B1):
 * what `POST /v0/slots/catalogue` takes and `GET /v0/slots` and
 * `GET /v0/slots/{key}` answer, for the OpenAPI document. An upload is read
 * by `@plovent/flags`' `readCatalogue`, which these describe.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Json = v.record(v.string(), v.unknown());

export const SlotCatalogueEntry = v.object({
	key: describe(
		v.string(),
		"The slot's key, as `defineSlot` names it: letters, digits, `_`, `.` and `-`",
	),
	version: describe(v.number(), "The site's own number for its props' shape, from 1"),
	schema: describe(
		Json,
		"Its props' JSON Schema (draft 2020-12), the schema library's input schema",
	),
	schema_hash: describe(
		v.string(),
		"SHA-256 of `schema` as canonical JSON (keys sorted), lowercase hex: checked here",
	),
	locked: describe(v.array(v.string()), "Props no variant may set: the code's always"),
	migrate: describe(
		v.boolean(),
		"Whether it migrates an older version's props (`migrate(vOld, props)`)",
	),
	file: describe(v.nullable(v.string()), "Where it is declared, from the site's root"),
	line: v.nullable(v.number()),
	routes: describe(
		v.array(v.string()),
		"The routes that render it, as far as the build could tell",
	),
});

export const SlotCatalogueRequest = v.object({
	format: describe(v.literal(1), "1"),
	build_id: v.optional(v.nullable(v.string())),
	release: v.optional(
		v.nullable(v.object({ name: v.string(), version: v.string(), commit: v.optional(v.string()) })),
	),
	slots: describe(v.array(SlotCatalogueEntry), "Each slot once, 500 at most"),
	routes: v.optional(
		describe(v.record(v.string(), v.array(v.string())), "Route → the slots it renders"),
	),
	force: v.optional(
		describe(
			v.boolean(),
			"Kept even where it leaves a live variant unable to render: each shows its control, reports no exposure, and an ingestion warning says so",
		),
	),
});

const CatalogueSummary = v.object({
	id: v.number(),
	uploaded_at: v.string(),
	build_id: v.nullable(v.string()),
	release: v.nullable(Json),
	slots: v.number(),
});

const VariantProblem = v.object({
	slot: v.string(),
	flag: v.string(),
	experiment_id: v.number(),
	variant: v.string(),
	reason: describe(
		v.picklist(["slot_removed", "schema_changed", "version_changed", "not_a_slot_value"]),
		"Why it cannot render (in `forced`), or `version_changed` for one migrated",
	),
	v: v.nullable(v.number()),
	schema: v.nullable(v.string()),
});

export const SlotCatalogueAnswer = v.object({
	catalogue: CatalogueSummary,
	migrated: describe(
		v.array(VariantProblem),
		"Live variants an older version's, rendered through the slot's `migrate`",
	),
	forced: describe(
		v.array(VariantProblem),
		"Live variants it was forced past, each showing its control",
	),
});

export const SlotList = v.object({
	catalogue: v.nullable(CatalogueSummary),
	slots: v.array(
		v.object({
			...v.omit(SlotCatalogueEntry, ["schema"]).entries,
			live_variants: describe(v.number(), "Test variants of its experiments not ended"),
		}),
	),
	routes: v.record(v.string(), v.array(v.string())),
});

export const Slot = v.object({
	...SlotCatalogueEntry.entries,
	live_variants: v.number(),
	control: describe(
		v.object({ value: Json, spec_hash: v.string(), props: v.null() }),
		"The control: the code's own Default with its own props, which the build cannot read",
	),
	variants: v.array(
		v.object({
			flag: v.string(),
			experiment_id: v.number(),
			experiment: v.string(),
			status: v.string(),
			variant: v.string(),
			value: describe(Json, "`{slot, v, schema, props, assets, brand, checks}`"),
			spec_hash: describe(v.string(), "`$slot_spec_hash`: SHA-256 of the value as canonical JSON"),
			renders: describe(v.boolean(), "Whether it renders with the slot as deployed"),
			checks: describe(
				v.nullable(
					v.object({
						id: v.string(),
						status: v.nullable(v.picklist(["pass", "warn", "fail"])),
						current: v.boolean(),
					}),
				),
				"Its proposal's checks (§5.52): their worst status, and whether its props are still the ones checked; null where it was not proposed",
			),
			migrated: v.optional(v.boolean()),
			reason: v.optional(v.string()),
		}),
	),
	catalogue: v.nullable(CatalogueSummary),
	brand: describe(
		v.nullable(
			v.object({
				hash: describe(v.string(), "The current pack's: a variant made now is stamped with it"),
				name: v.string(),
				uploaded_at: v.string(),
				enums: describe(
					v.record(v.string(), v.array(v.string())),
					"Its tokens by type: a colour prop names one",
				),
				voice: v.object({
					summary: v.nullable(v.string()),
					samples: describe(v.array(v.string()), "Real copy for this slot"),
					do: v.array(v.string()),
					dont: v.array(v.string()),
					banned: v.array(v.string()),
					max_grade: v.nullable(v.number()),
				}),
			}),
		),
		"The project's current brand pack, as this slot's copy reads it (§5.53); null for none. The whole pack is `GET /v0/brand`",
	),
	evidence: describe(
		v.object({
			pages: describe(v.array(v.string()), "The slot's routes that name one page each"),
			next: describe(
				v.nullable(v.object({ tool: v.string(), args: Json })),
				"Where its evidence is read: `opportunities` on its first page (§5.56), each item's id to cite in `evidence_ids`",
			),
		}),
		"Where the evidence for a hypothesis about it is read (D1)",
	),
});

export const COMPONENTS = { SlotCatalogueRequest, SlotCatalogueAnswer, SlotList, Slot };

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	key: Doc;
}

type SlotOperation = Extract<OperationId, "listSlots" | "uploadSlotCatalogue" | "slot">;

/** What each of the catalogue's operations does, takes and answers. */
export function slotDocs(h: DocHelpers): Record<SlotOperation, Doc> {
	const { answer, body, failures, key } = h;
	return {
		listSlots: {
			summary:
				"The deployed slot catalogue (§5.52): the newest a build uploaded, each slot with its version, schema hash, locked props, routes and live variants; and route → slots",
			responses: { "200": answer("The catalogue", "SlotList"), ...failures(401, 403, 404, 429) },
		},
		uploadSlotCatalogue: {
			summary:
				"A build's slot catalogue (`plovent/slots.json`, uploaded by `@plovent/vite`), kept as the deployed one; refused, 409 `slot_variants_incompatible`, in words, where a running or paused slot experiment's variant could no longer render (its slot gone, or its version or schema changed with no `migrate` from the variant's version), unless `force` (§5.52)",
			requestBody: { required: true, ...body("SlotCatalogueRequest") },
			responses: {
				"200": answer("Kept", "SlotCatalogueAnswer"),
				...failures(400, 401, 403, 404, 409, 413, 429),
			},
		},
		slot: {
			summary:
				"One slot as deployed (§5.52): its schema whole, the control, and its variants not ended, each with its value, spec hash and whether it renders",
			parameters: [key],
			responses: { "200": answer("The slot", "Slot"), ...failures(401, 403, 404, 429) },
		},
	};
}
