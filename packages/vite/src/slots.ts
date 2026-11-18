/**
 * `@plovent/vite/slots`: Generative Slots' definitions, framework-free (the
 * internal plan's B1). A slot is a part of a page whose props a slot
 * experiment may change, within a schema the site declares: each test
 * variant is the experiment's flag's value, `{ slot, v, schema, props, … }`,
 * and its control the code's own props. `@plovent/vite/react`'s `defineSlot`
 * renders one; `@plovent/astro`'s `Astro.locals.plovent.slot()` reads one;
 * the plugin collects every definition into the build's catalogue
 * (`plovent/slots.json`), which the deployment checks variants against.
 *
 * ```ts
 * export const hero = defineSlot({
 *   key: "hero",
 *   version: 1,
 *   schema: z.object({ headline: z.string().max(80), cta: z.enum(["Start free", "Book a demo"]) }),
 *   locked: ["price"],
 * });
 * ```
 *
 * The schema is a Standard Schema that also exports JSON Schema (Standard
 * JSON Schema, standardschema.dev): Zod 4.2 and later as it is, Valibot
 * through `toStandardJsonSchema()` of `@valibot/to-json-schema`, ArkType
 * 2.1.28 and later. Raw JSON Schema is not taken: checking a variant against
 * it in the page would put a JSON Schema validator in every page's code, and
 * the props would have no type.
 *
 * A variant is shown only where it is the deployed slot's (`v` its version
 * and `schema` its schema's hash, or an older version `migrate` takes), its
 * props pass the schema synchronously, change no `locked` prop, and its value
 * is at most 8 KB as canonical JSON; else the slot shows the code's own props
 * and reports no exposure, as the visitor was shown no variant.
 */

import type { SlotImageOptions } from "@plovent/worker/slot-images";
import type { FlagRecord } from "@plovent/browser/flags";
import { sha256Hex } from "./sha256.ts";
import {
	headSnapshot,
	type LiteralKey,
	type PloventSource,
	isView,
	recordOf,
	variantOfRecord,
} from "./variants.ts";

/** Standard Schema v1's interface (standardschema.dev), as far as a slot uses it. */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
	readonly "~standard": StandardSchemaV1.Props<Input, Output>;
}

export declare namespace StandardSchemaV1 {
	interface Props<Input = unknown, Output = Input> {
		readonly version: 1;
		readonly vendor: string;
		readonly validate: (value: unknown) => Result<Output> | Promise<Result<Output>>;
		readonly types?: { readonly input: Input; readonly output: Output } | undefined;
	}
	type Result<Output> =
		| { readonly value: Output; readonly issues?: undefined }
		| { readonly issues: ReadonlyArray<{ readonly message: string }> };
}

/** Standard JSON Schema v1's converter (standardschema.dev/json-schema). */
export interface StandardJSONSchemaV1Converter {
	readonly input: (options: { readonly target: string }) => Record<string, unknown>;
	readonly output: (options: { readonly target: string }) => Record<string, unknown>;
}

/** A schema a slot takes: Standard Schema, that exports JSON Schema too. */
export interface SlotSchema<Input = unknown, Output = Input> {
	readonly "~standard": StandardSchemaV1.Props<Input, Output> & {
		readonly jsonSchema: StandardJSONSchemaV1Converter;
	};
}

// A slot's images (B5): the image prop's marker and shape, and an `<img>`'s attributes for one.
export {
	SLOT_ASSET_PATH,
	SLOT_IMAGE,
	SLOT_IMAGE_ALT_MAX,
	SLOT_IMAGE_GENERATED,
	SLOT_IMAGE_ID,
	type SlotImage,
	type SlotImageAttributes,
	type SlotImageOptions,
	slotAssetUrl,
	slotImage,
} from "@plovent/worker/slot-images";

/** The JSON Schema draft a slot's schema is exported as, and hashed. */
export const SLOT_SCHEMA_TARGET = "draft-2020-12";

/** The most a slot variant's value may be, as canonical JSON in UTF-8: under Flagship's 10 KB a value. */
export const SLOT_VALUE_LIMIT = 8192;

