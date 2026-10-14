/**
 * Parquet, as far as an Iceberg equality delete needs it: one required string
 * column, one row group, one page, plain and uncompressed.
 *
 * An equality delete is a data file whose rows say "delete every row with
 * this value in this column" — for erasure, a handful of person ids. Iceberg
 * reads it by field id, so the column carries the table's own: the file R2 SQL
 * and Spark were measured honouring (research/data-residency.md §6b) was
 * `required binary field_id=8 person_id (String)`, and so is this one.
 *
 * The footer is Thrift's compact protocol, written by `thrift.ts`. Values
 * are written PLAIN, uncompressed: a few dozen ids make a file of a few
 * hundred bytes, where a codec or a dictionary would add readers' work and
 * nothing else. `parquet-writer.ts` writes the general file, nullable
 * columns of several types, streamed, compressed.
 */

import { BINARY, Compact, I32, STRUCT } from "./thrift.ts";

const MAGIC = new TextEncoder().encode("PAR1");
const utf8 = new TextEncoder();

// parquet.thrift's enums, the members used here.
const BYTE_ARRAY = 6;
const REQUIRED = 0;
const UTF8 = 0;
const DATA_PAGE = 0;
const PLAIN = 0;
const RLE = 3;
const UNCOMPRESSED = 0;

export interface StringColumn {
	/** The table's name for the column. */
	name: string;
	/** The table's field id for it: what Iceberg matches the column by. */
	field_id: number;
	values: readonly string[];
}

/**
 * A Parquet file of one required string column. Values are written as given,
 * in order; an empty list is refused, as a delete that deletes nothing is not
 * worth a file.
 */
export function stringColumnFile(column: StringColumn): Uint8Array {
	const { name, field_id, values } = column;
	if (values.length === 0) throw new Error("parquet: a file needs at least one value");

	// The page: PLAIN byte arrays, each a 4-byte little-endian length and the
	// bytes. A required, unnested column has no definition or repetition
	// levels, so there are none to write.
	const encoded = values.map((v) => utf8.encode(v));
	const data = new Uint8Array(encoded.reduce((n, v) => n + 4 + v.length, 0));
	const view = new DataView(data.buffer);
	let at = 0;
	for (const value of encoded) {
		view.setUint32(at, value.length, true);
		data.set(value, at + 4);
		at += 4 + value.length;
	}
	const header = new Compact()
		.i32(1, DATA_PAGE)
		.i32(2, data.length)
		.i32(3, data.length)
		.struct(5, (w) => w.i32(1, values.length).i32(2, PLAIN).i32(3, RLE).i32(4, RLE))
		.stop()
		.bytes();

	const start = MAGIC.length;
	const chunk = header.length + data.length;
	const footer = new Compact()
		.i32(1, 1)
		.list(2, STRUCT, [0, 1], (w, i) =>
			w.element((e) =>
				i === 0
					? e.binary(4, "table").i32(5, 1)
					: e
							.i32(1, BYTE_ARRAY)
							.i32(3, REQUIRED)
							.binary(4, name)
							.i32(6, UTF8)
							.i32(9, field_id)
							// LogicalType is a union: STRING, field 1, an empty struct.
							.struct(10, (l) => l.struct(1, () => {})),
			),
		)
		.i64(3, values.length)
		.list(4, STRUCT, [0], (w) =>
			w.element((g) =>
				g
					.list(1, STRUCT, [0], (c) =>
						c.element((cc) =>
							cc.i64(2, start).struct(3, (m) =>
								m
									.i32(1, BYTE_ARRAY)
									.list(2, I32, [PLAIN, RLE], (l, e) => l.elementI32(e))
									.list(3, BINARY, [name], (l, p) => l.elementBinary(p))
									.i32(4, UNCOMPRESSED)
									.i64(5, values.length)
									.i64(6, chunk)
									.i64(7, chunk)
									.i64(9, start),
							),
						),
					)
					.i64(2, chunk)
					.i64(3, values.length)
					.i64(5, start)
					.i64(6, chunk)
					.i16(7, 0),
			),
		)
		.binary(6, "plovent")
		.stop()
		.bytes();

	const file = new Uint8Array(start + chunk + footer.length + 4 + MAGIC.length);
	file.set(MAGIC, 0);
	file.set(header, start);
	file.set(data, start + header.length);
	file.set(footer, start + chunk);
	new DataView(file.buffer).setUint32(start + chunk + footer.length, footer.length, true);
	file.set(MAGIC, file.length - MAGIC.length);
	return file;
}
