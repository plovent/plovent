# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.4"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
`erase.py`, against local Iceberg tables made as production's are, on the
daily job's Spark (`spark_testing.py`).

    uv run scripts/test_erase.py

Needs a JVM (Java 17 or 21). Part of `pnpm verify`.

Alice identified; an anonymous visitor was merged into her, and another into
that one: erasing Alice erases all three, from all eight tables, and leaves
Bob — and the visitor merged into him — exactly as they were. Their heatmap
points, which hold no person id, go by the id made from each one's project
and distinct id, and another project's visitor of the same distinct id keeps
theirs. Their
recordings' rows and console lines, which the Worker hides once their blocks
are gone, are rewritten out of the files, and those it has not hidden yet are
left for it. Twice: over
copy-on-write tables with nothing hidden, and over merge-on-read tables the
Worker has already hidden them in, with equality deletes as it writes them,
and an event that was still in Pipelines landing after. Gone means gone from
the live files, hidden rows counted: that is what the script promises. Then
the batch as the daily job runs it, against a queue served here: claimed,
its ids handed over a page at a time, erased, and reported back in counts
that name nobody — once for Alice, and once for a request of 60,000 person
ids, past what the queue's one row once held, whose people on its first,
middle and last pages are erased with her. A queue that hands over fewer ids
than it claimed has nobody erased and nothing reported, and a run that fails
gives its claim back for the next. A deployment that never made a parked
product's tables, as the test deployment never made `person_distinct_ids`
or `person_event_revenue`, has the rest erased and reported, and a run for
some projects claims theirs alone. An erasure reaches what arrived by the
moment it was asked for and the in-flight window after: the same visitor
back before the job runs, a new person under the same id, keeps what they
sent since, in every table, and a merge since is theirs too; and rows of one
request still landing as the job runs keep that request for the next run
and no other's. And a restore: the tables put back as
they were before an erasure that has since been done, and `--reapply`, by
the tombstones the queue kept of it, hashes alone, takes the erased people's
rows out again, recordings' rows and heatmap points among them, leaves
everyone else's and what a visitor who came back sent since, finds nothing a
second time, and does nothing once the tombstones have had their days.
"""

from __future__ import annotations

import datetime as dt
import http.server
import json
import sys
import tempfile
import threading
import uuid
from pathlib import Path
from typing import ClassVar

sys.path.insert(0, str(Path(__file__).parent))

import erase
from spark_testing import check, create, hide, insert, session

NS = "ns"
ALICE = "0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6"
# The visitors' ids as ingest makes them, from their project and distinct id:
# what a heatmap's point, which holds only those, is matched by.
ANON = erase.person_id_for("p", "anon-1")
ANON2 = erase.person_id_for("p", "anon-2")
BOB = "932979b4-65c3-4424-8467-0b66ec27bc22"
BOB_ANON = erase.person_id_for("p", "anon-9")
ERASED = [ALICE, ANON, ANON2]
KEY = {person: erase.person_key(person) for person in [ALICE, ANON, ANON2, BOB, BOB_ANON]}
DAY1, DAY2 = "2026-09-20", "2026-09-21"
# Reaching whatever there is: an erasure by hand, with no request to bound it.
FOREVER = dt.datetime(2100, 1, 1, tzinfo=dt.UTC).replace(tzinfo=None)

# (event_id, person, event, day, hour)
EVENTS = [
    ("e1", ALICE, "$pageview", DAY1, 10),
    ("e2", ALICE, "signup", DAY1, 11),
    ("e3", ALICE, "$pageview", DAY2, 9),
    ("e4", ANON, "$pageview", DAY1, 8),
    ("e5", ANON, "$pageview", DAY2, 7),
    ("e6", ANON2, "$pageview", DAY1, 6),
    ("e7", BOB, "$pageview", DAY1, 10),
    ("e8", BOB, "click", DAY1, 12),
    ("e9", BOB, "$pageview", DAY2, 9),
    ("e10", BOB_ANON, "$pageview", DAY1, 9),
]


def event_row(event_id: str, person: str, name: str, day: str, hour: int) -> dict:
    at = f"{day} {hour:02d}:00:00"
    return {
        "__ingest_ts": f"{day} {hour:02d}:00:30",
        "event_id": event_id,
        "project_id": "p",
        "event": name,
        "timestamp": at,
        "ingested_at": f"{day} {hour:02d}:00:10",
        "distinct_id": f"d-{person[:4]}",
        "person_id": person,
        "person_key": KEY[person],
        "properties": "{}",
        "person_properties": "{}",
        "person_mode": "full",
        "groups": "{}",
    }


def recording_row(session: str, person: str, block: str, day: str, hour: int) -> dict:
    """A block's summary row, as `/s/` writes it; the counts left to the filler."""
    at = f"{day} {hour:02d}:00:00"
    return {
        "__ingest_ts": f"{day} {hour:02d}:00:30",
        "session_id": session,
        "project_id": "p",
        "distinct_id": f"d-{person[:4]}",
        "person_id": person,
        "first_timestamp": at,
        "last_timestamp": at,
        "block_key": block,
        "urls": "[]",
    }


