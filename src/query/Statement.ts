import {
  Adapter,
  Condition,
  ContextOf,
  GroupOperator,
  Operator,
  OrderDirection,
  QueryError,
  Sequence,
  SelectSelector,
  Statement,
  UnsupportedError,
  ViewKind,
} from "@decaf-ts/core";
import {
  MangoOperator,
  MangoQuery,
  MangoSelector,
  ViewResponse,
} from "../types";
import { Model } from "@decaf-ts/decorator-validation";
import { translateOperators } from "./translate";
import { CouchDBKeys } from "../constants";
import {
  CouchDBGroupOperator,
  CouchDBOperator,
  CouchDBQueryLimit,
} from "./constants";
import { DBKeys } from "@decaf-ts/db-decorators";
import { Metadata } from "@decaf-ts/decoration";
import {
  generateDesignDocName,
  generateViewName,
  findViewMetadata,
} from "../views/generator";
import { CouchDBViewMetadata } from "../views/types";
import { CouchDBAdapter } from "../adapter";
import { CouchDBFlags } from "../types";
import {
  attachGeneratedUseIndex,
  manualAggregateViewHint,
  warnManualAggregateScan,
  warnScanProneMangoOperators,
  type MangoPlannerLog,
} from "./planner";
import { generateIndexName } from "../indexes/generator";
import { prefixRange } from "./range";
import {
  appendToGroupMap,
  compileAggregateViewFilter,
  createGroupMap,
  DEFAULT_AGGREGATE_MAX_DOCS,
  DEFAULT_AGGREGATE_PAGE_SIZE,
  evaluateGroupByViewEligibility,
  groupMapToRecord,
} from "./aggregate";

type CouchDBViewDescriptor = {
  ddoc: string;
  view: string;
  options: Record<string, any>;
};

type CouchDBViewAggregateInfo = {
  kind: ViewKind;
  meta: CouchDBViewMetadata;
  descriptor: CouchDBViewDescriptor;
  countDistinct?: boolean;
  manualReason?: string;
  filterEmpty?: boolean;
};

type CouchDBAverageInfo = {
  kind: "avg";
  attribute: string;
  sumDescriptor: CouchDBViewDescriptor;
  countDescriptor: CouchDBViewDescriptor;
  sumMeta: CouchDBViewMetadata;
  countMeta: CouchDBViewMetadata;
  manualReason?: string;
  filterEmpty?: boolean;
};

type CouchDBAggregateInfo = CouchDBViewAggregateInfo | CouchDBAverageInfo;

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * @description Statement builder for CouchDB Mango queries
 * @summary Provides a fluent interface for building CouchDB Mango queries with type safety
 * @template M - The model type that extends Model
 * @template R - The result type
 * @param adapter - The CouchDB adapter
 * @class CouchDBStatement
 * @example
 * // Example of using CouchDBStatement
 * const adapter = new MyCouchDBAdapter(scope);
 * const statement = new CouchDBStatement<User, User[]>(adapter);
 *
 * // Build a query
 * const users = await statement
 *   .from(User)
 *   .where(Condition.attribute<User>('age').gt(18))
 *   .orderBy('lastName', 'asc')
 *   .limit(10)
 *   .execute();
 */
export class CouchDBStatement<
  M extends Model,
  A extends Adapter<any, any, MangoQuery, any>,
  R,