/** What a slot is defined with. */
export interface SlotOptions<K extends string, P extends object> {
	/** The slot's key, as a string literal: what its experiments' values name. */
	readonly key: K & LiteralKey<K>;
	/** Its version, a whole number from 1: raised with a schema change its live variants cannot follow. */
	readonly version: number;
	/** The props a variant may set, and their limits. */
	readonly schema: SlotSchema<unknown, Partial<P>>;
	/** Props no variant may change: always the code's. */
	readonly locked?: readonly (keyof P & string)[] | undefined;
	/**
	 * A variant made for an older version, `from`, brought to this one: its
	 * props as this version's schema takes them. Without it, an older
	 * version's variants show the control, and the deployment refuses a new
	 * version while they are live.
	 */
	readonly migrate?: ((from: number, props: unknown) => unknown) | undefined;
	/**
	 * The slot holds the page's largest paint, an image (B5): the site's
	 * Worker preloads the image of the variant a page shows
	 * (`<link rel="preload" as="image" fetchpriority="high">` in its head),
	 * its value's first asset, the first image prop in the schema's order.
	 * With `widths` (and `sizes`), as its `<img>` asks Cloudflare Images for
	 * it: pass the same to `slotImage(image, { ...definition.lcp, priority: true })`.
	 */
	readonly lcp?: boolean | SlotImageOptions | undefined;
}

/** A slot's definition, as `defineSlot` makes it. */
export interface SlotDefinition<P extends object = Record<string, unknown>> {
	readonly key: string;
	readonly version: number;
	readonly schema: SlotSchema<unknown, Partial<P>>;
	readonly locked: readonly string[];
	readonly migrate?: ((from: number, props: unknown) => unknown) | undefined;
	/** Its image's options, where it holds the page's largest paint (`lcp`). */
	readonly lcp?: SlotImageOptions | undefined;
}

/** Where the build collects the definitions of the modules it loads (`Symbol.for`, as it may load another copy of this package). */
export const SLOT_COLLECTOR = Symbol.for("plovent.slots.collect");

/**
 * A slot's definition, checked: a key, a version from 1, and a schema that
 * validates and exports JSON Schema. Collected where the build asks.
 */
export function defineSlotDefinition<const K extends string, P extends object>(
	options: SlotOptions<K, P>,
): SlotDefinition<P> {
	const { key, version, schema, locked = [], migrate, lcp } = options;
	if (typeof key !== "string" || key === "") throw new TypeError("Plovent: a slot needs a key");
	if (!Number.isInteger(version) || version < 1)
		throw new TypeError(`Plovent: slot ${key}'s version is a whole number from 1`);
	const standard = (schema as Partial<SlotSchema> | undefined)?.["~standard"];
	if (typeof standard?.validate !== "function")
		throw new TypeError(`Plovent: slot ${key}'s schema is no Standard Schema`);
	if (typeof standard.jsonSchema?.input !== "function")
		throw new TypeError(
			`Plovent: slot ${key}'s schema exports no JSON Schema: use Zod 4.2 or later, Valibot through toStandardJsonSchema(), or ArkType 2.1.28 or later`,
		);
	const definition: SlotDefinition<P> = {
		key,
		version,
		schema,
		locked: [...locked],
		...(migrate ? { migrate } : {}),
		...(lcp ? { lcp: lcp === true ? {} : lcp } : {}),
	};
	const collector = (globalThis as Record<symbol, unknown>)[SLOT_COLLECTOR];
	if (Array.isArray(collector)) collector.push(definition);
	return definition;
}

/**
 * Framework-free `defineSlot`: a slot whose props a page reads
 * (`Astro.locals.plovent.slot(definition, props)`, `resolveSlot`).
 * `@plovent/vite/react`'s renders a component.
 */
export const defineSlot = defineSlotDefinition;

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * JSON with every object's keys sorted and undefined fields left out, as
 * `@plovent/flags`' `canonical` writes it: equal values are equal text.
 */
