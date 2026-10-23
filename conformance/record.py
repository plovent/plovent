# /// script
# requires-python = "==3.12.12"
# dependencies = [
#   "posthog-sdk-test-harness @ git+https://github.com/PostHog/posthog-sdk-test-harness@e32f08bd30fab57ce543da5808a668d0fda697b0",
# ]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Records the exact bytes a real PostHog SDK puts on the wire, under PostHog's
own compliance contracts, so plovent can replay them.

PostHog's SDK test harness (MIT, (c) PostHog Inc.) drives an SDK through an
adapter against a mock server, and the mock keeps every request it receives —
raw body, headers, path and query — and the response it gave. It then throws
them away. This driver runs the harness unchanged and keeps them: it wraps the
mock's `record_request` so each request is tagged with the contract test that
produced it, runs the tests one at a time so that tagging is unambiguous, and
writes the lot to `conformance/corpus/<sdk>@<version>.<protocol>.json`.

Nothing here judges the SDK. The harness's own pass/fail is recorded next to
each test, because a request from a failing test is not a request plovent
should be required to accept. Tests that do not run are recorded too, as
skipped, with the reason: either the adapter lacks a capability the test
requires — which the harness itself filters on — or the test configures the
SDK in a way the SDK has no option for (`--skip-if-init`).

Usage (with an adapter already listening, see conformance/README.md):

    uv run conformance/record.py --adapter-url http://localhost:8080 \
        --sdk-type server --expect-sdk posthog-node --suite capture_v1

Normally run through conformance/record.sh, which starts each adapter itself.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import gzip
import json
import os
import subprocess
import sys
import threading
import zlib
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from posthog_test_harness.contract import ContractExecutor
from posthog_test_harness.mock_server.server import MockServer
from posthog_test_harness.mock_server.state import MockServerState
from posthog_test_harness.sdk_adapter.client import SDKAdapterClient
from posthog_test_harness.tests.context import TestContext
from posthog_test_harness.tests.runner import run_all_suites
from posthog_test_harness.tests.suites.contract_suite import ContractTestSuite
from posthog_test_harness.types import TestResult

HARNESS_REPO = "https://github.com/PostHog/posthog-sdk-test-harness"
HARNESS_COMMIT = "e32f08bd30fab57ce543da5808a668d0fda697b0"

# Headers that describe the connection, not the request. Replaying them would
# be wrong (content-length is recomputed) or meaningless (host, the harness's
# test id).
DROP_HEADERS = {"host", "content-length", "connection", "x-test-id", "accept-encoding"}

# The contracts are data files in the harness repository, not part of its
# installed package, and the harness resolves them from the working directory.
# So it runs from a checkout of the exact pinned commit, fetched once.
CHECKOUT = Path(__file__).parent / ".harness"


