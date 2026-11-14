import { defineSlot } from "@plovent/vite/react";
import { z } from "zod";

interface HeroProps {
	headline: string;
	cta: "Start free" | "Book a demo";
	/** The price is the code's, never a variant's. */
	price: string;
}

function HeroView({ headline, cta, price }: HeroProps) {
	return (
		<section>
			<h2 id="hero">{headline}</h2>
			<p>
				<a href="#signup">{cta}</a> <span>{price}</span>
			</p>
		</section>
	);
}

// A slot: what a slot experiment may change of the hero, and no more. The build puts it in
// the catalogue (`plovent/slots.json`) the deployment checks each variant against.
export const Hero = defineSlot({
	key: "hero",
	version: 1,
	schema: z.object({
		headline: z.string().max(80),
		cta: z.enum(["Start free", "Book a demo"]),
	}),
	locked: ["price"],
	Default: HeroView,
});