# (project, distinct id, day, hour): the two merged into Alice, Bob's visitor,
# one whose id is not ASCII, and another project's visitor of an erased one's id.
HEATMAPS = [
    ("p", "anon-1", DAY1, 8),
    ("p", "anon-1", DAY2, 7),
    ("p", "anon-2", DAY1, 6),
    ("p", "anon-9", DAY1, 9),
    ("p", "zoë@example.com ✓", DAY1, 9),
    ("other", "anon-1", DAY1, 8),
]
HEATMAPS_KEPT = ["other/anon-1", "p/anon-9", "p/zoë@example.com ✓"]


def heatmap_row(project: str, distinct_id: str, day: str, hour: int) -> dict:
    """A point, as ingest writes it: its project, distinct id and session, and no person."""
    return {
        "__ingest_ts": f"{day} {hour:02d}:00:30",
        "project_id": project,
        "session_id": f"s-{distinct_id}",
        "distinct_id": distinct_id,
        "timestamp": f"{day} {hour:02d}:00:00",
        "current_url": "https://example.com/",
        "type": "click",
    }


RECORDINGS = [
    ("s-alice", ALICE, "k1", DAY1, 10),
    ("s-alice", ANON, "k2", DAY1, 11),
    ("s-bob", BOB, "k3", DAY1, 10),
]


def console_row(session: str, person: str, block: str, day: str, hour: int) -> dict:
    """A block's console line, as `/s/` writes it."""
    return {
        "__ingest_ts": f"{day} {hour:02d}:00:30",
        "project_id": "p",
        "session_id": session,
        "distinct_id": f"d-{person[:4]}",
        "person_id": person,
        "timestamp": f"{day} {hour:02d}:00:00",
        "level": "error",
        "message": '"an error"',
        "block_key": block,
        "retention_period_days": 30,
    }


def fill(delete_mode: str, spark) -> None:
    """The tables, as ingest and the jobs leave them."""
    for table in erase.TABLES + erase.HIDDEN_ONLY:
        create(spark, NS, table, delete_mode)
    insert(spark, NS, "session_replay_events", [recording_row(*r) for r in RECORDINGS])
    insert(spark, NS, "console_logs", [console_row(*r) for r in RECORDINGS])
    insert(spark, NS, "heatmaps", [heatmap_row(*h) for h in HEATMAPS])
    insert(spark, NS, "events", [event_row(*e) for e in EVENTS])
    insert(
        spark,
        NS,
        "person_event_first",
        [event_row(*e) for e in EVENTS if e[0] in ("e1", "e4", "e6", "e7", "e10")],
    )
    # The revenue events, each once: Alice's signup, and Bob's click.
    insert(
        spark,
        NS,
        "person_event_revenue",
        [event_row(*e) for e in EVENTS if e[0] in ("e2", "e8")],
    )
    daily: dict[tuple[str, str, str], dict] = {}
    for event_id, person, name, day, hour in EVENTS:
        cell = daily.setdefault(
            (person, name, day),
            {
                "__ingest_ts": f"{day} {hour:02d}:00:30",
                "project_id": "p",
                "day": f"{day} 00:00:00",
                "person_key": KEY[person],
                "event": name,
                "events": 0,
                "first_ts": f"{day} {hour:02d}:00:00",
                "last_ts": f"{day} {hour:02d}:00:00",
                "slice": f"{day} {hour:02d}:00:00",
            },
        )
        cell["events"] += 1
    insert(spark, NS, "person_event_daily", list(daily.values()))
    merge = lambda source, into, day: {
        "__ingest_ts": f"{day} 12:00:00",
        "project_id": "p",
        "distinct_id": f"d-{source[:4]}",
        "from_person_id": source,
        "person_id": into,
        "from_person_key": KEY[source],
        "person_key": KEY[into],
        "version": 1,
        "created_at": f"{day} 12:00:00",
    }
    insert(
        spark,
        NS,
        "person_overrides",
        [merge(ANON, ALICE, DAY1), merge(ANON2, ANON, DAY1), merge(BOB_ANON, BOB, DAY1)],
    )
    home = lambda source, into, version: {
        "__ingest_ts": f"{DAY1} 12:00:00",
        "project_id": "p",
        "distinct_id": f"d-{source[:4]}",
        "person_id": into,
        "person_key": KEY[into],
        "version": version,
    }
    insert(
        spark,
        NS,
        "person_distinct_ids",
        [
            home(ALICE, ALICE, 0),
            home(ANON, ANON, 0),
            home(ANON, ALICE, 1),
            home(ANON2, ANON2, 0),
            home(ANON2, ANON, 1),
            home(BOB, BOB, 0),
            home(BOB_ANON, BOB_ANON, 0),
            home(BOB_ANON, BOB, 1),
        ],
    )
    person = lambda id_, day, version, deleted=False: {
        "__ingest_ts": f"{day} 13:00:00",
        "project_id": "p",
        "id": id_,
        "key": KEY[id_],
        "created_at": f"{DAY1} 06:00:00",
        "properties": "{}",
        "is_identified": id_ in (ALICE, BOB),
        "is_deleted": deleted,
        "version": version,
    }
    insert(
        spark,
        NS,
        "persons",
        [
            person(ALICE, DAY1, 1),
            person(ALICE, DAY2, 2),
            person(ANON, DAY1, 2, deleted=True),
            person(ANON2, DAY1, 2, deleted=True),
            person(BOB, DAY1, 1),
            person(BOB_ANON, DAY1, 2, deleted=True),
        ],
    )