def _ensure_checkout() -> Path:
    head = CHECKOUT / ".git" / "HEAD"
    if head.exists():
        current = subprocess.run(
            ["git", "-C", str(CHECKOUT), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        if current == HARNESS_COMMIT:
            return CHECKOUT
    CHECKOUT.mkdir(parents=True, exist_ok=True)
    git = lambda *args, check=True: subprocess.run(
        ["git", *args], cwd=CHECKOUT, check=check, capture_output=True
    )
    git("init", "-q")
    git("remote", "remove", "origin", check=False)  # absent on a fresh checkout
    git("remote", "add", "origin", HARNESS_REPO)
    git("fetch", "-q", "--depth", "1", "origin", HARNESS_COMMIT)
    # Forced: the checkout is only ever the pinned commit, and a tool run in it
    # may change it — uv once rewrote 1.6.0's `uv.lock`, whose own version was
    # stale — which an unforced checkout refuses to overwrite.
    git("checkout", "-q", "--force", "--detach", "FETCH_HEAD")
    return CHECKOUT


_current_test: dict[str, str | None] = {"name": None}
_recorded: list[tuple[str | None, Any]] = []
_results: dict[str, dict[str, Any]] = {}


def _inexpressible_init(test_def: dict[str, Any], skip_if_init: dict[str, str]) -> str | None:
    """The reason to skip a test whose init asks for an option the SDK lacks."""
    for step in test_def.get("steps", []):
        if step.get("action") != "init":
            continue
        params = step.get("params") or {}
        for param, reason in skip_if_init.items():
            # A default value asks for nothing the SDK does not already do.
            if params.get(param) not in (None, False):
                return f"init sets {param}: {reason}"
    return None


def _install_hooks(skip_if_init: dict[str, str]) -> None:
    """Wrap the harness at two seams. Neither changes what it does."""

    original_record = MockServerState.record_request

    # Harness 1.7.0 added a keyword-only `response_override`, which the mock
    # always passes: take whatever it passes, and pass it on.
    def record_request(self, *args, **kwargs):  # type: ignore[no-untyped-def]
        recorded = original_record(self, *args, **kwargs)
        body_raw = args[4] if len(args) > 4 else kwargs["body_raw"]
        # The mock only gunzips when a Content-Encoding header says so. posthog-js
        # sends gzip labelled text/plain with no such header, so the mock cannot
        # read that traffic and every assertion on it fails. PostHog's real
        # capture server does not trust the header either: it sniffs the magic
        # bytes (has_gzip_magic_header, rust/capture/src/payload/
        # decompression.rs). Do the same here. This changes what the mock parses,
        # never what it recorded: body_raw is untouched. Capture V1 clients
        # always label gzip, so for them this never fires.
        if recorded.parsed_events is None and body_raw[:2] == b"\x1f\x8b":
            try:
                text = gzip.decompress(body_raw).decode("utf-8")
                recorded.body_decompressed = text
                recorded.parsed_events = self._parse_events(text)
            except (OSError, EOFError, ValueError, zlib.error):
                # Not gzip after all, or not events: the mock's own parse stands.
                pass
        _recorded.append((_current_test["name"], recorded))
        return recorded

    MockServerState.record_request = record_request  # type: ignore[method-assign]

    original_run = ContractTestSuite._run_contract_test

    async def run_contract_test(self, test_name, test_def, ctx):  # type: ignore[no-untyped-def]
        name = f"{self.name}/{test_name}"
        entry = {
            "description": test_def.get("description"),
            # The contract's own steps, assertions included, so Plovent's
            # replay can check PostHog's expectations against what *it* stored.
            "steps": test_def.get("steps", []),
        }
        reason = _inexpressible_init(test_def, skip_if_init)
        if reason:
            _results[name] = {"passed": None, "skipped": True, "message": reason, **entry}
            # Not run, so neither a pass nor a failure in the harness's tally.
            return TestResult(
                name=test_name, passed=True, duration_ms=0, message=f"skipped: {reason}"
            )
        _current_test["name"] = name
        try:
            result = await original_run(self, test_name, test_def, ctx)
        finally:
            _current_test["name"] = None
        _results[name] = {
            "passed": result.passed,
            "skipped": False,
            "message": result.message,
            **entry,
        }
        return result

    ContractTestSuite._run_contract_test = run_contract_test  # type: ignore[method-assign]


def _record_capability_skips(suites: list[str], capabilities: list[str]) -> None:
    """Every test the harness left out for a capability the adapter lacks."""
    have = set(capabilities)
    for suite_name, suite_def in ContractExecutor().get_test_suites().items():
        if suites and suite_name not in suites:
            continue
        suite_requires = suite_def.get("requires")
        for category_name, category in suite_def.get("categories", {}).items():
            for test_def in category.get("tests", []):
                name = f"{suite_name}/{category_name}.{test_def['name']}"
                if name in _results:
                    continue
                requires = test_def.get("requires") or suite_requires
                needed = [requires] if isinstance(requires, str) else list(requires or [])
                missing = [r for r in needed if r not in have]
                if not missing:
                    continue
                _results[name] = {
                    "passed": None,
                    "skipped": True,
                    "message": f"requires {', '.join(missing)}, which the adapter does not advertise",
                    "description": test_def.get("description"),
                    "steps": test_def.get("steps", []),
                }


def _serialize(request: Any) -> dict[str, Any]:
    return {
        "received_at_ms": request.timestamp_ms,
        "method": request.method,
        "path": request.path,
        "query": dict(request.query_params),
        "headers": {
            k: v for k, v in sorted(request.headers.items()) if k.lower() not in DROP_HEADERS
        },
        # The exact bytes, gzip and all. This is the point of the corpus.
        "body_base64": base64.b64encode(request.body_raw).decode("ascii"),
        # What PostHog's own mock made of it — a second opinion to diff against.
        # Null where the mock could not decode it.
        "mock_parsed_events": request.parsed_events,
        # And what the mock answered, which is what the SDK acted on: under
        # Capture V1 that is a result per event, and it decides what is retried.
        "mock_response_status": request.response_status,
        "mock_response_headers": dict(request.response_headers or {}),
        "mock_response_body": request.response_body,
    }


async def _record(
    adapter_url: str,
    mock_port: int,
    sdk_type: str,
    suites: list[str],
    expect_sdk: str,
    fidelity: str,
    protocol: str,
) -> dict[str, Any]:
    state = MockServerState()
    server = MockServer(state)
    threading.Thread(
        target=lambda: server.run(host="0.0.0.0", port=mock_port, debug=False), daemon=True
    ).start()
    await asyncio.sleep(0.5)

    adapter = SDKAdapterClient(adapter_url)
    health = await adapter.wait_for_health(timeout_seconds=30)
    if health.sdk_name != expect_sdk:
        # Whatever answered on that port is not the SDK we meant to record —
        # typically an adapter left running from an earlier recording. Writing
        # its traffic under the wrong name would poison the corpus.
        sys.exit(
            f"Adapter at {adapter_url} is {health.sdk_name}, expected {expect_sdk}. Refusing to record."
        )
    print(f"Recording {health.sdk_name} {health.sdk_version} ({sdk_type})", file=sys.stderr)

    ctx = TestContext(
        sdk_adapter=adapter, mock_server=state, mock_server_url=f"http://localhost:{mock_port}"
    )
    # Sequential on purpose: one test in flight is what makes each recorded
    # request attributable to exactly one contract test.
    await run_all_suites(
        ctx,
        suite_names=suites or None,
        sdk_type=sdk_type,
        concurrency=1,
        supports_parallel=False,
        capabilities=health.capabilities,
    )
    _record_capability_skips(suites, health.capabilities or [])

    tests: dict[str, dict[str, Any]] = {}
    for name, result in _results.items():
        tests[name] = {**result, "requests": []}
    for name, request in _recorded:
        key = name or "(outside any test)"
        tests.setdefault(
            key,
            {
                "passed": None,
                "skipped": False,
                "message": None,
                "description": None,
                "steps": [],
                "requests": [],
            },
        )
        tests[key]["requests"].append(_serialize(request))

    return {
        "sdk": {
            "name": health.sdk_name,
            "version": health.sdk_version,
            "type": sdk_type,
            "capabilities": health.capabilities,
        },
        # Which capture protocol the recording is of.
        "protocol": protocol,
        # How far these bytes can be trusted as the SDK's own. See README.
        "fidelity": fidelity,
        "harness": {
            "repo": HARNESS_REPO,
            "commit": HARNESS_COMMIT,
            "license": "MIT, (c) PostHog Inc.",
        },
        "recorded_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "summary": {
            "passed": sum(1 for t in _results.values() if t["passed"] is True),
            "failed": sum(1 for t in _results.values() if t["passed"] is False),
            "skipped": sum(1 for t in _results.values() if t["skipped"]),
        },
        "tests": dict(sorted(tests.items())),
    }


def _reason(value: str) -> tuple[str, str]:
    param, sep, reason = value.partition("=")
    if not sep or not param or not reason:
        raise argparse.ArgumentTypeError("expected PARAM=REASON")
    return param, reason


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--adapter-url", required=True)
    parser.add_argument("--sdk-type", choices=["client", "server"], required=True)
    parser.add_argument(
        "--expect-sdk", required=True, help="SDK name the adapter must report, e.g. posthog-node"
    )
    parser.add_argument(
        "--fidelity",
        choices=["wire", "event-shape"],
        required=True,
        help="wire: the SDK's own transport sent these bytes. "
        "event-shape: the SDK built the events but the adapter sent them.",
    )
    parser.add_argument(
        "--protocol", default="v1", help="Capture protocol recorded; names the corpus file"
    )
    parser.add_argument("--mock-port", type=int, default=8081)
    parser.add_argument("--suite", action="append", default=[], help="Limit to these suites")
    parser.add_argument(
        "--skip-if-init",
        action="append",
        default=[],
        type=_reason,
        metavar="PARAM=REASON",
        help="Skip, with this reason, any test whose init sets PARAM: the SDK has no option for it",
    )
    parser.add_argument("--out", type=Path, default=Path(__file__).parent / "corpus")
    args = parser.parse_args()

    out = args.out.resolve()
    os.chdir(_ensure_checkout())
    _install_hooks(dict(args.skip_if_init))
    corpus = asyncio.run(
        _record(
            args.adapter_url,
            args.mock_port,
            args.sdk_type,
            args.suite,
            args.expect_sdk,
            args.fidelity,
            args.protocol,
        )
    )

    out.mkdir(parents=True, exist_ok=True)
    path = out / f"{corpus['sdk']['name']}@{corpus['sdk']['version']}.{corpus['protocol']}.json"
    path.write_text(json.dumps(corpus, indent=2, sort_keys=False) + "\n")

    requests = sum(len(t["requests"]) for t in corpus["tests"].values())
    summary = corpus["summary"]
    print(
        f"Wrote {path} — {len(corpus['tests'])} tests, {requests} requests, harness {summary['passed']} passed / "
        f"{summary['failed']} failed / {summary['skipped']} skipped",
        file=sys.stderr,
    )


if __name__ == "__main__":
    main()
