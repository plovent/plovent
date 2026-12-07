# Licensing: what and why

_Decided 2026-09-18. Recorded here so the reasoning survives the decision._

## The structure

| Path                  | License                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Everything by default | **Apache-2.0** ([LICENSE](LICENSE))                                                                                |
| `commercial/`         | **Proprietary** ([commercial/LICENSE](commercial/LICENSE)) — free for development and testing, paid for production |
| Contributions         | Apache-2.0, plus a [CLA](CLA.md)                                                                                   |

The copyright holder and licensor is Principle Stash Inc. (decided 2026-12-07; the
files named an individual until then). Each release an installer reads carries the
licence and the notices beside its files (`LICENSE`, `NOTICE`, and `license` in
`release.json`), and so does each package on npm.

## The boundary rule

> **Everything you need to run Plovent for yourself is Apache-2.0.
> Only what exists to run it as a service _for other people_ is commercial.**

Apply the rule by asking whether a self-deployer would miss it. Ingest, the
storage schema, person resolution, the query layer, the decision loop and the
lift dashboard — a self-deployer needs all of those, so all of them are Apache.
A multi-tenant token registry, per-project billing and quota enforcement exist
only to charge strangers, so they live in `commercial/`. Serving your own
several sites from one deployment is not that: `StaticProjectRegistry`, which
reads them from `PROJECTS`, has no billing and no strangers in it, so it is
Apache-2.0 in `packages/adapters` (API.md §3.2).

The test this has to keep passing: **a self-deployed Plovent is a complete
product, not a trial.** If a feature is withheld to force an upgrade, the
boundary has been drawn in the wrong place.

One clarification, because it comes up immediately: the generic adapters that a
hosted service happens to need — `KVTenantResolver`, `AnalyticsEngineMeter` —
stay Apache-2.0 in `packages/adapters`. They are building blocks, useful to
anyone running several of their own projects. What is commercial is the
_composition_ that resolves strangers' tokens, enforces their quotas and bills
them. So `packages/` is uniformly Apache; `commercial/` holds compositions.

## Why not AGPL

The obvious choice for an open-source product with a hosted tier. We rejected
it.

AGPL only compels publication of _modifications_ by people running a network
service. It does nothing about someone running an unmodified copy: Plausible
moved to open core after hosts resold its AGPL code under Plausible's own name
and logo, which is a matter for trademark, not the licence.

Two further reasons specific to this project:

- **It deters installs.** Plenty of companies have blanket policies against
  AGPL.
- **§13 fits this product badly.** The obligation runs to "users interacting with
  it remotely through a computer network," and our ingest endpoint is touched by
  _every visitor to the customer's website_. An unmodified deploy owes nothing,
  so it is survivable — but it is exactly the ambiguity that makes a legal team
  veto self-deploying.

## Why Apache-2.0 rather than MIT

PostHog uses MIT. Apache-2.0 is the same permission in practice, plus an
**explicit patent grant and retaliation clause** (§3). In a category where
Adobe, Salesforce, Optimizely and Datadog all hold personalization and
experimentation patents, taking an express patent license from every contributor
— and offering one to every user — is worth the slightly longer file.

## Why a CLA

Almost independent of which license we picked.

- **Relicensing is one-way.** Owning the copyright means we can move to stricter
  terms, or dual-license for an enterprise that cannot accept Apache-2.0, later.
  Without a CLA, one unreachable contributor freezes licensing permanently.
- **Diligence.** Unclear ownership across contributors is a real problem for
  any partner, investor or customer that audits the code.

The cost is contributor friction, and it is real.

## Using PostHog's code

This section used to say Plovent was a clean-room implementation that
never drew on PostHog's server code. That was wrong: the wire-format research it
was built from quoted PostHog's server source directly. It is corrected here.

The accurate position:

- **PostHog's repository is MIT-licensed everywhere outside `ee/`.** Reading it,
  porting from it and copying from it are all permitted, provided the MIT
  copyright notice travels with anything substantial that is copied.
- **So we use it deliberately, and credit it.** Where PostHog has already solved
  a compatibility problem — how SDK payloads are decoded, how persons are
  identified and merged — matching their behaviour exactly is the product. Ported
  logic carries a comment naming the upstream file, and `NOTICE` lists every
  upstream project we draw on.
- **Their SDK compliance harness (MIT) and SDK adapters (Apache-2.0) are used
  directly** to record real SDK traffic and test Plovent against PostHog's
  own contracts. See `conformance/`.
- **Their person-state tests (MIT) are ported** scenario by scenario, with the
  same fixtures, and run against Plovent's person layer. See
  `packages/person/src/posthog-person-state.test.ts`.
- **`ee/` is proprietary and off limits.** Its licence forbids copying without a
  PostHog Enterprise licence. None of its code has been read or used — only its
  licence file, to establish these terms — and reference clones are made with it
  excluded.

It is still not derived from Hogflare, which at time of writing carries **no
license at all** and therefore cannot legally be copied or forked by anyone.

## References for the expanded roadmap

_Added 2026-10-07. This records reference boundaries; it changes no project license._

The Vite and attribution work can study PostHog's Rollup plugin,
Sentry's JavaScript bundler plugins and Datadog's build plugins, each checked as
MIT. Check the exact version/component before reusing code and retain required
notices. A permissively licensed SDK or plugin says nothing about the license
of its vendor's server.

Sentry's current server uses FSL-1.1-Apache-2.0, with competing-use restrictions
before the release converts to Apache-2.0 after two years. Dub's core is AGPLv3
with designated enterprise code under separate commercial terms. AGPL is true
open source but not permissive reuse into this project's Apache core. Kutt and
Shlink are MIT link-shortener references; Sink is AGPLv3. None was verified as a
permissive implementation of Dub's entire affiliate suite.

External APIs also have data-use terms. Exa's standard terms restrict certain
competitive uses and resale; a stored derivative SEO catalogue needs suitable
permission. Radar's public API data uses CC BY-NC 4.0, so a commercial Plovent
integration needs appropriate rights. These findings establish work to resolve,
not a determination that a specific negotiated use is prohibited.

## Caveat

None of this has been reviewed by a lawyer.
