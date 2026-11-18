/**
 * A slot's props as a form (the internal plan's B7, API.md §5.67): its
 * JSON Schema, as the build declared it (`defineSlot`, B1), read into the
 * fields the props editor shows, one a prop, in the schema's order. Pure:
 * the app draws what this says, and the server checks what it is sent
 * against the schema itself (`slotValueProblems`, gate 1), never against
 * these fields, so a field drawn wrong is refused, never written.
 *
 * - **Text** with its length limits, a counter against `maxLength`; a long
 *   one (`maxLength` past 160, or `"x-plovent-multiline": true`) a text area.
 * - **Choices**: an `enum`, or an `anyOf`/`oneOf` of `const`s, its `title`s
 *   as the labels.
 * - **Tokens** (B4): a colour prop (`format: "color"`, or named as the brand
 *   lint reads one: `color`, `background`, `accent`…) picks among the brand
 *   pack's colour tokens where it has any, as the lint holds a colour to
 *   them; with no pack, it is text, which the lint warns of.
 * - **Images** (B5): `"x-plovent": "image"`, or an `id` held to the asset
 *   id's pattern, picked from the project's uploads or uploaded, its alt
 *   text required.
 * - **Numbers**, **switches** and **links**; **groups** for an object's
 *   props and **lists** for an array's items, a few levels deep.
 * - A locked prop (the code's always) is shown and never sent; anything
 *   the editor cannot draw (a `oneOf` of objects, a `$ref` it cannot
 *   resolve, a tuple) is `unsupported`, with why: a change to it is asked of
 *   the developer's agent ("ask the agent"), never typed as JSON here.
 */

type Json = Record<string, unknown>;

export type SlotFieldKind =
	| "text"
	| "textarea"
	| "number"
	| "integer"
	| "boolean"
	| "enum"
	| "token"
	| "image"
	| "url"
	| "list"
	| "group"
	| "unsupported";

/** A choice an `enum` or a token field offers. */
export interface SlotFieldOption {
	value: string | number | boolean | null;
	label: string;
}

/** One field of a slot's form. */
export interface SlotField {
	/** The prop's own name; an item's is `[]`. */
	name: string;
	/** Where the prop is in the props, as a JSON Pointer: `/cta/label`, a list's item `/items/-`. */
	path: string;
	label: string;
	kind: SlotFieldKind;
	required: boolean;
	/** The code's always: shown, never sent. */
	locked: boolean;
	/** Whether `null` is a value it takes. */
	nullable: boolean;
	description: string | null;
	default?: unknown;
	max_length?: number;
	min_length?: number;
	minimum?: number;
	maximum?: number;
	/** Strictly above or below, as `exclusiveMinimum` and `exclusiveMaximum` say. */
	exclusive_minimum?: boolean;
	exclusive_maximum?: boolean;
	options?: SlotFieldOption[];
	/** A token field's kind of token (`color`), as the brand pack's enums name it. */
	token_type?: string;
	/** An image field: whether a generated image may stand (`"x-plovent-generated": "allowed"`). */
	generated_allowed?: boolean;
	/** A list's item, and how many it takes. */
	item?: SlotField;
	min_items?: number;
	max_items?: number;
	/** A group's fields. */
	fields?: SlotField[];
	/** Why an `unsupported` field is not drawn. */
	why?: string;
}

/** What the form is read with besides the schema. */
export interface SlotFormContext {
	/** The slot's locked props, top level, as the catalogue says them. */
	locked?: readonly string[];
	/** The brand pack's token enums by type (`color`…), where the project has a pack. */
	enums?: Readonly<Record<string, readonly string[]>> | null;
}

/** How deep groups and lists are drawn: deeper is the agent's. */
export const FIELD_DEPTH = 4;
/** A text past this many characters is a text area. */
export const MULTILINE_PAST = 160;

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// As the brand lint reads a colour prop (`@plovent/schema/brand`'s `isColourProp`).
const COLOUR_KEY =
	/(?:^|[_-]|[a-z])(?:colou?r|background|bg|foreground|fg|fill|stroke|border|accent|tint)$/iu;
