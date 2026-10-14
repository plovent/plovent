/**
 * Thrift's compact protocol, writing only: what a Parquet file's footer and
 * page headers are written in. Both Parquet writers share it — the equality
 * delete's (`parquet.ts`) and the general one (`parquet-writer.ts`).
 *
 * Only what parquet.thrift's structs need: integers, booleans, binary,
 * structs and lists. Doubles, maps and sets never appear in them.
 */

const utf8 = new TextEncoder();

// Thrift compact protocol type ids. A boolean field is its value in the
// type id itself, true or false, with no byte after it.
const TRUE = 1;
const FALSE = 2;
export const I16 = 4;
export const I32 = 5;
export const I64 = 6;
export const BINARY = 8;
export const LIST = 9;
export const STRUCT = 12;

/** Thrift's compact protocol, writing only. */
export class Compact {
	private readonly out: number[] = [];
	/** The last field id written, per struct being written: ids are deltas. */
	private readonly last: number[] = [0];

	bytes(): Uint8Array {
		return Uint8Array.from(this.out);
	}

	private varint(value: bigint): void {
		let v = value;
		while (v >= 0x80n) {
			this.out.push(Number(v & 0x7fn) | 0x80);
			v >>= 7n;
		}
		this.out.push(Number(v));
	}

	private zigzag(value: number | bigint): void {
		const v = BigInt(value);
		this.varint(v >= 0n ? v << 1n : (-v << 1n) - 1n);
	}

	private field(id: number, type: number): void {
		const delta = id - (this.last.at(-1) ?? 0);
		if (delta > 0 && delta <= 15) this.out.push((delta << 4) | type);
		else {
			this.out.push(type);
			this.zigzag(id);
		}
		this.last[this.last.length - 1] = id;
	}

	bool(id: number, value: boolean): this {
		this.field(id, value ? TRUE : FALSE);
		return this;
	}

	i16(id: number, value: number): this {
		this.field(id, I16);
		this.zigzag(value);
		return this;
	}

	i32(id: number, value: number): this {
		this.field(id, I32);
		this.zigzag(value);
		return this;
	}

	i64(id: number, value: number | bigint): this {
		this.field(id, I64);
		this.zigzag(value);
		return this;
	}

	binary(id: number, value: Uint8Array | string): this {
		this.field(id, BINARY);
		this.raw(typeof value === "string" ? utf8.encode(value) : value);
		return this;
	}

	struct(id: number, body: (w: this) => void): this {
		this.field(id, STRUCT);
		this.inner(body);
		return this;
	}

	list<T>(id: number, type: number, items: readonly T[], each: (w: this, item: T) => void): this {
		this.field(id, LIST);
		if (items.length < 15) this.out.push((items.length << 4) | type);
		else {
			this.out.push(0xf0 | type);
			this.varint(BigInt(items.length));
		}
		for (const item of items) each(this, item);
		return this;
	}

	/** A list element that is a struct: fields, then stop, ids counted afresh. */
	element(body: (w: this) => void): this {
		this.inner(body);
		return this;
	}

	elementI32(value: number): this {
		this.zigzag(value);
		return this;
	}

	elementBinary(value: string): this {
		this.raw(utf8.encode(value));
		return this;
	}

	private inner(body: (w: this) => void): void {
		this.last.push(0);
		body(this);
		this.out.push(0);
		this.last.pop();
	}

	private raw(bytes: Uint8Array): void {
		this.varint(BigInt(bytes.length));
		for (const b of bytes) this.out.push(b);
	}

	/** The end of the outermost struct. */
	stop(): this {
		this.out.push(0);
		return this;
	}
}
