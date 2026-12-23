### Description

The Decaf CouchDB Module is a versatile persistence layer designed to provide seamless integration between the Decaf.ts framework and CouchDB databases. It offers a comprehensive set of tools and abstractions that simplify working with CouchDB's unique features while maintaining type safety and following best practices.

#### Core Components

1. **CouchDBAdapter**: An abstract base class that provides the foundation for CouchDB database operations. It handles CRUD plumbing, revision metadata, table-scoped document ids, error translation, statement creation, and initialization of model indexes. Concrete backends such as `@decaf-ts/for-nano` and `@decaf-ts/for-pouch` extend it; you can extend it yourself for other CouchDB clients.

2. **Query System**: A powerful query builder with support for CouchDB's Mango queries:
   - **CouchDBStatement**: Provides a fluent interface for building type-safe Mango queries
   - **CouchDBPaginator**: Implements pagination for query results using CouchDB's bookmark system
   - **Index planner**: Attaches generated `use_index` hints or throws `IndexPlanningError` when a query cannot be served safely
   - **Operator Translation**: Converts Decaf.ts core operators to CouchDB Mango operators

3. **Indexing**: Tools for creating and managing CouchDB indexes:
   - **Index Generation**: Automatically generates appropriate index configurations based on model metadata
   - **Index Management**: Utilities for creating and maintaining indexes

4. **Sequence support**: `for-couchdb` does not ship a dedicated `CouchDBSequence` class. `adapter.Sequence(...)` uses core's repository-backed `Sequence` implementation, which stores sequence state as documents in the backend database.

5. **Error Handling**: Specialized error types and utilities for handling CouchDB-specific errors:
   - **Error Translation**: `adapter.parseError(...)` converts CouchDB error codes and messages to Decaf.ts error types (`ConflictError`, `NotFoundError`, `ConnectionError`, `IndexError`, `InternalError`)
   - **IndexError / IndexPlanningError**: Specialized errors for index creation and Mango index planning failures

6. **Utilities**: Helper functions for common CouchDB operations:
   - **Authentication**: `reAuth(...)` refreshes CouchDB authentication
   - **Connection Management**: `wrapDocumentScope(...)` wraps a database scope with re-authentication and exposes the native connection under `??native`
   - **Document Processing**: `testReservedAttributes(...)`, `generateIndexDoc(...)`, and metadata helpers (`setMetadata`/`getMetadata`/`removeMetadata`) manage CouchDB document shape and revision metadata

7. **Aggregate views**: Decorators `groupBy`, `count`, `sum`, `min`, `max`, and `distinct` describe design-document views; `generateViews(...)` and `generateViewIndexes(...)` produce the design docs and supporting indexes.

This module serves as a bridge between your application and CouchDB, abstracting away the complexities of the database while providing a type-safe, consistent API that integrates seamlessly with the rest of the Decaf.ts ecosystem.
