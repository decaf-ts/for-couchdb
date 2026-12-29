![Banner](./workdocs/assets/decaf-logo.svg)

# Decaf CouchDB Module

A TypeScript adapter for CouchDB database operations, providing a seamless integration with the Decaf.ts framework. This module offers a comprehensive set of tools for working with CouchDB databases, including support for Mango queries, document operations, index generation, and aggregate views.

> Release docs refreshed on 2025-11-26. See [workdocs/reports/RELEASE_NOTES.md](./workdocs/reports/RELEASE_NOTES.md) for ticket summaries.


![Licence](https://img.shields.io/github/license/decaf-ts/for-couchdb.svg?style=plastic)
![GitHub language count](https://img.shields.io/github/languages/count/decaf-ts/for-couchdb?style=plastic)
![GitHub top language](https://img.shields.io/github/languages/top/decaf-ts/for-couchdb?style=plastic)

[![Build & Test](https://github.com/decaf-ts/for-couchdb/actions/workflows/jest-coverage.yaml/badge.svg?event=pull_request)](https://github.com/decaf-ts/for-couchdb/actions/workflows/jest-coverage.yaml)
[![CodeQL](https://github.com/decaf-ts/for-couchdb/actions/workflows/codeql-analysis.yml/badge.svg)](https://github.com/decaf-ts/for-couchdb/actions/workflows/codeql-analysis.yml)[![Snyk Analysis](https://github.com/decaf-ts/for-couchdb/actions/workflows/snyk-analysis.yaml/badge.svg)](https://github.com/decaf-ts/for-couchdb/actions/workflows/snyk-analysis.yaml)
[![Release](https://github.com/decaf-ts/for-couchdb/actions/workflows/release-on-merge-pr.yml/badge.svg?event=pull_request)](https://github.com/decaf-ts/for-couchdb/actions/workflows/release-on-merge-pr.yml)

![Open Issues](https://img.shields.io/github/issues/decaf-ts/for-couchdb.svg)
![Closed Issues](https://img.shields.io/github/issues-closed/decaf-ts/for-couchdb.svg)
![Pull Requests](https://img.shields.io/github/issues-pr-closed/decaf-ts/for-couchdb.svg)
![Maintained](https://img.shields.io/badge/Maintained%3F-yes-green.svg)

![Line Coverage](workdocs/reports/coverage/badge-lines.svg)
![Function Coverage](workdocs/reports/coverage/badge-functions.svg)
![Statement Coverage](workdocs/reports/coverage/badge-statements.svg)
![Branch Coverage](workdocs/reports/coverage/badge-branches.svg)


![Forks](https://img.shields.io/github/forks/decaf-ts/for-couchdb.svg)
![Stars](https://img.shields.io/github/stars/decaf-ts/for-couchdb.svg)
![Watchers](https://img.shields.io/github/watchers/decaf-ts/for-couchdb.svg)

![Node Version](https://img.shields.io/badge/dynamic/json.svg?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdecaf-ts%2Ffor-couchdb%2Fmaster%2Fpackage.json&label=Node&query=$.engines.node&colorB=blue)
![NPM Version](https://img.shields.io/badge/dynamic/json.svg?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdecaf-ts%2Ffor-couchdb%2Fmaster%2Fpackage.json&label=NPM&query=$.engines.npm&colorB=purple)

Documentation available [here](https://decaf-ts.github.io/for-couchdb/)

### Description

The Decaf CouchDB Module is a versatile persistence layer designed to provide seamless integration between the Decaf.ts framework and CouchDB databases. It offers a comprehensive set of tools and abstractions that simplify working with CouchDB's unique features while maintaining type safety and following best practices.

#### Core Components

1. **CouchDBAdapter**: An abstract base class that provides the foundation for CouchDB database operations. It handles CRUD plumbing, revision metadata, table-scoped document ids, error translation, statement creation, and initialization of model indexes. Its index lifecycle tracks models registered through the `registerModel` hook or `ensureIndexes(...models)`: `initialize()` indexes the union of `Adapter.models(flavour)`, `Adapter.models(alias)`, and registered models idempotently, coalescing concurrent per-model index work and settling pending promises via `settleIndexes()` before queries run. Index failures are logged per model and do not reject `initialize()`. `shutdown()` awaits pending index settlement before completing adapter teardown; settlement failures there are logged and never thrown. It advertises `supportsConditionalUpdate()` as `true`: when an update context carries `CONDITIONAL_UPDATE_GUARD`, `CouchDBRepository.updatePrefix` freshly reads the stored document and evaluates the guard before merge/validation, throwing `ConflictError` on rejection; guarded remote-HTTP writes use a strict `cluster.n` write quorum with a `202` same-quorum `_rev` confirmation read, while `_rev` compare-and-swap rejects concurrent writers with a single winner. Concrete backends such as `@decaf-ts/for-nano` and `@decaf-ts/for-pouch` extend it; you can extend it yourself for other CouchDB clients.

2. **Query System**: A powerful query builder with support for CouchDB's Mango queries:
   - **CouchDBStatement**: Provides a fluent interface for building type-safe Mango queries. Scalar, distinct, average, and `groupBy` aggregates compile to server-side view queries when their filters can be expressed as view key constraints; otherwise they use an explicit bounded paginated Mango fallback controlled by `aggregateFallback`, `aggregateMaxDocs`, and `aggregatePageSize` (see **Aggregate views** below).
   - **CouchDBPaginator**: Implements pagination for query results using CouchDB's bookmark system
   - **Index planner**: Attaches generated `use_index` hints or throws `IndexPlanningError` when a query cannot be served safely. Candidates are filtered to those CouchDB can legally use: every index field must be constrained by the selector; fields before the first sort field must be strict equality (a direct value or `$eq`, not `$in`); sort fields must appear contiguously in index order; and trailing fields must be constrained by equality, `$in`, or a range operator. Invalid candidates are skipped, so due-delivery `status $in [...] AND nextAttemptAt <= now` sorted by `nextAttemptAt` selects the `nextAttemptAt` self-index rather than `[status, nextAttemptAt]`, and a `createdAt`-only sort selects the `createdAt` self-index. `$in` is treated as equality-like when scoring remaining candidates and is not scan-prone. `$or`/`$nor` selectors that cannot use a generated named index emit an actionable warning deduplicated per model/redacted selector/sort shape, and scan-prone operator warnings are deduplicated per redacted selector shape: dedup keys use redacted selector shapes (literal leaves replaced by type tags such as `<string>` and `<number>`) so selector literals are never written to warning logs, and the dedup sets are bounded (`BoundedWarningDedupSet`, `MAX_WARNING_DEDUP_KEYS = 1000`, oldest-key eviction when full), so a shape can warn again once 1000 other distinct shapes evict it. When no valid candidate exists, no `use_index` is attached (strict mode still throws `IndexPlanningError`).
   - **Operator Translation**: Converts Decaf.ts core operators to CouchDB Mango operators
   - **Warning Redaction and Deduplication**: `redactSelectorShape(...)` reduces a Mango selector to a value-free structural shape, replacing literal leaves with type tags (`<string>`, `<number>`, `<boolean>`, `<null>`, `<date>`, `<regexp>`, `<bigint>`, plus `<circular>`/`<max-depth>`/`<truncated>` placeholders for pathological input) while preserving object keys and array structure. `buildRedactedMangoWarningDetails(...)` builds the redacted `{ warning, selector, sort, use_index, fields, limit, skip }` details and stable dedup key used by Nano/Pouch `raw()` warnings; `safeJsonStringify(...)` serializes without throwing (`<bigint>` placeholder, `<unserializable>` on failure). `BoundedWarningDedupSet` tracks recently seen keys up to a limit (default `MAX_WARNING_DEDUP_KEYS = 1000`, refreshing recency on repeats and evicting the oldest key when full) so warning dedup stays memory-bounded. All five are exported from the package root (`src/query/redact.ts`, re-exported via `src/query/index.ts`).

3. **Indexing**: Tools for creating and managing CouchDB indexes:
   - **Index Generation**: Automatically generates appropriate index configurations based on model metadata. `generateIndexes(...)` normalizes and deduplicates each index's indexed field and composition list on the first pass (preserving order) and derives the index name from the normalized composition list, so a generated index never repeats a field. Duplicate-field validity is checked as a test invariant rather than through a public runtime helper.
   - **Index Management**: Utilities for creating and maintaining indexes

4. **Sequence support**: `for-couchdb` does not ship a dedicated `CouchDBSequence` class. `adapter.Sequence(...)` uses core's repository-backed `Sequence` implementation, which stores sequence state as documents in the backend database.

5. **Error Handling**: Specialized error types and utilities for handling CouchDB-specific errors:
   - **Error Translation**: `adapter.parseError(...)` converts CouchDB error codes and messages to Decaf.ts error types (`ConflictError`, `NotFoundError`, `ConnectionError`, `IndexError`, `InternalError`)
   - **IndexError / IndexPlanningError**: Specialized errors for index creation and Mango index planning failures

6. **Utilities**: Helper functions for common CouchDB operations:
   - **Authentication**: `reAuth(...)` refreshes CouchDB authentication
   - **Connection Management**: `wrapDocumentScope(...)` wraps a database scope with re-authentication and exposes the native connection under `??native`
   - **Document Processing**: `testReservedAttributes(...)`, `generateIndexDoc(...)`, and metadata helpers (`setMetadata`/`getMetadata`/`removeMetadata`) manage CouchDB document shape and revision metadata

7. **Aggregate views**: Decorators `groupBy`, `count`, `sum`, `min`, `max`, and `distinct` describe design-document views; `generateViews(...)` and `generateViewIndexes(...)` produce the design docs and supporting indexes without writing to the console.
   - **View compilation**: A filtered scalar (`count`, `sum`, `min`, `max`), `distinct`, or `avg` aggregate (`avg` uses the attribute's `@sum` and `@count` views) compiles to a server-side view reducer query when the query filter matches the view's map condition or constrains the view's leading key. Compilable filter forms are `EQUAL`, a single-item `IN`, `STARTS_WITH`, `BETWEEN`, `>=`, `<=`, `<`, and `>` on composite keys. Contradictory ranges and an empty `IN` return the aggregate's empty result shape without scanning or querying. Filters that cannot be mapped to a view key—multi-value `IN`, `>` on a single-key view, unsupported operators, non-leading-key filters, a raw map condition, or a view condition the query filter does not cover—fall back instead. Public view naming and the exported `Statement` API are unchanged.
   - **`groupBy` views**: `groupBy` prefers the `@groupBy` view queried with `reduce: false` when the view is eligible: no custom `map`, documents rather than a custom `value`, preserved `returnDocs` semantics, and a compilable filter. Otherwise it uses the same bounded paginated fallback. Both grouping paths accumulate into a `Map` and return a normal-prototype object with own enumerable data properties, so keys such as `__proto__`, `constructor`, `toString`, and `hasOwnProperty` are stored safely without prototype pollution.
   - **Bounded fallback and flags**: No aggregate silently performs an unbounded full download. A manual aggregate or `groupBy` fallback pages through matching documents in `aggregatePageSize` pages (default `1000`), honors statement `skip`/`limit`, follows CouchDB bookmarks while ignoring PouchDB's `"nil"` bookmark sentinel, and throws `QueryError` when the match count would exceed `aggregateMaxDocs` (default `50000`). The same `aggregateMaxDocs` guard caps rows returned by a `reduce: false` view or `groupBy` fetch. `aggregateMaxDocs` values of `0`, negative numbers, or `Infinity` disable the guard. `aggregateFallback` defaults to `"paged"`; `"error"` throws `QueryError` before any manual aggregate scan. These flags are defined on `CouchDBFlags` and mirrored on `NanoFlags` and `PouchFlags`; set them with `adapter.Statement({ ... })` or `repo.override({ ... })`.
   - **Warnings and hints**: Choosing a manual aggregate or `groupBy` fallback emits a deduplicated, bounded `warnManualAggregateScan` warning from `Statement.build` that includes the effective guard (or states that it is disabled), page size when bounded, and reason, plus an actionable `manualAggregateViewHint` (with filtered-aggregate guidance when a `where` filter is present) naming the view decorator to declare or the view-key constraint to satisfy.
   - **Fabric**: `FabricStatement` overrides `supportsViewAggregation()` to return `false`, so Fabric contract aggregation always uses manual aggregation because the contract adapter has no view aggregation support.

This module serves as a bridge between your application and CouchDB, abstracting away the complexities of the database while providing a type-safe, consistent API that integrates seamlessly with the rest of the Decaf.ts ecosystem.


### How to Use

This guide covers the public API of `@decaf-ts/for-couchdb`. Concrete adapters are provided by `@decaf-ts/for-nano` (nano client) and `@decaf-ts/for-pouch` (PouchDB), or you can implement your own subclass of `CouchDBAdapter`.

Prerequisites:

- A CouchDB-compatible database (or a client library you pass to your adapter subclass).
- Install: `npm i @decaf-ts/for-couchdb @decaf-ts/core @decaf-ts/decorator-validation @decaf-ts/db-decorators @decaf-ts/decoration`

## Creating a concrete CouchDB adapter

Extend `CouchDBAdapter<CONF, CONN, C>` where `C` is a `Context` type. Implement the abstract `index`, `raw`, `view`, `create`, `read`, `update`, and `delete` methods. The base class supplies `Statement`, `Paginator`, `initialize`, `assignMetadata`, `generateId`, `isReserved`, and `parseError`.

```ts
import {
  CouchDBAdapter,
  CouchDBFlags,
  generateIndexes,
  wrapDocumentScope,
  type MangoQuery,
  type ViewResponse,
} from "@decaf-ts/for-couchdb";
import { Context } from "@decaf-ts/core";
import { Constructor } from "@decaf-ts/decoration";
import { Model } from "@decaf-ts/decorator-validation";
import * as nano from "nano";

type MyContext = Context<CouchDBFlags>;

class MyCouchDBAdapter extends CouchDBAdapter<any, any, MyContext> {
  private db: any;

  constructor(scope: any, alias?: string) {
    super(scope, "my-couchdb", alias);
    const { url, username, password, database } = scope;
    const connection = nano.nano(url);
    this.db = wrapDocumentScope(connection, database, username, password);
  }

  protected async index<M extends Model>(...models: Constructor<M>[]): Promise<void> {
    for (const index of generateIndexes(models)) {
      await this.db.createIndex(index);
    }
  }

  async raw<R, D extends boolean>(rawInput: MangoQuery, docsOnly: D): Promise<any> {
    try {
      const result = await this.db.find(rawInput);
      return docsOnly ? result.docs : result;
    } catch (error: any) {
      throw this.parseError(error);
    }
  }

  async view<R>(
    ddoc: string,
    view: string,
    options: Record<string, any>
  ): Promise<ViewResponse<R>> {
    try {
      return await this.db.view(ddoc, view, options);
    } catch (error: any) {
      throw this.parseError(error);
    }
  }

  async create<M extends Model>(
    clazz: Constructor<M>,
    id: string | number,
    model: Record<string, any>
  ): Promise<Record<string, any>> {
    try {
      const doc = { ...model, _id: this.generateId(Model.tableName(clazz), id) };
      const result = await this.db.insert(doc);
      return this.assignMetadata(doc, result.rev);
    } catch (error: any) {
      throw this.parseError(error);
    }
  }

  async read<M extends Model>(
    clazz: Constructor<M>,
    id: string | number
  ): Promise<Record<string, any>> {
    try {
      const doc = await this.db.get(this.generateId(Model.tableName(clazz), id));
      return this.assignMetadata(doc, doc._rev);
    } catch (error: any) {
      throw this.parseError(error);
    }
  }

  async update<M extends Model>(
    clazz: Constructor<M>,
    id: string | number,
    model: Record<string, any>
  ): Promise<Record<string, any>> {
    try {
      const result = await this.db.insert(model);
      return this.assignMetadata(model, result.rev);
    } catch (error: any) {
      throw this.parseError(error);
    }
  }

  async delete<M extends Model>(
    clazz: Constructor<M>,
    id: string | number
  ): Promise<Record<string, any>> {
    try {
      const docId = this.generateId(Model.tableName(clazz), id);
      const doc = await this.db.get(docId);
      await this.db.destroy(docId, doc._rev);
      return { id, _deleted: true };
    } catch (error: any) {
      throw this.parseError(error);
    }
  }
}
```

## Defining models

Use decaf-ts decorators. `@uses(...)` is exported from `@decaf-ts/decoration`; table/model/metadata decorators come from `@decaf-ts/core` and `@decaf-ts/decorator-validation`.

```ts
import { model } from "@decaf-ts/decorator-validation";
import { required } from "@decaf-ts/decorator-validation";
import { BaseModel, pk, index, table } from "@decaf-ts/core";

@table("users")
@model()
export class User extends BaseModel {
  @pk({ type: "String", generated: false })
  id!: string;

  @required()
  @index()
  email!: string;

  @required()
  firstName!: string;

  @required()
  lastName!: string;

  @index()
  age?: number;

  constructor(data?: Partial<User>) {
    super(data);
  }
}
```

## Repository CRUD

`CouchDBRepository` preserves CouchDB revision metadata on models after create/read/update/delete and bulk operations. Resolve it through `Repository.forModel` after constructing/registering an adapter.

```ts
import { Repository } from "@decaf-ts/core";
import { CouchDBRepository } from "@decaf-ts/for-couchdb";

const repo = Repository.forModel(User) as CouchDBRepository<User, MyCouchDBAdapter>;

const created = await repo.create(
  new User({ id: "123", email: "john@example.com", firstName: "John", lastName: "Doe", age: 30 })
);
const user = await repo.read(created.id);
user.age = 31;
const updated = await repo.update(user);
await repo.delete(updated.id);

// Bulk operations
const createdMany = await repo.createAll([
  new User({ id: "124", email: "a@example.com", firstName: "A", lastName: "One" }),
  new User({ id: "125", email: "b@example.com", firstName: "B", lastName: "Two" }),
]);
const readMany = await repo.readAll(createdMany.map((u) => u.id));
await repo.deleteAll(readMany.map((u) => u.id));
```

The repository copies revision metadata back to both returned and source models after CRUD. Always read a document before updating it (or pass a model carrying its metadata) so updates use the current `_rev`.

### Conditional updates

`CouchDBAdapter.supportsConditionalUpdate()` returns `true` for CouchDB-family adapters. To make an update conditional, attach a `CONDITIONAL_UPDATE_GUARD` predicate to the update context. `CouchDBRepository.updatePrefix` freshly reads the stored document and evaluates the guard against it before merge and validation; the returned existing record is passed to the guard, and a `false` result aborts the update with `ConflictError`.

```ts
import { CONDITIONAL_UPDATE_GUARD, Context } from "@decaf-ts/core";
import { ConflictError } from "@decaf-ts/db-decorators";

const ctx = new Context().accumulate({
  [CONDITIONAL_UPDATE_GUARD]: (stored: User) => stored.age < 31,
});

try {
  user.age = 31;
  await repo.update(user, ctx);
} catch (error) {
  if (error instanceof ConflictError) {
    // the stored document no longer matched the guard (or lost the _rev race)
  }
}
```

Guarded remote-HTTP writes also take the strict quorum path: the write uses `w=<cluster.n>` and a `202` response is confirmed by a same-quorum (`r=<quorum>&conflicts=true`) read whose stored `_rev` must match the revision returned by the write, otherwise `ConflictError` is thrown. `_rev` compare-and-swap remains active for every update, so concurrent writers resolve to a single winner and stale writers receive `ConflictError`.

## Statements and queries

```ts
import { Condition, OrderDirection } from "@decaf-ts/core";

const statement = adapter.Statement<User>();

const users = await statement
  .from(User)
  .where(Condition.attribute<User>("age").gt(25))
  .orderBy("lastName", OrderDirection.ASC)
  .limit(10)
  .execute<User[]>();

const johnDoes = await adapter
  .Statement<User>()
  .from(User)
  .where(
    Condition.and(
      Condition.attribute<User>("lastName").eq("Doe"),
      Condition.attribute<User>("age").gt(18)
    )
  )
  .execute<User[]>();

const projected = await adapter
  .Statement<User>()
  .from(User)
  .select(["email", "firstName"])
  .where(Condition.attribute<User>("age").gt(25))
  .execute<Array<Pick<User, "email" | "firstName">>>();
```

By default statements try to attach a generated `use_index` hint when model metadata can satisfy the query. The planner only keeps candidates CouchDB can legally use for the query shape: every index field must be constrained by the selector; fields before the first sort field must be strict equality (a direct value or `$eq`, not `$in`); sort fields must be contiguous in index order; and any trailing fields must be constrained by equality, `$in`, or a range operator. Unusable candidates are skipped, so the due-delivery query below selects the `nextAttemptAt` self-index rather than the `status`/`nextAttemptAt` composite, a topic query sorted only by `createdAt` selects the `createdAt` self-index, and adding `id` to that sort selects the `topic`/`createdAt`/`id` composite. `$in` conditions are treated as equality-like for scoring remaining candidates and are not scan-prone. When only an unusable candidate exists, no `use_index` is attached and no warning is logged; pass `{ forceNamedIndexes: false }` to `adapter.Statement(...)` to let CouchDB choose, or use `requireGeneratedUseIndex(...)` when a query must fail if no matching generated index exists. A planner failure throws `IndexPlanningError` with the index declaration to add. When a selector uses `$or`/`$nor` and no generated named index can be attached, the planner logs one warning per model/redacted selector/sort shape suggesting per-branch equality or range queries with matching `@index` declarations; scan-prone operator warnings are likewise logged once per redacted selector shape. Dedup keys use redacted selector shapes (literal leaves replaced by type tags such as `<string>` and `<number>`, never the selector values), and the planner's dedup sets are bounded at `MAX_WARNING_DEDUP_KEYS` (1000) with oldest-key eviction — so "once per shape" holds only while that shape remains retained.

## Pagination

`paginate(...)` is asynchronous and returns a `CouchDBPaginator` backed by CouchDB bookmarks.

```ts
const paginator = await adapter
  .Statement<User>()
  .from(User)
  .where(Condition.attribute<User>("age").gt(18))
  .orderBy("lastName", OrderDirection.ASC)
  .paginate<User[]>(10);

const page1 = await paginator.page(1);
const page2 = await paginator.page(2);
```

Random access to a later page requires the bookmark from an earlier page (or an explicit bookmark); page forward from page 1.

## Index management

```ts
import { generateIndexes } from "@decaf-ts/for-couchdb";

const indexes = generateIndexes([User]); // normalizes/deduplicates the index field and composition list on the first pass
await adapter.initialize(); // indexes flavour, alias, and registered models idempotently
```

`generateIndexes([User])` normalizes and deduplicates each index on the first pass: the indexed field and its `compositions` are combined into an order-preserving field list with duplicates removed, and the generated index name is derived from that normalized composition list. A composition that repeats the index's own field or another composition field therefore never produces a repeated field, and duplicate-field validity is asserted as a test invariant rather than exposed as a public runtime helper.

Repositories register their model with the adapter automatically through `adapter.registerModel(model)`. You can also call `await adapter.ensureIndexes(User, Order)` directly to ensure specific models are indexed at any time, and `adapter.registerModel(User)` to queue indexing after initialization. `initialize()` indexes the union of models registered for the adapter's flavour, its alias, and models registered through these hooks. Index creation is idempotent and coalesced per model, and per-model failures are logged without rejecting `initialize()`. `settleIndexes()` (protected) awaits pending index work before a subclass executes a query. `shutdown()` also awaits pending index settlement (including coalesced index work queued by `registerModel` or `ensureIndexes`) before adapter teardown; if settlement fails, the failure is logged and `shutdown()` still resolves.

Use `generateIndexDoc` for a single index payload (the `order` argument is an `OrderDirection`):

```ts
import { generateIndexDoc } from "@decaf-ts/for-couchdb";
import { OrderDirection } from "@decaf-ts/core";

const indexConfig = generateIndexDoc("email", "users", ["firstName"], OrderDirection.ASC);
```

`generateIndexName` exported by the package comes from `indexes/generator` and accepts an array of name parts:

```ts
import { generateIndexName } from "@decaf-ts/for-couchdb";
import { OrderDirection } from "@decaf-ts/core";

const name = generateIndexName(["users", "email"], OrderDirection.ASC);
```

## Aggregate views

```ts
import { count, distinct, groupBy, max, min, sum, generateViews, generateViewIndexes } from "@decaf-ts/for-couchdb";
import { model, ModelArg } from "@decaf-ts/decorator-validation";
import { BaseModel, pk } from "@decaf-ts/core";

@model()
class Invoice extends BaseModel {
  @pk({ type: "String", generated: false })
  id!: string;

  @groupBy(["customerId"])
  customerId!: string;

  @count()
  status!: string;

  @sum()
  total!: number;

  constructor(arg?: ModelArg<Invoice>) {
    super(arg);
  }
}

const designDocs = generateViews([Invoice]);
const viewIndexes = generateViewIndexes([Invoice]);
```

View decorators accept `CouchDBViewOptions` (`name`, `ddoc`, `compositions`, `returnDocs`, `auth`, `map`, `reduce`, `value`) and aggregate options add `condition`/`value` as applicable. `groupBy` defaults `returnDocs` to `true`. `generateViews(...)` and `generateViewIndexes(...)` emit no console output.

### Aggregate view compilation

Filtered scalar (`count`, `sum`, `min`, `max`), `distinct`, and `avg` aggregates compile to server-side view reducer queries when the query filter matches the view's map `condition` or constrains the view's leading key. `avg(...)` uses the attribute's `@sum` and `@count` views. The compilable filter forms are `EQUAL`, a single-item `IN`, `STARTS_WITH`, `BETWEEN`, `>=`, `<=`, `<`, and `>` on composite keys. Contradictory ranges—such as `BETWEEN` with `min > max`, or an equality outside an inclusive range—and an empty `IN` return the aggregate's empty result shape without querying or scanning (`0` for `count`/`sum`/`avg`, `[]` or `0` for `distinct`/count-distinct, `null` for `min`/`max`, and `{}` for `groupBy`).

A filter that cannot be mapped to the view key uses the fallback instead: multi-value `IN`, `>` on a single-key view, unsupported operators, a filter on a non-leading key, a raw string map condition, or a view condition the query filter does not cover. No aggregate silently performs an unbounded full download.

### `groupBy` and safe grouping

`groupBy` prefers the `@groupBy` view queried with `reduce: false` when the view is eligible: it has no custom `map`, emits documents rather than a custom `value`, preserves `returnDocs` semantics, and the query filter is compilable. Otherwise it uses the same bounded paginated Mango fallback. Both grouping paths accumulate groups in a `Map` and return a normal-prototype object with own enumerable data properties, so group keys such as `__proto__`, `constructor`, `toString`, and `hasOwnProperty` are stored safely without prototype pollution.

### Fallback bounds and flags

A manual aggregate or `groupBy` fallback pages through matching documents in `aggregatePageSize` pages (default `1000`), honors statement `skip`/`limit`, follows CouchDB bookmarks when returned, ignores PouchDB's hardcoded `bookmark: "nil"` sentinel (falling back to `skip` pagination), and throws `QueryError` when the match count would exceed `aggregateMaxDocs` (default `50000`). The same `aggregateMaxDocs` guard caps rows read from a `reduce: false` view or `groupBy` view. Values of `0`, negative numbers, or `Infinity` disable the guard.

Configure aggregate execution through `CouchDBFlags` (mirrored on `NanoFlags` and `PouchFlags`):

| Flag | Default | Behavior |
| --- | --- | --- |
| `aggregateFallback?: "paged" \| "error"` | `"paged"` | `"paged"` runs the bounded paginated Mango fallback. `"error"` throws `QueryError` before any manual aggregate scan. |
| `aggregateMaxDocs?: number` | `50000` | Maximum documents/rows a manual scan or `reduce: false` view/`groupBy` fetch may read before failing with `QueryError`. `0`, negative, or `Infinity` disables the guard. |
| `aggregatePageSize?: number` | `1000` | Page size for `skip`/`limit` pagination in the manual fallback. Non-positive or non-finite values fall back to the default. |

```ts
const strictStatement = adapter.Statement<Invoice>({
  aggregateFallback: "error",
  aggregateMaxDocs: 10_000,
  aggregatePageSize: 500,
});

// Or apply the flags through a repository proxy
const boundedRepo = repo.override({
  aggregateFallback: "paged",
  aggregateMaxDocs: 10_000,
  aggregatePageSize: 500,
});
```

When a manual aggregate or `groupBy` fallback is selected, `Statement.build` emits a deduplicated, bounded `warnManualAggregateScan` warning naming the model, aggregate kind, attribute, reason, effective guard (or that it is disabled), page size when bounded, and an actionable `manualAggregateViewHint`. The hint names the view decorator to declare (for example `@count(...)` or `@groupBy({ ... })`) and, for filtered aggregates, says to add an equivalent condition to the view metadata or constrain the filter to the view leading key.

`FabricStatement` overrides `supportsViewAggregation()` to return `false`, so Fabric contract aggregation always uses manual aggregation because the contract adapter has no view aggregation support.

## Sequences

```ts
import { SequenceOptions } from "@decaf-ts/core";

const sequenceOptions: SequenceOptions = {
  name: "user-sequence",
  startWith: 1000,
  incrementBy: 1,
  type: Number,
};

const sequence = await adapter.Sequence(sequenceOptions);
const nextId = await sequence.next();
const idRange = await sequence.range(5);
```

## Error handling

`CouchDBAdapter.parseError` (instance and static) maps CouchDB/HTTP errors to Decaf errors. `ConflictError` and `NotFoundError` live in `@decaf-ts/db-decorators`; `IndexError` and `IndexPlanningError` live in `@decaf-ts/for-couchdb`.

```ts
import { ConflictError, NotFoundError } from "@decaf-ts/db-decorators";
import { IndexError, IndexPlanningError } from "@decaf-ts/for-couchdb";

try {
  await repo.read("non-existent-id");
} catch (error) {
  if (error instanceof NotFoundError) {
    console.error("Document not found:", error.message);
  } else if (error instanceof ConflictError) {
    console.error("Document conflict:", error.message);
  } else if (error instanceof IndexPlanningError || error instanceof IndexError) {
    console.error("Index issue:", error.message);
  } else {
    throw error;
  }
}
```

## Raw Mango queries

```ts
import { MangoQuery, CouchDBKeys } from "@decaf-ts/for-couchdb";

const rawQuery: MangoQuery = {
  selector: {
    [CouchDBKeys.TABLE]: "users",
    age: { $gt: 25 },
    lastName: { $eq: "Doe" },
  },
  fields: ["_id", "firstName", "lastName", "email"],
  sort: [{ lastName: "asc" }],
  limit: 20,
};

const docs = await adapter.raw(rawQuery, true); // docsOnly = true
const full = await adapter.raw(rawQuery, false); // full Mango response
```

## Warning redaction and deduplication

Planner and `raw()` warnings never log selector literal values. Dedup keys and logged query details use a redacted selector shape where literal leaves are replaced by type tags (`<string>`, `<number>`, `<boolean>`, `<null>`, `<date>`, `<regexp>`, `<bigint>`, and `<circular>`/`<max-depth>`/`<truncated>` placeholders for pathological input). Dedup sets are bounded (`BoundedWarningDedupSet`, default capacity `MAX_WARNING_DEDUP_KEYS = 1000`); inserting a new key when full evicts the oldest key, so a repeated shape warns again only after 1000 other distinct shapes evict it.

The redaction helpers are exported from `@decaf-ts/for-couchdb` (via `src/query/redact.ts` and `src/query/index.ts`):

```ts
import {
  MAX_WARNING_DEDUP_KEYS,
  BoundedWarningDedupSet,
  redactSelectorShape,
  safeJsonStringify,
  buildRedactedMangoWarningDetails,
  CouchDBKeys,
} from "@decaf-ts/for-couchdb";

const seen = new BoundedWarningDedupSet(MAX_WARNING_DEDUP_KEYS);
seen.track("shape-key"); // true on first sighting; false for a duplicate (refreshes recency, evicts oldest when full)

redactSelectorShape({ age: { $gt: 18 }, name: "Doe" });
// → { age: { $gt: "<number>" }, name: "<string>" }

safeJsonStringify({ amount: 10n }); // '{"amount":"<bigint>"}'; returns "<unserializable>" instead of throwing

const { details, key } = buildRedactedMangoWarningDetails(
  {
    selector: { [CouchDBKeys.TABLE]: "users", age: { $gt: 25 } },
    limit: 20,
  },
  "No matching index found"
);
// details.selector is redacted; key is the stable serialized dedup key
```

## Utility functions

```ts
import {
  reAuth,
  wrapDocumentScope,
  testReservedAttributes,
  generateIndexDoc,
} from "@decaf-ts/for-couchdb";

const ok = await reAuth(nanoConnection, "username", "password");
const db = wrapDocumentScope(nanoConnection, "my-database", "username", "password");
// The wrapped scope re-authenticates before insert, bulk, fetch, createIndex, get, put,
// destroy, find and view, and exposes the native connection under CouchDBKeys.NATIVE ("__native").
testReservedAttributes("_rev"); // truthy: leading underscore is reserved
```

## FAQ / Known Issues

- **Why does my query throw `IndexPlanningError`?** The planner requires a generated index matching the selector/sort. Add `@index(...)` (or a default query attribute) to the model, or pass `{ forceNamedIndexes: false }` to `Statement` to allow a full scan. `$in` conditions count as equality-like for candidate scoring, but `$or`/`$nor` selectors cannot attach a generated named index and log an actionable warning instead; split them into per-branch queries.
- **Why can the same query shape warn again after being logged once?** Planner and `raw()` warning dedup is bounded: keys are redacted selector/query shapes retained in a `BoundedWarningDedupSet` of at most `MAX_WARNING_DEDUP_KEYS` (1000) entries with oldest-key eviction. A shape warns once while retained, but after 1000 other distinct shapes evict it, that shape logs again. Dedup keys replace selector literals with type tags (`<string>`, `<number>`, …), so selector values are never written to logs.
- **What happens if an `@index` composition repeats the indexed field?** `generateIndexes(...)` normalizes and deduplicates the indexed field and composition list on the first pass (preserving order) and derives the index name from the normalized composition list, so the generated index never repeats a field and does not throw.
- **`CouchDBSequence` does not exist.** Use `adapter.Sequence(...)`; sequence state is stored via core's `SequenceModel`.
- **`generateIndexName` signature:** package export takes `(nameParts: string[], direction?, compositions?, separator?)`; `generateIndexDoc` takes `(attribute, tableName, compositions?, order?, separator?)`.
- **Importing errors:** `ConflictError`/`NotFoundError`/`ConnectionError`/`InternalError` come from `@decaf-ts/db-decorators` (or `@decaf-ts/core` for `ConnectionError`), not `@decaf-ts/for-couchdb`. Only index errors come from `for-couchdb`.
- **Updates fail with conflict:** read the model first (or ensure the model carries `PersistenceKeys.METADATA` with the current `_rev`) before calling `update`.
- **`adapter.db` is not public:** in your custom adapter keep the client private; use `adapter.initialize()` to create indexes, or expose your own helper.

## Coding Principles

- group similar functionality in folders (analog to namespaces but without any namespace declaration)
- one class per file;
- one interface per file (unless interface is just used as a type);
- group types as other interfaces in a types.ts file per folder;
- group constants or enums in a constants.ts file per folder;
- group decorators in a decorators.ts file per folder;
- always import from the specific file, never from a folder or index file (exceptions for dependencies on other packages);
- prefer the usage of established design patters where applicable:
  - Singleton (can be an anti-pattern. use with care);
  - factory;
  - observer;
  - strategy;
  - builder;
  - etc;

## Release Documentation Hooks
Stay aligned with the automated release pipeline by reviewing [Release Notes](./workdocs/reports/RELEASE_NOTES.md) and [Dependencies](./workdocs/reports/DEPENDENCIES.md) after trying these recipes (updated on 2025-11-26).


### Related

[![decaf-ts](https://github-readme-stats.vercel.app/api/pin/?username=decaf-ts&repo=decaf-ts)](https://github.com/decaf-ts/decaf-ts)
[![decorator-validation](https://github-readme-stats.vercel.app/api/pin/?username=decaf-ts&repo=for-fabric)](https://github.com/decaf-ts/for-fabric)
[![decorator-validation](https://github-readme-stats.vercel.app/api/pin/?username=decaf-ts&repo=for-nano)](https://github.com/decaf-ts/for-nano)
[![decorator-validation](https://github-readme-stats.vercel.app/api/pin/?username=decaf-ts&repo=for-pouch)](https://github.com/decaf-ts/for-pouch)
[![decorator-validation](https://github-readme-stats.vercel.app/api/pin/?username=decaf-ts&repo=core)](https://github.com/decaf-ts/core)
[![decorator-validation](https://github-readme-stats.vercel.app/api/pin/?username=decaf-ts&repo=decorator-validation)](https://github.com/decaf-ts/decorator-validation)
[![db-decorators](https://github-readme-stats.vercel.app/api/pin/?username=decaf-ts&repo=db-decorators)](https://github.com/decaf-ts/db-decorators)


### Social

[![LinkedIn](https://img.shields.io/badge/LinkedIn-0077B5?style=for-the-badge&logo=linkedin&logoColor=white)](https://www.linkedin.com/in/decaf-ts/)




#### Languages

![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)
![NodeJS](https://img.shields.io/badge/Node.js-43853D?style=for-the-badge&logo=node.js&logoColor=white)
![ShellScript](https://img.shields.io/badge/Shell_Script-121011?style=for-the-badge&logo=gnu-bash&logoColor=white)

## Getting help

If you have bug reports, questions or suggestions please [create a new issue](https://github.com/decaf-ts/ts-workspace/issues/new/choose).

## Contributing

I am grateful for any contributions made to this project. Please read [this](./workdocs/tutorials/Contributing.md) to get started.

## Supporting

The first and easiest way you can support it is by [Contributing](./workdocs/tutorials/Contributing.md). Even just finding a typo in the documentation is important.

Financial support is always welcome and helps keep both me and the project alive and healthy.

So if you can, if this project in any way. either by learning something or simply by helping you save precious time, please consider donating.

## License

This project is released under the [Mozilla Public License 2.0](./LICENSE.md).

By developers, for developers...
