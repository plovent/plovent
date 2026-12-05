# /// script
# requires-python = ">=3.12"
# dependencies = ["datafusion==54.0.0"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
SQL on stdin, or in the file named, run by DataFusion, the engine Basin SQL
is built on: its rows on stdout as a JSON list of objects.

    echo "SELECT 1 AS one" | uv run --quiet scripts/datafusion_sql.py
    uv run --quiet scripts/datafusion_sql.py query.json

Or a JSON object, `{"sql": ..., "tables": {name: {"columns": {column:
type}, "rows": [...]}}}`, whose tables the SQL reads: each column `string`,
`int`, `double`, `bool` or `timestamp` (text, as `2023-03-08 09:00:00`).
With `"json_cap"`, the JSON functions refuse a text over that many bytes
instead of Basin SQL's own 16 MiB, for the tests of the reads past the cap.

The tests hand it what they build for Basin SQL where Basin's engine and
DuckDB's part, as Rust's regular expressions and RE2 do, so that the SQL
Basin runs is run here too, not only checked.

Basin's JSON functions are `datafusion-functions-json`'s, which this
package lacks: stand-ins here, of a JSON text and one key, as that crate
reads them. `json_as_text` is a string as itself and any other value as its
JSON, `null` none; `json_get_str` a string only; `json_get_float` a number
only, `json_get_int` an integer, `json_get_bool` a boolean; `json_get_json`
any value's raw JSON, a `null` the text `null` (the crate slices the stored
text, which the tests write compact, as this does); `json_contains` whether
the key is there, false for no text; `json_length` the length of the array
or object at the key. And `json_object_keys`, of a JSON text alone: an
object's keys, as a list.

Each refuses a JSON text over 2,000 bytes, failing the query as Basin SQL
does (`packages/query/src/json.ts`), which DataFusion alone does not.
"""

import json
import re
import sys
from datetime import datetime
from pathlib import Path

import datafusion
import pyarrow as pa

TYPES = {
    "string": pa.string(),
    "int": pa.int64(),
    "double": pa.float64(),
    "bool": pa.bool_(),
    "timestamp": pa.timestamp("us"),
}


MISSING = object()

# The most bytes of JSON text Basin SQL's JSON functions take: 16 MiB, in its
# own words on 2026-12-05 (2,000 from 2026-10-15 until then). A test's input
# may name a smaller one (`json_cap`).
JSON_CAP = 16_777_216
CAP = {"bytes": JSON_CAP}


def capped(name: str, text: str | None) -> None:
    """Basin SQL's refusal of a JSON text over the cap, in its words."""
    most = CAP["bytes"]
    # A character is four bytes at most, so few texts need counting.
    if text is not None and len(text) > most // 4 and len(text.encode()) > most:
        size = len(text.encode())
        raise ValueError(
            f"invalid query: {name}() argument 1 exceeds the maximum byte length"
            f" of {most} (got {size} bytes)"
        )


def json_value(text: str | None, keys: list[str | None]):
    """The value at a path of keys, each into an object."""
    if text is None or any(key is None for key in keys):
        return MISSING
    try:
        value = json.loads(text)
    except ValueError:
        return MISSING
    for key in keys:
        if not isinstance(value, dict) or key not in value:
            return MISSING
        value = value[key]
    return value


def as_text(value):
    if value is MISSING or value is None:
        return None
    if isinstance(value, str):
        return value
    # The stored text's own slice: compact, as the tests write it, and not escaped.
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def is_number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


JSON_FUNCTIONS = {
    "json_as_text": (pa.string(), as_text),
    "json_get_str": (pa.string(), lambda value: value if isinstance(value, str) else None),
    "json_get_float": (pa.float64(), lambda value: float(value) if is_number(value) else None),
    "json_get_int": (
        pa.int64(),
        lambda value: value if is_number(value) and isinstance(value, int) else None,
    ),
    "json_get_bool": (pa.bool_(), lambda value: value if isinstance(value, bool) else None),
    "json_get_json": (
        pa.string(),
        lambda value: (
            None
            if value is MISSING
            else json.dumps(value, separators=(",", ":"), ensure_ascii=False)
        ),
    ),
    "json_contains": (pa.bool_(), lambda value: value is not MISSING),
    "json_length": (
        pa.int64(),
        lambda value: len(value) if isinstance(value, (list, dict)) else None,
    ),
}