def everyone(spark) -> dict[str, list[str]]:
    """Each table's rows as whose they are, hidden ones kept: what is in the live files."""
    who = {
        "events": "person_id",
        "person_event_daily": "person_key",
        "person_event_first": "person_id",
        "person_overrides": "concat(from_person_id, '>', person_id)",
        "person_distinct_ids": "concat(distinct_id, '>', person_id)",
        "persons": "id",
        "person_event_revenue": "person_id",
        "heatmaps": "concat(project_id, '/', distinct_id)",
    }
    return {
        table: sorted(
            r[0] for r in spark.sql(f"SELECT {column}, _deleted FROM r2.{NS}.{table}").collect()
        )
        for table, column in who.items()
        if spark.catalog.tableExists(f"r2.{NS}.{table}")
    }


def expected_after(without: tuple[str, ...] = ()) -> dict[str, list[str]]:
    kept = [BOB, BOB_ANON]
    after = {
        "events": sorted(e[1] for e in EVENTS if e[1] in kept),
        # A row per person, event and day.
        "person_event_daily": sorted(
            KEY[p] for p, _, _ in {(e[1], e[2], e[3]) for e in EVENTS if e[1] in kept}
        ),
        "person_event_first": sorted([BOB, BOB_ANON]),
        "person_overrides": [f"{BOB_ANON}>{BOB}"],
        "person_distinct_ids": sorted(
            [f"d-{BOB[:4]}>{BOB}", f"d-{BOB_ANON[:4]}>{BOB_ANON}", f"d-{BOB_ANON[:4]}>{BOB}"]
        ),
        "persons": sorted([BOB, BOB_ANON]),
        "person_event_revenue": [BOB],
        "heatmaps": HEATMAPS_KEPT,
    }
    return {table: rows for table, rows in after.items() if table not in without}


def delete_files(spark) -> int:
    return sum(
        spark.sql(f"SELECT count(*) FROM r2.{NS}.{t}.delete_files").collect()[0][0]
        for t in erase.TABLES + erase.HIDDEN_ONLY
    )


# What the test deployment never made: batch exports' and revenue analytics' tables.
PARKED = ("person_distinct_ids", "person_event_revenue")


def recordings(spark) -> list[list[str]]:
    """The blocks whose rows, and whose console lines, are in the live files, hidden ones kept."""
    return [
        sorted(
            r[0] for r in spark.sql(f"SELECT block_key, _deleted FROM r2.{NS}.{table}").collect()
        )
        for table in ("session_replay_events", "console_logs")
    ]


