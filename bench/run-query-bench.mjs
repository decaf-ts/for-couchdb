#!/usr/bin/env node
/* global process */
/**
 * Opt-in CouchDB query-translation benchmark (SAA-5402 / P1-9a).
 *
 * The `for-couchdb` CouchDBAdapter is abstract; live CRUD/bulk/aggregate
 * adapter metrics are measured through `for-nano` (CouchDB) and `for-pouch`
 * (PouchDB) benchmarks. This harness covers the shared `for-couchdb` layer
 * locally: it measures `CouchDBStatement` Mango-query translation for plain,
 * filtered, aggregate and grouped statements against metadata-derived models.
 *
 * Commands (from the `for-couchdb` package root):
 *   node bench/run-query-bench.mjs --update   # snapshot baseline
 *   node bench/run-query-bench.mjs --check    # ratio-based regression gate
 *   node bench/run-query-bench.mjs            # measure + print only
 */
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
require("reflect-metadata");

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(scriptDir, "..");
const baselinePath = join(
  packageRoot,
  "tests",
  "fixtures",
  "bench",
  "couchdb-query-baseline.json"
);
const args = new Set(process.argv.slice(2));
const updateBaseline = args.has("--update");
const checkBaseline = args.has("--check");

const core = require("@decaf-ts/core");
const dv = require("@decaf-ts/decorator-validation");
const decoration = require("@decaf-ts/decoration");
const couch = require("@decaf-ts/for-couchdb");
const { CouchDBStatement } = couch;
const { prop, uses } = decoration;
const { Model, model, required } = dv;
const { Condition, OrderDirection } = core;
const packageJson = JSON.parse(
  readFileSync(join(packageRoot, "package.json"), "utf8")
);

Model.setBuilder(Model.fromModel);

function decorateProperty(clazz, name, designType, ...decorators) {
  Reflect.metadata("design:type", designType)(clazz.prototype, name);
  prop()(clazz.prototype, name);
  for (const decorator of decorators) decorator(clazz.prototype, name);
}

let BenchItem = class BenchItem extends Model {
  constructor(arg) {
    super(arg);
  }
};
BenchItem = model()(BenchItem);
uses(couch.CouchDBFlavour || "couchdb")(BenchItem);
core.table("bench_items_couchdb")(BenchItem);
decorateProperty(BenchItem, "id", String, core.pk({ type: String }));
decorateProperty(BenchItem, "name", String, required());
decorateProperty(BenchItem, "bucket", String, required(), couch.groupBy());
decorateProperty(
  BenchItem,
  "counter",
  Number,
  required(),
  couch.count(),
  couch.sum(),
  couch.min(),
  couch.max()
);

class BenchStatement extends CouchDBStatement {
  buildQuery() {
    return this.build();
  }
}

const fakeLog = {
  for() {
    return fakeLog;
  },
  debug() {},
  verbose() {},
  warn() {},
  error() {},
  silly() {},
  info() {},
};
const fakeAdapter = { log: fakeLog };

function buildStatement(id) {
  const statement = new BenchStatement(fakeAdapter);
  switch (id) {
    case "statement.select.plain":
      return statement.from(BenchItem).limit(100).buildQuery();
    case "statement.select.filtered":
      return statement
        .from(BenchItem)
        .where(Condition.attr("counter").gt(5000))
        .orderBy(["counter", OrderDirection.ASC])
        .limit(10000)
        .buildQuery();
    case "statement.select.startsWith":
      return statement
        .from(BenchItem)
        .where(Condition.attr("id").startsWith("98765432109879"))
        .limit(100)
        .buildQuery();
    case "statement.aggregate.countFiltered":
      return statement
        .from(BenchItem)
        .where(Condition.attr("counter").gt(5000))
        .count("counter")
        .limit(10000)
        .buildQuery();
    case "statement.aggregate.sumFiltered":
      return statement
        .from(BenchItem)
        .where(Condition.attr("counter").gt(5000))
        .sum("counter")
        .limit(10000)
        .buildQuery();
    case "statement.aggregate.groupBy":
      return statement
        .from(BenchItem)
        .groupBy("bucket")
        .limit(10000)
        .buildQuery();
    default:
      throw new Error(`unknown workload ${id}`);
  }
}

