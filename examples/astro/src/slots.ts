import { defineSlot } from "@plovent/astro/slots";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";

// A slot: what a slot experiment may change of the experiment page's heading, and no more.
// In a module of its own, which the build loads to put its schema in the catalogue.
export const heading = defineSlot({
	key: "experiment-heading",
	version: 1,
	schema: toStandardJsonSchema(
		v.object({ title: v.pipe(v.string(), v.maxLength(60)), lead: v.optional(v.string()) }),
	),
});
