import {
  Adapter,
  AdapterFlags,
  PersistenceKeys,
  ConnectionError,
  Paginator,
  RawResult,
  ContextualArgs,
  MaybeContextualArg,
  PreparedModel,
  CONDITIONAL_UPDATE_GUARD,
  type ConditionalUpdateGuard,
} from "@decaf-ts/core";
import { CouchDBKeys, reservedAttributes } from "./constants";
import {
  BaseError,
  ConflictError,
  InternalError,
  NotFoundError,
  prefixMethod,
  type PrimaryKeyType,
} from "@decaf-ts/db-decorators";
import { Model } from "@decaf-ts/decorator-validation";
import { IndexError } from "./errors";
import { type CouchDBFlags, type MangoQuery, ViewResponse } from "./types";
import { CouchDBPaginator, CouchDBStatement } from "./query";
import { Context } from "@decaf-ts/core";
import { type Constructor } from "@decaf-ts/decoration";
import { final } from "@decaf-ts/logging";
import { CouchDBRepository } from "./repository";
import { getMetadata, removeMetadata, setMetadata } from "./metadata";
import { Repository } from "@decaf-ts/core";

/**
 * @description Abstract adapter for CouchDB database operations
 * @summary Provides a base implementation for CouchDB database operations, including CRUD operations, sequence management, and error handling. It also owns the model-registration and index lifecycle: managed models are collected from flavour and alias registrations plus repository registration hooks, and generated indexes are created idempotently during initialization.
 * @template Y - The scope type
 * @template F - The repository flags type
 * @template C - The context type
 * @param {Y} scope - The scope for the adapter
 * @param {string} flavour - The flavour of the adapter
 * @param {string} [alias] - Optional alias for the adapter
 * @class
 * @example
 * // Example of extending CouchDBAdapter
 * class MyCouchDBAdapter extends CouchDBAdapter<MyScope, MyFlags, MyContext> {
 *   constructor(scope: MyScope) {
 *     super(scope, 'my-couchdb', 'my-alias');
 *   }
 *
 *   // Implement abstract methods
 *   async index<M extends Model>(...models: Constructor<M>[]): Promise<void> {
 *     // Implementation
 *   }
 *
 *   async raw<R>(rawInput: MangoQuery, docsOnly: boolean): Promise<R> {
 *     // Implementation
 *   }
 *
 *   async create(tableName: string, id: string | number, model: Record<string, any>, ...args: any[]): Promise<Record<string, any>> {
 *     // Implementation
 *   }
 *
 *   async read(tableName: string, id: string | number, ...args: any[]): Promise<Record<string, any>> {
 *     // Implementation
 *   }
 *
 *   async update(tableName: string, id: string | number, model: Record<string, any>, ...args: any[]): Promise<Record<string, any>> {
 *     // Implementation
 *   }
 *
 *   async delete(tableName: string, id: string | number, ...args: any[]): Promise<Record<string, any>> {
 *     // Implementation
 *   }
 * }
 */
export abstract class CouchDBAdapter<
  CONF,
  CONN,
  C extends Context<any>,
