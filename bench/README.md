# Benchmarks (`for-couchdb`)

Opt-in benchmark harness for the shared CouchDB layer, SAA-5402 / plan P1-9a.
`CouchDBAdapter` in this package is abstract, so live CRUD/bulk/aggregate
adapter metrics are measured through the concrete parity adapters:

- CouchDB: `for-nano` → `bench/run-adapter-bench.mjs`
- PouchDB: `for-pouch` → `bench/run-adapter-bench.mjs`

This package adds a local, service-free benchmark for the shared Mango query
translation layer (`CouchDBStatement`). Scripts, fixtures, and documentation
only — no runtime or default test-run changes.

## Commands

Run from this package root after building (`npm run build`):

```sh
npm run bench:query          # measure, self-check and print (no writes)
npm run bench:query:check    # ratio-based regression check against the fixture
npm run bench:query:update   # overwrite tests/fixtures/bench/couchdb-query-baseline.json
```

No CouchDB service is needed (the benchmark builds queries in-process with a
stub adapter logger). The benchmark is never part of `test`, `test:all`, or CI.

## Files

- `bench/run-query-bench.mjs` — query-translation harness: metadata-decorated
  model (`@groupBy/@count/@sum/@min/@max`), `CouchDBStatement.build()` workloads,
  self-checks, snapshot/check logic.
- `tests/fixtures/bench/couchdb-query-baseline.json` — committed baseline
  snapshot (`couchdb-query-bench@1`, issue SAA-5402).

## What is measured

| Workload | Statement shape |
| --- | --- |
| `statement.select.plain` | `from(model).limit(100)` |
| `statement.select.filtered` | `where(counter > 5000).orderBy(["counter","asc"]).limit(10000)` |
| `statement.select.startsWith` | `where(id.startsWith("98765432109879")).limit(100)` (numeric successor range) |
| `statement.aggregate.countFiltered` | filtered `count("counter")` (manual-aggregation selector path) |
| `statement.aggregate.sumFiltered` | filtered `sum("counter")` |
| `statement.aggregate.groupBy` | `groupBy("bucket").limit(10000)` |

Self-checks assert table membership, filter operators, sort, numeric
startsWith range boundaries, and aggregate selector shapes; a failed check
aborts the run.

## Thresholds and budgets

- `latencyRegressionRatio: 1.5` — per-workload median per-operation time may
  not exceed 1.5x the snapshot baseline in `--check` mode.
- Batched samples (`300 × 50`) measured with `process.hrtime.bigint()` after
  warmup; opt-in and machine-dependent (`--check` intended for the same
  machine/runner as the snapshot).

## Plan P1-6 / P2-9 consumption

P1-6 (`SAA-5412`) and P2-9 (`SAA-5405`/`SAA-5416`) use these translation
numbers alongside the `for-nano` / `for-pouch` adapter workloads to separate
query-build cost from server/network cost.
