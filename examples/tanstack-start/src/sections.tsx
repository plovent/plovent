/**
 * The landing route's sections (the `building-landing-pages` skill): each a
 * slot of the site's own, its schema what a page may say in it, its locked
 * props always the code's. A landing page made without a merge is an
 * ordered list of these, each with props its schema takes; the components,
 * styles and schemas stay in this repository, and a page can say nothing
 * they cannot.
 */

import { defineSlot } from "@plovent/vite/react";
import { z } from "zod";

const CTA = z.enum(["Start free", "Book a demo", "See pricing"]);

function HeroView(props: { headline: string; subhead?: string; cta: string; legal: string }) {
	return (
		<section className="hero">
			<h1>{props.headline}</h1>
			{props.subhead && <p>{props.subhead}</p>}
			<a href="#signup">{props.cta}</a>
			<small>{props.legal}</small>
		</section>
	);
}

export const HeroSection = defineSlot({
	key: "section.hero",
	version: 1,
	schema: z.object({
		headline: z.string().min(1).max(80),
		subhead: z.string().max(200).optional(),
		cta: CTA,
	}),
	// The fine print is the code's, never a page's.
	locked: ["legal"],
	Default: HeroView,
});

function FeaturesView(props: { heading: string; items: Array<{ title: string; body: string }> }) {
	return (
		<section className="features">
			<h2>{props.heading}</h2>
			<ul>
				{props.items.map((item) => (
					<li key={item.title}>
						<h3>{item.title}</h3>
						<p>{item.body}</p>
					</li>
				))}
			</ul>
		</section>
	);
}

export const FeaturesSection = defineSlot({
	key: "section.features",
	version: 1,
	schema: z.object({
		heading: z.string().min(1).max(80),
		items: z
			.array(z.object({ title: z.string().min(1).max(60), body: z.string().min(1).max(240) }))
			.min(1)
			.max(6),
	}),
	Default: FeaturesView,
});

function TestimonialView(props: { quote: string; name: string; role?: string }) {
	return (
		<figure className="testimonial">
			<blockquote>{props.quote}</blockquote>
			<figcaption>
				{props.name}
				{props.role && `, ${props.role}`}
			</figcaption>
		</figure>
	);
}

export const TestimonialSection = defineSlot({
	key: "section.testimonial",
	version: 1,
	schema: z.object({
		quote: z.string().min(1).max(400),
		name: z.string().min(1).max(80),
		role: z.string().max(80).optional(),
	}),
	Default: TestimonialView,
});

function CtaView(props: { heading: string; cta: string }) {
	return (
		<section className="cta">
			<h2>{props.heading}</h2>
			<a href="#signup">{props.cta}</a>
		</section>
	);
}

export const CtaSection = defineSlot({
	key: "section.cta",
	version: 1,
	schema: z.object({ heading: z.string().min(1).max(80), cta: CTA }),
	Default: CtaView,
});

function FaqView(props: { items: Array<{ q: string; a: string }> }) {
	return (
		<section className="faq">
			<h2>Questions</h2>
			<dl>
				{props.items.map((item) => (
					<div key={item.q}>
						<dt>{item.q}</dt>
						<dd>{item.a}</dd>
					</div>
				))}
			</dl>
		</section>
	);
}

export const FaqSection = defineSlot({
	key: "section.faq",
	version: 1,
	schema: z.object({
		items: z
			.array(z.object({ q: z.string().min(1).max(160), a: z.string().min(1).max(600) }))
			.min(1)
			.max(10),
	}),
	Default: FaqView,
});

/** Every section a landing page may hold. */
export const SECTIONS = [HeroSection, FeaturesSection, TestimonialSection, CtaSection, FaqSection];

/** The code's props a section needs beside a page's: its locked ones. */
export const SECTION_DEFAULTS = {
	"section.hero": { legal: "Prices exclude tax. Cancel any time." },
};
