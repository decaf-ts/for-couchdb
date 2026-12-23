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

By default statements try to attach a generated `use_index` hint when model metadata can satisfy the query. Pass `{ forceNamedIndexes: false }` to `adapter.Statement(...)` to let CouchDB choose, or use `requireGeneratedUseIndex(...)` when a query must fail if no matching generated index exists. A planner failure throws `IndexPlanningError` with the index declaration to add.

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

const indexes = generateIndexes([User]);
await adapter.initialize(); // runs the adapter's protected index() for all managed models
```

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

View decorators accept `CouchDBViewOptions` (`name`, `ddoc`, `compositions`, `returnDocs`, `auth`, `map`, `reduce`, `value`) and aggregate options add `condition`/`value` as applicable. `groupBy` defaults `returnDocs` to `true`.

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

- **Why does my query throw `IndexPlanningError`?** The planner requires a generated index matching the selector/sort. Add `@index(...)` (or a default query attribute) to the model, or pass `{ forceNamedIndexes: false }` to `Statement` to allow a full scan.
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
