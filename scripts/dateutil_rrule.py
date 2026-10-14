# /// script
# requires-python = ">=3.12"
# dependencies = ["python-dateutil==2.9.0.post0", "tzdata"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Recurrence rules as dateutil 2.9 runs them, PostHog's pin, for the tests of
plovent's port of the part of them PostHog's subscriptions use
(`packages/library/src/rrule.ts`): a reader that is not that code, and the
library PostHog schedules its subscriptions with.

    echo '{"cases": [...]}' | uv run --quiet scripts/dateutil_rrule.py

A JSON request on stdin, a JSON answer on stdout. Each case is a schedule as
PostHog's model keeps one — `frequency`, `interval`, `count`, `byweekday`
(names), `bysetpos`, `start` and `until` (ISO 8601 with an offset) — and the
zone it runs in (`zone`, an IANA name: the start is made a wall time there,
as plovent runs a project's schedules), built as PostHog's `_build_rrule`
builds it: the position only for a monthly rule with weekdays. Asked of it:

- `take`: its first occurrences, at most this many;
- `after`: instants, each answered with `rrule.after(dt, inc=False)`;
- `now`, and `from` where given: PostHog's `_compute_next_delivery_date` at
  that now, its "never schedule into the past" 15 minutes included.

Instants come back as epoch milliseconds, null for none; a rule dateutil
refuses comes back as its error.
"""

import itertools
import json
import sys
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from dateutil.rrule import DAILY, FR, MO, MONTHLY, SA, SU, TH, TU, WE, WEEKLY, YEARLY, rrule

FREQUENCIES = {"daily": DAILY, "weekly": WEEKLY, "monthly": MONTHLY, "yearly": YEARLY}
WEEKDAYS = {
    "monday": MO,
    "tuesday": TU,
    "wednesday": WE,
    "thursday": TH,
    "friday": FR,
    "saturday": SA,
    "sunday": SU,
}


def instant(text):
    return None if text is None else datetime.fromisoformat(text)


def ms(value):
    return None if value is None else round(value.timestamp() * 1000)


def build(case):
    """PostHog's `Subscription._build_rrule`, the start made a wall time in the case's zone."""
    zone = ZoneInfo(case.get("zone") or "UTC")
    start = instant(case["start"]).astimezone(zone)
    byweekday = case.get("byweekday")
    frequency = case["frequency"]
    return start, rrule(
        freq=FREQUENCIES[frequency],
        count=case.get("count"),
        interval=case.get("interval") or 1,
        dtstart=start,
        until=instant(case.get("until")),
        bysetpos=case.get("bysetpos") if byweekday and frequency == "monthly" else None,
        byweekday={WEEKDAYS[day] for day in byweekday} if byweekday else None,
    )


def next_delivery(case, start, rule):
    """PostHog's `Subscription._compute_next_delivery_date`, at the case's `now`."""
    interval = case.get("interval") or 1
    byweekday = case.get("byweekday")
    if (
        case["frequency"] == "daily"
        and interval % 7 == 0
        and byweekday
        and start.strftime("%A").lower() not in byweekday
    ):
        return None
    now = instant(case["now"]) + timedelta(minutes=15)
    after = instant(case.get("from"))
    return rule.after(dt=max(after or now, now), inc=False)


def answer(case):
    try:
        start, rule = build(case)
        out = {
            "occurrences": [ms(value) for value in itertools.islice(rule, case.get("take", 0))],
            "after": [ms(rule.after(instant(at), inc=False)) for at in case.get("after", [])],
        }
        if case.get("now") is not None:
            out["next"] = ms(next_delivery(case, start, rule))
        return out
    except (ValueError, KeyError) as error:
        return {"error": f"{type(error).__name__}: {error}"}


def main():
    request = json.load(sys.stdin)
    json.dump({"results": [answer(case) for case in request["cases"]]}, sys.stdout)


if __name__ == "__main__":
    main()