const COLOUR_KEY_EXACT =
	/^(?:colou?r|background|bg|foreground|fg|fill|stroke|border|accent|tint)$/iu;
const LINK_KEY = /(?:^|[_-]|[a-z])(?:href|url|uri|link)$/iu;
const LINK_KEY_EXACT = /^(?:href|url|uri|link)$/iu;
const URI_FORMATS = new Set(["uri", "uri-reference", "iri", "iri-reference", "url"]);
/** The asset id's pattern, as a library keeping no metadata holds an image's `id` to it. */
const ASSET_ID_PATTERN = /^\^\[0-9a-f\]\{64\}/u;

const pointerPart = (name: string) => name.replaceAll("~", "~0").replaceAll("/", "~1");

/** A name as a person reads it: `ctaLabel` and `cta_label` as "Cta label". */
export function labelOf(name: string): string {
	const words = name
		.replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
		.replace(/[_-]+/gu, " ")
		.trim()
		.toLowerCase();
	return words === "" ? name : `${words[0]?.toUpperCase() ?? ""}${words.slice(1)}`;
}

/** A local `$ref` resolved against the root (`#/$defs/…`, `#/definitions/…`); null where it is not one. */
function resolved(schema: Json, root: Json, seen: Set<string>): Json | null {
	const ref = schema.$ref;
	if (typeof ref !== "string") return schema;
	if (!ref.startsWith("#/") || seen.has(ref)) return null;
	seen.add(ref);
	let at: unknown = root;
	for (const part of ref.slice(2).split("/")) {
		const key = decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~");
		at = isObject(at) ? at[key] : undefined;
	}
	if (!isObject(at)) return null;
	const { $ref: _ref, ...rest } = schema;
	return resolved({ ...at, ...rest }, root, seen);
}

/** A schema's type, and whether it takes `null` besides: `["string", "null"]` is a nullable string. */
function typeOf(schema: Json): { type: string | null; nullable: boolean } {
	const type = schema.type;
	if (typeof type === "string") return { type, nullable: type === "null" };
	if (Array.isArray(type)) {
		const others = type.filter((one) => one !== "null");
		return {
			type: others.length === 1 && typeof others[0] === "string" ? others[0] : null,
			nullable: type.includes("null"),
		};
	}
	return { type: null, nullable: false };
}

const optionValue = (value: unknown): SlotFieldOption["value"] | undefined =>
	typeof value === "string" ||
	typeof value === "number" ||
	typeof value === "boolean" ||
	value === null
		? value
		: undefined;

/** An `enum`'s choices, or an `anyOf`/`oneOf` of `const`s with their titles; null where it is neither. */
function choicesOf(schema: Json): SlotFieldOption[] | null {
	if (Array.isArray(schema.enum)) {
		const options = schema.enum.map(optionValue);
		if (options.some((one) => one === undefined)) return null;
		return (options as SlotFieldOption["value"][]).map((value) => ({
			value,
			label: value === null ? "None" : String(value),
		}));
	}
	const branches = Array.isArray(schema.anyOf)
		? schema.anyOf
		: Array.isArray(schema.oneOf)
			? schema.oneOf
			: null;
	if (!branches || branches.length === 0) return null;
	const options: SlotFieldOption[] = [];
	for (const branch of branches) {
		if (!isObject(branch) || !("const" in branch)) return null;
		const value = optionValue(branch.const);
		if (value === undefined) return null;
		options.push({
			value,
			label:
				typeof branch.title === "string" ? branch.title : value === null ? "None" : String(value),
		});
	}
	return options;
}

