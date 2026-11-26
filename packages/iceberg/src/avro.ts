/**
 * Avro, as far as Iceberg's metadata files need it: object container files
 * read and written, records decoded and encoded from the schema in the
 * file's own header.
 *
 * Iceberg keeps its manifests and manifest lists in Avro, and committing a
 * snapshot means writing both — one new manifest, and a manifest list that
 * carries every manifest of the snapshot before plus the new one. So the
 * previous list has to be read, and its entries written back unchanged.
 *
 * Two things here are deliberate:
 *
 * - **Every `long` is a `bigint`.** Snapshot ids are random 64-bit numbers
 *   and routinely exceed 2^53; as a `number` they come back rounded, and a
 *   commit naming a rounded id names no snapshot at all.
 * - **Written files are uncompressed.** Iceberg reads any Avro codec, and the
 *   files a Worker writes here are a few kilobytes; compressing them buys
 *   nothing. Reading handles `null` and `deflate`, which is what Spark and
 *   R2 Data Catalog's own writer use.
 */

export type AvroSchema =
	| string
	| AvroSchema[]
	| {
			type: string;
			name?: string;
			namespace?: string;
			fields?: Array<{ name: string; type: AvroSchema; [key: string]: unknown }>;
			items?: AvroSchema;
			values?: AvroSchema;
			symbols?: string[];
			size?: number;
			[key: string]: unknown;
	  };

export type AvroValue =
	| null
	| boolean
	| number
	| bigint
	| string
	| Uint8Array
	| AvroValue[]
	| { [key: string]: AvroValue };

const PRIMITIVES = new Set([
	"null",
	"boolean",
	"int",
	"long",
	"float",
	"double",
	"bytes",
	"string",
]);

/** Resolves named types, so a record defined once can be referred to by name. */
class Names {
	private readonly named = new Map<string, AvroSchema>();

	register(schema: AvroSchema): void {
		if (Array.isArray(schema)) {
			for (const branch of schema) this.register(branch);
			return;
		}
		if (typeof schema === "string") return;
		if (
			schema.name &&
			(schema.type === "record" || schema.type === "enum" || schema.type === "fixed")
		) {
			this.named.set(schema.name, schema);
			if (schema.namespace) this.named.set(`${schema.namespace}.${schema.name}`, schema);
		}
		for (const field of schema.fields ?? []) this.register(field.type);
		if (schema.items) this.register(schema.items);
		if (schema.values) this.register(schema.values);
	}

	resolve(schema: AvroSchema): AvroSchema {
		if (typeof schema === "string" && !PRIMITIVES.has(schema)) {
			const found = this.named.get(schema);
			if (!found) throw new Error(`avro: unknown type ${schema}`);
			return found;
		}
		return schema;
	}
}

class Reader {
	private offset = 0;
	private readonly view: DataView;
	private readonly bytes: Uint8Array;

	constructor(bytes: Uint8Array) {
		this.bytes = bytes;
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	get done(): boolean {
		return this.offset >= this.bytes.length;
	}

	long(): bigint {
		let result = 0n;
		let shift = 0n;
		for (;;) {
			const byte = this.bytes[this.offset++];
			if (byte === undefined) throw new Error("avro: read past the end");
			result |= BigInt(byte & 0x7f) << shift;
			if ((byte & 0x80) === 0) break;
			shift += 7n;
		}
		// Zigzag.
		return (result >> 1n) ^ -(result & 1n);
	}

	int(): number {
		return Number(this.long());
	}

	take(length: number): Uint8Array {
		const out = this.bytes.subarray(this.offset, this.offset + length);
		if (out.length !== length) throw new Error("avro: read past the end");
		this.offset += length;
		return out;
	}

	byte(): number {
		const value = this.bytes[this.offset++];
		if (value === undefined) throw new Error("avro: read past the end");
		return value;
	}

	float(): number {
		const value = this.view.getFloat32(this.offset, true);
		this.offset += 4;
		return value;
	}

	double(): number {
		const value = this.view.getFloat64(this.offset, true);
		this.offset += 8;
		return value;
	}
}

class Writer {
	private chunks: Uint8Array[] = [];
	private size = 0;

	push(bytes: Uint8Array): void {
		this.chunks.push(bytes);
		this.size += bytes.length;
	}

	long(value: bigint | number): void {
		let n = BigInt(value);
		// Zigzag, then varint.
		n = n >= 0n ? n << 1n : (-n << 1n) - 1n;
		const out: number[] = [];
		do {
			let byte = Number(n & 0x7fn);
			n >>= 7n;
			if (n !== 0n) byte |= 0x80;
			out.push(byte);
		} while (n !== 0n);
		this.push(Uint8Array.from(out));
	}

