# PostHog's Rules v2 contract, as vendored

Part of PostHog's Feature Flag Rules v2 contract, from its SDK test harness,
vendored so that `packages/flags` and `packages/edge` are held to it on any
checkout (FLAGS.md §6):

| File | What it holds | Tested by |
| --- | --- | --- |
| `corpus/hash_sha1_60_v1.json` | The flag hash: 11 vectors, 8 thresholds, 8 variant boundaries, 5 seed parity rows | `packages/flags/src/corpus.test.ts` |
| `corpus/v2_boolean_evaluation.json` | Person boolean evaluation: 135 cases in 8 families | the same |
| `corpus/v2_value_evaluation.json` | Person string, number and object evaluation: 49 cases in 3 families, each success with its rendering before v3 | the same; the rendering, `packages/edge/test/flags.test.ts` |
| `fixtures/config/valid/`, `invalid/` | 8 configs the schema accepts, 32 it refuses | `packages/flags/src/corpus.test.ts` |
| `schemas/flags_response_v3.schema.json`, `schemas/flags_response_v3_presence.schema.json` | The `/flags?v=3` producer schema, and the presence matrix as a schema | `packages/edge/test/flags.test.ts` |
| `rules/response_presence.json` | Which of the deciding rule's fields each reason carries | kept beside the schema it is written into |
| `fixtures/wire/responses.json` | 150 v3 responses, 25 valid and 125 not, that the checks above must agree with | `packages/edge/test/flags.test.ts` |
| `schemas/definitions_v2.schema.json`, `schemas/definitions_entry.schema.json`, `schemas/config.schema.json` | The `/flags/definitions?v=2` feed, its entries, and the config each carries | `packages/flags/src/feed.test.ts` |
| `fixtures/wire/definitions.json`, `fixtures/wire/definitions_feed.json` | 23 entries and 9 feeds that the feed checks must agree with | `packages/flags/src/feed.test.ts` |

- **Source:** https://github.com/PostHog/posthog-sdk-test-harness at
  `e32f08bd30fab57ce543da5808a668d0fda697b0` (harness 1.13.1, 2026-10-01),
  under `contracts/feature_flag_rules_v2/`: the harness `conformance/record.py`
  pins.
- **Versions:** contract package 2.3.1: config schema 1.0.0, registry 2.0.0,
  hash corpus 1.1.0, person boolean corpus 1.0.0, typed value corpus 1.0.0,
  the v3 response schema 1.0.1, the other wire schemas and fixtures 1.0.0.
  2.3.0 added the typed value corpus; 2.3.1 lets a v3 record's
  `metadata.variant_key` be any string, as Rules v1's variant keys were
  never restricted. Here a variant key is still held to the config schema's
  pattern, so the server's responses do not change.
- **Integrity:** `SHA256SUMS` is the contract's own checksum index, whole,
  whose SHA-256 is
  `8fbf9ae84ae29ee0b09150a9c8cc378942c716a287a202d6a057131467407c6e`. The
  flags package's corpus test checks every file here against it.
- **Licence:** MIT, © 2025 PostHog Inc. (`LICENSE`).

A published corpus version is immutable, so a newer one comes in beside
these, never over them.