/** An `anyOf`/`oneOf` of one schema and `null`: that schema, nullable. */
function nullableBranch(schema: Json): Json | null {
	const branches = Array.isArray(schema.anyOf)
		? schema.anyOf
		: Array.isArray(schema.oneOf)
			? schema.oneOf
			: null;
	if (!branches || branches.length !== 2) return null;
	const isNull = (one: unknown) => isObject(one) && one.type === "null";
	const other = branches.find((one) => !isNull(one));
	if (!branches.some(isNull) || !isObject(other)) return null;
	const { anyOf: _a, oneOf: _o, ...rest } = schema;
	return { ...rest, ...other };
}

const isImage = (schema: Json): boolean => {
	if (schema["x-plovent"] === "image") return true;
	const id = isObject(schema.properties) ? schema.properties.id : undefined;
	return isObject(id) && typeof id.pattern === "string" && ASSET_ID_PATTERN.test(id.pattern);
};

const num = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

const int = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

interface Read {
	root: Json;
	locked: ReadonlySet<string>;
	enums: Readonly<Record<string, readonly string[]>> | null;
}

/** One prop's field. */
function fieldOf(
	given: unknown,
	name: string,
	path: string,
	required: boolean,
	depth: number,
	read: Read,
	top: boolean,
): SlotField {
	const unsupported = (why: string): SlotField => ({
		...base,
		kind: "unsupported",
		why,
	});
	const label = labelOf(name);
	const base: Omit<SlotField, "kind"> = {
		name,
		path,
		label,
		required,
		locked: top && read.locked.has(name),
		nullable: false,
		description: null,
	};
	if (!isObject(given)) {
		return given === true
			? unsupported("Its schema takes anything, so there is no form to draw for it.")
			: unsupported("Its schema takes nothing.");
	}
	const schema0 = resolved(given, read.root, new Set());
	if (!schema0) return unsupported("Its schema names a definition the editor cannot find.");
	let schema = schema0;
	let nullable = false;
	const branch = choicesOf(schema) === null ? nullableBranch(schema) : null;
	if (branch) {
		const again = resolved(branch, read.root, new Set());
		if (!again) return unsupported("Its schema names a definition the editor cannot find.");
		schema = again;
		nullable = true;
	}
	const typed = typeOf(schema);
	nullable ||= typed.nullable;
	const field: Omit<SlotField, "kind"> = {
		...base,
		label: typeof schema.title === "string" && schema.title !== "" ? schema.title : label,
		nullable,
		description: typeof schema.description === "string" ? schema.description : null,
		...(schema.default !== undefined ? { default: schema.default } : {}),
	};
	const choices = choicesOf(schema);
	if (choices) return { ...field, kind: "enum", options: choices };
	if (depth > FIELD_DEPTH) {
		return { ...field, kind: "unsupported", why: "It is nested deeper than the editor draws." };
	}
	switch (typed.type) {
		case "string": {
			const lengths = {
				...(int(schema.maxLength) !== undefined ? { max_length: int(schema.maxLength) } : {}),
				...(int(schema.minLength) !== undefined ? { min_length: int(schema.minLength) } : {}),
			};
			const colour =
				schema.format === "color" || COLOUR_KEY_EXACT.test(name) || COLOUR_KEY.test(name);
			const tokens = read.enums?.color ?? [];
			if (colour && tokens.length > 0) {
				return {
					...field,
					kind: "token",
					token_type: "color",
					options: tokens.map((token) => ({ value: token, label: token })),
				};
			}
			if (
				URI_FORMATS.has(String(schema.format)) ||
				LINK_KEY_EXACT.test(name) ||
				LINK_KEY.test(name)
			) {
				return { ...field, kind: "url", ...lengths };
			}
			const long =
				schema["x-plovent-multiline"] === true ||
				(lengths.max_length !== undefined && lengths.max_length > MULTILINE_PAST);
			return { ...field, kind: long ? "textarea" : "text", ...lengths };
		}
		case "number":
		case "integer": {
			const min = num(schema.minimum) ?? num(schema.exclusiveMinimum);
			const max = num(schema.maximum) ?? num(schema.exclusiveMaximum);
			return {
				...field,
				kind: typed.type,
				...(min !== undefined ? { minimum: min } : {}),
				...(max !== undefined ? { maximum: max } : {}),
				...(num(schema.exclusiveMinimum) !== undefined && num(schema.minimum) === undefined
					? { exclusive_minimum: true }
					: {}),
				...(num(schema.exclusiveMaximum) !== undefined && num(schema.maximum) === undefined
					? { exclusive_maximum: true }
					: {}),
			};
		}
		case "boolean":
			return { ...field, kind: "boolean" };
		case "object": {
			if (isImage(schema)) {
				return {
					...field,
					kind: "image",
					generated_allowed: schema["x-plovent-generated"] === "allowed",
				};
			}
			if (!isObject(schema.properties)) {
				return {
					...field,
					kind: "unsupported",
					why: "It is an object with no props of its own named.",
				};
			}
			const needed = new Set(
				Array.isArray(schema.required)
					? schema.required.filter((one): one is string => typeof one === "string")
					: [],
			);
			return {
				...field,
				kind: "group",
				fields: Object.entries(schema.properties).map(([inner, value]) =>
					fieldOf(
						value,
						inner,
						`${path}/${pointerPart(inner)}`,
						needed.has(inner),
						depth + 1,
						read,
						false,
					),
				),
			};
		}
		case "array": {
			if (Array.isArray(schema.prefixItems) || Array.isArray(schema.items)) {
				return {
					...field,
					kind: "unsupported",
					why: "It is a tuple, each place its own kind.",
				};
			}
			const item = fieldOf(schema.items, "[]", `${path}/-`, true, depth + 1, read, false);
			if (item.kind === "unsupported") {
				return { ...field, kind: "unsupported", why: `Its items: ${item.why ?? ""}` };
			}
			return {
				...field,
				kind: "list",
				item: { ...item, label: field.label },
				...(int(schema.minItems) !== undefined ? { min_items: int(schema.minItems) } : {}),
				...(int(schema.maxItems) !== undefined ? { max_items: int(schema.maxItems) } : {}),
			};
		}
		default:
			if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
				return {
					...field,
					kind: "unsupported",
					why: "It is one of several shapes, which the editor does not draw.",
				};
			}
			return { ...field, kind: "unsupported", why: "Its schema names no type the editor draws." };
	}
}