export function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (isObject(value)) {
		const keys = Object.keys(value)
			.filter((key) => value[key] !== undefined)
			.sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

/** SHA-256 of a value's canonical JSON, in hex. */
export const hashOf = (value: unknown): string => sha256Hex(canonical(value));

/** A slot's JSON Schema, as the catalogue holds it: its input's, draft 2020-12. */
export const jsonSchemaOf = (definition: Pick<SlotDefinition, "schema">): Record<string, unknown> =>
	definition.schema["~standard"].jsonSchema.input({ target: SLOT_SCHEMA_TARGET });

const schemaHashes = new WeakMap<object, string | null>();

/** A slot's schema hash: SHA-256 of its JSON Schema's canonical JSON. Null where it cannot be had. */
export function schemaHashOf(definition: Pick<SlotDefinition, "schema">): string | null {
	const known = schemaHashes.get(definition.schema);
	if (known !== undefined) return known;
	let hash: string | null;
	try {
		hash = hashOf(jsonSchemaOf(definition));
	} catch {
		hash = null;
	}
	schemaHashes.set(definition.schema, hash);
	return hash;
}

const specHashes = new WeakMap<object, string>();

/** A variant's spec hash, `$slot_spec_hash`: SHA-256 of its value's canonical JSON. */
export function specHashOf(value: Record<string, unknown>): string {
	const known = specHashes.get(value);
	if (known !== undefined) return known;
	const hash = hashOf(value);
	specHashes.set(value, hash);
	return hash;
}

/** A slot as a page shows it, from the page's view. */
export interface SlotResult<P> {
	/** The slot's key. */
	readonly slot: string;
	/** The props to render: the code's, or the variant's over them, `locked` ones always the code's. */
	readonly props: P;
	/**
	 * `none` where no experiment of the view is the slot's; `control` for its
	 * control; `variant` for a test variant shown; `invalid` for one that could
	 * not be (`reason`), shown as the control and never reported.
	 */
	readonly state: "none" | "control" | "variant" | "invalid";
	/** The slot's experiment's flag, where the view has one. */
	readonly flag?: string | undefined;
	/** Its variant's key, where one was shown (the control's included). */
	readonly variant?: string | undefined;
	/** The value shown's spec hash, `$slot_spec_hash`, where its exposure is reported. */
	readonly specHash?: string | undefined;
	/** Why a variant was not shown. */
	readonly reason?: string | undefined;
	/** Whether showing it is an exposure: the control or a test variant, shown. */
	readonly exposed: boolean;
}

const warned = new Set<string>();

/** The flags of a page's view, or a snapshot's, whose value names `key`'s slot: by flag key. */
function slotFlags(source: PloventSource | null | undefined, key: string): string[] {
	if (!source) return [];
	const keys = isView(source)
		? Object.keys(source.experiments)
		: [...Object.keys(source.preview ?? {}), ...Object.keys(source.response?.flags ?? {})];
	return [...new Set(keys)]
		.filter((flag) => {
			const record = recordOf(source, flag);
			const value = record?.value;
			return isObject(value) && value.slot === key && fromExperiment(source, record);
		})
		.sort((a, b) => routedRank(source, a) - routedRank(source, b) || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Which of a slot's flags shows it (API.md §5.62): a router that decided
 * first, a view's (`router`) or a snapshot's record of its route (`router`);
 * then any other; a slot experiment's control given where a router decides
 * (`routed`) last.
 */
function routedRank(source: PloventSource, flag: string): number {
	if (isView(source)) return source.experiments[flag]?.router === true ? 0 : 1;
	const code = recordOf(source, flag)?.reason?.code;
	return code === "router" ? 0 : code === "routed" ? 2 : 1;
}

/**
 * Whether a flag's record is an experiment's variant: a page's view holds
 * only experiments', each at its variant; a snapshot's record says its
 * experiment rule split the visitor (its `experiment_id` and `variant_key`,
 * and `rule_type: "experiment"` where said), as `/flags`, the Worker and a
 * preview link write it. A
 * slot renders a variant from such a record alone, never from a release's
 * or a rollout's object value that happens to name it (§5.52).
 */
function fromExperiment(source: PloventSource, record: FlagRecord | undefined): boolean {
	const metadata = record?.metadata;
	if (typeof metadata?.variant_key !== "string" || metadata.variant_key === "") return false;
	if (isView(source)) return true;
	return (
		typeof metadata.experiment_id === "number" &&
		(metadata.rule_type === undefined || metadata.rule_type === "experiment")
	);
}

/**
 * The slot `definition` as the page shows it from `source` (its view, or a
 * snapshot), the code's `props` its control's: the variant of the
 * experiment whose value names the slot, where it is the deployed slot's and
 * passes its schema, else the code's props. Synchronous, and a function of
 * the source alone, so the server and the browser render alike.
 */
export function resolveSlot<P extends object>(
	definition: SlotDefinition<P>,
	source: PloventSource | null | undefined,
	props: P,
): SlotResult<P> {
	const flags = slotFlags(source, definition.key);
	const flag = flags[0];
	const slot = definition.key;
	if (flag === undefined) return { slot, props, state: "none", exposed: false };
	// A router and the slot's experiment, the router's decision first, are one decision, not two.
	const contending = flags.filter((one) => routedRank(source as PloventSource, one) === 1);
	if (contending.length > 1 && !warned.has(definition.key)) {
		warned.add(definition.key);
		console.warn(
			`Plovent: the flags ${contending.join(", ")} are each an experiment on slot ${definition.key}; ${flag} is shown`,
		);
	}
	const record = recordOf(source, flag);
	const value = record?.value as Record<string, unknown>;
	const variant = variantOfRecord(record).variant;
	const named = typeof variant === "string" ? variant : undefined;
	const invalid = (reason: string): SlotResult<P> => ({
		slot,
		props,
		state: "invalid",
		flag,
		...(named ? { variant: named } : {}),
		reason,
		exposed: false,
	});
	const text = canonical(value);
	if (new TextEncoder().encode(text).length > SLOT_VALUE_LIMIT)
		return invalid(`its value is over ${SLOT_VALUE_LIMIT} bytes`);
	const specHash = specHashOf(value);
	// The control: the code's own props, an arm whose exposure counts.
	if (!Object.hasOwn(value, "props")) {
		return {
			slot,
			props,
			state: "control",
			flag,
			...(named ? { variant: named } : {}),
			specHash,
			exposed: true,
		};
	}
	const { v, schema, props: sent } = value;
	if (!Number.isInteger(v) || typeof schema !== "string") return invalid("it is no slot variant");
	let candidate: unknown = sent;
	if (v === definition.version) {
		if (schema !== schemaHashOf(definition)) return invalid("its schema is not the slot's");
	} else if (definition.migrate && (v as number) < definition.version && (v as number) >= 1) {
		if (!isObject(sent) || touchesLocked(sent, definition.locked))
			return invalid("it changes a locked prop");
		try {
			candidate = definition.migrate(v as number, sent);
		} catch {
			return invalid("its migration failed");
		}
	} else {
		return invalid(`it is version ${String(v)}'s, the slot ${definition.version}'s`);
	}
	if (!isObject(candidate)) return invalid("its props are no object");
	if (touchesLocked(candidate, definition.locked)) return invalid("it changes a locked prop");
	let checked: StandardSchemaV1.Result<Partial<P>> | Promise<unknown>;
	try {
		checked = definition.schema["~standard"].validate(candidate);
	} catch {
		return invalid("its props do not pass the schema");
	}
	if (checked instanceof Promise || typeof (checked as { then?: unknown }).then === "function") {
		// Never awaited: a render cannot wait for it.
		void Promise.resolve(checked).catch(() => {});
		return invalid("the schema validates asynchronously");
	}
	const result = checked as StandardSchemaV1.Result<Partial<P>>;
	if (result.issues) return invalid("its props do not pass the schema");
	const output = result.value;
	if (!isObject(output) || touchesLocked(output, definition.locked))
		return invalid("its props do not pass the schema");
	const shown: Record<string, unknown> = { ...props, ...output };
	for (const locked of definition.locked) {
		if (Object.hasOwn(props, locked)) shown[locked] = (props as Record<string, unknown>)[locked];
		else delete shown[locked];
	}
	return {
		slot,
		props: shown as P,
		state: "variant",
		flag,
		...(named ? { variant: named } : {}),
		specHash,
		exposed: true,
	};
}

const touchesLocked = (props: Record<string, unknown>, locked: readonly string[]) =>
	locked.some((key) => Object.hasOwn(props, key));

/**
 * The element a slot is rendered in (B2): `<plovent-slot data-slot="key"
 * data-spec="hash">`, `display: contents`, so it takes no box and changes no
 * layout. `data-spec` is the spec hash of the value shown, the control's or
 * a variant's, empty where the page shows the code's own props with no
 * experiment's (a prerendered page, a variant that could not be shown).
 * `@plovent/worker` swaps a prerendered page's slot variant into it.
 */
export const SLOT_ELEMENT = "plovent-slot";

/** The attribute of a `<template>` holding a slot variant rendered as a prerendered page is built: its spec hash. */
export const FRAGMENT_ATTRIBUTE = "data-plovent-fragment";

/** A slot's control's value, as its experiment's flag gives it: `{ slot }`, the code's own props. */
export const controlValue = (key: string): { slot: string } => ({ slot: key });

/** What a slot's element says it shows: the spec hash of the value shown, empty for the code's own props alone. */
export const shownSpec = (result: Pick<SlotResult<unknown>, "exposed" | "specHash">): string =>
	result.exposed && result.specHash ? result.specHash : "";

/** A slot variant a build renders for a prerendered page: its experiment's flag, the variant and its value. */
export interface PrerenderVariant {
	readonly flag: string;
	readonly variant: string;
	readonly value: unknown;
}

/**
 * Where a prerendering server holds the live variants of each slot, by
 * slot (`Symbol.for`, read by any copy of this package): set only while a
 * build prerenders its pages, as `@plovent/vite/tanstack-start` and
 * `@plovent/astro` do for a request the build makes, never for a visitor's.
 */
export const PRERENDER_SLOTS = Symbol.for("plovent.slots.prerender");

/** The live variants a prerendering server renders `key`'s slot with; undefined where none is prerendering. */
export function prerenderVariants(key: string): readonly PrerenderVariant[] | undefined {
	const held = (globalThis as Record<symbol, unknown>)[PRERENDER_SLOTS];
	if (!isObject(held) || !Object.hasOwn(held, key)) return undefined;
	const variants = held[key];
	return Array.isArray(variants) ? (variants as PrerenderVariant[]) : undefined;
}

/** Sets, or with undefined clears, the variants a prerendering server renders each slot with. */
export function setPrerenderSlots(
	slots: Readonly<Record<string, readonly PrerenderVariant[]>> | undefined,
): void {
	const holder = globalThis as Record<symbol, unknown>;
	if (slots) holder[PRERENDER_SLOTS] = slots;
	else delete holder[PRERENDER_SLOTS];
}

/** How many of a build's prerender requests hold the variants (`holdPrerenderSlots`), any copy of this package's. */
const PRERENDERING = Symbol.for("plovent.slots.prerendering");

/**
 * Holds `slots` as the variants a prerendering server renders each slot
 * with, for one of the build's own prerender requests, until the release it
 * answers is called: cleared once the last request held is released, as a
 * build's prerender asks for its pages at once, so no request after them is
 * rendered with them. The release does nothing twice.
 */
export function holdPrerenderSlots(
	slots: Readonly<Record<string, readonly PrerenderVariant[]>>,
): () => void {
	const holder = globalThis as Record<symbol, unknown>;
	const count = () => (typeof holder[PRERENDERING] === "number" ? holder[PRERENDERING] : 0);
	holder[PRERENDERING] = count() + 1;
	setPrerenderSlots(slots);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const left = count() - 1;
		if (left > 0) {
			holder[PRERENDERING] = left;
			return;
		}
		delete holder[PRERENDERING];
		setPrerenderSlots(undefined);
	};
}

/**
 * `response` with `release` called once its body is read to its end, fails
 * or is cancelled, as a page streams while it renders, its slots too; at
 * once where it has no body. A prerender request's, held until then.
 */
export function releasedOnceRead(response: Response, release: () => void): Response {
	const body = response.body;
	if (!body) {
		release();
		return response;
	}
	const reader = body.getReader();
	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const read = await reader.read();
				if (read.done) {
					release();
					controller.close();
				} else controller.enqueue(read.value);
			} catch (error) {
				release();
				controller.error(error);
			}
		},
		async cancel(reason) {
			release();
			await reader.cancel(reason);
		},
	});
	return new Response(stream, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

/** Each `<template data-plovent-fragment>` opening tag. */
const FRAGMENT_TEMPLATE = new RegExp(`<template\\b[^>]*\\s${FRAGMENT_ATTRIBUTE}\\b[^>]*>`, "giu");

/**
 * Where a template whose body starts at `body` ends: its body's end and its
 * closing tag's, past every template it holds; undefined where it is never
 * closed.
 */
export function templateEnd(
	html: string,
	body: number,
): { end: number; close: number } | undefined {
	const tags = /<template\b[^>]*>|<\/template\s*>/giu;
	tags.lastIndex = body;
	let depth = 1;
	for (let next = tags.exec(html); next; next = tags.exec(html)) {
		depth += next[0].startsWith("</") ? -1 : 1;
		if (depth === 0) return { end: next.index, close: next.index + next[0].length };
	}
	return undefined;
}

/**
 * `html` without a slot fragment's template (`<template
 * data-plovent-fragment>`) anywhere in it, each taken out whole with all it
 * holds, and all after one never closed: a fragment as it is kept, holding
 * the slots within it as the code's own props and none of their variants,
 * which ship to no one. What a slot rendering within another's fragment
 * renders of its own (Astro's `<Slot>`, which has no context to say it is
 * within one) is taken out so.
 */
export function withoutFragments(html: string): string {
	if (!html.includes(FRAGMENT_ATTRIBUTE)) return html;
	const open = new RegExp(FRAGMENT_TEMPLATE.source, FRAGMENT_TEMPLATE.flags);
	let out = "";
	let from = 0;
	for (let found = open.exec(html); found; found = open.exec(html)) {
		out += html.slice(from, found.index);
		const ended = templateEnd(html, found.index + found[0].length);
		if (!ended) return out;
		from = ended.close;
		open.lastIndex = ended.close;
	}
	return out + html.slice(from);
}

/** A view showing one slot variant: what a variant's fragment is rendered from, and a swapped slot hydrates from. */
export const slotView = (shown: PrerenderVariant): PloventSource => ({
	experiments: { [shown.flag]: { variant: shown.variant, value: shown.value as never } },
});

/**
 * The slot `key` as the page's bootstrap says `@plovent/worker` swapped it
 * into a prerendered page (`window.__PLOVENT_BOOTSTRAP__.slots`): the one
 * source of its props in the browser where the page was built for no one.
 * Undefined on a server, and where it was not swapped.
 */
export function swappedSlot(key: string): PrerenderVariant | undefined {
	const slots = (headSnapshot() as { slots?: unknown } | undefined)?.slots;
	if (!isObject(slots) || !Object.hasOwn(slots, key)) return undefined;
	const shown = slots[key];
	if (!isObject(shown) || typeof shown.flag !== "string" || typeof shown.variant !== "string")
		return undefined;
	return { flag: shown.flag, variant: shown.variant, value: shown.value };
}

/**
 * The slot as the page shows it (`resolveSlot`), from its source, and where
 * that names no experiment of the slot (a prerendered page, built for no
 * one), from what the page's bootstrap says was swapped into it: so the
 * browser renders a swapped slot with the props its markup was rendered
 * with, and reports its exposure.
 */
export function resolvePageSlot<P extends object>(
	definition: SlotDefinition<P>,
	source: PloventSource | null | undefined,
	props: P,
): SlotResult<P> {
	const shown = resolveSlot(definition, source, props);
	if (shown.state !== "none") return shown;
	const swapped = swappedSlot(definition.key);
	return swapped ? resolveSlot(definition, slotView(swapped), props) : shown;
}

/** A slot variant's fragment, as a prerendering server renders it: its spec hash, and the slot as it shows. */
export interface SlotFragment<P> {
	readonly spec: string;
	readonly shown: PrerenderVariant;
	readonly result: SlotResult<P>;
}

/**
 * The fragments a prerendering server renders for `definition`'s slot,
 * beside the code's own props: one for each live variant (the control's
 * too) that is the deployed slot's and passes its schema, by its spec hash;
 * none for one that does not, which the page then shows as the control.
 * Empty where none is prerendering.
 */
export function slotFragments<P extends object>(
	definition: SlotDefinition<P>,
	props: P,
): SlotFragment<P>[] {
	const variants = prerenderVariants(definition.key);
	if (!variants) return [];
	const seen = new Set<string>();
	const fragments: SlotFragment<P>[] = [];
	for (const shown of variants) {
		const result = resolveSlot(definition, slotView(shown), props);
		// Shown, the control or a variant: one that could not be has no spec hash, and no fragment.
		if (!result.specHash || seen.has(result.specHash)) continue;
		seen.add(result.specHash);
		fragments.push({ spec: result.specHash, shown, result });
	}
	return fragments;
}
