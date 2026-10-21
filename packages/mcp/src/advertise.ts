/**
 * What `tools/list` says of a tool's arguments: a sketch of its schema,
 * where the tool keeps the whole. Each tool's schema is standalone, so the
 * API's filters, series and questions were copied into every tool that took
 * them, and every description with them: 300,000 tokens for the agent
 * template's tools, more than most agents' whole context, and schemas past
 * the 16,384 characters at which claude.ai drops a tool.
 *
 * So the list says each argument: its type, its values where they are a
 * list, its bounds and default, whether it is required, and its
 * description's first words, once a list; and of an argument that is an
 * object, or a list of them, the names and types of its properties, no
 * deeper. A union says only the types its arms take, or an argument's the
 * values, where each arm is one. A sketch is never stricter than the whole: whatever the
 * whole takes, the sketch takes, and the API still validates every call
 * against the whole. The whole, every description in it, is one
 * `tool_schema` call away, and the question language is the skill
 * `querying-plovent-data`'s.
 *
 * No answer's schema is listed: the spec makes `outputSchema` optional, a
 * tool's answer is its `structuredContent` and the same JSON as text either
 * way, and the answers' schemas were half the list. PostHog's server lists
 * none either.
 */

type Json = Record<string, unknown>;

/** The characters of an argument's description the list says, at most. */
const DESCRIPTION_CHARS = 100;

const isObject = (value: unknown): value is Json =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A description cut to its first words, at a sentence's end where one comes
 * soon enough, and marked as cut. A colon's end is not one: what it
 * introduces is the point.
 */
function brief(text: string): string {
	if (text.length <= DESCRIPTION_CHARS) return text;
	const cut = text.slice(0, DESCRIPTION_CHARS);
	const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
	return end > DESCRIPTION_CHARS / 3
		? `${cut.slice(0, end + 1)} …`
		: `${cut.slice(0, cut.lastIndexOf(" "))} …`;
}

