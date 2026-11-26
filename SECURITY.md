# Security

## Reporting a vulnerability

Report it privately, through GitHub: on the repository's **Security** tab,
**Report a vulnerability**
(<https://github.com/plovent/plovent/security/advisories/new>). Please don't
open a public issue for it.

Say what you found, where (a file, an endpoint, a package and its version),
and how to reproduce it. We answer within a few days, tell you what we will do
about it, and credit you in the advisory unless you would rather not be named.

## What is covered

- The deployment: the Workers under `apps/`, and the packages they are built
  from.
- The packages a site installs: `@plovent/browser`, `@plovent/vite`,
  `@plovent/astro`, `@plovent/worker` and `@plovent/openfeature`.
- The website and its installer at plovent.com.

A deployment runs in its owner's Cloudflare account, so a fix reaches it when
its owner updates it. An advisory says which release holds the fix.

## Versions

Plovent is in beta: fixes go into the latest release only.