# The most keys a path here takes: `properties.a.b.c.d`.
MAX_PATH = 4


def path_name(name: str, keys: int) -> str:
    """A function's name for a path of `keys` keys: a UDF here has one signature."""
    return name if keys == 1 else f"{name}__{keys}"


def with_paths(sql: str) -> str:
    """
    Each JSON call of more than one key renamed for its length (`path_name`),
    as Basin's take any. Quoted text is stepped over, so the patterns that
    read past the cap are left as written.
    """
    names = "|".join(JSON_FUNCTIONS)
    call = re.compile(rf"\b({names})\s*\(", re.IGNORECASE)
    out: list[str] = []
    at = 0
    i = 0
    while i < len(sql):
        c = sql[i]
        if c in "'\"":
            i += 1
            while i < len(sql) and not (sql[i] == c and sql[i + 1 : i + 2] != c):
                i += 2 if sql[i] == c else 1
            i += 1
            continue
        found = call.match(sql, i) if c.isalpha() else None
        if not found:
            i += 1
            continue
        depth, commas, j = 0, 0, found.end()
        while j < len(sql):
            d = sql[j]
            if d in "'\"":
                j += 1
                while j < len(sql) and not (sql[j] == d and sql[j + 1 : j + 2] != d):
                    j += 2 if sql[j] == d else 1
            elif d in "([":
                depth += 1
            elif d in ")]":
                if depth == 0:
                    break
                depth -= 1
            elif d == "," and depth == 0:
                commas += 1
            j += 1
        name = found.group(1).lower()
        out.append(sql[at:i])
        out.append(path_name(name, max(commas, 1)))
        at = i + len(found.group(1))
        i = at
    out.append(sql[at:])
    return "".join(out)


def register_json(context: datafusion.SessionContext) -> None:
    for name, (kind, read) in JSON_FUNCTIONS.items():
        for length in range(1, MAX_PATH + 1):

            def function(*arrays: pa.Array, read=read, kind=kind, name=name) -> pa.Array:
                values = []
                texts, *paths = (array.to_pylist() for array in arrays)
                for text, *keys in zip(texts, *paths):
                    capped(name, text)
                    values.append(read(json_value(text, keys)))
                return pa.array(values, type=kind)

            context.register_udf(
                datafusion.udf(
                    function,
                    [pa.string()] * (length + 1),
                    kind,
                    "immutable",
                    name=path_name(name, length),
                )
            )

    # `json_object_keys`: an object's keys in order, as a list; null for anything else.
    def object_keys(texts: pa.Array) -> pa.Array:
        def keys(text):
            capped("json_object_keys", text)
            try:
                value = json.loads(text) if text is not None else None
            except ValueError:
                return None
            return list(value) if isinstance(value, dict) else None

        return pa.array([keys(text) for text in texts.to_pylist()], type=pa.list_(pa.string()))

    context.register_udf(
        datafusion.udf(
            object_keys,
            [pa.string()],
            pa.list_(pa.string()),
            "immutable",
            name="json_object_keys",
        )
    )


def table(given: dict) -> pa.Table:
    columns = given["columns"]
    rows = given["rows"]
    arrays = []
    for name, kind in columns.items():
        values = [row.get(name) for row in rows]
        if kind == "timestamp":
            values = [None if v is None else datetime.fromisoformat(v) for v in values]
        arrays.append(pa.array(values, type=TYPES[kind]))
    return pa.Table.from_arrays(arrays, names=list(columns))


def main() -> None:
    # The tests name a file: a synchronous call fed through stdin was left
    # waiting for its end under a full test run.
    text = Path(sys.argv[1]).read_text() if len(sys.argv) > 1 else sys.stdin.read()
    context = datafusion.SessionContext()
    register_json(context)
    if text.lstrip().startswith("{"):
        given = json.loads(text)
        if "json_cap" in given:
            CAP["bytes"] = int(given["json_cap"])
        for name, spec in given.get("tables", {}).items():
            data = table(spec)
            # An empty table is one empty batch: DataFusion takes no partition without one.
            batches = data.to_batches() or [pa.RecordBatch.from_pylist([], schema=data.schema)]
            context.register_record_batches(name, [batches])
        text = given["sql"]
    batches = context.sql(with_paths(text)).collect()
    rows = [row for batch in batches for row in batch.to_pylist()]
    json.dump(rows, sys.stdout, default=str)


if __name__ == "__main__":
    main()