	bytes(value: Uint8Array): void {
		this.long(value.length);
		this.push(value);
	}

	finish(): Uint8Array {
		const out = new Uint8Array(this.size);
		let at = 0;
		for (const chunk of this.chunks) {
			out.set(chunk, at);
			at += chunk.length;
		}
		return out;
	}
}

const text = new TextEncoder();
const utf8 = new TextDecoder();

function typeOf(schema: AvroSchema): string {
	if (typeof schema === "string") return schema;
	if (Array.isArray(schema)) return "union";
	return schema.type;
}

function decodeValue(reader: Reader, schema: AvroSchema, names: Names): AvroValue {
	const resolved = names.resolve(schema);
	if (Array.isArray(resolved)) {
		const branch = resolved[reader.int()];
		if (branch === undefined) throw new Error("avro: union branch out of range");
		return decodeValue(reader, branch, names);
	}
	const type = typeOf(resolved);
	switch (type) {
		case "null":
			return null;
		case "boolean":
			return reader.byte() !== 0;
		case "int":
			return reader.int();
		case "long":
			return reader.long();
		case "float":
			return reader.float();
		case "double":
			return reader.double();
		case "bytes":
			return reader.take(reader.int()).slice();
		case "string":
			return utf8.decode(reader.take(reader.int()));
		case "fixed":
			return reader.take((resolved as { size: number }).size).slice();
		case "enum":
			return (resolved as { symbols: string[] }).symbols[reader.int()] ?? null;
		case "record": {
			const out: { [key: string]: AvroValue } = {};
			for (const field of (resolved as { fields: Array<{ name: string; type: AvroSchema }> })
				.fields) {
				out[field.name] = decodeValue(reader, field.type, names);
			}
			return out;
		}
		case "array": {
			const out: AvroValue[] = [];
			for (let count = reader.long(); count !== 0n; count = reader.long()) {
				// A negative count is followed by the block's size in bytes.
				if (count < 0n) {
					count = -count;
					reader.long();
				}
				for (let i = 0n; i < count; i++)
					out.push(decodeValue(reader, (resolved as { items: AvroSchema }).items, names));
			}
			return out;
		}
		case "map": {
			const out: { [key: string]: AvroValue } = {};
			for (let count = reader.long(); count !== 0n; count = reader.long()) {
				if (count < 0n) {
					count = -count;
					reader.long();
				}
				for (let i = 0n; i < count; i++) {
					const key = utf8.decode(reader.take(reader.int()));
					out[key] = decodeValue(reader, (resolved as { values: AvroSchema }).values, names);
				}
			}
			return out;
		}
		default:
			throw new Error(`avro: cannot read type ${type}`);
	}
}

/** Whether a value can be written as this branch of a union. */
function fits(value: AvroValue, schema: AvroSchema, names: Names): boolean {
	const type = typeOf(names.resolve(schema));
	switch (type) {
		case "null":
			return value === null;
		case "boolean":
			return typeof value === "boolean";
		case "int":
		case "float":
		case "double":
			return typeof value === "number";
		case "long":
			return typeof value === "bigint" || typeof value === "number";
		case "string":
		case "enum":
			return typeof value === "string";
		case "bytes":
		case "fixed":
			return value instanceof Uint8Array;
		case "array":
			return Array.isArray(value);
		case "record":
		case "map":
			return (
				value !== null &&
				typeof value === "object" &&
				!Array.isArray(value) &&
				!(value instanceof Uint8Array)
			);
		default:
			return false;
	}
}

function encodeValue(writer: Writer, value: AvroValue, schema: AvroSchema, names: Names): void {
	const resolved = names.resolve(schema);
	if (Array.isArray(resolved)) {
		const index = resolved.findIndex((branch) => fits(value, branch, names));
		if (index < 0) throw new Error(`avro: no union branch for ${JSON.stringify(String(value))}`);
		writer.long(index);
		encodeValue(writer, value, resolved[index] as AvroSchema, names);
		return;
	}
	const type = typeOf(resolved);
	switch (type) {
		case "null":
			return;
		case "boolean":
			writer.push(Uint8Array.of(value ? 1 : 0));
			return;
		case "int":
		case "long":
			writer.long(value as number | bigint);
			return;
		case "float": {
			const out = new Uint8Array(4);
			new DataView(out.buffer).setFloat32(0, value as number, true);
			writer.push(out);
			return;
		}
		case "double": {
			const out = new Uint8Array(8);
			new DataView(out.buffer).setFloat64(0, value as number, true);
			writer.push(out);
			return;
		}
		case "bytes":
			writer.bytes(value as Uint8Array);
			return;
		case "string":
			writer.bytes(text.encode(value as string));
			return;
		case "fixed":
			writer.push(value as Uint8Array);
			return;
		case "enum":
			writer.long((resolved as { symbols: string[] }).symbols.indexOf(value as string));
			return;
		case "record": {
			const record = value as { [key: string]: AvroValue };
			for (const field of (resolved as { fields: Array<{ name: string; type: AvroSchema }> })
				.fields) {
				const fieldValue = record[field.name];
				encodeValue(writer, fieldValue === undefined ? null : fieldValue, field.type, names);
			}
			return;
		}
		case "array": {
			const items = value as AvroValue[];
			if (items.length > 0) {
				writer.long(items.length);
				for (const item of items)
					encodeValue(writer, item, (resolved as { items: AvroSchema }).items, names);
			}
			writer.long(0);
			return;
		}
		case "map": {
			const entries = Object.entries(value as { [key: string]: AvroValue });
			if (entries.length > 0) {
				writer.long(entries.length);
				for (const [key, item] of entries) {
					writer.bytes(text.encode(key));
					encodeValue(writer, item, (resolved as { values: AvroSchema }).values, names);
				}
			}
			writer.long(0);
			return;
		}
		default:
			throw new Error(`avro: cannot write type ${type}`);
	}
}

const MAGIC = Uint8Array.of(0x4f, 0x62, 0x6a, 0x01);

export interface ContainerFile {
	schema: AvroSchema;
	/** The header's metadata, `avro.schema` and `avro.codec` included, as text. */
	metadata: Record<string, string>;
	records: AvroValue[];
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Reads an Avro object container file. */
export async function readContainer(bytes: Uint8Array): Promise<ContainerFile> {
	const reader = new Reader(bytes);
	const magic = reader.take(4);
	if (!magic.every((b, i) => b === MAGIC[i])) throw new Error("avro: not an object container file");
	const metadata: Record<string, string> = {};
	for (let count = reader.long(); count !== 0n; count = reader.long()) {
		if (count < 0n) {
			count = -count;
			reader.long();
		}
		for (let i = 0n; i < count; i++) {
			const key = utf8.decode(reader.take(reader.int()));
			metadata[key] = utf8.decode(reader.take(reader.int()));
		}
	}
	const sync = reader.take(16);
	const schema = JSON.parse(metadata["avro.schema"] ?? "null") as AvroSchema;
	const codec = metadata["avro.codec"] ?? "null";
	if (codec !== "null" && codec !== "deflate") throw new Error(`avro: cannot read codec ${codec}`);
	const names = new Names();
	names.register(schema);

	const records: AvroValue[] = [];
	while (!reader.done) {
		const count = reader.long();
		const size = reader.int();
		const block = reader.take(size);
		const data = codec === "deflate" ? await inflate(block) : block;
		const blockReader = new Reader(data);
		for (let i = 0n; i < count; i++) records.push(decodeValue(blockReader, schema, names));
		const marker = reader.take(16);
		if (!marker.every((b, i) => b === sync[i]))
			throw new Error("avro: block does not end in the file's sync marker");
	}
	return { schema, metadata, records };
}

/**
 * Writes an Avro object container file, uncompressed, one block. `metadata`
 * joins `avro.schema` and `avro.codec` in the header: Iceberg keeps its own
 * there, such as a manifest's partition spec and content type. No records is
 * no block, the header and its sync marker alone, as Avro's own writers end
 * a file of none: a block of no records is one DuckDB's reader refuses
 * (2.0.1: "Invalid Avro file block count or size"), and a manifest list of a
 * table with no files is such a file.
 */
export function writeContainer(
	schema: AvroSchema,
	records: readonly AvroValue[],
	metadata: Record<string, string> = {},
): Uint8Array {
	const names = new Names();
	names.register(schema);
	const header = { ...metadata, "avro.schema": JSON.stringify(schema), "avro.codec": "null" };
	const sync = crypto.getRandomValues(new Uint8Array(16));

	const out = new Writer();
	out.push(MAGIC);
	const entries = Object.entries(header);
	out.long(entries.length);
	for (const [key, value] of entries) {
		out.bytes(text.encode(key));
		out.bytes(text.encode(value));
	}
	out.long(0);
	out.push(sync);
	if (records.length === 0) return out.finish();

	const block = new Writer();
	for (const record of records) encodeValue(block, record, schema, names);
	const data = block.finish();
	out.long(records.length);
	out.long(data.length);
	out.push(data);
	out.push(sync);
	return out.finish();
}
