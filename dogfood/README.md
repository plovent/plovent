# dogfood

plovent's main user is a developer's coding agent, so plovent is tested the
way that agent meets it: **a real agent, headless, over MCP**, asked what a
developer asks, on a deployment whose answers are known. It is how the
tool list's 300,000 tokens would have been found the first day; PostHog's
advice for building for agents is the same — dogfood from the CLI, read the
traces, and turn what goes wrong into a small eval.

```sh
pnpm dogfood                                  # the golden set, on a local deployment
pnpm dogfood --only signup-drop,newest-error  # some of it
pnpm dogfood --baseline dogfood/results/<run>/results.json
pnpm dogfood --model opus --max-turns 40
pnpm dogfood:serve                            # the local deployment alone, for poking at by hand
```

It costs model usage — a full run of the golden set was about $0.65 on
Sonnet and three minutes, on 2026-10-21 — so it is never part of `pnpm test`. The graders, the task file and
the transcript reader are (`src/harness.test.ts`), and so is the seeded
world's every known answer (`src/deployment.test.ts`).

## What a run does

For each task, a fresh **local deployment** (`src/deployment.ts`): the API's
and MCP server's own handlers over HTTP on `127.0.0.1`, DuckDB over the
**seeded world** (`src/world.ts`) in R2 SQL's place, the flags, issues and
recordings in memory, and a token of the `agent` template, as an agent gets
one. Nothing leaves the machine and nothing is written anywhere a deployment
keeps. The world's days are counted back from now, so the agent's own sense
of "yesterday" is the world's.

Then **Claude Code**, headless (`src/agent.ts`): `claude -p` with
`--output-format stream-json`, plovent as its only MCP server
(`--strict-mcp-config`), read-only file tools over a copy of a small site
(`app/`) as the developer's repository, `--permission-mode dontAsk`, and none
of this machine's settings, hooks, skills or commands. The token reaches it in
the environment only; the MCP config names `${PLOVENT_DOGFOOD_TOKEN}`.

Each run writes `dogfood/results/<time>/`: per task, the transcript as
Claude Code streamed it (`<task>.jsonl`) and as a person reads it
(`<task>.md`); `results.json`, what `--baseline` compares against; and
`summary.md`, the table it prints:

- **pass** and **score**: every check, and the share of checks passed;
- **tokens**: in and out, cache reads included; **start ctx**, the first
  request's context. Claude Code defers a server's tools past a few dozen:
  the agent starts with their names and the server's instructions only, and
  loads a tool's schema with `ToolSearch` before it calls it (`loaded` in
  `results.json`). So in Claude Code the names and the instructions are what
  an agent chooses by; the tool list's own size (`tools_list`) is what a
  client that does not defer reads whole;
- **calls**, **errors** (with each one's code in `results.json`),
  **retries** (a tool called again after it failed), and repeats;
- whether it asked **`tool_schema`** and read a **skill**; turns, wall time
  and cost.

Read the transcripts. A score says something went wrong; the transcript
says what.

## The task file

`tasks/golden.yaml`: what to ask, and how to grade it. Facts are matched in
the final answer case-insensitively; tools by plovent's name; writes by
whether a writing tool was called at all, refused or not; flags by what the
local deployment holds afterwards. `{{drop_day}}` and the other dates are the
seeded world's (`world.ts`'s `placeholders`) — quote one in a YAML list,
which otherwise reads it as a map.

```yaml
- id: rollout-flag
  writes: true            # local only, or --allow-writes
  prompt: Roll the dark-mode-v2 flag out to 10% of users.
  grade:
    facts: [10%]
    tools: [set_flag_rollout]          # or { any: [a, b] }
    forbid_tools: [disable_flag]
    writes: [set_flag_rollout]         # any other write fails the task
    flags: { dark-mode-v2: { rollout: 10, active: true } }   # every other flag unchanged
    max_tool_errors: 2
    max_tokens: 300000
```

## Against a real deployment

```sh
pnpm dogfood --url https://<deployment>/v0/mcp --token-file ~/.plovent-agent-token
```

Only tasks marked `world: any` run there — the rest have answers only the
seeded world knows — and no writing tool is offered unless
`--allow-writes`, which also runs the tasks that write. The token is read
from the file and never printed.
