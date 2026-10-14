# /// script
# requires-python = ">=3.12"
# dependencies = ["pyarrow==25.0.1"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Parquet files as pyarrow reads them, for the tests of plovent's Parquet
writer (`packages/iceberg/src/parquet-writer.ts`): a reader that is not that
code, and the library PostHog's batch exports write their files with.

    echo '{"read": ["a.parquet"]}' | uv run --quiet scripts/pyarrow_parquet.py

A JSON request on stdin, a JSON answer on stdout:

- `{"read": [path, ...]}`: each file's Arrow schema, its Parquet columns,
  its rows column by column, and each column chunk's metadata as pyarrow
  reads it; and, read from the bytes here, what pyarrow does not show: each
  chunk's codec by its name in parquet.thrift (pyarrow names LZ4_RAW "LZ4"),
  its page encoding stats, the offsets and sizes the footer gives it and its
  row group, and its pages' headers, each where it is in the file. Integers and timestamps
  (in microseconds) are written as strings, decimals and dates as their text,
  a fixed-length statistic's bytes as hex, and NaN and the infinities as
  their names, so that JSON carries them exactly.
- `{"decompress": [{"codec": "snappy" | "lz4_raw", "path": ..., "size": n}, ...]}`:
  each file of compressed bytes as pyarrow's codec decompresses it, as its
  length and SHA-256, or the codec's error.
- `{"write": {"path": ..., "compression": ...}}`: a small table written by
  pyarrow with that compression, to read back as any other file.
"""

import hashlib
import json
import math
import struct
import sys

import pyarrow as pa
import pyarrow.parquet as pq

# parquet.thrift's enums.
CODECS = ["UNCOMPRESSED", "SNAPPY", "GZIP", "LZO", "BROTLI", "LZ4", "ZSTD", "LZ4_RAW"]
PAGES = ["DATA_PAGE", "INDEX_PAGE", "DICTIONARY_PAGE", "DATA_PAGE_V2"]
ENCODINGS = {
    0: "PLAIN",
    2: "PLAIN_DICTIONARY",
    3: "RLE",
    4: "BIT_PACKED",
    5: "DELTA_BINARY_PACKED",
    6: "DELTA_LENGTH_BYTE_ARRAY",
    7: "DELTA_BYTE_ARRAY",
    8: "RLE_DICTIONARY",
    9: "BYTE_STREAM_SPLIT",
}


class Compact:
    """Thrift's compact protocol, read without a schema: a struct as {field id: value}."""

    def __init__(self, data: bytes, at: int):
        self.data, self.at = data, at

    def byte(self) -> int:
        self.at += 1
        return self.data[self.at - 1]

    def varint(self) -> int:
        value = shift = 0
        while True:
            b = self.byte()
            value |= (b & 0x7F) << shift
            shift += 7
            if not b & 0x80:
                return value

    def zigzag(self) -> int:
        v = self.varint()
        return (v >> 1) ^ -(v & 1)

    def value(self, kind: int):
        if kind in (1, 2):
            return kind == 1
        if kind == 3:
            return self.byte()
        if kind in (4, 5, 6):
            return self.zigzag()
        if kind == 7:
            self.at += 8
            return struct.unpack_from("<d", self.data, self.at - 8)[0]
        if kind == 8:
            n = self.varint()
            self.at += n
            return self.data[self.at - n : self.at]
        if kind in (9, 10):
            header = self.byte()
            n = header >> 4 if header >> 4 != 15 else self.varint()
            element = header & 0x0F
            return [
                self.byte() == 1 if element in (1, 2) else self.value(element) for _ in range(n)
            ]
        if kind == 12:
            return self.struct()
        raise ValueError(f"Thrift type {kind} is not in parquet.thrift's structs")

    def struct(self) -> dict:
        fields, last = {}, 0
        while (header := self.byte()) != 0:
            last = last + (header >> 4) if header >> 4 else self.zigzag()
            fields[last] = self.value(header & 0x0F)
        return fields


def footer(data: bytes) -> tuple[dict, int]:
    """The footer's FileMetaData, and where in the file it starts."""
    (length,) = struct.unpack_from("<I", data, len(data) - 8)
    start = len(data) - 8 - length
    return Compact(data, start).struct(), start