class Queue(http.server.BaseHTTPRequestHandler):
    """
    The Worker's claim, ids, done and release paths, as the batch sees them:
    the claim counts each request's person ids, and `/ids` hands them over a
    page at a time, each request's in order, as `ErasureDO.batchIds` does.
    """

    requests: ClassVar[dict[str, list[str]]] = {}
    # What each request reaches, epoch ms (`arrived_by`): everything there is, unless said.
    reaches: ClassVar[dict[str, int]] = {}
    forever = 4_102_444_800_000
    calls: ClassVar[list[tuple[str, dict]]] = []
    page = 10_000
    # A queue that ends its pages early: fewer ids than it claimed.
    short = False
    # The `/done` call, counted from 1, the Worker fails to answer: none unless set.
    done_fails_at: ClassVar[int | None] = None
    # What done erasures left, as `ErasureDO.tombstones` pages them: hashes, and their salt.
    salt = "5a" * 32
    tombstones: ClassVar[list[dict]] = []
    tombstone_page = 4
    token = "queue-secret"

    @staticmethod
    def answer(path: str, body: dict) -> dict:
        if path.endswith("/claim"):
            return {
                "batch": "batch-1",
                "requests": [
                    {
                        "id": request,
                        "requested_at": 0,
                        "arrived_by": Queue.reaches.get(request, Queue.forever),
                        "person_ids": len(ids),
                    }
                    for request, ids in Queue.requests.items()
                ],
            }
        if path.endswith("/ids"):
            assert body["batch"] == "batch-1", body
            pairs = [(r, p) for r in sorted(Queue.requests) for p in sorted(Queue.requests[r])]
            after = body["after"]
            start = 0 if after is None else pairs.index((after["request"], after["value"])) + 1
            chunk = pairs[start : start + Queue.page]
            full = len(chunk) == Queue.page and not Queue.short
            return {
                "person_ids": [person for _, person in chunk],
                "requests": [request for request, _ in chunk],
                "next": {"request": chunk[-1][0], "value": chunk[-1][1]} if full else None,
            }
        if path.endswith("/release"):
            assert body["batch"] == "batch-1", body
            return {"released": len(Queue.requests)}
        if path.endswith("/tombstones"):
            start = 0 if body["after"] is None else body["after"]["until"]
            end = start + Queue.tombstone_page
            return {
                "salt": Queue.salt if Queue.tombstones else None,
                "tombstones": Queue.tombstones[start:end],
                "next": {"until": end, "hash": ""} if end < len(Queue.tombstones) else None,
            }
        return {"completed": len(body["ids"])}

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["content-length"])) or b"{}")
        if self.headers.get("authorization") != f"Bearer {Queue.token}":
            self.send_response(401)
            self.end_headers()
            return
        Queue.calls.append((self.path, body))
        reported = sum(1 for path, _ in Queue.calls if path.endswith("/done"))
        if self.path.endswith("/done") and reported == Queue.done_fails_at:
            self.send_response(500)
            self.end_headers()
            return
        answer = Queue.answer(self.path, body)
        payload = json.dumps(answer).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args) -> None:
        return


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="erase-") as warehouse:
        spark = session(warehouse, "test-erase")

        # Copy-on-write, nothing hidden yet: the batch deletes and the files are rewritten.
        fill("copy-on-write", spark)
        before = everyone(spark)
        check(
            "a point's person is made in SQL as ingest makes it, whatever its id's characters",
            dict(
                spark.sql(
                    f"SELECT concat(project_id, '/', distinct_id), {erase.HEATMAP_KEY} FROM r2.{NS}.heatmaps"
                ).collect()
            ),
            {f"{p}/{d}": erase.visitor_key(erase.person_id_for(p, d)) for p, d, _, _ in HEATMAPS},
        )
        check(
            "follows every merge into the person",
            sorted(erase.merged_into(spark, NS, {ALICE: ("", FOREVER)})),
            sorted(ERASED),
        )
        code, report = erase.erase(spark, NS, [ALICE], dry_run=True)
        check(
            "a dry run says what it would erase",
            (code, report["people"], report["rows"]),
            (
                0,
                3,
                {
                    "events": 6,
                    "person_event_daily": 6,
                    "person_event_first": 3,
                    "person_overrides": 2,
                    "person_distinct_ids": 5,
                    "persons": 4,
                    "person_event_revenue": 1,
                    "heatmaps": 3,
                },
            ),
        )
        check("and changes nothing", everyone(spark), before)
        code, report = erase.erase(spark, NS, [ALICE], dry_run=False)
        check("erases them, copy-on-write", code, 0)
        check(
            "deleting none of their recordings, whose blocks the Worker has not reached",
            (recordings(spark), report["recordings_left"]),
            ([["k1", "k2", "k3"], ["k1", "k2", "k3"]], 4),
        )
        check(
            "from every table's live files, and leaves everyone else as they were",
            everyone(spark),
            expected_after(),
        )

        # Merge-on-read, hidden by the Worker first, and an event that was in
        # flight landing after the hiding: gone from the files all the same,
        # and the delete files that hid them retired.
        fill("merge-on-read", spark)
        keys = [KEY[p] for p in ERASED]
        hidden = (
            hide(spark, NS, "events", "person_id", ERASED)
            + hide(spark, NS, "person_event_daily", "person_key", keys)
            + hide(spark, NS, "person_event_first", "person_id", ERASED)
            + hide(spark, NS, "person_overrides", "person_id", ERASED)
            + hide(spark, NS, "person_overrides", "from_person_id", ERASED)
            + hide(spark, NS, "person_distinct_ids", "person_id", ERASED)
            + hide(spark, NS, "persons", "id", ERASED)
            + hide(spark, NS, "person_event_revenue", "person_id", ERASED)
            # Their recordings' rows and lines, hidden once the Worker deleted their blocks.
            + hide(spark, NS, "session_replay_events", "person_id", ERASED)
            + hide(spark, NS, "console_logs", "person_id", ERASED)
            # Their points, by distinct id: but the id another project's visitor has too,
            # which a delete on that one column would hide with theirs. Left to the batch.
            + hide(spark, NS, "heatmaps", "distinct_id", ["anon-2"])
        )
        check(
            "the Worker's equality deletes hide them from queries",
            spark.sql(
                f"SELECT count(*) FROM r2.{NS}.events WHERE person_id IN ('{ALICE}', '{ANON}', '{ANON2}')"
            ).collect()[0][0],
            0,
        )
        insert(spark, NS, "events", [event_row("e11", ALICE, "$pageview", DAY2, 23)])
        # And a block's row that landed after: the Worker hides it at its next look.
        insert(
            spark, NS, "session_replay_events", [recording_row("s-alice", ALICE, "k4", DAY2, 23)]
        )
        insert(spark, NS, "console_logs", [console_row("s-alice", ALICE, "k4", DAY2, 23)])
        code, report = erase.erase(spark, NS, [ALICE], dry_run=False)
        check("erases them, merge-on-read, what was hidden and what landed after", code, 0)
        check("counting what the Worker had hidden", report["already_hidden"]["events"], 6)
        check(
            "their points among it: one hidden by the Worker, two it left for this",
            (report["rows"]["heatmaps"], report["already_hidden"]["heatmaps"]),
            (3, 1),
        )
        check("rewriting only the files that held them", report["rewritten_files"] > 0, True)
        check(
            "gone from every table's live files, everyone else as they were",
            everyone(spark),
            expected_after(),
        )
        check(
            "their hidden recordings rewritten out, the one not hidden yet left for the Worker",
            (recordings(spark), report["recordings_left"]),
            ([["k3", "k4"], ["k3", "k4"]], 2),
        )
        check(
            f"and the {hidden} equality deletes, and the batch's own, retired",
            delete_files(spark),
            0,
        )

        # The daily job's run: claim, erase, report back in counts.
        fill("copy-on-write", spark)
        erase.session = lambda *args: spark
        server = http.server.HTTPServer(("127.0.0.1", 0), Queue)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_port}/_plovent/erase"
        token_file = Path(warehouse) / "catalog-token"
        token_file.write_text("unused")
        queue_file = Path(warehouse) / "queue-token"
        queue_file.write_text(Queue.token)
        argv = [
            "erase.py",
            "--account",
            "a",
            "--bucket",
            "b",
            "--token-file",
            str(token_file),
            "--namespace",
            NS,
            "--queue",
            url,
            "--queue-token-file",
            str(queue_file),
        ]
        Queue.requests = {"request-1": [ALICE]}
        sys.argv = argv
        check("the batch drains the queue", erase.main(), 0)
        check(
            "claiming, taking its ids, then saying what it did",
            [path for path, _ in Queue.calls],
            ["/_plovent/erase/claim", "/_plovent/erase/ids", "/_plovent/erase/done"],
        )
        check("every project's requests, for a run that names none", Queue.calls[0][1], {})
        done = Queue.calls[-1][1]
        check("for the requests it claimed", done["ids"], ["request-1"])
        check(
            "in counts that name nobody",
            any(p in json.dumps(done["report"]) for p in ERASED + [KEY[ALICE]]),
            False,
        )
        check("and the person is gone", everyone(spark), expected_after())

        # A request of 60,000 person ids, Alice among them, handed over in
        # pages: people on its first, middle and last pages have events, and
        # go with her.
        fill("copy-on-write", spark)
        others = sorted(str(uuid.UUID(int=n << 64 | n, version=4)) for n in range(1, 60_000))
        crowd = sorted([ALICE, *others])
        marked = [others[0], others[len(others) // 2], others[-1]]
        check(
            "the crowd's marked people on its first, middle and last pages",
            [crowd.index(person) // Queue.page for person in marked],
            [0, 2, 5],
        )
        KEY.update({person: erase.person_key(person) for person in marked})
        insert(
            spark,
            NS,
            "events",
            [event_row(f"c{n}", person, "$pageview", DAY2, 8) for n, person in enumerate(marked)],
        )
        Queue.requests = {"request-1": crowd}
        Queue.calls = []
        check("the batch drains a request of 60,000 ids", erase.main(), 0)
        check(
            "taken six pages and an empty one, then reported",
            [path for path, _ in Queue.calls],
            ["/_plovent/erase/claim"] + ["/_plovent/erase/ids"] * 7 + ["/_plovent/erase/done"],
        )
        done = Queue.calls[-1][1]
        check(
            "every one of them erased, with those merged into Alice",
            (done["ids"], done["report"]["people"]),
            (["request-1"], 60_002),
        )
        check(
            "naming nobody",
            any(p in json.dumps(done["report"]) for p in [*marked, ALICE]),
            False,
        )
        check("and they are gone, everyone else as they were", everyone(spark), expected_after())

        # A deployment that never made a parked product's tables, as the test
        # deployment made neither `person_distinct_ids` nor `person_event_revenue`:
        # the rest erased, and reported done naming only the tables it has.
        fill("copy-on-write", spark)
        for table in PARKED:
            spark.sql(f"DROP TABLE r2.{NS}.{table}")
        Queue.requests = {"request-1": [ALICE]}
        Queue.calls = []
        check("a deployment without the parked tables erases the rest", erase.main(), 0)
        path, done = Queue.calls[-1]
        check(
            "and reports done, naming the tables it has and no others",
            (path, sorted(done["report"]["rows"])),
            ("/_plovent/erase/done", sorted(t for t in erase.TABLES if t not in PARKED)),
        )
        check("the person gone from them", everyone(spark), expected_after(PARKED))

        # A run a token on some projects started (API.md §7.5): their requests alone.
        fill("copy-on-write", spark)
        Queue.requests = {"request-1": [ALICE]}
        Queue.calls = []
        sys.argv = [*argv, "--projects", "shop,blog"]
        check("a run for some projects", erase.main(), 0)
        check(
            "claims theirs alone",
            Queue.calls[0],
            ("/_plovent/erase/claim", {"projects": ["shop", "blog"]}),
        )
        sys.argv = argv

        # A batch of more requests than one call reports is reported a few at a
        # time, each call its own: one call for a purge's thousands never ended
        # inside its timeout, and none of them was ever recorded done.
        fill("copy-on-write", spark)
        batch = {f"request-{n}": [person] for n, person in enumerate([ALICE, *others[:4]])}
        Queue.requests = batch
        Queue.calls = []
        chunk = erase.DONE_CHUNK
        erase.DONE_CHUNK = 2
        check("a batch of five requests, reported two a call", erase.main(), 0)
        check(
            "each call naming its own, with the batch's counts, and all of them reported",
            [(path, body["ids"]) for path, body in Queue.calls if path.endswith("/done")],
            [
                ("/_plovent/erase/done", ["request-0", "request-1"]),
                ("/_plovent/erase/done", ["request-2", "request-3"]),
                ("/_plovent/erase/done", ["request-4"]),
            ],
        )
        check("and the person is gone", everyone(spark), expected_after())
        # A call the Worker does not answer: those reported before it stay done,
        # the rest are given back for the next run, and the run says it failed.
        Queue.calls = []
        Queue.done_fails_at = 2
        try:
            erase.main()
            failed = False
        except Exception:  # noqa: BLE001 — whatever the call raised
            failed = True
        check("a report the Worker does not answer fails the run", failed, True)
        check(
            "after the first was taken, and gives the rest of its claim back",
            [path.rsplit("/", 1)[1] for path, _ in Queue.calls],
            ["claim", "ids", "done", "done", "release"],
        )
        Queue.done_fails_at = None
        erase.DONE_CHUNK = chunk

        # An erasure, and the same visitor back before the job runs: under the
        # same distinct id they are a new person with the same person id. What
        # the erasure reaches is what arrived by ten minutes after it was asked
        # for, here the afternoon of the fixture's last day; what they sent
        # after is theirs, in every table, and so is a merge made since.
        fill("copy-on-write", spark)
        back = f"{DAY2} 16:00:00"
        # The Worker's hiding, as the request made it: of what was there then.
        hide(spark, NS, "events", "person_id", ERASED)
        insert(spark, NS, "events", [event_row("e-back", ANON, "$pageview", DAY2, 16)])
        check(
            "what lands after the request's own hiding is not hidden by it",
            spark.sql(
                f"SELECT event_id FROM r2.{NS}.events WHERE person_id IN ('{ALICE}', '{ANON}', '{ANON2}')"
            ).collect()[0][0],
            "e-back",
        )
        insert(spark, NS, "person_event_first", [event_row("e-back", ANON, "$pageview", DAY2, 16)])
        insert(
            spark,
            NS,
            "person_event_daily",
            [
                {
                    "__ingest_ts": back,
                    "project_id": "p",
                    "day": f"{DAY2} 00:00:00",
                    "person_key": KEY[ANON],
                    "event": "$pageview",
                    "events": 1,
                    "first_ts": back,
                    "last_ts": back,
                    "slice": back,
                }
            ],
        )
        insert(
            spark,
            NS,
            "persons",
            [
                {
                    "__ingest_ts": back,
                    "project_id": "p",
                    "id": ANON,
                    "key": KEY[ANON],
                    "created_at": back,
                    "properties": "{}",
                    "version": 1,
                }
            ],
        )
        insert(
            spark,
            NS,
            "person_distinct_ids",
            [
                {
                    "__ingest_ts": back,
                    "project_id": "p",
                    "distinct_id": "anon-1",
                    "person_id": ANON,
                    "person_key": KEY[ANON],
                    "version": 0,
                }
            ],
        )
        # Bob's own visitor merged, since, into whoever now has Alice's id: not into her.
        insert(
            spark,
            NS,
            "person_overrides",
            [
                {
                    "__ingest_ts": back,
                    "project_id": "p",
                    "distinct_id": "anon-9",
                    "from_person_id": BOB_ANON,
                    "person_id": ALICE,
                    "from_person_key": KEY[BOB_ANON],
                    "person_key": KEY[ALICE],
                    "version": 2,
                    "created_at": back,
                }
            ],
        )
        insert(spark, NS, "heatmaps", [heatmap_row("p", "anon-1", DAY2, 16)])
        insert(spark, NS, "session_replay_events", [recording_row("s-back", ANON, "k9", DAY2, 16)])
        insert(spark, NS, "console_logs", [console_row("s-back", ANON, "k9", DAY2, 16)])
        reached = dt.datetime(2026, 9, 21, 14, 10, tzinfo=dt.UTC)
        Queue.requests = {"request-1": [ALICE]}
        Queue.reaches = {"request-1": int(reached.timestamp() * 1000)}
        Queue.calls = []
        sys.argv = argv
        check("an erasure whose visitor has come back since", erase.main(), 0)
        path, done = Queue.calls[-1]
        check(
            "is done: what they sent since holds nothing up",
            (path, done["ids"]),
            ("/_plovent/erase/done", ["request-1"]),
        )
        since = expected_after()
        for table, theirs in (
            ("events", ANON),
            ("person_event_daily", KEY[ANON]),
            ("person_event_first", ANON),
            ("persons", ANON),
            ("person_distinct_ids", f"anon-1>{ANON}"),
            ("person_overrides", f"{BOB_ANON}>{ALICE}"),
            ("heatmaps", "p/anon-1"),
        ):
            since[table] = sorted([*since[table], theirs])
        check(
            "what arrived by it gone from every table, and what they sent since, and a merge since, kept",
            everyone(spark),
            since,
        )
        check(
            "their new recording not counted among those the Worker has still to delete",
            (recordings(spark), done["report"]["recordings_left"]),
            ([["k1", "k2", "k3", "k9"], ["k1", "k2", "k3", "k9"]], 4),
        )
        Queue.reaches = {}

        # Two requests, and a row of the second's that Pipelines took in time and
        # committed only as this run was deleting: the second keeps its request
        # for the next run, and the first is done all the same.
        fill("copy-on-write", spark)
        Queue.requests = {"request-1": [ALICE], "request-2": [BOB]}
        Queue.calls = []
        rewrite = erase.rewrite_hidden
        landed: list[str] = []

        def landing(session_, namespace, table):
            if table == "events" and not landed:
                landed.append(table)
                insert(spark, NS, "events", [event_row("e-late", BOB, "$pageview", DAY2, 10)])
            return rewrite(session_, namespace, table)

        erase.rewrite_hidden = landing
        check("a run that leaves one request's rows in the files fails", erase.main(), 1)
        erase.rewrite_hidden = rewrite
        check(
            "having reported the other done, and given the one with rows left back",
            [(path.rsplit("/", 1)[1], body.get("ids")) for path, body in Queue.calls],
            [("claim", None), ("ids", None), ("done", ["request-1"]), ("release", None)],
        )
        check("the row that landed late left for it", everyone(spark)["events"], [BOB])
        Queue.requests = {"request-2": [BOB]}
        check("which the next run takes, and finishes", erase.main(), 0)
        check("leaving nobody's", everyone(spark)["events"], [])

        # A restore past an erasure that was done. The queue forgot whom it
        # erased; it kept their tombstones, a hash of each id and of the two keys
        # made from one, with what the erasure reached: past the fixture's days.
        done_at = dt.datetime(2026, 9, 22, 3, 20, tzinfo=dt.UTC)
        Queue.tombstones = [
            {"hash": erase.tombstone_hash(Queue.salt, value), "at": int(done_at.timestamp() * 1000)}
            for person in ERASED
            for value in (person, KEY[person], erase.visitor_key(person))
        ]
        reapply = [*argv[:-4], "--reapply", url, "--queue-token-file", str(queue_file)]
        # The tables as they were before it, everyone's rows back; and since it
        # was done, a visitor back under an erased id: a new person, by the rule.
        fill("copy-on-write", spark)
        insert(spark, NS, "events", [event_row("e-back", ANON, "$pageview", "2026-09-23", 9)])
        insert(spark, NS, "heatmaps", [heatmap_row("p", "anon-1", "2026-09-23", 9)])
        Queue.calls = []
        sys.argv = reapply
        check("the erasures done lately applied again to restored tables", erase.main(), 0)
        check(
            "by the queue's tombstones, read a page at a time",
            [path.rsplit("/", 1)[1] for path, _ in Queue.calls],
            ["tombstones"] * 3,
        )
        restored = expected_after()
        restored["events"] = sorted([*restored["events"], ANON])
        restored["heatmaps"] = sorted([*restored["heatmaps"], "p/anon-1"])
        check(
            "the erased gone again from every table, everyone else's rows and what came since untouched",
            everyone(spark),
            restored,
        )
        check(
            "their recordings' rows and console lines with them, whose blocks no restore brings back",
            recordings(spark),
            [["k3"], ["k3"]],
        )
        code, report = erase.reapply(spark, NS, Queue.salt, Queue.tombstones, False)
        check(
            "a second run finds nothing, and changes nothing",
            (code, set(report["rows"].values()), everyone(spark)),
            (0, {0}, restored),
        )
        # Over merge-on-read tables too: gone from the files, the deletes it wrote retired.
        fill("merge-on-read", spark)
        check("applied again over merge-on-read tables", erase.main(), 0)
        check("gone from every table's live files", everyone(spark), expected_after())
        check("and no delete file left", delete_files(spark), 0)
        # Past their days the queue hands no tombstone over, and nothing is matched:
        # a restore that late brings the rows back, as the runbook says.
        fill("copy-on-write", spark)
        whole = everyone(spark)
        kept = Queue.tombstones
        Queue.tombstones = []
        check("a run once the tombstones have had their days does nothing", erase.main(), 0)
        check("and nothing is taken out", everyone(spark), whole)
        # Nor by another deployment's salt: the hashes mean nothing outside the one that made them.
        code, report = erase.reapply(spark, NS, "6b" * 32, kept, False)
        check("another salt's hashes match nothing", (code, set(report["rows"].values())), (0, {0}))
        sys.argv = argv

        # A run that could not erase everyone reports nothing, and gives its
        # claim back: the next run takes it at once, not when the lease lapses.
        Queue.requests = {"request-1": [ALICE]}
        Queue.calls = []
        real = erase.erase
        erase.erase = lambda *args: (1, {"people": 1})
        check("a run that leaves someone in the files fails", erase.main(), 1)
        check(
            "and does not say it is done, but gives its claim back",
            [path for path, _ in Queue.calls],
            ["/_plovent/erase/claim", "/_plovent/erase/ids", "/_plovent/erase/release"],
        )
        check("the claim it was given", Queue.calls[-1][1], {"batch": "batch-1"})

        # Nor does one that fails part way, as the run that assumed a table the
        # deployment never made did: it says so, and gives its claim back.
        def broken(*args):
            raise RuntimeError("Table or view not found: r2.ns.person_distinct_ids")

        erase.erase = broken
        Queue.calls = []
        try:
            erase.main()
            failed = False
        except RuntimeError:
            failed = True
        check("a run that fails part way says so", failed, True)
        check(
            "and gives its claim back",
            [path for path, _ in Queue.calls],
            ["/_plovent/erase/claim", "/_plovent/erase/ids", "/_plovent/erase/release"],
        )
        erase.erase = real

        # Nor one handed fewer ids than the queue claimed: told it was done,
        # the queue would forget those it never handed over.
        def untouched(*args):
            raise AssertionError("Spark was started for a run that has to stop first")

        erase.session = untouched
        Queue.requests = {"request-1": crowd}
        Queue.calls = []
        Queue.short = True
        check("a run handed fewer ids than claimed fails", erase.main(), 3)
        check(
            "before erasing anyone, without saying it is done, its claim given back",
            [path for path, _ in Queue.calls],
            ["/_plovent/erase/claim", "/_plovent/erase/ids", "/_plovent/erase/release"],
        )
        Queue.short = False

        # Anything but a person id is refused first.
        erase.session = untouched
        sys.argv = [
            "erase.py",
            "--account",
            "a",
            "--bucket",
            "b",
            "--token-file",
            str(token_file),
            "--namespace",
            NS,
            "--person-id",
            "x') OR ('1' = '1",
        ]
        check("refuses what is not a person id, before touching a table", erase.main(), 2)
        server.shutdown()
        spark.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