> extends Adapter<CONF, CONN, MangoQuery, C> {
  // Index-lifecycle invariant:
  // _registeredModels remembers models registered via registerModel/ensureIndexes,
  // including before initialize(), so modelConstructors() unions them with flavour
  // and alias registrations and each model is indexed once.
  // _indexPromises coalesces concurrent per-model index work and lets initialize()
  // and shutdown() await it; _indexedModels records successful completion so later
  // registrations skip already-indexed models while failures can be retried.
  // _initialization single-flights concurrent initialize() calls and _initialized
  // records completion so a later registerModel() queues ensureIndexes(model).
  private readonly _registeredModels = new Set<Constructor<Model>>();
  private readonly _indexedModels = new Set<Constructor<Model>>();
  private readonly _indexPromises = new Map<
    Constructor<Model>,
    Promise<void>
  >();
  private _initialization?: Promise<void>;
  private _initialized = false;

  protected constructor(scope: CONF, flavour: string, alias?: string) {
    super(scope, flavour, alias);
    [this.create, this.createAll, this.update, this.updateAll].forEach((m) => {
      const name = m.name;
      prefixMethod(this, m, (this as any)[name + "Prefix"]);
    });
  }

  /**
   * @description Creates a new CouchDB statement for querying
   * @summary Factory method that creates a new CouchDBStatement instance for building queries
   * @template M - The model type
   * @return {CouchDBStatement<M, any>} A new CouchDBStatement instance
   */
  Statement<M extends Model>(
    overrides?: Partial<CouchDBFlags>
  ): CouchDBStatement<M, Adapter<CONF, CONN, MangoQuery, C>, any>;
  @final()
  Statement<M extends Model>(
    overrides?: Partial<AdapterFlags>
  ): CouchDBStatement<M, Adapter<CONF, CONN, MangoQuery, C>, any> {
    return new CouchDBStatement(this, overrides as Partial<CouchDBFlags>);
  }

  override Paginator<M extends Model>(
    query: MangoQuery,
    size: number,
    clazz: Constructor<M>
  ): Paginator<M, any, MangoQuery> {
    return new CouchDBPaginator(this, query, size, clazz);
  }

  /**
   * @description Collects the model constructors managed by this adapter
   * @summary Returns the deduplicated union of models registered for the adapter's flavour, models registered for its alias (when the alias differs from the flavour), and models registered through {@link CouchDBAdapter.registerModel} or {@link CouchDBAdapter.ensureIndexes}. Errors raised while reading a flavour's model list are ignored so an unregistered flavour does not block initialization.
   * @template M - The model type
   * @returns {Array<Constructor<M>>} The model constructors to index
   */
  protected modelConstructors<M extends Model>(): Constructor<M>[] {
    const models = new Set<Constructor<M>>();
    const addFlavour = (flavour: string) => {
      try {
        Adapter.models<M>(flavour).forEach((model) => models.add(model));
      } catch (e) {
        void e;
        return;
      }
    };
    addFlavour(this.flavour);
    if (this.alias && this.alias !== this.flavour) addFlavour(this.alias);
    this._registeredModels.forEach((model) =>
      models.add(model as unknown as Constructor<M>)
    );
    return Array.from(models);
  }

  /**
   * @description Ensures generated indexes exist for the given models
   * @summary Registers each supplied model and creates its indexes through the adapter's {@link CouchDBAdapter.index} implementation. Indexing is idempotent and coalesced per model: an already-indexed model is skipped, concurrent calls for the same model share one in-flight promise, and the model is marked indexed only after `index()` resolves. Failures are logged per model and never reject the returned promise, so one failing model does not prevent the remaining models or adapter initialization from completing.
   * @template M - The model type
   * @param {...Constructor<M>} models - Model constructors whose indexes should be created; falsy entries are ignored
   * @returns {Promise<void>} A promise that resolves after every requested model has been attempted
   * @mermaid
   * %%{init: {"theme":"base","themeVariables":{"actorBkg":"#eef4ff","actorBorder":"#a9c4f5","actorTextColor":"#1f2937","activationBkgColor":"#eef4ff","activationBorderColor":"#a9c4f5","signalColor":"#1f2937","signalTextColor":"#1f2937"}}}%%
   * sequenceDiagram
   *   autonumber
   *   participant Caller
   *   participant Adapter as CouchDBAdapter
   *   participant Index as index(model)
   *
   *   Caller->>Adapter: ensureIndexes(models)
   *   activate Adapter
   *   loop Each requested model
   *     alt already indexed
   *       Adapter-->>Caller: skip model
   *     else promise already in flight
   *       Adapter->>Adapter: reuse coalesced promise
   *     else new model
   *       Adapter->>Index: index(model)
   *       activate Index
   *       alt index succeeds
   *         Index-->>Adapter: resolved
   *         deactivate Index
   *         Adapter->>Adapter: mark model indexed
   *       else index fails
   *         Index-->>Adapter: error
   *         deactivate Index
   *         Adapter->>Adapter: log error for model
   *       end
   *     end
   *   end
   *   Adapter-->>Caller: resolve after pending models settle
   *   deactivate Adapter
   */
  async ensureIndexes<M extends Model>(
    ...models: Constructor<M>[]
  ): Promise<void> {
    const pending: Promise<void>[] = [];
    models.forEach((model) => {
      if (!model) return;
      const target = model as unknown as Constructor<Model>;
      this._registeredModels.add(target);
      if (this._indexedModels.has(target)) return;
      let promise = this._indexPromises.get(target);
      if (!promise) {
        promise = (async () => {
          try {
            await this.index(model);
            this._indexedModels.add(target);
          } catch (e: any) {
            this.log.error(
              `Failed to create indexes for ${model?.name ?? "model"}: ${e?.message ?? e}`
            );
          } finally {
            this._indexPromises.delete(target);
          }
        })();
        this._indexPromises.set(target, promise);
      }
      pending.push(promise);
    });
    await Promise.all(pending);
  }

  /**
   * @description Waits for pending index creation to settle
   * @summary Awaits every in-flight per-model index promise tracked by this adapter. Subclasses call it before executing queries so the first query does not race index creation queued by model registration.
   * @returns {Promise<void>} A promise that resolves when all pending index attempts settle
   */
  protected async settleIndexes(): Promise<void> {
    const pending = Array.from(this._indexPromises.values());
    if (pending.length) await Promise.all(pending);
  }

  /**
   * @description Registers a model for indexing with this CouchDB adapter
   * @summary Adds the model to the adapter's registered model set and queues its index creation through {@link CouchDBAdapter.ensureIndexes} when initialization has started or already completed. Before initialization starts, the model is only remembered and is included by {@link CouchDBAdapter.initialize} through {@link CouchDBAdapter.modelConstructors}.
   * @template M - The model type
   * @param {Constructor<M>} model - The model constructor to register; falsy values are ignored
   */
  override registerModel<M extends Model>(model: Constructor<M>): void {
    if (!model) return;
    const target = model as unknown as Constructor<Model>;
    this._registeredModels.add(target);
    if (this._initialized || this._initialization) {
      void this.ensureIndexes(model);
    }
  }

  /**
   * @description Initializes the adapter by creating indexes for all managed models
   * @summary Indexes the union of models registered for the adapter's flavour, models registered for its alias, and models registered through {@link CouchDBAdapter.registerModel} or {@link CouchDBAdapter.ensureIndexes}. Concurrent `initialize()` calls share the same in-flight promise instead of starting duplicate work. Per-model index failures are logged and do not reject initialization, and the promise resolves after all pending index attempts settle.
   * @returns {Promise<void>} A promise that resolves when indexing has settled
   * @mermaid
   * %%{init: {"theme":"base","themeVariables":{"actorBkg":"#eef4ff","actorBorder":"#a9c4f5","actorTextColor":"#1f2937","activationBkgColor":"#eef4ff","activationBorderColor":"#a9c4f5","signalColor":"#1f2937","signalTextColor":"#1f2937"}}}%%
   * sequenceDiagram
   *   autonumber
   *   participant Caller
   *   participant Adapter as CouchDBAdapter
   *   participant Index as index(model)
   *
   *   Caller->>Adapter: initialize()
   *   activate Adapter
   *   Adapter->>Adapter: modelConstructors() (flavour + alias + registered)
   *   Adapter->>Index: ensureIndexes(models)
   *   activate Index
   *   Index-->>Adapter: per-model attempts settle (failures logged)
   *   deactivate Index
   *   Adapter->>Adapter: settleIndexes()
   *   Adapter->>Adapter: mark initialized
   *   Adapter-->>Caller: resolved
   *   deactivate Adapter
   */
  override async initialize(): Promise<void> {
    if (this._initialization) return this._initialization;
    const run = (async () => {
      await this.ensureIndexes(...this.modelConstructors());
      await this.settleIndexes();
      this._initialized = true;
    })();
    this._initialization = run;
    try {
      await run;
    } finally {
      if (this._initialization === run) this._initialization = undefined;
    }
  }

  /**
   * @description Shuts down the adapter after settling pending index work
   * @summary Awaits any in-flight index promises tracked by this adapter through {@link CouchDBAdapter.settleIndexes} before delegating to the base adapter `shutdown`, so teardown does not close the connection while generated indexes are still being created. A failure while settling indexes is logged and swallowed so the base shutdown still runs; errors raised by the base shutdown itself propagate to the caller.
   * @param {...MaybeContextualArg<C>} args - Contextual shutdown arguments forwarded to the base adapter shutdown
   * @returns {Promise<void>} A promise that resolves after pending indexes settle and the base shutdown completes
   * @mermaid
   * %%{init: {"theme":"base","themeVariables":{"actorBkg":"#eef4ff","actorBorder":"#a9c4f5","actorTextColor":"#1f2937","activationBkgColor":"#eef4ff","activationBorderColor":"#a9c4f5","signalColor":"#1f2937","signalTextColor":"#1f2937"}}}%%
   * sequenceDiagram
   *   autonumber
   *   participant Caller
   *   participant Adapter as CouchDBAdapter
   *   participant Base as Adapter
   *
   *   Caller->>Adapter: shutdown(args)
   *   activate Adapter
   *   Adapter->>Adapter: settleIndexes()
   *   alt settling fails
   *     Adapter->>Adapter: log error
   *   end
   *   Adapter->>Base: super.shutdown(...args)
   *   activate Base
   *   Base-->>Adapter: resolved
   *   deactivate Base
   *   Adapter-->>Caller: resolved
   *   deactivate Adapter
   */
  override async shutdown(...args: MaybeContextualArg<C>): Promise<void> {
    try {
      await this.settleIndexes();
    } catch (e: any) {
      this.log.error(
        `Failed to settle pending indexes during shutdown: ${e?.message ?? e}`
      );
    }
    await super.shutdown(...args);
  }

  override repository<
    R extends Repository<any, Adapter<CONF, CONN, MangoQuery, C>>,
  >(): Constructor<R> {
    return CouchDBRepository as unknown as Constructor<R>;
  }

  /**
   * @description Indicates that CouchDB-family adapters enforce conditional updates
   * @summary Always returns `true`. Conditional updates are enforced in two stages:
   * {@link CouchDBRepository.updatePrefix} reads the persisted document and evaluates the `CONDITIONAL_UPDATE_GUARD`
   * before merge and validation, throwing `ConflictError` when the guard rejects; the adapter's guarded update path
   * then performs the strict quorum write and `202` confirmation through {@link CouchDBAdapter.strictConditionalUpdate},
   * preserving CouchDB `_rev` compare-and-swap conflict detection. Subclasses such as the Nano and Pouch adapters
   * inherit this capability and use the strict remote-HTTP path when a guard is present, falling back to
   * `insert`/`put` for unguarded updates or local transports.
   * @returns {boolean} Always `true`
   */
  override supportsConditionalUpdate(): boolean {
    return true;
  }

  /**
   * @description Cached cluster write/read quorum used by strict conditional updates
   * @summary Computed once from the database info `cluster.n` response by
   * {@link CouchDBAdapter.strictConditionalUpdate} and reused for subsequent guarded writes.
   */
  private _conditionalQuorum?: number;

  /**
   * @description Extracts the conditional update guard from contextual arguments
   * @summary Scans `args` in reverse to find the last {@link Context} instance and reads the
   * `CONDITIONAL_UPDATE_GUARD` flag from it. Returns `undefined` when no context is supplied or the context does not
   * carry a guard, letting callers fall back to their standard unguarded write path.
   * @param {...any[]} args - Operation arguments; the operation `Context` may appear at any position
   * @returns {ConditionalUpdateGuard | undefined} The registered guard predicate, or `undefined` when absent
   */
  protected conditionalUpdateGuard(
    ...args: any[]
  ): ConditionalUpdateGuard | undefined {
    const ctx = [...args]
      .reverse()
      .find((arg) => arg instanceof Context) as Context<any> | undefined;
    return (ctx as any)?.getOrUndefined?.(
      CONDITIONAL_UPDATE_GUARD
    ) as ConditionalUpdateGuard | undefined;
  }

  /**
   * @description Persists a document with a strict quorum write and read confirmation
   * @summary Writes a full CouchDB document through the supplied transport callback using a write quorum equal to
   * the cluster size `cluster.n` (read once from the database info endpoint and cached, falling back to `1` when
   * the cluster size is unavailable).
   * A `201` response resolves with the write body; `409` throws `ConflictError`; `202` waits briefly, reads the
   * document with the same quorum (`?r=<quorum>&conflicts=true`) and accepts the write only when the stored `_rev`
   * matches the revision returned by the `PUT`, otherwise throwing `ConflictError` because the update was superseded;
   * `404` throws `NotFoundError`; any other status throws `InternalError` using CouchDB's `reason` or `error` when
   * present. The document identifier is URL-encoded before it is appended to the request path.
   * @param {string} docId - The CouchDB document identifier to write
   * @param {Record<string, any>} record - The full document payload, serialized as the JSON request body
   * @param {function(string, Object): Promise<Object>} request - Transport callback invoked as `request(path, init)` relative to the database root; `init` provides `method`, `headers` and an optional JSON `body`, and the returned response must expose its HTTP `status` and an async `json()` parser
   * @returns {Promise<{ rev: string }>} The accepted CouchDB write body containing the new document `rev`
   * @throws {ConflictError} When CouchDB returns `409` or a `202` write is not confirmed by the follow-up read
   * @throws {NotFoundError} When CouchDB returns `404`
   * @throws {InternalError} When CouchDB returns any other non-success status
   * @mermaid
   * %%{init: {"theme":"base","themeVariables":{"actorBkg":"#eef4ff","actorBorder":"#a9c4f5","actorTextColor":"#1f2937","activationBkgColor":"#eef4ff","activationBorderColor":"#a9c4f5","signalColor":"#1f2937","signalTextColor":"#1f2937"}}}%%
   * sequenceDiagram
   *   autonumber
   *   participant Caller
   *   participant Adapter as CouchDBAdapter
   *   participant Transport as request
   *
   *   Caller->>Adapter: strictConditionalUpdate(docId, record, request)
   *   activate Adapter
   *   alt quorum not cached
   *     Adapter->>Transport: GET "" (database info)
   *     activate Transport
   *     Transport-->>Adapter: status + json() with cluster.n
   *     deactivate Transport
   *     Adapter->>Adapter: cache quorum = max(1, cluster.n)
   *   end
   *   Adapter->>Transport: PUT "docId?w=quorum" (JSON record)
   *   activate Transport
   *   Transport-->>Adapter: response
   *   deactivate Transport
   *   alt status 201
   *     Adapter-->>Caller: write body {rev}
   *   else status 409
   *     Adapter-->>Caller: throw ConflictError
   *   else status 202
   *     Adapter->>Adapter: wait 15ms
   *     Adapter->>Transport: GET "docId?r=quorum&conflicts=true"
   *     activate Transport
   *     Transport-->>Adapter: stored document
   *     deactivate Transport
   *     alt stored._rev matches putBody.rev
   *       Adapter-->>Caller: write body {rev}
   *     else superseded
   *       Adapter-->>Caller: throw ConflictError
   *     end
   *   else status 404
   *     Adapter-->>Caller: throw NotFoundError
   *   else other status
   *     Adapter-->>Caller: throw InternalError
   *   end
   *   deactivate Adapter
   */
  protected async strictConditionalUpdate(
    docId: string,
    record: Record<string, any>,
    request: (
      path: string,
      init: {
        method: string;
        headers: Record<string, string>;
        body?: string;
      }
    ) => Promise<{ status: number; json(): Promise<any> }>
  ): Promise<{ rev: string }> {
    let quorum = this._conditionalQuorum;
    if (!quorum) {
      const infoResponse = await request("", {
        method: "GET",
        headers: { Accept: "application/json" },
      });
      const info =
        infoResponse.status >= 200 && infoResponse.status < 300
          ? await infoResponse.json().catch(() => ({}))
          : {};
      quorum = Math.max(1, Number(info?.cluster?.n) || 1);
      this._conditionalQuorum = quorum;
    }
    const path = encodeURIComponent(docId);
    const putResponse = await request(`${path}?w=${quorum}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(record),
    });
    const putBody = await putResponse.json().catch(() => ({}));
    if (putResponse.status === 201) return putBody;
    if (putResponse.status === 409)
      throw new ConflictError(
        putBody?.reason || "Document update conflict"
      );
    if (putResponse.status === 202) {
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
      const getResponse = await request(`${path}?r=${quorum}&conflicts=true`, {
        method: "GET",
        headers: { Accept: "application/json" },
      });
      const stored = await getResponse.json().catch(() => ({}));
      if (
        getResponse.status >= 200 &&
        getResponse.status < 300 &&
        putBody?.rev &&
        stored?._rev === putBody.rev
      )
        return putBody;
      throw new ConflictError(
        `Conditional update for ${docId} was superseded`
      );
    }
    if (putResponse.status === 404)
      throw new NotFoundError(
        putBody?.reason || `Record with id ${docId} not found`
      );
    throw new InternalError(
      putBody?.reason ||
        putBody?.error ||
        `Failed to update doc id: ${docId} (${putResponse.status})`
    );
  }

  /**
   * @description Creates indexes for the given models
   * @summary Abstract method that must be implemented to create database indexes for the specified models. Implementations typically call {@link generateIndexes}, which normalizes and deduplicates each index's indexed field and composition list on the first pass so generated declarations never repeat a field.
   * @template M - The model type
   * @param {...Constructor<M>} models - The model constructors to create indexes for
   * @return {Promise<void>} A promise that resolves when all indexes are created
   */
  protected abstract index<M extends Model>(
    ...models: Constructor<M>[]
  ): Promise<void>;

  /**
   * @description Executes a raw Mango query against the database
   * @summary Abstract method that must be implemented to execute raw Mango queries. Implementations may treat the first
   * additional argument as a boolean `docsOnly` flag before the contextual arguments provided by repositories.
   * @template R - The result type
   * @param {MangoQuery} rawInput - The raw Mango query to execute
   * @param {...MaybeContextualArg<C>} args - Optional `docsOnly` flag followed by contextual arguments
   * @return {Promise<R>} A promise that resolves to the query result
   */
  abstract override raw<R, D extends boolean>(
    rawInput: MangoQuery,
    docsOnly: D,
    ...args: ContextualArgs<C>
  ): Promise<RawResult<R, D>>;

  /**
   * @description Executes a CouchDB view query
   * @summary Invokes a design document view and returns its response
   * @template R - The view response type
   * @param {string} ddoc - Design document name
   * @param {string} view - View name
   * @param {Record<string, any>} options - Mango query options
   * @param {...ContextualArgs<C>} args - Optional contextual arguments
   * @return {Promise<ViewResponse<R>>} The view response
   */
  abstract view<R>(
    ddoc: string,
    view: string,
    options: Record<string, any>,
    ...args: ContextualArgs<C>
  ): Promise<ViewResponse<R>>;

  /**
   * @description Assigns metadata to a model
   * @summary Adds revision metadata to a model as a non-enumerable property
   * @param {Record<string, any>} model - The model to assign metadata to
   * @param {string} rev - The revision string to assign
   * @return {Record<string, any>} The model with metadata assigned
   */
  @final()
  protected assignMetadata(
    model: Record<string, any>,
    rev: string
  ): Record<string, any> {
    if (!rev) return model;
    setMetadata(model as any, rev);
    return model;
  }

  /**
   * @description Assigns metadata to multiple models
   * @summary Adds revision metadata to multiple models as non-enumerable properties
   * @param models - The models to assign metadata to
   * @param {string[]} revs - The revision strings to assign
   * @return The models with metadata assigned
   */
  @final()
  protected assignMultipleMetadata(
    models: Record<string, any>[],
    revs: string[]
  ): Record<string, any>[] {
    models.forEach((m, i) => {
      setMetadata(m as any, revs[i]);
      return m;
    });
    return models;
  }

  /**
   * @description Normalizes a top-level model value for persistence
   * @summary An explicit `null` clears the property. List relations (one-to-many
   * and many-to-many) are stored as an empty array; every other property is
   * omitted from the document, so a cleared property is stored exactly like one
   * that was never set. Callers skip the returned `undefined`.
   * @template M - The model type
   * @param {Constructor<M>} clazz - The model constructor
   * @param {string} key - The property name
   * @param {any} value - The value to normalize
   * @return The value to persist, or `undefined` when the property must be omitted
   */
  protected normalizeNullProperty<M extends Model>(
    clazz: Constructor<M>,
    key: keyof M | string,
    value: any
  ): any {
    if (value !== null) return value;
    let relation: { key?: string } | undefined;
    try {
      relation = Model.relations(clazz, key as keyof M) as unknown as {
        key?: string;
      };
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (e: unknown) {
      relation = undefined;
    }
    return relation?.key === PersistenceKeys.ONE_TO_MANY ||
      relation?.key === PersistenceKeys.MANY_TO_MANY
      ? []
      : undefined;
  }

  override prepare<M extends Model>(
    model: M,
    ...args: ContextualArgs<C>
  ): PreparedModel {
    const { log } = this.logCtx(args, this.prepare);
    const split = model.segregate();
    const result = Object.entries(split.model).reduce(
      (accum: Record<string, any>, [key, val]) => {
        if (typeof val === "undefined") return accum;
        const mappedProp: string = Model.columnName(
          model.constructor as Constructor<M>,
          key as keyof M
        );
        if (this.isReserved(mappedProp))
          throw new InternalError(`Property name ${mappedProp} is reserved`);
        val = this.normalizeNullProperty(
          model.constructor as Constructor<M>,
          key as keyof M,
          val
        );
        if (typeof val === "undefined") return accum;
        val = val instanceof Date ? new Date(val) : val;
        accum[mappedProp] = val;
        return accum;
      },
      {}
    );
    if ((model as any)[PersistenceKeys.METADATA]) {
      // TODO movo to couchdb
      log.silly(
        `Passing along persistence metadata for ${(model as any)[PersistenceKeys.METADATA]}`
      );
      Object.defineProperty(result, PersistenceKeys.METADATA, {
        enumerable: false,
        writable: true,
        configurable: true,
        value: (model as any)[PersistenceKeys.METADATA],
      });
    }

    return {
      record: result,
      id: model[Model.pk(model.constructor as Constructor<M>)] as string,
      transient: split.transient,
    };
  }

  /**
   * @description Prepares a record for creation
   * @summary Adds necessary CouchDB fields to a record before creation
   * @param {string} tableName - The name of the table
   * @param {string|number} id - The ID of the record
   * @param {Record<string, any>} model - The model to prepare
   * @return A tuple containing the tableName, id, and prepared record
   */
  @final()
  protected createPrefix<M extends Model>(
    clazz: Constructor<M>,
    id: PrimaryKeyType,
    model: Record<string, any>,
    ...args: ContextualArgs<C>
  ): [Constructor<M>, PrimaryKeyType, Record<string, any>, ...any[], Context] {
    const { ctxArgs } = this.logCtx(args, this.createPrefix);
    const tableName = Model.tableName(clazz);
    const record: Record<string, any> = {};
    Object.assign(record, model);
    // Set the discriminator fields AFTER Object.assign so model data cannot
    // overwrite the table membership or document id. isReserved() blocks
    // mapping these via @column, but this guards against any other path that
    // might surface these keys on the prepared record.
    record[CouchDBKeys.TABLE] = tableName;
    record[CouchDBKeys.ID] = this.generateId(tableName, id as any);
    return [clazz, id, record, ...ctxArgs];
  }

  /**
   * @description Creates a new record in the database
   * @summary Abstract method that must be implemented to create a new record
   * @param {string} tableName - The name of the table
   * @param {string|number} id - The ID of the record
   * @param {Record<string, any>} model - The model to create
   * @param {...any[]} args - Additional arguments
   * @return {Promise<Record<string, any>>} A promise that resolves to the created record
   */
  abstract override create<M extends Model>(
    tableName: Constructor<M>,
    id: PrimaryKeyType,
    model: Record<string, any>,
    ...args: ContextualArgs<C>
  ): Promise<Record<string, any>>;

  /**
   * @description Prepares multiple records for creation
   * @summary Adds necessary CouchDB fields to multiple records before creation
   * @param {string} tableName - The name of the table
   * @param {string[]|number[]} ids - The IDs of the records
   * @param models - The models to prepare
   * @return A tuple containing the tableName, ids, and prepared records
   * @throws {InternalError} If ids and models arrays have different lengths
   */
  @final()
  protected createAllPrefix<M extends Model>(
    clazz: Constructor<M>,
    ids: string[] | number[],
    models: Record<string, any>[],
    ...args: ContextualArgs<C>
  ) {
    const tableName = Model.tableName(clazz);
    if (ids.length !== models.length)
      throw new InternalError("Ids and models must have the same length");
    const { ctxArgs } = this.logCtx(args, this.createAllPrefix);
    const records = ids.map((id, count) => {
      const record: Record<string, any> = {};
      Object.assign(record, models[count]);
      // Discriminator fields set AFTER Object.assign (see createPrefix).
      record[CouchDBKeys.TABLE] = tableName;
      record[CouchDBKeys.ID] = this.generateId(tableName, id);
      return record;
    });
    return [clazz, ids, records, ...ctxArgs];
  }

  /**
   * @description Reads a record from the database
   * @summary Abstract method that must be implemented to read a record
   * @param {string} tableName - The name of the table
   * @param {string|number} id - The ID of the record
   * @param {...any[]} args - Additional arguments
   * @return {Promise<Record<string, any>>} A promise that resolves to the read record
   */
  abstract override read<M extends Model>(
    tableName: Constructor<M>,
    id: PrimaryKeyType,
    ...args: ContextualArgs<C>
  ): Promise<Record<string, any>>;

  /**
   * @description Prepares a record for update
   * @summary Adds necessary CouchDB fields to a record before update
   * @param {string} tableName - The name of the table
   * @param {string|number} id - The ID of the record
   * @param model - The model to prepare
   * @param [args] - optional args for subclassing
   * @return A tuple containing the tableName, id, and prepared record
   * @throws {InternalError} If no revision number is found in the model
   */
  @final()
  updatePrefix<M extends Model>(
    clazz: Constructor<M>,
    id: PrimaryKeyType,
    model: Record<string, any>,
    ...args: ContextualArgs<C>
  ) {
    const tableName = Model.tableName(clazz);
    const { ctxArgs } = this.logCtx(args, this.updatePrefix);
    const record: Record<string, any> = {};
    const rev = model[PersistenceKeys.METADATA];
    if (!rev)
      throw new InternalError(
        `No revision number found for record with id ${id}`
      );
    Object.assign(record, model);
    // Discriminator fields set AFTER Object.assign (see createPrefix).
    record[CouchDBKeys.TABLE] = tableName;
    record[CouchDBKeys.ID] = this.generateId(tableName, id);
    record[CouchDBKeys.REV] = rev;
    return [clazz, id, record, ...ctxArgs];
  }

  /**
   * @description Updates a record in the database
   * @summary Abstract method that must be implemented to update a record
   * @param {string} tableName - The name of the table
   * @param {string|number} id - The ID of the record
   * @param {Record<string, any>} model - The model to update
   * @param {any[]} args - Additional arguments
   * @return A promise that resolves to the updated record
   */
  abstract override update<M extends Model>(
    tableName: Constructor<M>,
    id: PrimaryKeyType,
    model: Record<string, any>,
    ...args: ContextualArgs<C>
  ): Promise<Record<string, any>>;

  /**
   * @description Prepares multiple records for update
   * @summary Adds necessary CouchDB fields to multiple records before update
   * @param {string} tableName - The name of the table
   * @param {string[]|number[]} ids - The IDs of the records
   * @param models - The models to prepare
   * @return A tuple containing the tableName, ids, and prepared records
   * @throws {InternalError} If ids and models arrays have different lengths or if no revision number is found in a model
   */
  @final()
  protected updateAllPrefix<M extends Model>(
    clazz: Constructor<M>,
    ids: PrimaryKeyType[],
    models: Record<string, any>[],
    ...args: ContextualArgs<C>
  ) {
    const tableName = Model.tableName(clazz);
    if (ids.length !== models.length)
      throw new InternalError("Ids and models must have the same length");
    const { ctxArgs } = this.logCtx(args, this.updateAllPrefix);
    const records = ids.map((id, count) => {
      const record: Record<string, any> = {};
      const rev = models[count][PersistenceKeys.METADATA];
      if (!rev)
        throw new InternalError(
          `No revision number found for record with id ${id}`
        );
      Object.assign(record, models[count]);
      // Discriminator fields set AFTER Object.assign (see createPrefix).
      record[CouchDBKeys.TABLE] = tableName;
      record[CouchDBKeys.ID] = this.generateId(tableName, id);
      record[CouchDBKeys.REV] = rev;
      return record;
    });
    return [clazz, ids, records, ...ctxArgs];
  }

  /**
   * @description Deletes a record from the database
   * @summary Abstract method that must be implemented to delete a record
   * @param {Constructor<M>} tableName - The name of the table
   * @param {PrimaryKeyType} id - The ID of the record
   * @param {any[]} args - Additional arguments
   * @return A promise that resolves to the deleted record
   */
  abstract override delete<M extends Model>(
    tableName: Constructor<M>,
    id: PrimaryKeyType,
    ...args: ContextualArgs<C>
  ): Promise<Record<string, any>>;

  protected async persistDocument<M extends Model>(
    verb: "insert" | "update",
    tableName: Constructor<M>,
    id: PrimaryKeyType,
    model: Record<string, any>,
    write: () => Promise<{ ok?: boolean; rev?: string }>,
    tableLabel?: string
  ): Promise<Record<string, any>> {
    let response: { ok?: boolean; rev?: string };
    try {
      response = await write();
    } catch (e: any) {
      throw this.parseError(e);
    }
    if (!response.ok)
      throw new InternalError(
        `Failed to ${verb} doc id: ${id} in table ${tableLabel ?? Model.tableName(tableName)}`
      );
    return this.assignMetadata(model, response.rev as string);
  }

  protected async bulkPersistDocuments(
    models: Record<string, any>[],
    write: () => Promise<
      Array<{ ok?: boolean; rev?: string; error?: unknown; reason?: string }>
    >
  ): Promise<Record<string, any>[]> {
    let response: Array<{
      ok?: boolean;
      rev?: string;
      error?: unknown;
      reason?: string;
    }>;
    try {
      response = await write();
    } catch (e: any) {
      throw this.parseError(e);
    }
    if (!response.every((r) => !r.error)) {
      const errors = response.reduce((accum: string[], el, i) => {
        if (el.error)
          accum.push(
            `el ${i}: ${el.error}${el.reason ? ` - ${el.reason}` : ""}`
          );
        return accum;
      }, []);
      throw new InternalError(errors.join("\n"));
    }
    return this.assignMultipleMetadata(
      models,
      response.map((r) => r.rev as string)
    );
  }

  protected async readDocument<M extends Model>(
    tableName: Constructor<M>,
    id: PrimaryKeyType,
    read: (id: string) => Promise<any>
  ): Promise<Record<string, any>> {
    const _id = this.generateId(Model.tableName(tableName), id);
    let record: Record<string, any>;
    try {
      record = await read(_id);
    } catch (e: any) {
      throw this.parseError(e);
    }
    return this.assignMetadata(record, record._rev);
  }

  protected async deleteDocument<M extends Model>(
    tableName: Constructor<M>,
    id: PrimaryKeyType,
    read: (id: string) => Promise<any>,
    remove: (id: string, rev: string) => Promise<unknown>
  ): Promise<Record<string, any>> {
    const _id = this.generateId(Model.tableName(tableName), id);
    let record: Record<string, any>;
    try {
      record = await read(_id);
      await remove(_id, record._rev);
    } catch (e: any) {
      throw this.parseError(e);
    }
    return this.assignMetadata(record, record._rev);
  }

  /**
   * @description Generates a CouchDB document ID
   * @summary Combines the table name and ID to create a CouchDB document ID
   * @param {string} tableName - The name of the table
   * @param {string|number} id - The ID of the record
   * @return {string} The generated CouchDB document ID
   */
  protected generateId(tableName: string, id: PrimaryKeyType) {
    const sep = CouchDBKeys.SEPARATOR;
    // Avoid double-prefixing when a caller already provides a fully-qualified CouchDB _id.
    // This happens in some cross-adapter flows (for example sequences) where the id may
    // already be `${tableName}${sep}${pk}`.
    if (
      typeof id === "string" &&
      id.startsWith(`${tableName}${sep}`) &&
      id.split(sep).length >= 2
    ) {
      return id;
    }
    return `${tableName}${sep}${String(id)}`;
  }

  /**
   * @description Parses an error and converts it to a BaseError
   * @summary Converts various error types to appropriate BaseError subtypes
   * @param {Error|string} err - The error to parse
   * @param {string} [reason] - Optional reason for the error
   * @return {BaseError} The parsed error as a BaseError
   */
  parseError<E extends BaseError>(err: Error | string, reason?: string): E {
    return CouchDBAdapter.parseError(err, reason);
  }

  /**
   * @description Checks if an attribute is reserved
   * @summary Determines if an attribute name is reserved in CouchDB
   * @param {string} attr - The attribute name to check
   * @return {boolean} True if the attribute is reserved, false otherwise
   */
  protected override isReserved(attr: string): boolean {
    if (attr.match(reservedAttributes)) return true;
    // Block the internal discriminator markers this adapter uses to route
    // documents to tables. Allowing a model property to map to these (e.g.
    // via @column("??table")) would let a crafted record forge its table
    // membership and leak into another table's query results.
    return attr === CouchDBKeys.TABLE || attr === CouchDBKeys.SEQUENCE;
  }

  /**
   * @description Static method to parse an error and convert it to a BaseError
   * @summary Converts various error types to appropriate BaseError subtypes based on error codes and messages
   * @param {Error|string} err - The error to parse
   * @param {string} [reason] - Optional reason for the error
   * @return {BaseError} The parsed error as a BaseError
   * @mermaid
   * sequenceDiagram
   *   participant Caller
   *   participant parseError
   *   participant ErrorTypes
   *
   *   Caller->>parseError: err, reason
   *   Note over parseError: Check if err is already a BaseError
   *   alt err is BaseError
   *     parseError-->>Caller: return err
   *   else err is string
   *     Note over parseError: Extract code from string
   *     alt code matches "already exist|update conflict"
   *       parseError->>ErrorTypes: new ConflictError(code)
   *       ErrorTypes-->>Caller: ConflictError
   *     else code matches "missing|deleted"
   *       parseError->>ErrorTypes: new NotFoundError(code)
   *       ErrorTypes-->>Caller: NotFoundError
   *     end
   *   else err has code property
   *     Note over parseError: Extract code and reason
   *   else err has statusCode property
   *     Note over parseError: Extract code and reason
   *   else
   *     Note over parseError: Use err.message as code
   *   end
   *
   *   Note over parseError: Switch on code
   *   alt code is 401, 412, or 409
   *     parseError->>ErrorTypes: new ConflictError(reason)
   *     ErrorTypes-->>Caller: ConflictError
   *   else code is 404
   *     parseError->>ErrorTypes: new NotFoundError(reason)
   *     ErrorTypes-->>Caller: NotFoundError
   *   else code is 400
   *     alt code matches "No index exists"
   *       parseError->>ErrorTypes: new IndexError(err)
   *       ErrorTypes-->>Caller: IndexError
   *     else
   *       parseError->>ErrorTypes: new InternalError(err)
   *       ErrorTypes-->>Caller: InternalError
   *     end
   *   else code matches "ECONNREFUSED"
   *     parseError->>ErrorTypes: new ConnectionError(err)
   *     ErrorTypes-->>Caller: ConnectionError
   *   else
   *     parseError->>ErrorTypes: new InternalError(err)
   *     ErrorTypes-->>Caller: InternalError
   *   end
   */
  protected static parseError<E extends BaseError>(
    err: Error | string,
    reason?: string
  ): E {
    if (err instanceof BaseError) return err as any;
    let code: string;
    if (typeof err === "string") {
      code = err;
      if (code.match(/already exist|update conflict/g))
        return new ConflictError(code) as E;
      if (code.match(/missing|deleted/g)) return new NotFoundError(code) as E;
    } else if ((err as any).code) {
      code = (err as any).code;
      reason = reason || err.message;
    } else if ((err as any).statusCode) {
      code = (err as any).statusCode;
      reason = reason || err.message;
    } else {
      code = err.message;
    }

    switch (code.toString()) {
      case "401":
      case "412":
      case "409":
        return new ConflictError(reason as string) as E;
      case "404":
        return new NotFoundError(reason as string) as E;
      case "400":
        if (code.toString().match(/No\sindex\sexists/g))
          return new IndexError(err) as E;
        return new InternalError(err) as E;
      default:
        if (code.toString().match(/ECONNREFUSED/g))
          return new ConnectionError(err) as E;
        return new InternalError(err) as E;
    }
  }

  // TODO why do we need this?
  /**
   * @description Sets metadata on a model instance.
   * @summary Attaches metadata to a model instance using a non-enumerable property.
   * @template M - The model type that extends Model.
   * @param {M} model - The model instance.
   * @param {any} metadata - The metadata to attach to the model.
   */
  static setMetadata<M extends Model>(model: M, metadata: any) {
    setMetadata(model, metadata);
  }

  /**
   * @description Gets metadata from a model instance.
   * @summary Retrieves previously attached metadata from a model instance.
   * @template M - The model type that extends Model.
   * @param {M} model - The model instance.
   * @return {any} The metadata or undefined if not found.
   */
  static getMetadata<M extends Model>(model: M) {
    return getMetadata(model);
  }

  /**
   * @description Removes metadata from a model instance.
   * @summary Deletes the metadata property from a model instance.
   * @template M - The model type that extends Model.
   * @param {M} model - The model instance.
   */
  static removeMetadata<M extends Model>(model: M) {
    removeMetadata(model);
  }
}