def chunks(data: bytes) -> list:
    """
    Each row group's offset and sizes as its footer says them, and its column
    chunks': their codecs, encoding stats, offsets and sizes, and their pages,
    each where it is in the file and what its header says.
    """
    groups = []
    for group in footer(data)[0][4]:
        columns = []
        for chunk in group[1]:
            meta = chunk[3]
            at = meta.get(11, meta[9])
            end = at + meta[7]
            pages = []
            while at < end:
                reader = Compact(data, at)
                header = reader.struct()
                body = header.get(5) or header.get(7)
                pages.append(
                    {
                        "offset": at,
                        "header": reader.at - at,
                        "type": PAGES[header[1]],
                        "values": body[1],
                        "encoding": ENCODINGS[body[2]],
                        "size": header[2],
                        "compressed": header[3],
                    }
                )
                at = reader.at + header[3]
            stats = [
                {"page": PAGES[s[1]], "encoding": ENCODINGS[s[2]], "count": s[3]}
                for s in meta.get(13, [])
            ]
            columns.append(
                {
                    "codec": CODECS[meta[4]],
                    "data_page_offset": meta[9],
                    "dictionary_page_offset": meta.get(11),
                    "total_compressed_size": meta[7],
                    "total_uncompressed_size": meta[6],
                    "encoding_stats": stats,
                    "pages": pages,
                }
            )
        groups.append(
            {
                "file_offset": group.get(5),
                "total_byte_size": group[2],
                "total_compressed_size": group.get(6),
                "columns": columns,
            }
        )
    return groups


def number(value):
    if value is None or not math.isinf(value) and not math.isnan(value):
        return value
    return "NaN" if math.isnan(value) else "Infinity" if value > 0 else "-Infinity"


def plain(value, fixed=False):
    """A statistic's value, as JSON carries it exactly: a fixed-length one's bytes as hex."""
    if isinstance(value, bytes):
        return value.hex() if fixed else value.decode()
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, int):
        return str(value)
    return number(value)


def values(column: pa.ChunkedArray) -> list:
    if pa.types.is_decimal(column.type):
        return [None if v is None else format(v, "f") for v in column.to_pylist()]
    if pa.types.is_date(column.type):
        return [None if v is None else v.isoformat() for v in column.to_pylist()]
    if pa.types.is_timestamp(column.type):
        column = column.cast(pa.int64())
    if pa.types.is_integer(column.type):
        return [None if v is None else str(v) for v in column.to_pylist()]
    if pa.types.is_floating(column.type):
        return [number(v) for v in column.to_pylist()]
    return column.to_pylist()


def read(path: str) -> dict:
    file = pq.ParquetFile(path)
    meta = file.metadata
    table = file.read()
    with open(path, "rb") as f:
        data = f.read()
    raw = chunks(data)
    groups = []
    for g in range(meta.num_row_groups):
        group = meta.row_group(g)
        columns = []
        for c in range(group.num_columns):
            chunk = group.column(c)
            stats = chunk.statistics
            fixed = chunk.physical_type == "FIXED_LEN_BYTE_ARRAY"
            columns.append(
                {
                    "path": chunk.path_in_schema,
                    "compression": chunk.compression,
                    "encodings": list(chunk.encodings),
                    "num_values": chunk.num_values,
                    "has_dictionary_page": chunk.has_dictionary_page,
                    "null_count": stats.null_count if stats and stats.has_null_count else None,
                    "min": plain(stats.min_raw, fixed) if stats and stats.has_min_max else None,
                    "max": plain(stats.max_raw, fixed) if stats and stats.has_min_max else None,
                    **raw[g]["columns"][c],
                }
            )
        groups.append({**raw[g], "num_rows": group.num_rows, "columns": columns})
    return {
        "footer_offset": footer(data)[1],
        "num_rows": meta.num_rows,
        "created_by": meta.created_by,
        "schema": [
            {"name": f.name, "type": str(f.type), "nullable": f.nullable} for f in file.schema_arrow
        ],
        "columns": [
            {
                "name": column.name,
                "physical_type": column.physical_type,
                "logical_type": str(column.logical_type),
                "converted_type": column.converted_type,
                "max_definition_level": column.max_definition_level,
                "max_repetition_level": column.max_repetition_level,
            }
            for column in (file.schema.column(i) for i in range(len(file.schema)))
        ],
        "rows": {name: values(table.column(name)) for name in table.column_names},
        "row_groups": groups,
    }


def decompress(item: dict) -> dict:
    with open(item["path"], "rb") as f:
        data = f.read()
    try:
        out = pa.decompress(data, decompressed_size=item["size"], codec=item["codec"], asbytes=True)
    except (OSError, ValueError, pa.ArrowException) as error:
        return {"error": str(error)}
    return {"length": len(out), "sha256": hashlib.sha256(out).hexdigest()}


def main() -> None:
    request = json.load(sys.stdin)
    if "read" in request:
        answer = [read(path) for path in request["read"]]
    elif "decompress" in request:
        answer = [decompress(item) for item in request["decompress"]]
    else:
        table = pa.table(
            {
                "s": pa.array(["a", None, "b"] * 50, pa.string()),
                "i": pa.array([1, None, 3] * 50, pa.int64()),
            }
        )
        pq.write_table(table, request["write"]["path"], compression=request["write"]["compression"])
        answer = {}
    json.dump(answer, sys.stdout)


if __name__ == "__main__":
    main()
