/**
 * Reading untrusted JSON the way cymbal's serde structs read it: a missing
 * required field, a value of the wrong type or a number out of range fails
 * the whole event, in serde_json's words; a missing optional field, or a
 * null one, is absent; fields nobody declared are dropped.
 */

export type Json = Record<string, unknown>;

/** A shape serde would refuse: the event is passed through with this message. */
export class ShapeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ShapeError";
	}
}

export const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** How serde names a value it did not expect. */
function unexpected(value: unknown): string {
	if (value === null || value === undefined) return "null";
	if (typeof value === "boolean") return `boolean \`${value}\``;
	if (typeof value === "number") {
		return Number.isInteger(value) ? `integer \`${value}\`` : `floating point \`${value}\``;
	}
	if (typeof value === "string") return `string ${JSON.stringify(value)}`;
	return Array.isArray(value) ? "sequence" : "map";
}

const wrongType = (value: unknown, expected: string) =>
	new ShapeError(`invalid type: ${unexpected(value)}, expected ${expected}`);

export const missing = (key: string) => new ShapeError(`missing field \`${key}\``);

/** A required string. */
export function string(object: Json, key: string): string {
	if (!Object.hasOwn(object, key)) throw missing(key);
	const value = object[key];
	if (typeof value !== "string") throw wrongType(value, "a string");
	return value;
}

/** An optional string: absent or null is none. */
export function optionalString(object: Json, key: string): string | undefined {
	const value = object[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw wrongType(value, "a string");
	return value;
}

/** A string that defaults when absent, but not when null: serde's `default`. */
export function defaultedString(object: Json, key: string, fallback: string): string {
	if (!Object.hasOwn(object, key)) return fallback;
	const value = object[key];
	if (typeof value !== "string") throw wrongType(value, "a string");
	return value;
}

const INTEGER_RANGES = {
	u32: [0, 4_294_967_295],
	i32: [-2_147_483_648, 2_147_483_647],
	u64: [0, Number.MAX_SAFE_INTEGER],
} as const;

/** An integer of Rust's type, or absent when the field is missing or null. */
export function optionalInteger(
	object: Json,
	key: string,
	type: keyof typeof INTEGER_RANGES,
): number | undefined {
	const value = object[key];
	if (value === undefined || value === null) return undefined;
	return integer(value, type);
}

export function integer(value: unknown, type: keyof typeof INTEGER_RANGES): number {
	if (typeof value !== "number" || !Number.isInteger(value)) throw wrongType(value, type);
	const [low, high] = INTEGER_RANGES[type];
	if (value < low || value > high) {
		throw new ShapeError(`invalid value: integer \`${value}\`, expected ${type}`);
	}
	return value;
}

/** A required integer. */
export function requiredInteger(
	object: Json,
	key: string,
	type: keyof typeof INTEGER_RANGES,
): number {
	if (!Object.hasOwn(object, key)) throw missing(key);
	return integer(object[key], type);
}

/** A boolean that defaults when absent, but not when null. */
export function defaultedBoolean(object: Json, key: string, fallback: boolean): boolean {
	if (!Object.hasOwn(object, key)) return fallback;
	const value = object[key];
	if (typeof value !== "boolean") throw wrongType(value, "a boolean");
	return value;
}

/** A required boolean. */
export function boolean(object: Json, key: string): boolean {
	if (!Object.hasOwn(object, key)) throw missing(key);
	const value = object[key];
	if (typeof value !== "boolean") throw wrongType(value, "a boolean");
	return value;
}

/** An optional boolean: absent or null is none. */
export function optionalBoolean(object: Json, key: string): boolean | undefined {
	const value = object[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "boolean") throw wrongType(value, "a boolean");
	return value;
}

/** A list of strings that defaults to none when absent, but not when null. */
export function stringList(object: Json, key: string): string[] {
	if (!Object.hasOwn(object, key)) return [];
	const value = object[key];
	if (!Array.isArray(value)) throw wrongType(value, "a sequence");
	return value.map((item) => {
		if (typeof item !== "string") throw wrongType(item, "a string");
		return item;
	});
}

/** A required list. */
export function list(object: Json, key: string): unknown[] {
	if (!Object.hasOwn(object, key)) throw missing(key);
	const value = object[key];
	if (!Array.isArray(value)) throw wrongType(value, "a sequence");
	return value;
}

/** A required map. */
export function map(value: unknown, what: string): Json {
	if (!isObject(value)) throw wrongType(value, what);
	return value;
}

/** A value of an internally tagged enum, by its tag. */
export function tag(object: Json, key: string, variants: readonly string[]): string {
	if (!Object.hasOwn(object, key)) throw missing(key);
	const value = object[key];
	if (typeof value !== "string") throw wrongType(value, "a string");
	if (!variants.includes(value)) {
		throw new ShapeError(
			`unknown variant \`${value}\`, expected one of ${variants.map((one) => `\`${one}\``).join(", ")}`,
		);
	}
	return value;
}
