# /// script
# requires-python = "==3.12.12"
# dependencies = [
#   "posthog==7.62.0",
# ]
#
# [tool.uv]
# exclude-newer = "7 days"
# # The SDK under test, as adapter.py beside this pins it: exempt it by name.
# exclude-newer-package = { posthog = false }
# ///
#
# posthog-python's `Prompts` fetching prompts from plovent (API.md §5.42),
# each call one step of the scenario conformance/record-prompts.ts serves and
# records: the SDK's own client and transport, pointed at plovent's `/posthog`
# with a plovent token in its personal-key slot. Part of plovent (Apache-2.0);
# posthog-python is MIT, (c) 2023 PostHog (part of Hiberly Inc); see NOTICE.
#
#   HOST=... CONTROL=... PROJECT_TOKEN=... READER=... NOSCOPE=... uv run python/prompts.py
#
# Before each step it names the step to CONTROL, so the recorder files each
# request under it; then it prints {"step", "outcome"}, a line a step: what
# the SDK answered, or the error it raised. The steps are node/prompts.js's.
"""posthog-python's Prompts, driven step by step against plovent."""

import json
import logging
import os
import urllib.request

from posthog.ai.prompts import Prompts
from posthog.version import VERSION

HOST = os.environ["HOST"]
CONTROL = os.environ["CONTROL"]
PROJECT_TOKEN = os.environ["PROJECT_TOKEN"]
READER = os.environ["READER"]
NOSCOPE = os.environ["NOSCOPE"]

# The SDK only warns where these are noted; the outcomes are what is recorded.
logging.getLogger("posthog").setLevel(logging.CRITICAL)


def client(personal_api_key, project_api_key=PROJECT_TOKEN):
    """A client as an application makes one: a personal key, the project's token, and the host."""
    return Prompts(personal_api_key=personal_api_key, project_api_key=project_api_key, host=HOST)


def described(result):
    """What a result says, the same fields from each SDK."""
    return {
        "source": result.source,
        "prompt": result.prompt,
        "name": result.name,
        "version": result.version,
        "label": result.label,
        "config": result.config,
    }


def step(name, call):
    urllib.request.urlopen(f"{CONTROL}/_step/{name}").read()
    try:
        outcome = {"ok": True, "result": call()}
    except Exception as error:  # noqa: BLE001 - every error is an outcome to record
        outcome = {"ok": False, "error": str(error)}
    print(json.dumps({"step": name, "outcome": outcome}), flush=True)


def main():
    print(json.dumps({"sdk": {"name": "posthog-python", "version": VERSION}}), flush=True)
    prompts = client(READER)

    def one(name, **options):
        return described(prompts.get(name, with_metadata=True, **options))

    def every(**options):
        return {
            key: described(result) for key, result in sorted(prompts.get_all(**options).items())
        }

    step("get_latest", lambda: one("support-system-prompt"))
    step("get_cached", lambda: one("support-system-prompt"))
    step("get_version", lambda: one("support-system-prompt", version=1))
    step("get_label", lambda: one("support-system-prompt", label="production"))
    step("get_json_prompt", lambda: one("chat-messages"))
    step("get_with_references", lambda: one("agent"))
    step("get_missing", lambda: one("missing-prompt"))
    step(
        "get_missing_with_fallback",
        lambda: one("missing-prompt", fallback="You are a helpful assistant."),
    )
    step("get_missing_version", lambda: one("support-system-prompt", version=9))
    step("get_missing_label", lambda: one("support-system-prompt", label="canary"))
    step("get_all", lambda: every())
    step("get_all_label", lambda: every(label="production"))
    step(
        "access_denied",
        lambda: described(client(NOSCOPE).get("support-system-prompt", with_metadata=True)),
    )
    step(
        "authentication_failed",
        lambda: described(
            client("prc_not_issued_here").get("support-system-prompt", with_metadata=True)
        ),
    )
    step(
        "wrong_project",
        lambda: described(
            client(READER, "phc_another_project").get("support-system-prompt", with_metadata=True)
        ),
    )


if __name__ == "__main__":
    main()
