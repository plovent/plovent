/**
 * `@plovent/astro/slots`: Generative Slots in an Astro site (the internal
 * plan's B1). A slot is a part of a page whose props a slot
 * experiment may change, within the schema declared here; the page reads
 * it with `Astro.locals.plovent.slot(slot, props)`, its own props the
 * control's, renders what it gives, and reports it with `<Exposure slot>`.
 *
 * ```ts
 * // src/slots.ts: a module of its own, which the build loads to read the schema
 * import { toStandardJsonSchema } from "@valibot/to-json-schema";
 * import * as v from "valibot";
 * export const hero = defineSlot({
 *   key: "hero",
 *   version: 1,
 *   schema: toStandardJsonSchema(v.object({ headline: v.pipe(v.string(), v.maxLength(80)) })),
 * });
 * ```
 *
 * The plugin collects every `defineSlot` of the site's own modules (not of
 * an `.astro` file's frontmatter) into the build's catalogue.
 */

export {
	canonical,
	defineSlot,
	hashOf,
	resolveSlot,
	schemaHashOf,
	type SlotDefinition,
	type SlotOptions,
	type SlotResult,
	type SlotSchema,
	specHashOf,
	// A slot's images (B5): the image prop's marker and shape, and an `<img>`'s attributes.
	SLOT_IMAGE,
	SLOT_IMAGE_ALT_MAX,
	SLOT_IMAGE_GENERATED,
	SLOT_IMAGE_ID,
	type SlotImage,
	type SlotImageOptions,
	slotImage,
} from "@plovent/vite/slots";
