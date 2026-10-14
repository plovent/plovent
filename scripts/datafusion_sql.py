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

The tests hand it what they build for Basin SQL where Basin's engine and
DuckDB's part, as Rust's regular expressions and RE2 do, so that the SQL
Basin runs is run here too, not only checked.

Basin's JSON functions are `datafusion-functions-json`'s, which this
package lacks: stand-ins here, of a JSON text and one key, as that crate
reads them. `json_as_text` is a string as itself and any other value as its
JSON, `null` none; `json_get_str` a string only; `json_get_float` a number
only, `json_get_int` an integer, `json_get_bool` a boolean; `json_get_json`
any value's raw JSON, a `null` the text `null` (the crate slices the stored
text, which the tests write compact, as this does). And
`json_object_keys`, of a JSON text alone: an object's keys, as a list.
"""

import json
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


def json_value(text: str | None, key: str | None):
    if text is None or key is None:
        return MISSING
    try:
        value = json.loads(text)
    except ValueError:
        return MISSING
    if not isinstance(value, dict) or key not in value:
        return MISSING
    return value[key]


def as_text(value):
    if value is MISSING or value is None:
        return None
    return value if isinstance(value, str) else json.dumps(value, separators=(",", ":"))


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
}


def register_json(context: datafusion.SessionContext) -> None:
    for name, (kind, read) in JSON_FUNCTIONS.items():

        def function(texts: pa.Array, keys: pa.Array, read=read, kind=kind) -> pa.Array:
            return pa.array(
                [
                    read(json_value(text, key))
                    for text, key in zip(texts.to_pylist(), keys.to_pylist())
                ],
                type=kind,
            )

        context.register_udf(
            datafusion.udf(function, [pa.string(), pa.string()], kind, "immutable", name=name)
        )

    # `json_object_keys`: an object's keys in order, as a list; null for anything else.
    def object_keys(texts: pa.Array) -> pa.Array:
        def keys(text):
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
        for name, spec in given.get("tables", {}).items():
            data = table(spec)
            # An empty table is one empty batch: DataFusion takes no partition without one.
            batches = data.to_batches() or [pa.RecordBatch.from_pylist([], schema=data.schema)]
            context.register_record_batches(name, [batches])
        text = given["sql"]
    batches = context.sql(text).collect()
    rows = [row for batch in batches for row in batch.to_pylist()]
    json.dump(rows, sys.stdout, default=str)


if __name__ == "__main__":
    main()