const builtQueries = Object.fromEntries(
  [
    "statement.select.plain",
    "statement.select.filtered",
    "statement.select.startsWith",
    "statement.aggregate.countFiltered",
    "statement.aggregate.sumFiltered",
    "statement.aggregate.groupBy",
  ].map((id) => [id, buildStatement(id)])
);

const selfChecks = {
  "select.plain.table":
    builtQueries["statement.select.plain"].selector["??table"] ===
    "bench_items_couchdb",
  "select.plain.limit": builtQueries["statement.select.plain"].limit === 100,
  "select.filtered.gt": JSON.stringify(
    builtQueries["statement.select.filtered"].selector
  ).includes('"$gt":5000'),
  "select.filtered.table": JSON.stringify(
    builtQueries["statement.select.filtered"].selector
  ).includes('"bench_items_couchdb"'),
  "select.filtered.sort":
    Array.isArray(builtQueries["statement.select.filtered"].sort) &&
    builtQueries["statement.select.filtered"].sort.length === 1,
  "select.startsWith.range": (() => {
    const selector = JSON.stringify(
      builtQueries["statement.select.startsWith"].selector
    );
    return selector.includes("98765432109879") &&
      selector.includes("98765432109880");
  })(),
  "aggregate.countFiltered.selector": JSON.stringify(
    builtQueries["statement.aggregate.countFiltered"].selector
  ).includes('"$gt":5000'),
  "aggregate.sumFiltered.selector": JSON.stringify(
    builtQueries["statement.aggregate.sumFiltered"].selector
  ).includes('"$gt":5000'),
  "aggregate.groupBy.view": (() => {
    const query = builtQueries["statement.aggregate.groupBy"];
    return (
      query.aggregate === true &&
      query.aggregateInfo?.kind === "groupBy" &&
      query.aggregateInfo?.descriptor?.view?.includes("bench_items_couchdb") &&
      query.aggregateInfo?.descriptor?.view?.includes("bucket")
    );
  })(),
};

const failedChecks = Object.entries(selfChecks)
  .filter(([, ok]) => !ok)
  .map(([key]) => key);
if (failedChecks.length) {
  console.error(
    `for-couchdb query benchmark self-check failed: ${failedChecks.join(", ")}`
  );
  console.error(JSON.stringify(builtQueries, null, 2).slice(0, 2000));
  process.exit(1);
}