/** A node with its `$ref`s followed, and the definitions followed to reach it. */
function deref(node: unknown, defs: Json, seen: readonly string[]): [Json, readonly string[]] {
	let at = node;
	const path = [...seen];
	while (isObject(at) && typeof at.$ref === "string") {
		const name = at.$ref.replace(/^#\/\$defs\//, "");
		// A definition that holds itself, as a group of filters holds groups, is read once.
		if (path.includes(name) || !isObject(defs[name])) return [{}, path];
		const { $ref: _ref, ...rest } = at;
		at = { ...defs[name], ...rest };
		path.push(name);
	}
	return [isObject(at) ? at : {}, path];
}

const typeOfValue = (value: unknown): string =>
	value === null
		? "null"
		: Array.isArray(value)
			? "array"
			: typeof value === "number"
				? Number.isInteger(value)
					? "integer"
					: "number"
				: typeof value;

/** The JSON types a node's values may take, or none where it says nothing of them, and so takes any. */
function typesOf(raw: unknown, defs: Json, seen: readonly string[]): Set<string> | null {
	const [node, path] = deref(raw, defs, seen);
	const arms = [node.anyOf, node.oneOf].filter(Array.isArray).flat();
	if (arms.length > 0) {
		const all = new Set<string>();
		for (const arm of arms) {
			const one = typesOf(arm, defs, path);
			if (one === null) return null;
			for (const type of one) all.add(type);
		}
		// An integer is a number: said once, as the broader.
		if (all.has("number")) all.delete("integer");
		return all;
	}
	if (typeof node.type === "string") return new Set([node.type]);
	if (Array.isArray(node.type)) return new Set(node.type as string[]);
	if ("const" in node) return new Set([typeOfValue(node.const)]);
	if (Array.isArray(node.enum)) return new Set(node.enum.map(typeOfValue));
	return null;
}

const typed = (all: Set<string>): Json => {
	const list = [...all];
	return { type: list.length === 1 ? list[0] : list };
};

/** The values a union of constants takes, or none where an arm takes others. */
function valuesOf(arms: unknown[], defs: Json, seen: readonly string[]): unknown[] | null {
	const values: unknown[] = [];
	for (const raw of arms) {
		const [arm] = deref(raw, defs, seen);
		if ("const" in arm) values.push(arm.const);
		else if (Array.isArray(arm.enum)) values.push(...arm.enum);
		else return null;
	}
	return values;
}

/**
 * Where a node is: an argument, said but for what is below its properties;
 * an item of an argument's list, said as its type and its properties'; or
 * a property of either, said as its type alone.
 */
type Level = "argument" | "item" | "property";

/** A node's sketch, as its level says it. */
function sketch(raw: unknown, defs: Json, level: Level, seen: readonly string[]): Json {
	const [node, path] = deref(raw, defs, seen);
	const out: Json = {};
	if (level === "argument" && typeof node.description === "string")
		out.description = brief(node.description);
	const arms = [node.anyOf, node.oneOf].filter(Array.isArray).flat();
	// A union says the types its arms take, and an argument's the values, where each arm is one.
	if (arms.length > 0 && !isObject(node.properties)) {
		const all = typesOf(node, defs, seen);
		const values = level === "argument" ? valuesOf(arms, defs, path) : null;
		return {
			...out,
			...(all === null ? {} : typed(all)),
			...(values === null ? {} : { enum: values }),
		};
	}
	const all = typesOf({ ...node, anyOf: undefined, oneOf: undefined }, defs, seen);
	if (all !== null) Object.assign(out, typed(all));
	if (level === "argument") {
		if ("const" in node) out.const = node.const;
		if (Array.isArray(node.enum)) out.enum = node.enum;
		for (const key of ["default", "minimum", "maximum", "format"])
			if (key in node) out[key] = node[key];
		// The largest safe integer bounds nothing an agent sends.
		if (out.maximum === Number.MAX_SAFE_INTEGER) delete out.maximum;
	}
	if (level !== "property" && isObject(node.properties)) {
		const properties: Json = {};
		for (const [name, value] of Object.entries(node.properties))
			properties[name] = sketch(value, defs, "property", path);
		out.properties = properties;
		if (Array.isArray(node.required) && node.required.length > 0) out.required = node.required;
	}
	if (isObject(node.items)) {
		const types = level === "property" ? typesOf(node.items, defs, path) : null;
		const items =
			level !== "property" ? sketch(node.items, defs, "item", path) : types ? typed(types) : {};
		if (Object.keys(items).length > 0) out.items = items;
	}
	return out;
}

/**
 * A tool's input schema as `tools/list` says it: its arguments sketched,
 * which are required, and, where the whole says so, that there are no others.
 * A rule the root holds over its arguments, as `person`'s "one of
 * `distinct_id` or `id`", is kept, as `anyOf`, which is looser than `oneOf`.
 *
 * An argument's description is said once a list: `said` holds those said
 * by the tools before, and a later tool's argument of the same name and
 * words goes without them. The list is read whole, so `window`, `filters`,
 * `dry_run` and `include_sql`, taken by dozens of tools, are explained by
 * the first.
 */
export function advertisedInput(schema: Json, said: Set<string> = new Set()): Json {
	const defs = isObject(schema.$defs) ? schema.$defs : {};
	const properties: Json = {};
	for (const [name, value] of Object.entries(
		isObject(schema.properties) ? schema.properties : {},
	)) {
		const argument = sketch(value, defs, "argument", []);
		if (typeof argument.description === "string") {
			const words = `${name}\n${argument.description}`;
			if (said.has(words)) delete argument.description;
			else said.add(words);
		}
		properties[name] = argument;
	}
	const rules = [schema.anyOf, schema.oneOf]
		.filter(Array.isArray)
		.flat()
		.filter(
			(arm): arm is Json => isObject(arm) && Object.keys(arm).every((key) => key === "required"),
		);
	return {
		type: "object",
		...(Object.keys(properties).length > 0 ? { properties } : {}),
		...(Array.isArray(schema.required) && schema.required.length > 0
			? { required: schema.required }
			: {}),
		...(rules.length > 0 ? { anyOf: rules } : {}),
		...(schema.additionalProperties === false ? { additionalProperties: false } : {}),
	};
}
