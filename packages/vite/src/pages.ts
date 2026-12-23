/**
 * `@plovent/vite/pages`: a landing page made without a merge, rendered by
 * the site's own landing route (API.md §5.68),
 * framework-free. The route reads its slug's page on its server
 * (`landingPage` of `@plovent/vite/tanstack-start`, or
 * `Astro.locals.plovent.landing`), and renders each of its sections with the
 * site's own section slots:
 *
 * ```ts
 * const { sections, skipped } = landingSections(page.content, [Hero, Features, Faq]);
 * ```
 *
 * - **Each section checked again** against the schema the site was built
 *   with, as a slot variant is in the page (`resolveSlot`): its slot one of
 *   the route's, its props passing the schema synchronously, no locked prop
 *   set. A section that does not is skipped and said once in the logs, never
 *   rendered half: the page is the rest of its sections. The deployment
 *   checked them against the catalogue this build uploaded; a deploy since
 *   may have changed a schema, which this catches.
 * - **Each section a slot**: rendered through it (`<Slot>`, the React
 *   component `defineSlot` makes), so a slot experiment on a section slot
 *   shows its variants over the page's props, as on any page.
 * - **The head** (`landingHead`): the page's title and description, its
 *   canonical (its own URL unless it names one), and `noindex` unless a
 *   person marked it indexable and approved it.
 */

import { FORM_SECTION, formControls, type FormLayout, formMarkup } from "@plovent/schema/forms";
import type { SlotDefinition, StandardSchemaV1 } from "./slots.ts";

type Json = Record<string, unknown>;

/** A JSON value: what a section's props are, and what a server function may hand the page. */
export type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [key: string]: JsonValue };

/** A page's content, as the deployment keeps a version of it (`@plovent/worker`'s `PageContent`). */
export interface LandingContent {
	title: string;
	description: string;
	canonical: string | null;
	indexable: boolean;
	sections: Array<{ slot: string; props: { [key: string]: JsonValue } }>;
}

/** A section as the route renders it: its slot, and its props checked. */
export interface LandingSection<P extends object = Record<string, unknown>> {
	/** Its place on the page, from 0: a key for the list. */
	readonly index: number;
	readonly slot: string;
	readonly definition: SlotDefinition<P>;
	/** Its props: the page's, checked, over the code's `defaults` for the slot, locked ones the code's. */
	readonly props: P;
}

/** A section not rendered, and why. */
export interface SkippedSection {
	readonly index: number;
	readonly slot: string;
	readonly reason: string;
}

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const said = new Set<string>();

/**
 * The page's sections the site can render, each checked against its slot's
 * schema as built, in the page's order; the rest skipped, each said once in
 * the logs. `defaults` are the code's props for a slot (its locked ones
 * among them), under the page's.
 */
export function landingSections(
	content: Pick<LandingContent, "sections">,
	definitions: readonly SlotDefinition<object>[],
	defaults: Readonly<Record<string, object>> = {},
): { sections: LandingSection[]; skipped: SkippedSection[] } {
	const byKey = new Map(definitions.map((definition) => [definition.key, definition]));
	const sections: LandingSection[] = [];
	const skipped: SkippedSection[] = [];
	const skip = (index: number, slot: string, reason: string) => {
		skipped.push({ index, slot, reason });
		const key = `${index}\n${slot}\n${reason}`;
		if (said.has(key)) return;
		said.add(key);
		console.warn(`Plovent: a landing page's section ${index} (${slot}) is not rendered: ${reason}`);
	};
	for (const [index, section] of (content.sections ?? []).entries()) {
		const slot = typeof section?.slot === "string" ? section.slot : "";
		if (slot === FORM_SECTION) continue;
		const definition = byKey.get(slot);
		if (!definition) {
			skip(index, slot, "the landing route renders no such section");
			continue;
		}
		if (!isObject(section.props)) {
			skip(index, slot, "its props are no object");
			continue;
		}
		if (definition.locked.some((name) => Object.hasOwn(section.props, name))) {
			skip(index, slot, "it sets a locked prop");
			continue;
		}
		let checked: StandardSchemaV1.Result<unknown> | Promise<unknown>;
		try {
			checked = definition.schema["~standard"].validate(section.props);
		} catch {
			skip(index, slot, "its props do not pass the schema");
			continue;
		}
		if (checked instanceof Promise || typeof (checked as { then?: unknown }).then === "function") {
			void Promise.resolve(checked).catch(() => {});
			skip(index, slot, "the schema validates asynchronously");
			continue;
		}
		const result = checked as StandardSchemaV1.Result<unknown>;
		if (result.issues || !isObject(result.value)) {
			skip(index, slot, "its props do not pass the schema");
			continue;
		}
		const own = (defaults[slot] ?? {}) as Json;
		const props: Json = { ...own, ...result.value };
		for (const locked of definition.locked) {
			if (Object.hasOwn(own, locked)) props[locked] = own[locked];
			else delete props[locked];
		}
		sections.push({ index, slot, definition: definition as SlotDefinition, props });
	}
	return { sections, skipped };
}

/** Render a form layout saved with the page version. All form text is escaped. */
export function landingFormMarkup(
	section: LandingContent["sections"][number],
	{ preview = false, firstPartyPath = "/_p" }: { preview?: boolean; firstPartyPath?: string } = {},
): string | null {
	if (section.slot !== FORM_SECTION) return null;
	const { form, layout } = section.props;
	if (
		typeof form !== "string" ||
		!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(form) ||
		!isObject(layout) ||
		!Array.isArray(layout.blocks) ||
		typeof layout.button !== "string"
	)
		return null;
	const saved = layout as unknown as FormLayout;
	return preview
		? `<fieldset disabled aria-label="Form preview">${formControls(saved, false)}</fieldset>`
		: formMarkup(saved, `${firstPartyPath}/f/${form}`);
}

/** What a landing page's head says. */
export interface LandingHead {
	readonly title: string;
	/** Its meta description; null for none. */
	readonly description: string | null;
	/** Its canonical URL: the one it names, else its own, no query. */
	readonly canonical: string;
	/** `noindex` where it is out of search; null where it may be indexed. */
	readonly robots: "noindex" | null;
}

/**
 * A landing page's head, at `url` (the request's): out of search unless it
 * may be indexed (`indexable`, a person's mark, and never a preview's).
 */
export function landingHead(
	page: { readonly content: LandingContent; readonly indexable: boolean },
	url: string | URL,
): LandingHead {
	const at = new URL(url);
	const own = `${at.origin}${at.pathname}`;
	let canonical = own;
	if (page.content.canonical) {
		try {
			canonical = new URL(page.content.canonical, at.origin).href;
		} catch {
			canonical = own;
		}
	}
	return {
		title: page.content.title,
		description: page.content.description.trim() === "" ? null : page.content.description,
		canonical,
		robots: page.indexable ? null : "noindex",
	};
}
