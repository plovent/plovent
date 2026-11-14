/** A brand pack as the `capturing-brand` skill writes one, for tests across packages. */

import type { BrandPack } from "./format.ts";

export const ACME_PACK: BrandPack = {
	$schema: "https://plovent.com/schemas/brand.v1.json",
	format: 1,
	name: "Acme",
	tokens: {
		color: {
			$type: "color",
			brand: { $value: { colorSpace: "srgb", components: [1, 0.3686, 0.1216], hex: "#ff5e1f" } },
			ink: { $value: { colorSpace: "oklch", components: [0.205, 0, 0] } },
			accent: { $value: "{color.brand}" },
			old: {
				$value: { colorSpace: "srgb", components: [0, 0, 1], hex: "#0000ff" },
				$deprecated: true,
			},
		},
		font: { $type: "fontFamily", sans: { $value: ["Inter Variable", "sans-serif"] } },
		spacing: { $type: "dimension", $root: { $value: { value: 0.25, unit: "rem" } } },
		radius: { $type: "dimension", lg: { $value: { value: 0.5, unit: "rem" } } },
	},
	components: ["hero", "pricing.cta"],
	voice: {
		language: "en",
		summary: "Plain, warm and specific: numbers over adjectives.",
		samples: {
			headline: [
				"Analytics that live in your Cloudflare account",
				"Ship it behind a flag, watch it, keep it",
				"Your events, your bucket, your bill",
				"Errors, flags and replays in one Worker",
				"Measure the change you just made",
			],
			cta: ["Start free", "Install in a minute", "Read the docs"],
		},
		do: ["Name the outcome", "Use the reader's words"],
		dont: ["Exclamation marks", "Jargon without a definition"],
		banned: ["revolutionary", "synergy", "world-class"],
		claims: {
			phrases: ["carbon neutral"],
			substantiated: [{ phrase: "SOC 2 Type II certified", evidence: "https://acme.com/trust" }],
		},
		reading_level: { max_grade: 8 },
	},
	links: { allow: ["acme.com", "*.acme.dev", "https://partner.example"] },
	assets: { logo: { kind: "logo", src: "public/logo.svg", alt: "Acme" } },
};
