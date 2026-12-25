### Description

The Decaf CouchDB Module is a versatile persistence layer designed to provide seamless integration between the Decaf.ts framework and CouchDB databases. It offers a comprehensive set of tools and abstractions that simplify working with CouchDB's unique features while maintaining type safety and following best practices.

#### Core Components

1. **CouchDBAdapter**: An abstract base class that provides the foundation for CouchDB database operations. It handles CRUD plumbing, revision metadata, table-scoped document ids, error translation, statement creation, and initialization of model indexes. Its index lifecycle tracks models registered through the `registerModel` hook or `ensureIndexes(...models)`: `initialize()` indexes the union of `Adapter.models(flavour)`, `Adapter.models(alias)`, and registered models idempotently, coalescing concurrent per-model index work and settling pending promises via `settleIndexes()` before queries run. Index failures are logged per model and do not reject `initialize()`. `shutdown()` awaits pending index settlement before completing adapter teardown; settlement failures there are logged and never thrown. Concrete backends such as `@decaf-ts/for-nano` and `@decaf-ts/for-pouch` extend it; you can extend it yourself for other CouchDB clients.

2. **Query System**: A powerful query builder with support for CouchDB's Mango queries:
   - **CouchDBStatement**: Provides a fluent interface for building type-safe Mango queries
   - **CouchDBPaginator**: Implements pagination for query results using CouchDB's bookmark system
   - **Index planner**: Attaches generated `use_index` hints or throws `IndexPlanningError` when a query cannot be served safely. Candidates are filtered to those CouchDB can legally use: every index field must be constrained by the selector; fields before the first sort field must be strict equality (a direct value or `$eq`, not `$in`); sort fields must appear contiguously in index order; and trailing fields must be constrained by equality, `$in`, or a range operator. Invalid candidates are skipped, so due-delivery `status $in [...] AND nextAttemptAt <= now` sorted by `nextAttemptAt` selects the `nextAttemptAt` self-index rather than `[status, nextAttemptAt]`, and a `createdAt`-only sort selects the `createdAt` self-index. `$in` is treated as equality-like when scoring remaining candidates and is not scan-prone. `$or`/`$nor` selectors that cannot use a generated named index emit an actionable warning deduplicated per model/redacted selector/sort shape, and scan-prone operator warnings are deduplicated per redacted selector shape: dedup keys use redacted selector shapes (literal leaves replaced by type tags such as `<string>` and `<number>`) so selector literals are never written to warning logs, and the dedup sets are bounded (`BoundedWarningDedupSet`, `MAX_WARNING_DEDUP_KEYS = 1000`, oldest-key eviction when full), so a shape can warn again once 1000 other distinct shapes evict it. When no valid candidate exists, no `use_index` is attached (strict mode still throws `IndexPlanningError`).
   - **Operator Translation**: Converts Decaf.ts core operators to CouchDB Mango operators
   - **Warning Redaction and Deduplication**: `redactSelectorShape(...)` reduces a Mango selector to a value-free structural shape, replacing literal leaves with type tags (`<string>`, `<number>`, `<boolean>`, `<null>`, `<date>`, `<regexp>`, `<bigint>`, plus `<circular>`/`<max-depth>`/`<truncated>` placeholders for pathological input) while preserving object keys and array structure. `buildRedactedMangoWarningDetails(...)` builds the redacted `{ warning, selector, sort, use_index, fields, limit, skip }` details and stable dedup key used by Nano/Pouch `raw()` warnings; `safeJsonStringify(...)` serializes without throwing (`<bigint>` placeholder, `<unserializable>` on failure). `BoundedWarningDedupSet` tracks recently seen keys up to a limit (default `MAX_WARNING_DEDUP_KEYS = 1000`, refreshing recency on repeats and evicting the oldest key when full) so warning dedup stays memory-bounded. All five are exported from the package root (`src/query/redact.ts`, re-exported via `src/query/index.ts`).

3. **Indexing**: Tools for creating and managing CouchDB indexes:
   - **Index Generation**: Automatically generates appropriate index configurations based on model metadata and validates them with `validateGeneratedIndexes(...)`. `generateIndexes(...)` throws `IndexError` when an index repeats a field; `findGeneratedIndexIssues(...)` reports the offending index, field, and field list without throwing.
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

This module serves as a bridge between your application and CouchDB, abstracting away the complexities of the database while providing a type-safe, consistent API that integrates seamlessly with the rest of the Decaf.ts ecosystem.