function percentile(sorted, pct) {
  if (!sorted.length) return 0;
  const rank = Math.round((pct / 100) * (sorted.length - 1));
  return sorted[rank];
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function summarize(samples, samplesCount, warmup, batch) {
  const sorted = [...samples].sort((a, b) => a - b);
  const totalMs = samples.reduce((sum, value) => sum + value, 0) * batch;
  const p50Ms = percentile(sorted, 50);
  const operations = samplesCount * batch;
  return {
    iterations: samplesCount,
    batch,
    operations,
    warmup,
    totalMs: round(totalMs, 3),
    nsPerOp: round(p50Ms * 1e6, 2),
    opsPerSec: p50Ms > 0 ? round(1000 / p50Ms, 1) : 0,
    p50Ms: round(p50Ms, 7),
    p95Ms: round(percentile(sorted, 95), 7),
    p99Ms: round(percentile(sorted, 99), 7),
    meanMs: round(totalMs / operations, 7),
    minMs: round(sorted[0] ?? 0, 7),
    maxMs: round(sorted[sorted.length - 1] ?? 0, 7),
  };
}

function measureSync(samplesCount, warmup, batch, fn) {
  for (let index = 0; index < warmup * batch; index += 1) fn(index);
  const samples = [];
  let checksum = 0;
  for (let index = 0; index < samplesCount; index += 1) {
    const start = process.hrtime.bigint();
    let sampleChecksum = 0;
    for (let inner = 0; inner < batch; inner += 1) {
      const query = fn(index * batch + inner);
      sampleChecksum += query && query.selector ? 1 : 0;
    }
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    samples.push(elapsedMs / batch);
    checksum += sampleChecksum;
  }
  return {
    summary: summarize(samples, samplesCount, warmup, batch),
    checksum,
    expected: samplesCount * batch,
  };
}

const workloads = {};
for (const id of Object.keys(builtQueries)) {
  const { summary, checksum, expected } = measureSync(300, 30, 50, () =>
    buildStatement(id)
  );
  if (checksum !== expected) {
    console.error(`for-couchdb query benchmark checksum mismatch in ${id}`);
    process.exit(1);
  }
  workloads[id] = summary;
}

const payload = {
  schemaVersion: "couchdb-query-bench@1",
  issue: "SAA-5402",
  module: packageJson.name,
  version: packageJson.version,
  adapter: "for-couchdb (query translation)",
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model ?? "unknown",
    generatedAt: new Date().toISOString(),
  },
  reproduction:
    "npm run build && node bench/run-query-bench.mjs --update",
  methodology:
    "Built CJS artifacts. Measures metadata-derived CouchDBStatement Mango query translation (build) only; no network. Batched samples via process.hrtime.bigint() after warmup; checksums validate every built query. Live CouchDB/Pouch CRUD, bulk and aggregate metrics live in the for-nano and for-pouch adapter benchmarks. Ratio-based and opt-in only; no CI gate by default.",
  budgets: {
    latencyRegressionRatio: 1.5,
  },
  selfChecks,
  workloads,
};

if (updateBaseline) {
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`updated baseline ${baselinePath}`);
}

if (checkBaseline) {
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  const failures = [];
  for (const [id, current] of Object.entries(payload.workloads)) {
    const reference = baseline.workloads?.[id];
    if (!reference) {
      failures.push(`${id}: missing from baseline (run bench:query:update)`);
      continue;
    }
    if (current.p50Ms <= 0 || reference.p50Ms <= 0) continue;
    const ratio = current.p50Ms / reference.p50Ms;
    const limit = baseline.budgets?.latencyRegressionRatio ?? 1.5;
    if (ratio > limit) {
      failures.push(
        `${id}: p50 ${current.p50Ms}ms is ${ratio.toFixed(2)}x baseline ${reference.p50Ms}ms (limit ${limit}x)`
      );
    }
  }
  for (const id of Object.keys(baseline.workloads || {})) {
    if (!payload.workloads[id]) {
      failures.push(`${id}: present in baseline but missing from current run`);
    }
  }
  for (const [check, ok] of Object.entries(payload.selfChecks)) {
    if (!ok) failures.push(`self-check failed: ${check}`);
  }
  if (failures.length) {
    console.error("for-couchdb query benchmark regression check failed:");
    for (const failure of failures) console.error(` - ${failure}`);
    process.exit(1);
  }
  console.log(
    `for-couchdb query benchmark check passed (${Object.keys(payload.workloads).length} workloads)`
  );
}

console.log(
  JSON.stringify(
    {
      schemaVersion: payload.schemaVersion,
      module: payload.module,
      selfChecks: payload.selfChecks,
      workloads: Object.fromEntries(
        Object.entries(payload.workloads).map(([id, value]) => [
          id,
          {
            nsPerOp: value.nsPerOp,
            opsPerSec: value.opsPerSec,
            p50Ms: value.p50Ms,
            p95Ms: value.p95Ms,
          },
        ])
      ),
    },
    null,
    2
  )
);
