import { defineSlot } from "@plovent/astro/slots";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";

// The landing route's sections (the `building-landing-pages` skill): each a slot of the site's
// own, its schema what a page may say in it. A landing page made without a merge is an ordered
// list of these with their props; components, styles and schemas stay in this repository.
// In a module of its own, which the build loads to put the schemas in the catalogue.

const CTA = v.picklist(["Start free", "Book a demo", "See pricing"]);

export const hero = defineSlot({
	key: "section.hero",
	version: 1,
	schema: toStandardJsonSchema(
		v.object({
			headline: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
			subhead: v.optional(v.pipe(v.string(), v.maxLength(200))),
			cta: CTA,
		}),
	),
});

export const features = defineSlot({
	key: "section.features",
	version: 1,
	schema: toStandardJsonSchema(
		v.object({
			heading: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
			items: v.pipe(
				v.array(
					v.object({
						title: v.pipe(v.string(), v.minLength(1), v.maxLength(60)),
						body: v.pipe(v.string(), v.minLength(1), v.maxLength(240)),
					}),
				),
				v.minLength(1),
				v.maxLength(6),
			),
		}),
	),
});

export const testimonial = defineSlot({
	key: "section.testimonial",
	version: 1,
	schema: toStandardJsonSchema(
		v.object({
			quote: v.pipe(v.string(), v.minLength(1), v.maxLength(400)),
			name: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
			role: v.optional(v.pipe(v.string(), v.maxLength(80))),
		}),
	),
});

export const cta = defineSlot({
	key: "section.cta",
	version: 1,
	schema: toStandardJsonSchema(
		v.object({ heading: v.pipe(v.string(), v.minLength(1), v.maxLength(80)), cta: CTA }),
	),
});

export const faq = defineSlot({
	key: "section.faq",
	version: 1,
	schema: toStandardJsonSchema(
		v.object({
			items: v.pipe(
				v.array(
					v.object({
						q: v.pipe(v.string(), v.minLength(1), v.maxLength(160)),
						a: v.pipe(v.string(), v.minLength(1), v.maxLength(600)),
					}),
				),
				v.minLength(1),
				v.maxLength(10),
			),
		}),
	),
});
