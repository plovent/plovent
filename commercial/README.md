# commercial/

**This directory is not Apache-2.0.** See [LICENSE](LICENSE).

It holds the parts of plovent that exist to operate the software as a
service _for other people_: the multi-tenant control plane, usage metering and
billing, and metered AI features.

It deliberately holds nothing you need to run plovent for yourself. The
ingest pipeline, storage schema, person resolution, query layer and decision
loop are all Apache-2.0 under `packages/` and `apps/`. A self-deployed
plovent is a complete product, not a trial — see
[LICENSING.md](../LICENSING.md) for the boundary rule and why it is drawn here.

You may read, build, modify and test everything here freely. Production use
needs a commercial agreement.

## Contents

| Path           | What                                                                                 |
| -------------- | ------------------------------------------------------------------------------------ |
| `edge-hosted/` | Multi-tenant ingest Worker: token registry lookup, quota enforcement, usage metering |

The generic adapters it composes — `KVTenantResolver`, `AnalyticsEngineMeter`,
`PipelinesSink` — stay Apache-2.0 in `packages/adapters`. They are building
blocks useful to anyone; only the composition that serves and bills strangers
lives here.
