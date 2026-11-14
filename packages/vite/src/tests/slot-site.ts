// A site's slot, rendered as a real site renders it: `defineSlot`'s own
// element (`<plovent-slot data-slot data-spec>`) with React on the server,
// from a page's snapshot. For tests elsewhere that stand in for a site, so
// what they read of a slot's markup is what the SDK writes, and never drifts
// from it (the render gates' `slotgates.node.test.ts`).

// oxlint-disable-next-line typescript/triple-slash-reference -- the virtual modules' types, for a package that type-checks this fixture without them
/// <reference path="../../client.d.ts" />

import type { FlagRecord, FlagsBootstrap } from "@plovent/browser/flags";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { z } from "zod";
import { defineSlot, PloventProvider } from "../react.ts";
import { jsonSchemaOf, schemaHashOf } from "../slots.ts";

export interface HeroProps {
	headline: string;
	tone?: "default" | "faint" | undefined;
	banner?: boolean | undefined;
	price?: string | undefined;
}

function HeroView({ headline, tone }: HeroProps): ReactNode {
	return createElement(
		"section",
		null,
		createElement("h1", { className: tone === "faint" ? "faint" : "default" }, headline),
		createElement("a", { className: "cta", href: "/start" }, "Start free"),
	);
}

/** A hero slot: its headline and tone a variant's, its price locked. */
export const Hero = defineSlot({
	key: "hero",
	version: 1,
	schema: z.object({
		headline: z.string().max(80),
		tone: z.enum(["default", "faint"]).optional(),
		banner: z.boolean().optional(),
		price: z.string().optional(),
	}),
	locked: ["price"],
	Default: HeroView,
});

/** The slot's JSON Schema and its hash, as its build's catalogue holds them. */
export const HERO_SCHEMA = jsonSchemaOf(Hero.slot);
export const HERO_SCHEMA_HASH = schemaHashOf(Hero.slot) as string;

/** A page's snapshot showing one flag's variant as a preview link does: the Worker's record of it. */
export function previewSnapshot(
	flag: string,
	variant: string,
	value: unknown,
	experimentId = 1,
): FlagsBootstrap {
	const record: FlagRecord = {
		key: flag,
		value: value as FlagRecord["value"],
		reason: { code: "preview", condition_index: 0 },
		metadata: {
			id: 1,
			version: 1,
			config_version: 2,
			rule_type: "experiment",
			experiment_id: experimentId,
			variant_key: variant,
		},
	};
	return { distinctId: "preview", preview: { [flag]: record } };
}

/** The hero as a page renders it from `snapshot`, the code's own `props` its control's. */
export function heroHtml(snapshot: FlagsBootstrap | null, props: HeroProps): string {
	return renderToString(
		createElement(
			PloventProvider,
			{ bootstrap: snapshot, preview: true },
			createElement(Hero, props as never),
		),
	);
}
