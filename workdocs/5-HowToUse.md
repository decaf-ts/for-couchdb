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