/**
 * The form of a slot's props: one field a prop of the schema's root, in its
 * order. A schema whose root is no object of props has one `unsupported`
 * field saying so.
 */
export function slotFields(schema: unknown, context: SlotFormContext = {}): SlotField[] {
	const root = isObject(schema) ? schema : {};
	const read: Read = {
		root,
		locked: new Set(context.locked ?? []),
		enums: (context.enums as Read["enums"]) ?? null,
	};
	const top = resolved(root, root, new Set());
	if (!top || !isObject(top.properties)) {
		return [
			{
				name: "",
				path: "",
				label: "Props",
				kind: "unsupported",
				required: false,
				locked: false,
				nullable: false,
				description: null,
				why: "The slot's schema is not an object of named props.",
			},
		];
	}
	const needed = new Set(
		Array.isArray(top.required)
			? top.required.filter((one): one is string => typeof one === "string")
			: [],
	);
	return Object.entries(top.properties).map(([name, value]) =>
		fieldOf(value, name, `/${pointerPart(name)}`, needed.has(name), 1, read, true),
	);
}

/** The props a form may send: each field's but the locked ones, which are the code's. */
export function editableProps(props: Json, fields: readonly SlotField[]): Json {
	const locked = new Set(fields.filter((one) => one.locked).map((one) => one.name));
	return Object.fromEntries(Object.entries(props).filter(([name]) => !locked.has(name)));
}
