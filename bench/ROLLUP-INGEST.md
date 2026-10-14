# Does the rollup built at ingest pay for itself?

200,000 events — one day's sessions, events ~20 s apart — sent three ways
through the real ingest pipeline; both tables zstd Parquet in arrival order. Bytes are
compressed bytes per event, which is what Basin SQL bills.


## stream: 400 requests, 500.0 events each

Rollup rows at ingest: **121,021** for 200,000 events (**1.65 events a row**); compacted: 83,204 (2.40 a row). Rows add up to every stored event.

| Shape | Raw | Rollup at ingest | Saving | Compacted daily | Saving |
|---|---|---|---|---|---|
| trend | 4.37 B | 0.38 B | **11.6x** | 0.27 B | **16.0x** |
| funnel | 5.75 B | 3.94 B | **1.5x** | 2.91 B | **2.0x** |
| retention | 5.41 B | 3.73 B | **1.5x** | 2.80 B | **1.9x** |

## session: 24,686 requests, 8.1 events each

Rollup rows at ingest: **85,768** for 200,000 events (**2.33 events a row**); compacted: 81,338 (2.46 a row). Rows add up to every stored event.

| Shape | Raw | Rollup at ingest | Saving | Compacted daily | Saving |
|---|---|---|---|---|---|
| trend | 5.41 B | 1.21 B | **4.5x** | 0.27 B | **20.2x** |
| funnel | 6.52 B | 3.83 B | **1.7x** | 2.85 B | **2.3x** |
| retention | 6.17 B | 3.68 B | **1.7x** | 2.74 B | **2.2x** |

## browser: 135,265 requests, 1.5 events each

Rollup rows at ingest: **182,910** for 200,000 events (**1.09 events a row**); compacted: 83,106 (2.41 a row). Rows add up to every stored event.

| Shape | Raw | Rollup at ingest | Saving | Compacted daily | Saving |
|---|---|---|---|---|---|
| trend | 6.27 B | 4.65 B | **1.4x** | 0.27 B | **23.5x** |
| funnel | 8.46 B | 10.13 B | **0.8x** | 2.90 B | **2.9x** |
| retention | 8.12 B | 9.82 B | **0.8x** | 2.79 B | **2.9x** |

Person queries also read `person_overrides` whole, which is the same on both sides and
not counted; a ratio including it is smaller.
