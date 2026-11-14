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

import { sha256Hex } from "./sha256.ts";
import {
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
}

/** A slot's definition, as `defineSlot` makes it. */
export interface SlotDefinition<P extends object = Record<string, unknown>> {
	readonly key: string;
	readonly version: number;
	readonly schema: SlotSchema<unknown, Partial<P>>;
	readonly locked: readonly string[];
	readonly migrate?: ((from: number, props: unknown) => unknown) | undefined;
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
	const { key, version, schema, locked = [], migrate } = options;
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
			const value = recordOf(source, flag)?.value;
			return isObject(value) && value.slot === key;
		})
		.sort();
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
	if (flags.length > 1 && !warned.has(definition.key)) {
		warned.add(definition.key);
		console.warn(
			`Plovent: the flags ${flags.join(", ")} are each an experiment on slot ${definition.key}; ${flag} is shown`,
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
