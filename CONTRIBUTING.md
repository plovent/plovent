# Contributing

Thank you for wanting to. A bug report with a way to reproduce it is as
welcome as a pull request.

## Before a pull request

- **Open an issue first** for anything larger than a fix, so the approach is
  agreed before the work. [ROADMAP.md](ROADMAP.md) says what a deployment does
  by default, what is parked and what follows; a change outside it may wait.
- **The agreement.** We ask every contributor to agree to [CLA.md](CLA.md)
  before a first pull request is merged. You keep the copyright in what you
  contribute. [LICENSING.md](LICENSING.md) explains the licence's structure.
- **A vulnerability** goes through [SECURITY.md](SECURITY.md), not an issue.

## Setting up

The repository pins its tools: Node in `package.json`'s `devEngines`, pnpm in
`packageManager`. The full check also needs the DuckDB CLI, uv and Java 17 or
later, which `pnpm verify` names if one is missing.

```sh
pnpm install
pnpm verify      # everything a change must pass
```

Faster, while working:

```sh
pnpm test                    # every TypeScript test
pnpm exec vitest run <file>  # one file
pnpm check                   # lint, format, imports, docs' links
```

Nothing here needs a Cloudflare account. To run a deployment of your own, see
[Deploy your own](README.md#deploy-your-own).

## What a change needs

- **Tests with it.** Behaviour that matches PostHog's is checked against
  PostHog's own code and tests, and what its SDKs are promised is
  [COMPATIBILITY.md](COMPATIBILITY.md), from recordings of the SDKs themselves.
- **The docs with it.** [API.md](API.md), [ARCHITECTURE.md](ARCHITECTURE.md)
  and the site's docs (`apps/site/content/docs`) say what the code does: a
  change to one is a change to the other, in the same pull request.
- **`pnpm verify` passing.** Lint and format are oxlint and oxfmt, ruff for
  Python; Markdown is not auto-formatted.
- **A commit message that says what now holds**, in plain sentences, with what
  was run to check it.