> extends Statement<M, A, R, MangoQuery> {
  protected manualAggregation?: CouchDBAggregateInfo;
  /** @description Whether a `groupBy` query without a usable `@groupBy` view fell back to manual grouping */
  protected manualGroupByFallback: boolean = false;
  /** @description The grouped attribute recorded for the manual `groupBy` fallback */
  protected groupByFallbackAttribute?: string;
  /** @description The reason recorded when a `groupBy` query cannot use a server-side view */
  protected groupByFallbackReason?: string;
  protected attributeTypeCache: Map<string, string | undefined> = new Map();

  constructor(adapter: A, overrides?: Partial<CouchDBFlags>) {
    super(adapter, overrides);
  }

  /**
   * @description Resolves the stored column name for a model attribute
   * @summary Maps a model attribute to its decorated column name. The internal table and sequence keys are returned unchanged.
   * @param {string} attribute - The model attribute name to resolve
   * @returns {string} The corresponding stored column name
   */
  protected toColumnName(attribute: string): string {
    if (
      attribute === CouchDBKeys.TABLE ||
      attribute === CouchDBKeys.SEQUENCE
    )
      return attribute;
    return Model.columnName(this.fromSelector, attribute as keyof M);
  }

  /**
   * @description Builds a CouchDB Mango query from the statement
   * @summary Converts the statement's conditions, selectors, and options into a CouchDB Mango query. Before building the Mango query it resolves the aggregate or `groupBy` plan: a filter that compiles to a view key constraint runs as a server-side view query, while a filter that cannot be compiled records a `manualAggregation` plan plus its warning; a `groupBy` query with no usable `@groupBy` view records a manual `groupBy` fallback and warning. Manual plans build the query without a default limit so the bounded paginated scan can read the full matching set.
   * @return {MangoQuery} The built Mango query
   * @throws {Error} If there are invalid query conditions
   * @mermaid
   * %%{init: {"theme":"base","themeVariables":{"actorBkg":"#eef4ff","actorBorder":"#a9c4f5","actorTextColor":"#1f2937","activationBkgColor":"#eef4ff","activationBorderColor":"#a9c4f5","signalColor":"#1f2937","signalTextColor":"#1f2937"}}}%%
   * sequenceDiagram
   *   autonumber
   *   participant Statement
   *   participant Repository
   *   participant parseCondition
   *
   *   Statement->>Statement: build()
   *   activate Statement
   *   Note over Statement: Initialize selectors and aggregate fallback state
   *   Statement->>Statement: buildAggregateInfo()
   *   alt Aggregate or groupBy plan exists
   *     alt Manual fallback required
   *       Statement->>Statement: record manualAggregation and warn
   *     else View query can serve the plan
   *       Statement-->>Statement: return aggregate query marker
   *     end
   *   else Unsupported groupBy view
   *     Statement->>Statement: record manualGroupByFallback and warn
   *   end
   *   Statement->>Repository: Get table name
   *   Repository-->>Statement: Return table name
   *   Statement->>Statement: Create base query
   *
   *   alt Has selectSelector
   *     Statement->>Statement: Add fields to query
   *   end
   *
   *   alt Has whereCondition
   *     Statement->>Statement: Create combined condition with table
   *     Statement->>parseCondition: Parse condition
   *     parseCondition-->>Statement: Return parsed condition
   *
   *     alt Is group operator
   *       alt Is AND operator
   *         Statement->>Statement: Flatten nested AND conditions
   *       else Is OR operator
   *         Statement->>Statement: Combine with table condition
   *       else
   *         Statement->>Statement: Throw error
   *       end
   *     else
   *       Statement->>Statement: Merge conditions with existing selector
   *     end
   *   end
   *
   *   alt Has orderBySelector
   *     Statement->>Statement: Add sort to query
   *     Statement->>Statement: Ensure field exists in selector
   *   end
   *
   *   alt Has limitSelector
   *     Statement->>Statement: Set limit
   *   else Not a manual aggregate
   *     Statement->>Statement: Use default limit
   *   end
   *
   *   alt Has offsetSelector
   *     Statement->>Statement: Set skip
   *   end
   *
   *   Statement-->>Statement: Return query
   *   deactivate Statement
   */
  protected build(): MangoQuery {
    const log = this.log.for(this.build);
    this.manualAggregation = undefined;
    this.manualGroupByFallback = false;
    this.groupByFallbackAttribute = undefined;
    this.groupByFallbackReason = undefined;
    const aggregateInfo = this.buildAggregateInfo();
    if (aggregateInfo) {
      if (this.shouldUseManualAggregation(aggregateInfo)) {
        this.manualAggregation = aggregateInfo;
        this.warnManualAggregate(aggregateInfo, log);
      } else {
        return this.createAggregateQuery(aggregateInfo);
      }
    } else if (!this.selectSelector && this.groupBySelectors?.length) {
      const attribute = this.resolveSelectorAttribute(
        this.groupBySelectors[0]
      );
      this.manualGroupByFallback = true;
      this.groupByFallbackAttribute = attribute;
      this.groupByFallbackReason = attribute
        ? `no @groupBy view metadata on "${attribute}"`
        : "groupBy selector cannot be resolved to a model attribute";
      this.warnManualGroupByFallback(
        attribute,
        this.groupByFallbackReason,
        log
      );
    }
    const selectors: MangoSelector = {};
    selectors[CouchDBKeys.TABLE] = {};
    selectors[CouchDBKeys.TABLE] = Model.tableName(this.fromSelector);
    const query: MangoQuery = { selector: selectors };
    if (this.selectSelector)
      query.fields = (this.selectSelector as string[]).map((f) =>
        this.toColumnName(f)
      );

    if (this.whereCondition) {
      const condition: MangoSelector = this.parseCondition(
        Condition.and(
          this.whereCondition,
          Condition.attribute<M>(CouchDBKeys.TABLE as keyof M).eq(
            query.selector[CouchDBKeys.TABLE]
          )
        )
      ).selector;
      const selectorKeys = Object.keys(condition) as MangoOperator[];
      if (
        selectorKeys.length === 1 &&
        Object.values(CouchDBGroupOperator).indexOf(selectorKeys[0]) !== -1
      )
        switch (selectorKeys[0]) {
          case CouchDBGroupOperator.AND:
            condition[CouchDBGroupOperator.AND] = [
              ...Object.values(
                condition[CouchDBGroupOperator.AND] as MangoSelector
              ).reduce((accum: MangoSelector[], val: any) => {
                const keys = Object.keys(val);
                if (keys.length !== 1)
                  throw new Error(
                    "Too many keys in query selector. should be one"
                  );
                const k = keys[0];
                if (k === CouchDBGroupOperator.AND)
                  accum.push(...(val[k] as any[]));
                else accum.push(val);
                return accum;
              }, []),
            ];
            query.selector = condition;
            break;
          case CouchDBGroupOperator.OR: {
            const s: Record<any, any> = {};
            s[CouchDBGroupOperator.AND] = [
              condition,
              ...Object.entries(query.selector).map(([key, val]) => {
                const result: Record<any, any> = {};
                result[key] = val;
                return result;
              }),
            ];
            query.selector = s;
            break;
          }
          default:
            throw new Error("This should be impossible");
        }
      else {
        Object.entries(condition).forEach(([key, val]) => {
          if (query.selector[key])
            log.warn(
              `A ${key} query param is about to be overridden: ${query.selector[key]} by ${val}`
            );
          query.selector[key] = val;
        });
      }
    }

    if (this.orderBySelectors?.length) {
      query.sort = query.sort || [];
      query.selector = query.selector || ({} as MangoSelector);
      for (const [selectorKey, direction] of this.orderBySelectors) {
        const selector = this.toColumnName(selectorKey as string);
        const rec: Record<string, OrderDirection> = {};
        rec[selector] = direction as OrderDirection;
        (query.sort as Record<string, OrderDirection>[]).push(rec);
        if (!query.selector[selector]) {
          query.selector[selector] = {} as MangoSelector;
          (query.selector[selector] as MangoSelector)[CouchDBOperator.BIGGER] =
            null;
        }
      }
    }

    const hasManualAggregate =
      !!this.manualAggregation || this.manualGroupByFallback;
    if (this.limitSelector) {
      query.limit = this.limitSelector;
    } else if (!hasManualAggregate) {
      log.warn(
        `No limit selector defined. Using default couchdb limit of ${CouchDBQueryLimit}`
      );
      query.limit = CouchDBQueryLimit;
    }

    if (this.offsetSelector) query.skip = this.offsetSelector;
    this.attachDefaultQueryIndex(query);

    const forceNamedIndexes =
      (this.overrides as Partial<CouchDBFlags> | undefined)
        ?.forceNamedIndexes ?? true;

    if (forceNamedIndexes) {
      attachGeneratedUseIndex(this.fromSelector, query, log, {
        preserveDefaultQuery: true,
        requireSortCoverage: false,
        forceNamedIndexes: true,
      });
    }

    warnScanProneMangoOperators(query.selector, log);

    return query;
  }

  protected attachDefaultQueryIndex(query: MangoQuery): void {
    if (!this.fromSelector || query.use_index) return;
    const tableName = Model.tableName(this.fromSelector);
    let defaultAttrs: string[];
    try {
      defaultAttrs = Model.defaultQueryAttributes(this.fromSelector) as string[];
    } catch {
      defaultAttrs = [];
    }
    if (!defaultAttrs.length) return;

    const rangedAttrs = this.collectStartsWithRangeAttrs(query.selector || {});
    const matchedAttrs = defaultAttrs.filter((attr) => rangedAttrs.has(attr));
    if (!matchedAttrs.length) return;

    const sort = Array.isArray(query.sort) ? query.sort : [];
    const sortEntry = sort
      .map((entry) => Object.entries(entry || {})[0])
      .find((entry) => entry && matchedAttrs.includes(entry[0]));

    const targetAttr = (sortEntry?.[0] as string) || matchedAttrs[0];
    const direction = (sortEntry?.[1] as OrderDirection | undefined) || undefined;
    const indexName = generateIndexName(
      [tableName, targetAttr, "defaultQuery"],
      direction
    );
    query.use_index = indexName;
  }

  protected collectStartsWithRangeAttrs(selector: MangoSelector): Set<string> {
    const attrs = new Set<string>();
    const walk = (node: any): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach((child) => walk(child));
        return;
      }
      Object.entries(node).forEach(([key, value]) => {
        if (
          key !== CouchDBGroupOperator.AND &&
          key !== CouchDBGroupOperator.OR &&
          value &&
          typeof value === "object" &&
          !Array.isArray(value)
        ) {
          const hasLower = Object.prototype.hasOwnProperty.call(
            value,
            CouchDBOperator.BIGGER_EQ
          );
          const hasUpper = Object.prototype.hasOwnProperty.call(
            value,
            CouchDBOperator.SMALLER
          );
          if (hasLower && hasUpper) attrs.add(key);
        }
        walk(value);
      });
    };
    walk(selector);
    return attrs;
  }

  /**
   * @description Processes a record from CouchDB
   * @summary Extracts the ID from a CouchDB document and reverts it to a model instance
   * @param {any} r - The raw record from CouchDB
   * @param pkAttr - The primary key attribute of the model
   * @param {"Number" | "BigInt" | undefined} sequenceType - The type of the sequence
   * @return {any} The processed record
   */
  protected override processRecord(record: any, ctx: ContextOf<A>): M {
    const pkAttr = Model.pk(this.fromSelector);
    const type = Metadata.get(
      this.fromSelector,
      Metadata.key(DBKeys.ID, pkAttr as string)
    )?.type;

    if (record[CouchDBKeys.ID]) {
      const [, ...keyArgs] = record[CouchDBKeys.ID].split(
        CouchDBKeys.SEPARATOR
      );
      const id = keyArgs.join("_");
      record[pkAttr] = Sequence.parseValue(type as any, id);
    }

    return this.adapter.revert(
      record,
      this.fromSelector,
      record[pkAttr],
      undefined,
      ctx
    );
  }

  /**
   * @description Executes a raw Mango query
   * @summary Sends a raw Mango query to CouchDB and processes the results. Aggregate query markers dispatch to {@link CouchDBStatement.executeAggregate}; manual aggregate and `groupBy` fallbacks accumulate documents through the bounded paginated {@link CouchDBStatement.fetchManualAggregateDocs} scan instead of issuing a single unbounded Mango query, then compute the aggregate or grouped result from the reverted documents.
   * @template R - The result type
   * @param {MangoQuery} rawInput - The raw Mango query to execute
   * @return {Promise<R>} A promise that resolves to the query results
   */
  override async raw<R>(rawInput: MangoQuery, ...args: any[]): Promise<R> {
    const { ctx } = this.logCtx(args, this.raw);
    const aggregator = (rawInput as any)?.aggregateInfo;
    if ((rawInput as any)?.aggregate && aggregator) {
      return this.executeAggregate<R>(aggregator, ctx);
    }
    const scoped = this.scopeToTable(rawInput);
    const groupByFallback =
      !this.selectSelector && !!this.groupBySelectors?.length;
    if (this.manualAggregation || groupByFallback) {
      const target = this.manualAggregation
        ? this.aggregateTarget(this.manualAggregation)
        : {
            kind: "groupBy",
            attribute:
              this.groupByFallbackAttribute ??
              this.resolveSelectorAttribute(this.groupBySelectors?.[0]),
          };
      if (!this.manualAggregation && !this.manualGroupByFallback) {
        this.warnManualGroupByFallback(
          target.attribute,
          "groupBy query executed without a usable @groupBy view",
          this.log.for(this.raw)
        );
      }
      const results = await this.fetchManualAggregateDocs(
        scoped,
        ctx,
        target
      );
      const processed = results.map((r) => this.processRecord(r, ctx));
      if (this.manualAggregation) {
        const manualResult = this.executeManualAggregation<R>(
          processed,
          this.manualAggregation,
          ctx
        );
        this.manualAggregation = undefined;
        return manualResult;
      }
      return this.groupSelectResults(processed) as R;
    }
    const results: any[] = await this.adapter.raw(scoped, true, ctx);

    if (!this.selectSelector) {
      return results as R;
    }

    const processor = (r: any) => this.processRecord(r, ctx);
    if (Array.isArray(results)) {
      const mapped = results.map(processor) as unknown as R;
      return (await this.applyAfterHandlersToResult(mapped, ctx)) as R;
    }
    const single = processor(results) as unknown as R;
    return (await this.applyAfterHandlersToResult(single, ctx)) as R;
  }

  /**
   * @description Extracts the aggregate kind and attribute for logging and errors
   * @summary Returns the aggregate kind and target attribute from an aggregate descriptor. Average plans report their direct `attribute`, while view-backed plans report the view metadata attribute.
   * @param {CouchDBAggregateInfo} info - The aggregate descriptor to inspect
   * @returns {Object} An object with the aggregate `kind` and optional `attribute`
   */
  protected aggregateTarget(info: CouchDBAggregateInfo): {
    kind: string;
    attribute?: string;
  } {
    if (info.kind === "avg") {
      return { kind: "avg", attribute: info.attribute };
    }
    return { kind: info.kind, attribute: info.meta.attribute };
  }

  /**
   * @description Warns that an aggregate is falling back to a manual scan
   * @summary Reads the statement's aggregate execution flags and emits a bounded, per-shape deduplicated planner warning through {@link warnManualAggregateScan}, including the filter reason, document bound, and view metadata hint.
   * @param {CouchDBAggregateInfo} info - The aggregate plan using the manual fallback
   * @param {MangoPlannerLog} log - The planner logger that receives the warning
   * @returns {void}
   */
  protected warnManualAggregate(
    info: CouchDBAggregateInfo,
    log: MangoPlannerLog
  ): void {
    const { maxDocs, pageSize } = this.getAggregateExecutionFlags();
    const target = this.aggregateTarget(info);
    warnManualAggregateScan(
      this.fromSelector,
      target.kind,
      target.attribute,
      log,
      {
        reason:
          info.manualReason ||
          "aggregate filter cannot be compiled to a server-side view query",
        filtered: !!this.whereCondition,
        maxDocs,
        pageSize,
      }
    );
  }

  /**
   * @description Warns that a `groupBy` query is falling back to a manual scan
   * @summary Emits a bounded, per-shape deduplicated planner warning when no usable `@groupBy` view serves the query, using the grouped attribute, fallback reason, filter state, and aggregate document bound.
   * @param {string} [attribute] - The grouped attribute, when resolvable
   * @param {string} reason - Why the `@groupBy` view path could not be used
   * @param {MangoPlannerLog} log - The planner logger that receives the warning
   * @returns {void}
   */
  protected warnManualGroupByFallback(
    attribute: string | undefined,
    reason: string,
    log: MangoPlannerLog
  ): void {
    const { maxDocs, pageSize } = this.getAggregateExecutionFlags();
    warnManualAggregateScan(
      this.fromSelector,
      "groupBy",
      attribute,
      log,
      {
        reason,
        filtered: !!this.whereCondition,
        maxDocs,
        pageSize,
      }
    );
  }

  /**
   * @description Resolves the effective CouchDB aggregate execution flags
   * @summary Normalizes the statement overrides into the fallback mode, document guard, and page size. `aggregateFallback` defaults to `"paged"` and only `"error"` disables manual scans. `aggregateMaxDocs` defaults to {@link DEFAULT_AGGREGATE_MAX_DOCS}; `0`, negative numbers, or `Infinity` disable the guard, other positive finite values are floored, and invalid values fall back to the default. `aggregatePageSize` defaults to {@link DEFAULT_AGGREGATE_PAGE_SIZE} and must be a positive finite number.
   * @returns {Object} The resolved `fallback` mode, `maxDocs` guard, and `pageSize`
   */
  protected getAggregateExecutionFlags(): {
    fallback: "paged" | "error";
    maxDocs: number;
    pageSize: number;
  } {
    const overrides = (this.overrides || {}) as Partial<CouchDBFlags>;
    const rawMax = overrides.aggregateMaxDocs;
    let maxDocs = DEFAULT_AGGREGATE_MAX_DOCS;
    if (rawMax !== undefined) {
      const parsed = Number(rawMax);
      if (parsed === Infinity || (Number.isFinite(parsed) && parsed <= 0)) {
        maxDocs = Infinity;
      } else if (Number.isFinite(parsed) && parsed > 0) {
        maxDocs = Math.floor(parsed);
      }
    }
    const rawPage = Number(overrides.aggregatePageSize);
    const pageSize =
      Number.isFinite(rawPage) && rawPage > 0
        ? Math.floor(rawPage)
        : DEFAULT_AGGREGATE_PAGE_SIZE;
    const fallback =
      overrides.aggregateFallback === "error" ? "error" : "paged";
    return { fallback, maxDocs, pageSize };
  }

  /**
   * @description Builds the error thrown when a manual aggregate scan is rejected
   * @summary Creates a {@link QueryError} explaining why the aggregate or `groupBy` query cannot fall back to a document scan, including the table, target kind and attribute, guard state, view metadata hint, and the flags that would allow the bounded scan.
   * @param {Object} target - The aggregate target with its `kind` and optional `attribute`
   * @param {number} maxDocs - The effective `aggregateMaxDocs` bound, or `Infinity` when disabled
   * @param {string} [reason] - The specific reason the scan was rejected
   * @returns {QueryError} The error to throw for the rejected fallback
   */
  protected manualAggregateScanError(
    target: { kind: string; attribute?: string },
    maxDocs: number,
    reason?: string
  ): QueryError {
    const table = this.fromSelector
      ? Model.tableName(this.fromSelector)
      : "<unknown table>";
    const attrDesc = target.attribute ? ` on "${target.attribute}"` : "";
    const guard =
      maxDocs === Infinity
        ? "The document scan guard is disabled."
        : `The document scan is bounded to ${maxDocs} matching documents.`;
    const hint = manualAggregateViewHint(
      this.fromSelector,
      target.kind,
      target.attribute,
      {
        filtered: !!this.whereCondition,
        reason,
      }
    );
    return new QueryError(
      `Cannot run CouchDB ${target.kind} aggregation${attrDesc} on table "${table}" via manual scan: ${reason ?? "manual fallback is disabled"}. ${guard} ${hint} Set aggregateFallback to "paged" or raise aggregateMaxDocs to allow the bounded scan.`
    );
  }

  /**
   * @description Loads the documents for a manual aggregate or `groupBy` scan
   * @summary Executes the base Mango query in bounded pages and accumulates the matching documents. When `aggregateFallback` is `"error"` it throws before issuing any manual query. Otherwise it pages with `aggregatePageSize`, honoring the statement's skip offset and limit while enforcing the `aggregateMaxDocs` guard by requesting one extra row and throwing {@link QueryError} when the bound is exceeded. Paging resumes with the server bookmark when present, ignoring PouchDB's `"nil"` sentinel, and falls back to advancing `skip` when no usable bookmark is returned. A non-positive statement limit returns an empty result without querying.
   * @param {MangoQuery} baseQuery - The scoped Mango query to page through
   * @param {ContextOf<A>} ctx - The execution context forwarded to the adapter
   * @param {Object} target - The aggregate target with its `kind` and optional `attribute` for errors
   * @returns {Promise<any[]>} A promise resolving with the accumulated matching documents
   * @throws {QueryError} When `aggregateFallback` is `"error"` or the document count exceeds `aggregateMaxDocs`
   * @mermaid
   * %%{init: {"theme":"base","themeVariables":{"actorBkg":"#eef4ff","actorBorder":"#a9c4f5","actorTextColor":"#1f2937","activationBkgColor":"#eef4ff","activationBorderColor":"#a9c4f5","signalColor":"#1f2937","signalTextColor":"#1f2937"}}}%%
   * sequenceDiagram
   *   autonumber
   *   participant Statement
   *   participant Flags as getAggregateExecutionFlags
   *   participant Adapter as CouchDBAdapter
   *
   *   Statement->>Flags: resolve fallback, maxDocs, pageSize
   *   Flags-->>Statement: flags
   *   alt aggregateFallback is "error"
   *     Statement-->>Statement: throw QueryError before any scan
   *   else paged fallback
   *     loop until limit, page shortfall, or guard exceeded
   *       Statement->>Statement: compute pageLimit within limit and guard
   *       Statement->>Adapter: raw(pageQuery, false, ctx)
   *       activate Adapter
   *       Adapter-->>Statement: docs and optional bookmark
   *       deactivate Adapter
   *       Statement->>Statement: accumulate docs and check aggregateMaxDocs
   *       alt bookmark usable and not "nil"
   *         Statement->>Statement: continue from bookmark
   *       else no usable bookmark
   *         Statement->>Statement: advance skip by collected count
   *       end
   *     end
   *     Statement-->>Statement: return collected documents
   *   end
   */
  protected async fetchManualAggregateDocs(
    baseQuery: MangoQuery,
    ctx: ContextOf<A>,
    target: { kind: string; attribute?: string }
  ): Promise<any[]> {
    const flags = this.getAggregateExecutionFlags();
    if (flags.fallback === "error") {
      throw this.manualAggregateScanError(
        target,
        flags.maxDocs,
        'manual aggregation fallback is disabled by aggregateFallback: "error"'
      );
    }
    if (this.limitSelector !== undefined && this.limitSelector <= 0) {
      return [];
    }
    const offset = this.offsetSelector ?? 0;
    const maxDocs = flags.maxDocs;
    const guardLimit = maxDocs === Infinity ? Infinity : maxDocs + 1;
    const collected: any[] = [];
    let skip = offset;
    let bookmark: string | undefined;
    while (true) {
      const remainingUser =
        this.limitSelector === undefined
          ? Infinity
          : Math.floor(this.limitSelector - collected.length);
      const remainingGuard = Math.floor(guardLimit - collected.length);
      const pageLimit = Math.min(
        flags.pageSize,
        remainingUser,
        remainingGuard
      );
      if (pageLimit <= 0) break;
      const pageQuery: MangoQuery = { ...baseQuery, limit: pageLimit };
      delete (pageQuery as any).bookmark;
      delete (pageQuery as any).skip;
      if (bookmark) {
        (pageQuery as any).bookmark = bookmark;
      } else if (skip > 0) {
        pageQuery.skip = skip;
      }
      const response: any = await this.adapter.raw(
        pageQuery,
        false as any,
        ctx
      );
      const docs: any[] = Array.isArray(response)
        ? response
        : Array.isArray(response?.docs)
          ? response.docs
          : [];
      if (docs.length) collected.push(...docs);
      if (maxDocs !== Infinity && collected.length > maxDocs) {
        throw this.manualAggregateScanError(
          target,
          maxDocs,
          `matching document count exceeded the aggregateMaxDocs guard of ${maxDocs}`
        );
      }
      if (
        this.limitSelector !== undefined &&
        collected.length >= this.limitSelector
      ) {
        break;
      }
      if (docs.length < pageLimit) break;
      const nextBookmark =
        typeof response?.bookmark === "string" &&
        response.bookmark.length > 0 &&
        response.bookmark !== "nil"
          ? response.bookmark
          : undefined;
      if (nextBookmark && nextBookmark !== bookmark) {
        bookmark = nextBookmark;
        skip = offset + collected.length;
      } else {
        bookmark = undefined;
        skip = offset + collected.length;
      }
    }
    return collected;
  }

  /**
   * @description Forces a raw Mango query to be scoped to this statement's table
   * @summary Returns a copy of the input query whose selector includes the
   * ??table discriminator set to the statement's own table, so a caller cannot
   * read documents from other tables through raw(). Existing ??table selectors
   * are overridden (never trusted from the caller).
   * @param {MangoQuery} rawInput - The raw Mango query to scope
   * @return {MangoQuery} A new Mango query scoped to this statement's table
   */
  protected scopeToTable(rawInput: MangoQuery): MangoQuery {
    if (!this.fromSelector) return rawInput;
    const tableName = Model.tableName(this.fromSelector);
    const base =
      rawInput && typeof rawInput === "object" ? rawInput : ({} as MangoQuery);
    const selector = Object.assign(
      {},
      (base.selector as Record<string, any>) || {}
    );
    // Force the discriminator; a caller-supplied value is never trusted.
    selector[CouchDBKeys.TABLE] = tableName;
    return Object.assign({}, base, { selector });
  }

  /**
   * @description Parses a condition into a CouchDB Mango query selector
   * @summary Converts a Condition object into a CouchDB Mango query selector structure
   * @param {Condition<M>} condition - The condition to parse
   * @return {MangoQuery} The Mango query with the parsed condition as its selector
   * @mermaid
   * sequenceDiagram
   *   participant Statement
   *   participant translateOperators
   *   participant merge
   *
   *   Statement->>Statement: parseCondition(condition)
   *
   *   Note over Statement: Extract condition parts
   *
   *   alt Simple comparison operator
   *     Statement->>translateOperators: translateOperators(operator)
   *     translateOperators-->>Statement: Return CouchDB operator
   *     Statement->>Statement: Create selector with attribute and operator
   *   else NOT operator
   *     Statement->>Statement: parseCondition(attr1)
   *     Statement->>translateOperators: translateOperators(Operator.NOT)
   *     translateOperators-->>Statement: Return CouchDB NOT operator
   *     Statement->>Statement: Create negated selector
   *   else AND/OR operator
   *     Statement->>Statement: parseCondition(attr1)
   *     Statement->>Statement: parseCondition(comparison)
   *     Statement->>translateOperators: translateOperators(operator)
   *     translateOperators-->>Statement: Return CouchDB group operator
   *     Statement->>merge: merge(operator, op1, op2)
   *     merge-->>Statement: Return merged selector
   *   end
   *
   *   Statement-->>Statement: Return query with selector
   */
  /**
   * @description Resolves the aggregate descriptor for the statement's selectors
   * @summary Builds the aggregate plan for the statement's `avg`, `count`, `countDistinct`, `max`, `min`, `sum`, `distinct`, or `groupBy` selector. Scalar, distinct, and average plans compile the where condition against the view metadata through {@link CouchDBStatement.applyAggregateFilterPlan}; the `groupBy` path builds a `reduce: false` view descriptor and records a manual reason when the view metadata is ineligible. Throws a `UnsupportedError` when a required aggregate decorator is missing.
   * @returns {CouchDBAggregateInfo | undefined} The aggregate descriptor, or `undefined` when the statement has no aggregate selector
   * @throws {UnsupportedError} When the decorator required for an aggregate selector is missing
   */
  protected buildAggregateInfo(): CouchDBAggregateInfo | undefined {
    if (!this.fromSelector) return undefined;

    if (this.avgSelector) {
      const attribute = String(this.avgSelector);
      const sumInfo = this.createAggregateDescriptor("sum", attribute);
      if (!sumInfo) throw this.missingDecorator("sum", attribute);
      const countInfo = this.createAggregateDescriptor("count", attribute);
      if (!countInfo) throw this.missingDecorator("count", attribute);
      const info: CouchDBAverageInfo = {
        kind: "avg",
        attribute,
        sumDescriptor: sumInfo.descriptor,
        countDescriptor: countInfo.descriptor,
        sumMeta: sumInfo.meta,
        countMeta: countInfo.meta,
      };
      this.applyAggregateFilterPlan(info, [
        { descriptor: sumInfo.descriptor, meta: sumInfo.meta },
        { descriptor: countInfo.descriptor, meta: countInfo.meta },
      ]);
      return info;
    }

    if (typeof this.countDistinctSelector !== "undefined") {
      const attribute = this.resolveSelectorAttribute(
        this.countDistinctSelector
      );
      const info = this.createPlannedAggregateDescriptor("distinct", attribute);
      if (!info) throw this.missingDecorator("distinct", attribute);
      info.countDistinct = true;
      return info;
    }

    if (typeof this.countSelector !== "undefined") {
      const attribute = this.resolveSelectorAttribute(this.countSelector);
      const info = this.createPlannedAggregateDescriptor("count", attribute);
      if (!info) throw this.missingDecorator("count", attribute);
      return info;
    }

    if (this.maxSelector) {
      const attribute = this.resolveSelectorAttribute(this.maxSelector);
      const info = this.createPlannedAggregateDescriptor("max", attribute);
      if (!info) throw this.missingDecorator("max", attribute);
      return info;
    }

    if (this.minSelector) {
      const attribute = this.resolveSelectorAttribute(this.minSelector);
      const info = this.createPlannedAggregateDescriptor("min", attribute);
      if (!info) throw this.missingDecorator("min", attribute);
      return info;
    }

    if (this.sumSelector) {
      const attribute = this.resolveSelectorAttribute(this.sumSelector);
      const info = this.createPlannedAggregateDescriptor("sum", attribute);
      if (!info) throw this.missingDecorator("sum", attribute);
      return info;
    }

    if (this.distinctSelector) {
      const attribute = this.resolveSelectorAttribute(this.distinctSelector);
      const info = this.createPlannedAggregateDescriptor(
        "distinct",
        attribute
      );
      if (!info) throw this.missingDecorator("distinct", attribute);
      return info;
    }

    if (!this.selectSelector && this.groupBySelectors?.length) {
      const attribute = this.resolveSelectorAttribute(this.groupBySelectors[0]);
      if (attribute) return this.createGroupByAggregateInfo(attribute);
    }

    return undefined;
  }

  /**
   * @description Creates an aggregate view descriptor and compiles its filter plan
   * @summary Resolves the view metadata for the given aggregate kind and attribute, builds the descriptor with {@link CouchDBStatement.createAggregateDescriptor}, and applies the statement's where condition through {@link CouchDBStatement.applyAggregateFilterPlan}. Returns `undefined` when no matching view metadata exists.
   * @param {ViewKind} kind - The aggregate view kind to resolve
   * @param {string} [attribute] - The target attribute, when required by the aggregate
   * @returns {CouchDBViewAggregateInfo | undefined} The planned descriptor with its compiled filter options or manual reason
   */
  protected createPlannedAggregateDescriptor(
    kind: ViewKind,
    attribute?: string
  ): CouchDBViewAggregateInfo | undefined {
    const info = this.createAggregateDescriptor(kind, attribute);
    if (!info) return undefined;
    this.applyAggregateFilterPlan(info, [
      { descriptor: info.descriptor, meta: info.meta },
    ]);
    return info;
  }

  /**
   * @description Builds the `@groupBy` view descriptor for grouped results
   * @summary Resolves the `@groupBy` view metadata for the attribute and creates a `reduce: false` view descriptor so the view returns documents for prototype-safe grouping. When the metadata fails {@link evaluateGroupByViewEligibility}, the ineligibility reason is recorded as the manual fallback reason before the where condition is compiled. Returns `undefined` when the model has no matching `@groupBy` metadata.
   * @param {string} attribute - The attribute being grouped by
   * @returns {CouchDBViewAggregateInfo | undefined} The groupBy view descriptor, or `undefined` without matching metadata
   */
  protected createGroupByAggregateInfo(
    attribute: string
  ): CouchDBViewAggregateInfo | undefined {
    if (!this.fromSelector) return undefined;
    const metas = findViewMetadata(this.fromSelector, "groupBy", attribute);
    if (!metas.length) return undefined;
    const meta = metas[0];
    const tableName = Model.tableName(this.fromSelector);
    const viewName = generateViewName(
      tableName,
      meta.attribute,
      "groupBy",
      meta
    );
    const ddoc = meta.ddoc || generateDesignDocName(tableName, viewName);
    const eligibility = evaluateGroupByViewEligibility(meta);
    const info: CouchDBViewAggregateInfo = {
      kind: "groupBy",
      meta,
      descriptor: {
        ddoc,
        view: viewName,
        options: { reduce: false },
      },
    };
    this.applyAggregateFilterPlan(
      info,
      [{ descriptor: info.descriptor, meta }],
      eligibility.eligible ? undefined : eligibility.reason
    );
    return info;
  }

  /**
   * @description Compiles the statement filter into each aggregate view descriptor
   * @summary Applies `preReason` immediately as the manual fallback reason when supplied. Otherwise, with a where condition present, compiles the filter against each descriptor's view metadata using {@link compileAggregateViewFilter} and merges the resulting view options into the descriptor. A `"manual"` plan records its reason and stops; if every descriptor compiles to an empty range the aggregate is marked `filterEmpty`, while a mix of empty and non-empty plans falls back to manual execution because the view plans are inconsistent.
   * @param {CouchDBAggregateInfo} info - The aggregate descriptor receiving the manual or empty state
   * @param {Array} entries - The descriptor/metadata pairs to compile against
   * @param {string} [preReason] - An eligibility reason that forces the manual fallback before compiling
   * @returns {void}
   */
  protected applyAggregateFilterPlan(
    info: CouchDBAggregateInfo,
    entries: Array<{
      descriptor: CouchDBViewDescriptor;
      meta: CouchDBViewMetadata;
    }>,
    preReason?: string
  ): void {
    if (preReason) {
      info.manualReason = preReason;
      return;
    }
    if (!this.whereCondition) return;
    let emptyCount = 0;
    for (const entry of entries) {
      const plan = compileAggregateViewFilter(
        this.whereCondition,
        entry.meta,
        (attribute) => this.toColumnName(attribute)
      );
      if (plan.mode === "manual") {
        info.manualReason = plan.reason;
        return;
      }
      Object.assign(entry.descriptor.options, plan.options);
      if (plan.empty) emptyCount += 1;
    }
    if (emptyCount === entries.length) {
      info.filterEmpty = true;
    } else if (emptyCount > 0) {
      info.manualReason =
        "view filter plans produced inconsistent empty ranges";
    }
  }

  /**
   * @description Creates the CouchDB view descriptor for an aggregate
   * @summary Resolves the view metadata for the aggregate kind and attribute and builds the design-document/view descriptor with its reduce and grouping options. Distinct and `groupBy` views set `group: true`; reduce defaults to true when the view defines a reduce or does not return documents.
   * @param {ViewKind} kind - The aggregate view kind to resolve
   * @param {string} [attribute] - The target attribute, when required by the aggregate
   * @returns {CouchDBViewAggregateInfo | undefined} The view descriptor, or `undefined` when no view metadata matches
   */
  protected createAggregateDescriptor(
    kind: ViewKind,
    attribute?: string
  ): CouchDBViewAggregateInfo | undefined {
    if (!this.fromSelector) return undefined;
    const metas = findViewMetadata(this.fromSelector, kind, attribute);
    if (!metas.length) return undefined;
    const meta = metas[0];
    const tableName = Model.tableName(this.fromSelector);
    const viewName = generateViewName(tableName, meta.attribute, kind, meta);
    const ddoc = meta.ddoc || generateDesignDocName(tableName, viewName);
    const options: Record<string, any> = {
      reduce: meta.reduce !== undefined ? true : !meta.returnDocs,
    };
    if (kind === "distinct" || kind === "groupBy") options.group = true;
    return {
      kind,
      meta,
      descriptor: {
        ddoc,
        view: viewName,
        options,
      },
    };
  }

  protected createAggregateQuery(
    info: CouchDBAggregateInfo
  ): MangoQuery & { aggregate: true; aggregateInfo: CouchDBAggregateInfo } {
    return {
      selector: {},
      aggregate: true,
      aggregateInfo: info,
    } as MangoQuery & { aggregate: true; aggregateInfo: CouchDBAggregateInfo };
  }

  /**
   * @description Reports whether this statement may run aggregates as view queries
   * @summary Hook overridden by adapters that cannot execute CouchDB view aggregates. Returning `true` allows the view/reduce path when the filter compiles; returning `false` forces manual aggregation through a document scan, which Fabric uses to keep its aggregation manual.
   * @returns {boolean} True when server-side view aggregation is supported; defaults to true
   */
  protected supportsViewAggregation(): boolean {
    return true;
  }

  /**
   * @description Decides whether an aggregate must use the manual document scan
   * @summary Returns true when {@link CouchDBStatement.supportsViewAggregation} reports false or when the aggregate plan recorded a manual reason from filter compilation or view eligibility. When no descriptor is supplied it resolves one through {@link CouchDBStatement.buildAggregateInfo}.
   * @param {CouchDBAggregateInfo} [info] - The aggregate plan to inspect
   * @returns {boolean} True when the aggregate should run through the manual scan
   */
  protected shouldUseManualAggregation(info?: CouchDBAggregateInfo): boolean {
    if (!this.supportsViewAggregation()) return true;
    const aggregate = info ?? this.buildAggregateInfo();
    return !!aggregate?.manualReason;
  }

  /**
   * @description Returns the typed empty result for an aggregate kind
   * @summary Produces the value an aggregate returns when its compiled filter is contradictory and matches no rows: `0` for average, sum, and count; an empty own-property record for `groupBy`; `0` or `[]` for distinct count versus distinct values; and `null` for min, max, or other scalar aggregates.
   * @template R The result type expected by the statement
   * @param {CouchDBAggregateInfo} info - The aggregate descriptor whose empty result is needed
   * @returns {R} The empty result value for the aggregate kind
   */
  protected emptyAggregateResult<R>(info: CouchDBAggregateInfo): R {
    if (info.kind === "avg") return 0 as unknown as R;
    if (info.kind === "groupBy") {
      return groupMapToRecord(createGroupMap()) as unknown as R;
    }
    if (info.kind === "sum" || info.kind === "count") {
      return 0 as unknown as R;
    }
    if (info.kind === "distinct") {
      return (info.countDistinct ? 0 : []) as unknown as R;
    }
    return null as unknown as R;
  }

  /**
   * @description Applies the document guard to a reduced-view aggregate request
   * @summary Adds a `limit` of `maxDocs + 1` to view descriptors that request raw rows (`reduce: false`) so the caller can detect when the `aggregateMaxDocs` bound is exceeded without loading an unbounded result set. Reduced views and disabled guards (`Infinity`) are left unchanged; an existing positive limit is lowered to the guard when larger.
   * @param {CouchDBViewAggregateInfo} info - The view aggregate descriptor whose options are guarded
   * @returns {number} The effective `aggregateMaxDocs` bound, or `Infinity` when disabled
   */
  protected applyViewRowGuard(
    info: CouchDBViewAggregateInfo
  ): number {
    const { maxDocs } = this.getAggregateExecutionFlags();
    if (info.descriptor.options.reduce !== false || maxDocs === Infinity) {
      return maxDocs;
    }
    const options = info.descriptor.options;
    const guard = maxDocs + 1;
    const current =
      typeof options.limit === "number" && options.limit > 0
        ? options.limit
        : undefined;
    options.limit = current === undefined ? guard : Math.min(current, guard);
    return maxDocs;
  }

  /**
   * @description Executes a compiled aggregate plan on its view path
   * @summary Returns the typed empty result when the compiled filter is contradictory, dispatches average plans to {@link CouchDBStatement.handleAverage}, and dispatches `groupBy` plans to {@link CouchDBStatement.executeGroupByView}. Other view aggregates apply the `aggregateMaxDocs` row guard, query the CouchDB view, and throw a {@link QueryError} when a `reduce: false` view returns more rows than the guard allows before processing the response.
   * @template R The aggregate result type
   * @param {CouchDBAggregateInfo} info - The aggregate plan to execute
   * @param {ContextOf<A>} ctx - The execution context forwarded to the view request
   * @returns {Promise<R>} A promise resolving with the aggregate result
   * @throws {QueryError} When a row-returning view exceeds `aggregateMaxDocs`
   */
  protected async executeAggregate<R>(
    info: CouchDBAggregateInfo,
    ctx: ContextOf<A>
  ): Promise<R> {
    if (info.filterEmpty) return this.emptyAggregateResult<R>(info);
    if (!this.isViewAggregate(info)) {
      return this.handleAverage<R>(info, ctx);
    }
    const viewInfo = info as CouchDBViewAggregateInfo;
    if (viewInfo.kind === "groupBy") {
      return this.executeGroupByView<R>(viewInfo, ctx);
    }
    const couchAdapter = this.getCouchAdapter();
    const maxDocs = this.applyViewRowGuard(viewInfo);
    const response = await couchAdapter.view<ViewResponse>(
      viewInfo.descriptor.ddoc,
      viewInfo.descriptor.view,
      viewInfo.descriptor.options,
      ctx
    );
    if (
      viewInfo.descriptor.options.reduce === false &&
      maxDocs !== Infinity &&
      (response.rows || []).length > maxDocs
    ) {
      throw this.manualAggregateScanError(
        { kind: viewInfo.kind, attribute: viewInfo.meta.attribute },
        maxDocs,
        `view returned more than the aggregateMaxDocs guard of ${maxDocs} rows`
      );
    }
    return this.processViewResponse<R>(info, response);
  }

  /**
   * @description Executes a `groupBy` aggregate against its `reduce: false` view
   * @summary Queries the `@groupBy` view with `reduce: false` so CouchDB returns documents, applying the statement's skip offset and limit together with the `aggregateMaxDocs` row guard. A non-positive limit returns an empty own-property record without querying; a result exceeding the guard throws {@link QueryError}. Documents are reverted, keyed with {@link CouchDBStatement.groupKey}, accumulated in a prototype-safe `Map`, and materialized into an own-property object.
   * @template R The grouped result type
   * @param {CouchDBViewAggregateInfo} info - The groupBy view descriptor
   * @param {ContextOf<A>} ctx - The execution context forwarded to the view request
   * @returns {Promise<R>} A promise resolving with the grouped documents keyed by group value
   * @throws {QueryError} When the view returns more documents than `aggregateMaxDocs` allows
   * @mermaid
   * %%{init: {"theme":"base","themeVariables":{"actorBkg":"#eef4ff","actorBorder":"#a9c4f5","actorTextColor":"#1f2937","activationBkgColor":"#eef4ff","activationBorderColor":"#a9c4f5","signalColor":"#1f2937","signalTextColor":"#1f2937"}}}%%
   * sequenceDiagram
   *   autonumber
   *   participant Statement
   *   participant Flags as getAggregateExecutionFlags
   *   participant Adapter as CouchDBAdapter
   *
   *   Statement->>Flags: resolve maxDocs
   *   Flags-->>Statement: flags
   *   Statement->>Statement: apply skip and guarded limit to view options
   *   alt limit is zero or negative
   *     Statement-->>Statement: return empty record
   *   else query view
   *     Statement->>Adapter: view(ddoc, view, options, ctx)
   *     activate Adapter
   *     Adapter-->>Statement: rows
   *     deactivate Adapter
   *     alt rows exceed aggregateMaxDocs
   *       Statement-->>Statement: throw QueryError
   *     else within guard
   *       loop each row
   *         Statement->>Statement: processRecord(row) and groupKey(attribute)
   *         Statement->>Statement: appendToGroupMap
   *       end
   *       Statement-->>Statement: return own-property record
   *     end
   *   end
   */
  protected async executeGroupByView<R>(
    info: CouchDBViewAggregateInfo,
    ctx: ContextOf<A>
  ): Promise<R> {
    const flags = this.getAggregateExecutionFlags();
    const options = info.descriptor.options;
    if (this.offsetSelector !== undefined && this.offsetSelector > 0) {
      options.skip = this.offsetSelector;
    }
    if (this.limitSelector !== undefined) {
      if (this.limitSelector <= 0) {
        return groupMapToRecord(createGroupMap()) as unknown as R;
      }
      options.limit = Math.min(
        options.limit ?? Infinity,
        Math.floor(this.limitSelector),
        flags.maxDocs === Infinity ? Infinity : flags.maxDocs + 1
      );
    } else if (flags.maxDocs !== Infinity) {
      options.limit = Math.min(
        options.limit ?? Infinity,
        flags.maxDocs + 1
      );
    }
    const couchAdapter = this.getCouchAdapter();
    const response = await couchAdapter.view<ViewResponse>(
      info.descriptor.ddoc,
      info.descriptor.view,
      options,
      ctx
    );
    const rows = response.rows || [];
    if (flags.maxDocs !== Infinity && rows.length > flags.maxDocs) {
      throw this.manualAggregateScanError(
        { kind: "groupBy", attribute: info.meta.attribute },
        flags.maxDocs,
        `groupBy view returned more than the aggregateMaxDocs guard of ${flags.maxDocs} documents`
      );
    }
    const attribute = info.meta.attribute;
    const grouped = createGroupMap();
    rows.forEach((row: any) => {
      const rawDoc = row.value ?? row.doc ?? row;
      const doc = this.processRecord(rawDoc, ctx);
      const key = this.groupKey(
        this.convertValueByAttribute(attribute, (doc as any)?.[attribute])
      );
      appendToGroupMap(grouped, key, doc);
    });
    return groupMapToRecord(grouped) as unknown as R;
  }

  protected async handleAverage<R>(
    info: CouchDBAggregateInfo,
    ctx: ContextOf<A>
  ): Promise<R> {
    if (info.kind !== "avg")
      throw new QueryError("Average descriptor is not valid");
    const [sumDesc, countDesc] = [info.sumDescriptor, info.countDescriptor];
    const couchAdapter = this.getCouchAdapter();
    const [sumResponse, countResponse] = await Promise.all([
      couchAdapter.view<ViewResponse>(
        sumDesc.ddoc,
        sumDesc.view,
        sumDesc.options,
        ctx
      ),
      couchAdapter.view<ViewResponse>(
        countDesc.ddoc,
        countDesc.view,
        countDesc.options,
        ctx
      ),
    ]);
    const sum = sumResponse.rows?.[0]?.value ?? 0;
    const count = countResponse.rows?.[0]?.value ?? 0;
    if (!count) return 0 as unknown as R;
    return (sum / count) as unknown as R;
  }

  protected executeManualAggregation<R>(
    docs: any[],
    info: CouchDBAggregateInfo,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    ctx: ContextOf<A>
  ): R {
    if (!this.fromSelector)
      throw new QueryError("Manual aggregation requires a target model");
    if (info.kind === "avg") {
      return this.computeAverage<R>(docs, info.attribute) as R;
    }

    if (info.kind === "groupBy") {
      return this.computeGroupBy<R>(docs, info.meta.attribute) as R;
    }

    const attribute = info.meta.attribute;
    switch (info.kind) {
      case "count": {
        if (info.countDistinct) {
          return this.computeDistinctCount<R>(docs, attribute) as R;
        }
        return this.computeCount<R>(docs, attribute) as R;
      }
      case "distinct":
        if (info.countDistinct) {
          return this.computeDistinctCount<R>(docs, attribute) as R;
        }
        return this.computeDistinctValues<R>(docs, attribute) as R;
      case "sum":
        return this.computeSum<R>(docs, attribute) as R;
      case "min":
        return this.computeMinMax<R>(docs, attribute, "min") as R;
      case "max":
        return this.computeMinMax<R>(docs, attribute, "max") as R;
      default:
        throw new QueryError(`Unsupported manual aggregation ${info.kind}`);
    }
  }

  protected computeCount<R>(docs: any[], attribute?: string): R {
    if (!attribute) return docs.length as unknown as R;
    const values = this.collectValues(docs, attribute);
    return values.filter((value) => value !== undefined && value !== null)
      .length as R;
  }

  protected computeDistinctCount<R>(docs: any[], attribute?: string): R {
    const values = attribute
      ? this.collectValues(docs, attribute).filter(
          (value) => value !== undefined && value !== null
        )
      : docs;
    const seen = new Set<string>();
    values.forEach((value) => seen.add(JSON.stringify(value)));
    return seen.size as unknown as R;
  }

  protected computeDistinctValues<R>(docs: any[], attribute?: string): R {
    if (!attribute) return [] as unknown as R;
    const values = this.collectValues(docs, attribute);
    const seen = new Set<string>();
    const unique: any[] = [];
    values.forEach((value) => {
      const key = JSON.stringify(value);
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(value);
      }
    });
    return unique as unknown as R;
  }

  protected computeSum<R>(docs: any[], attribute?: string): R {
    if (!attribute) return docs.length as unknown as R;
    const values = this.collectValues(docs, attribute).filter(
      (value) => value !== undefined && value !== null
    );
    const sum = values.reduce(
      (acc, value) =>
        acc + this.toNumericValue(value, attribute, "SUM operation"),
      0
    );
    return sum as unknown as R;
  }

  protected computeAverage<R>(docs: any[], attribute?: string): R {
    if (!attribute) return 0 as unknown as R;
    const values = this.collectValues(docs, attribute).filter(
      (value) => value !== undefined && value !== null
    );
    if (!values.length) return 0 as unknown as R;
    const sum = values.reduce(
      (acc, value) =>
        acc + this.toNumericValue(value, attribute, "AVG operation"),
      0
    );
    return (sum / values.length) as unknown as R;
  }

  protected computeMinMax<R>(
    docs: any[],
    attribute: string | undefined,
    mode: "min" | "max"
  ): R {
    if (!attribute) return null as unknown as R;
    const values = this.collectValues(docs, attribute).filter(
      (value) => value !== undefined && value !== null
    );
    let currentValue: any = null;
    let currentComparable: number | null = null;
    for (const value of values) {
      const normalized = this.normalizeComparable(value);
      if (normalized === null) continue;
      if (currentComparable === null) {
        currentComparable = normalized;
        currentValue = value;
        continue;
      }
      if (
        (mode === "min" && normalized < currentComparable) ||
        (mode === "max" && normalized > currentComparable)
      ) {
        currentComparable = normalized;
        currentValue = value;
      }
    }
    return currentValue as unknown as R;
  }

  /**
   * @description Groups documents by an attribute for manual aggregation
   * @summary Collects the attribute value from each document, derives a group key with {@link CouchDBStatement.groupKey}, accumulates documents in a prototype-safe `Map` via {@link appendToGroupMap}, and materializes an own-property normal-prototype record via {@link groupMapToRecord}.
   * @template R The grouped result type
   * @param {any[]} docs - The documents to group
   * @param {string} attribute - The attribute to group by
   * @returns {R} The grouped documents keyed by serialized group value
   */
  protected computeGroupBy<R>(docs: any[], attribute: string): R {
    const grouped = createGroupMap();
    const values = this.collectValues(docs, attribute);
    docs.forEach((doc, index) => {
      const key = this.groupKey(values[index]);
      appendToGroupMap(grouped, key, doc);
    });
    return groupMapToRecord(grouped) as unknown as R;
  }

  /**
   * @description Groups selected documents by the statement's `groupBy` selector
   * @summary Uses the first `groupBy` selector attribute, converts values by attribute type, derives group keys with {@link CouchDBStatement.groupKey}, accumulates documents in a prototype-safe `Map`, and returns an own-property normal-prototype record. Returns an empty object when no `groupBy` selector or attribute can be resolved.
   * @param {any[]} docs - The reverted documents to group
   * @returns {Record<string, any[]>} The grouped documents keyed by serialized group value
   */
  protected groupSelectResults(docs: any[]): Record<string, any[]> {
    if (!this.groupBySelectors?.length) return {};
    const attribute = this.resolveSelectorAttribute(this.groupBySelectors[0]);
    if (!attribute) return {};
    const grouped = createGroupMap();
    docs.forEach((doc) => {
      const key = this.groupKey(
        this.convertValueByAttribute(attribute, doc[attribute])
      );
      appendToGroupMap(grouped, key, doc);
    });
    return groupMapToRecord(grouped);
  }

  protected collectValues(docs: any[], attribute: string): any[] {
    return docs.map((doc) => {
      if (!doc || typeof doc !== "object") return undefined;
      return this.convertValueByAttribute(attribute, doc[attribute]);
    });
  }

  protected convertValueByAttribute(attribute: string, value: any): any {
    if (!this.fromSelector) return value;
    const attributeType = this.getAttributeType(attribute);
    if (attributeType === "date") {
      if (value instanceof Date) return value;
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    if (typeof value === "string" && attribute.toLowerCase().includes("date")) {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    return value;
  }

  protected getAttributeType(attribute?: string): string | undefined {
    if (!attribute || !this.fromSelector) return undefined;
    if (this.attributeTypeCache.has(attribute)) {
      return this.attributeTypeCache.get(attribute);
    }
    const metaType =
      Metadata.type(this.fromSelector, attribute as any) ??
      (Metadata as any).getPropDesignTypes?.(this.fromSelector, attribute)
        ?.designType;
    const normalized = this.normalizeMetaType(metaType);
    this.attributeTypeCache.set(attribute, normalized);
    return normalized;
  }

  protected normalizeMetaType(metaType: any): string | undefined {
    if (!metaType) return undefined;
    if (typeof metaType === "string") return metaType.toLowerCase();
    if (typeof metaType === "function" && metaType.name)
      return metaType.name.toLowerCase();
    return undefined;
  }

  protected normalizeComparable(value: any): number | null {
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);
    if (value instanceof Date) return value.getTime();
    if (typeof value === "string" && !isNaN(Number(value)))
      return Number(value);
    return null;
  }

  protected groupKey(value: any): string {
    if (value === undefined) return "undefined";
    if (value === null) return "null";
    if (typeof value === "symbol") return value.toString();
    if (typeof value === "object") {
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
    return String(value);
  }

  protected toNumericValue(value: any, field: string, context: string): number {
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);
    if (value instanceof Date) return value.getTime();
    if (typeof value === "string" && !isNaN(Number(value)))
      return Number(value);
    throw new QueryError(
      `${context} on "${field}" requires numeric values, but got ${typeof value}`
    );
  }

  protected convertAggregateValue(
    attribute: string | undefined,
    value: any
  ): any {
    if (!attribute) return value;
    return this.convertValueByAttribute(attribute, value);
  }

  protected resolveSelectorAttribute(
    selector?: SelectSelector<M> | null
  ): string | undefined {
    if (selector == null) return undefined;
    return String(selector);
  }

  protected missingDecorator(
    kind: ViewKind | "avg",
    attribute?: string
  ): UnsupportedError {
    const decorator = this.decoratorForKind(kind);
    const table = this.fromSelector
      ? Model.tableName(this.fromSelector)
      : "<unknown table>";
    const attributeDesc = attribute ? ` on "${attribute}"` : "";
    return new UnsupportedError(
      `${decorator} decorator is required for CouchDB ${kind} aggregation${attributeDesc} on table "${table}".`
    );
  }

  protected decoratorForKind(kind: ViewKind | "avg"): string {
    const map: Record<string, string> = {
      count: "@count",
      sum: "@sum",
      min: "@min",
      max: "@max",
      distinct: "@distinct",
      groupBy: "@groupBy",
      view: "@view",
      avg: "@avg",
    };
    return map[kind] || `@${kind}`;
  }

  protected processViewResponse<R>(
    info: CouchDBAggregateInfo,
    response: ViewResponse
  ): R {
    if (info.kind === "avg")
      throw new QueryError(
        "Average results should be handled before processing rows"
      );
    const rows = response.rows || [];
    const viewInfo = info as Extract<CouchDBAggregateInfo, { kind: ViewKind }>;
    const meta = viewInfo.meta;
    if (viewInfo.countDistinct) {
      return (rows.length || 0) as unknown as R;
    }
    if (viewInfo.kind === "distinct" || viewInfo.kind === "groupBy") {
      return rows.map((row) =>
        this.convertAggregateValue(
          viewInfo.meta.attribute,
          row.key ?? row.value
        )
      ) as unknown as R;
    }
    if (meta.returnDocs) {
      return rows.map((row) => row.value ?? row.doc ?? row) as unknown as R;
    }
    if (!rows.length) {
      return (viewInfo.kind === "count" ? 0 : null) as unknown as R;
    }
    return this.convertAggregateValue(
      viewInfo.meta.attribute,
      rows[0].value ?? rows[0].key ?? null
    ) as unknown as R;
  }

  protected isViewAggregate(
    info: CouchDBAggregateInfo
  ): info is Extract<CouchDBAggregateInfo, { kind: ViewKind }> {
    return info.kind !== "avg";
  }

  protected getCouchAdapter(): CouchDBAdapter<any, any, any> {
    return this.adapter as unknown as CouchDBAdapter<any, any, any>;
  }

  protected parseCondition(condition: Condition<M>): MangoQuery {
    /**
     * @description Merges two selectors with a logical operator
     * @summary Helper function to combine two selectors with a logical operator
     * @param {MangoOperator} op - The operator to use for merging
     * @param {MangoSelector} obj1 - The first selector
     * @param {MangoSelector} obj2 - The second selector
     * @return {MangoQuery} The merged query
     */
    function merge(
      op: MangoOperator,
      obj1: MangoSelector,
      obj2: MangoSelector
    ): MangoQuery {
      const result: MangoQuery = { selector: {} as MangoSelector };
      result.selector[op] = [obj1, obj2];
      return result;
    }

    const { attr1, operator, comparison } = condition as unknown as {
      attr1: string | Condition<M>;
      operator: Operator | GroupOperator;
      comparison: any;
    };

    if (operator === Operator.STARTS_WITH) {
      if (typeof attr1 !== "string")
        throw new QueryError("STARTS_WITH requires an attribute name");
      if (typeof comparison !== "string")
        throw new QueryError("STARTS_WITH requires a string comparison");
      const range = prefixRange(comparison);
      return {
        selector: {
          [this.toColumnName(attr1)]: {
            [CouchDBOperator.BIGGER_EQ]: range.start,
            [CouchDBOperator.SMALLER]: range.end,
          },
        },
      };
    }

    if (operator === Operator.ENDS_WITH) {
      if (typeof attr1 !== "string")
        throw new QueryError("ENDS_WITH requires an attribute name");
      if (typeof comparison !== "string")
        throw new QueryError("ENDS_WITH requires a string comparison");
      return {
        selector: {
          [this.toColumnName(attr1)]: {
            [CouchDBOperator.REGEXP]: `${escapeRegExp(comparison)}$`,
          },
        },
      };
    }

    if (operator === Operator.BETWEEN) {
      const attr = this.toColumnName(attr1 as string);
      if (!Array.isArray(comparison) || comparison.length !== 2)
        throw new QueryError("BETWEEN operator requires [min, max] comparison");
      const [min, max] = comparison;
      const opBetween: MangoSelector = {} as MangoSelector;
      opBetween[attr] = {} as MangoSelector;
      (opBetween[attr] as MangoSelector)[
        translateOperators(Operator.BIGGER_EQ)
      ] = min;
      (opBetween[attr] as MangoSelector)[
        translateOperators(Operator.SMALLER_EQ)
      ] = max;
      return { selector: opBetween };
    }

    let op: MangoSelector = {} as MangoSelector;
    if (
      [GroupOperator.AND, GroupOperator.OR, Operator.NOT].indexOf(
        operator as GroupOperator
      ) === -1
    ) {
      const attr = this.toColumnName(attr1 as string);
      op[attr] = {} as MangoSelector;
      (op[attr] as MangoSelector)[translateOperators(operator)] = comparison;
    } else if (operator === Operator.NOT) {
      op = this.parseCondition(attr1 as Condition<M>).selector as MangoSelector;
      op[translateOperators(Operator.NOT)] = {} as MangoSelector;
      (op[translateOperators(Operator.NOT)] as MangoSelector)[
        this.toColumnName((attr1 as unknown as { attr1: string }).attr1)
      ] = comparison;
    } else {
      const op1: any = this.parseCondition(attr1 as Condition<M>).selector;
      const op2: any = this.parseCondition(comparison as Condition<M>).selector;
      op = merge(translateOperators(operator), op1, op2).selector;
    }

    return { selector: op };
  }
}
