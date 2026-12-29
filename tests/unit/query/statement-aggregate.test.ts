import { it } from "@decaf-ts/for-testing";
import {
  BaseModel,
  Condition,
  Context,
  pk,
  QueryError,
  table,
} from "@decaf-ts/core";
import { Model, model } from "@decaf-ts/decorator-validation";
import { Logging } from "@decaf-ts/logging";
import { CouchDBStatement } from "../../../src/query/Statement";
import {
  count,
  distinct,
  groupBy,
  max,
  min,
  sum,
} from "../../../src/decorators";

Model.setBuilder(Model.fromModel);

function createFakeAdapter() {
  const log: any = {
    warn: jest.fn(),
    debug: jest.fn(),
    verbose: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
    silly: jest.fn(),
  };
  log.for = () => log;
  log.clear = () => log;
  const adapter: any = {
    log,
    raw: jest.fn(),
    view: jest.fn(),
    revert: jest.fn((record: any, clazz: any) =>
      Object.assign(
        Object.create(clazz?.prototype ?? Object.prototype),
        record
      )
    ),
    logCtx: (args: any[]) => {
      const ctx = args[args.length - 1] as Context<any>;
      const ctxArgs = [...args];
      const response: any = { ctx, log, ctxArgs };
      response.for = () => response;
      return response;
    },
  };
  return adapter;
}

function createContext(): Context<any> {
  const ctx = new Context<any>();
  ctx.accumulate({
    logger: Logging.get(),
    forcePrepareSimpleQueries: false,
    forceComplexPrepareQueries: false,
    forcePrepareComplexQueries: false,
    allowRawStatements: true,
  });
  return ctx;
}

function statementFor(
  adapter: any,
  clazz: any,
  overrides?: any
): CouchDBStatement<any, any, any> {
  const statement = new CouchDBStatement<any, any, any>(adapter, overrides);
  statement.from(clazz);
  return statement;
}

async function execute(statement: any): Promise<any> {
  return statement.execute(createContext());
}

@table("agg_unit_condition")
@model()
class ConditionEquivalentModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  status!: string;

  @count({
    name: "count_status_active",
    condition: Condition.attribute<ConditionEquivalentModel>("status").eq(
      "active"
    ),
  })
  activeKey!: string;
}

@table("agg_unit_subset")
@model()
class SubsetConditionModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  status!: string;

  @count({
    name: "count_by_bucket_active",
    condition: Condition.attribute<SubsetConditionModel>("status").eq("active"),
  })
  bucket!: string;
}

@table("agg_unit_stricter")
@model()
class StricterConditionModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  status!: string;
  category!: string;

  @count({
    name: "count_stricter",
    condition: Condition.attribute<StricterConditionModel>("status")
      .eq("active")
      .and(Condition.attribute<StricterConditionModel>("category").eq("a")),
  })
  bucket!: string;
}

@table("agg_unit_string_map")
@model()
class StringMapConditionModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  status!: string;

  @count({
    name: "count_string_map",
    condition: "doc.status === 'active'",
  })
  bucket!: string;
}

@table("agg_unit_manual")
@model()
class ManualFallbackModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  bucket!: string;
  counter!: number;

  @count({ name: "count_by_label" })
  label!: string;
}

@table("agg_unit_single")
@model()
class SingleKeyModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  @count({ name: "count_by_counter" })
  @sum({ name: "sum_by_counter" })
  @min({ name: "min_by_counter" })
  @max({ name: "max_by_counter" })
  counter!: number;

  @count({ name: "count_by_bucket" })
  @distinct({ name: "distinct_by_bucket" })
  bucket!: string;
}

@table("agg_unit_composite")
@model()
class CompositeKeyModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  bucket!: string;

  @count({ name: "count_composite", key: ["compositeKey", "bucket"] })
  compositeKey!: number;
}

@table("agg_unit_avg")
@model()
class AvgModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  status!: string;

  @sum({
    name: "sum_active_amount",
    condition: Condition.attribute<AvgModel>("status").eq("active"),
  })
  @count({
    name: "count_active_amount",
    condition: Condition.attribute<AvgModel>("status").eq("active"),
  })
  activeAmount!: number;
}

@table("agg_unit_group")
@model()
class GroupByModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  @groupBy({ name: "group_by_bucket" })
  bucket!: string;
}

@table("agg_unit_group_nodocs")
@model()
class GroupByReturnDocsFalseModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  @groupBy({ name: "group_by_bucket_nodocs", returnDocs: false })
  bucket!: string;
}

@table("agg_unit_group_map")
@model()
class GroupByCustomMapModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  @groupBy({
    name: "group_by_bucket_custom_map",
    map: "function (doc) { if (doc) emit(doc.bucket, doc); }",
  })
  bucket!: string;
}

@table("agg_unit_group_uncompilable")
@model()
class GroupByUncompilableModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  @groupBy({ name: "group_by_bucket_uncompilable" })
  bucket!: string;

  counter!: number;
}

@table("agg_unit_group_none")
@model()
class NoGroupByModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  bucket!: string;
}

@table("agg_unit_empty")
@model()
class AllKindsModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  @count({ name: "count_empty" })
  @sum({ name: "sum_empty" })
  @min({ name: "min_empty" })
  @max({ name: "max_empty" })
  @distinct({ name: "distinct_empty" })
  @groupBy({ name: "group_empty" })
  bucket!: string;
}

@table("agg_unit_reducedocs")
@model()
class ReturnDocsCountModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  @count({ name: "count_docs_view", returnDocs: true })
  amount!: number;
}

@table("agg_unit_warnings")
@model()
class WarningModel extends BaseModel {
  @pk({ type: String })
  id!: string;

  @count({ name: "count_by_bucket_warn" })
  bucket!: string;
  counter!: number;
}

describe("CouchDBStatement aggregate view compilation", () => {
  it("serves a filtered aggregate from an equivalent metadata condition view without a document scan", async () => {
    const adapter = createFakeAdapter();
    adapter.view.mockResolvedValue({
      rows: [{ key: "item", value: 3 }],
    });

    const result = await execute(
      statementFor(adapter, ConditionEquivalentModel).count("activeKey")
        .where(
          Condition.attribute<ConditionEquivalentModel>("status").eq("active")
        )
    );

    expect(result).toBe(3);
    expect(adapter.raw).not.toHaveBeenCalled();
    expect(adapter.view).toHaveBeenCalledTimes(1);
    const [ddoc, view, options] = adapter.view.mock.calls[0];
    expect(ddoc).toContain("agg_unit_condition");
    expect(view).toContain("count_status_active");
    expect(options).toEqual({ reduce: true });
  });

  it("compiles a conjunctive subset metadata condition plus leading-key bound", async () => {
    const adapter = createFakeAdapter();
    adapter.view.mockResolvedValue({ rows: [{ key: 4, value: 4 }] });

    const result = await execute(
      statementFor(adapter, SubsetConditionModel)
        .count("bucket")
        .where(
          Condition.attribute<SubsetConditionModel>("status")
            .eq("active")
            .and(Condition.attribute<SubsetConditionModel>("bucket").between(2, 5))
        )
    );

    expect(result).toBe(4);
    expect(adapter.raw).not.toHaveBeenCalled();
    const [, view, options] = adapter.view.mock.calls[0];
    expect(view).toContain("bucket");
    expect(options).toEqual({ reduce: true, startkey: 2, endkey: 5 });
  });

  it("propagates compiled leading-key options into adapter.view", async () => {
    const adapter = createFakeAdapter();
    adapter.view.mockResolvedValue({ rows: [{ key: "b", value: 7 }] });

    const result = await execute(
      statementFor(adapter, SingleKeyModel).count("bucket").where(
        Condition.attribute<SingleKeyModel>("bucket").eq("b")
      )
    );

    expect(result).toBe(7);
    expect(adapter.raw).not.toHaveBeenCalled();
    const [, view, options] = adapter.view.mock.calls[0];
    expect(view).toContain("count_by_bucket");
    expect(options).toEqual({ reduce: true, key: "b" });
  });

  it("compiles composite-key lower bounds into startkey arrays", async () => {
    const adapter = createFakeAdapter();
    adapter.view.mockResolvedValue({ rows: [{ key: [6, "b"], value: 14 }] });

    const result = await execute(
      statementFor(adapter, CompositeKeyModel).count("compositeKey").where(
        Condition.attribute<CompositeKeyModel>("compositeKey").gt(5)
      )
    );

    expect(result).toBe(14);
    expect(adapter.raw).not.toHaveBeenCalled();
    const [, view, options] = adapter.view.mock.calls[0];
    expect(view).toContain("count_composite");
    expect(options).toEqual({ reduce: true, startkey: [5, {}] });
  });

  it("compiles both average descriptors and issues two view queries", async () => {
    const adapter = createFakeAdapter();
    adapter.view.mockImplementation(async (_ddoc: string, view: string) => {
      if (view.includes("sum")) return { rows: [{ value: 30 }] };
      return { rows: [{ value: 3 }] };
    });

    const result = await execute(
      statementFor(adapter, AvgModel).avg("activeAmount").where(
        Condition.attribute<AvgModel>("status").eq("active")
      )
    );

    expect(result).toBe(10);
    expect(adapter.raw).not.toHaveBeenCalled();
    expect(adapter.view).toHaveBeenCalledTimes(2);
    for (const call of adapter.view.mock.calls) {
      expect(call[2]).toEqual({ reduce: true });
    }
  });

  it("falls back to a paginated manual scan when the metadata condition is stricter", async () => {
    const adapter = createFakeAdapter();
    adapter.raw.mockResolvedValue({
      docs: [
        { id: "1", bucket: "a", status: "active", category: "a" },
        { id: "2", bucket: "a", status: "active", category: "a" },
      ],
    });

    const statement = statementFor(adapter, StricterConditionModel)
      .count("bucket")
      .where(
        Condition.attribute<StricterConditionModel>("status").eq("active")
      );
    const result = await execute(statement);

    expect(result).toBe(2);
    expect(adapter.view).not.toHaveBeenCalled();
    expect(adapter.raw).toHaveBeenCalledTimes(1);
    expect(adapter.log.warn).toHaveBeenCalledTimes(1);
    const warning = String(adapter.log.warn.mock.calls[0][0]);
    expect(warning).toContain("paginated Mango document scan");
    expect(warning).toContain("@count(...)");
    expect(warning).toContain("different filter");
  });

  it("falls back for a raw string map condition and warns with a hint", async () => {
    const adapter = createFakeAdapter();
    adapter.raw.mockResolvedValue({
      docs: [{ id: "1", bucket: "a", status: "active" }],
    });

    const result = await execute(
      statementFor(adapter, StringMapConditionModel).count("bucket").where(
        Condition.attribute<StringMapConditionModel>("status").eq("active")
      )
    );

    expect(result).toBe(1);
    expect(adapter.view).not.toHaveBeenCalled();
    expect(adapter.raw).toHaveBeenCalledTimes(1);
    const warning = String(adapter.log.warn.mock.calls[0][0]);
    expect(warning).toContain("raw map condition");
    expect(warning).toContain("leading key");
  });

  it("falls back for filters that cannot be compiled to the view leading key", async () => {
    const adapter = createFakeAdapter();
    adapter.raw.mockResolvedValue({
      docs: [
        { id: "1", bucket: "x", counter: 10, label: "l" },
        { id: "2", bucket: "x", counter: 11, label: "l" },
      ],
    });

    const result = await execute(
      statementFor(adapter, ManualFallbackModel).count("label").where(
        Condition.attribute<ManualFallbackModel>("counter").gt(5)
      )
    );

    expect(result).toBe(2);
    expect(adapter.view).not.toHaveBeenCalled();
    expect(adapter.raw).toHaveBeenCalledTimes(1);
    const selector = adapter.raw.mock.calls[0][0].selector;
    expect(JSON.stringify(selector)).toContain('"$gt":5');
    expect(selector["??table"]).toBe("agg_unit_manual");
    const warning = String(adapter.log.warn.mock.calls[0][0]);
    expect(warning).toContain('not covered by the view leading key "label"');
  });

  it("warns once per query shape for repeated manual fallbacks", async () => {
    const adapter = createFakeAdapter();
    adapter.raw.mockResolvedValue({
      docs: [{ id: "1", bucket: "x", counter: 10, label: "l" }],
    });

    await execute(
      statementFor(adapter, WarningModel).count("bucket").where(
        Condition.attribute<WarningModel>("counter").gt(1)
      )
    );
    await execute(
      statementFor(adapter, WarningModel).count("bucket").where(
        Condition.attribute<WarningModel>("counter").gt(2)
      )
    );

    expect(adapter.raw).toHaveBeenCalledTimes(2);
    expect(adapter.log.warn).toHaveBeenCalledTimes(1);
    const warning = String(adapter.log.warn.mock.calls[0][0]);
    expect(warning).toContain("paginated Mango document scan");
    expect(warning).toContain(
      "Add an equivalent condition to the @count(...) metadata or constrain the filter to the view leading key attribute."
    );
  });
});

describe("CouchDBStatement contradictory aggregate filters", () => {
  it("returns empty results with the expected shapes without touching storage", async () => {
    const adapter = createFakeAdapter();
    const contradiction = Condition.attribute<AllKindsModel>("bucket")
      .eq("z")
      .and(Condition.attribute<AllKindsModel>("bucket").eq("a"));
    const ctx = createContext();

    const countStatement = new CouchDBStatement<any, any, any>(adapter)
      .from(AllKindsModel)
      .where(contradiction)
      .count("bucket");
    expect(await countStatement.execute(ctx)).toBe(0);

    const countAllStatement = new CouchDBStatement<any, any, any>(adapter)
      .from(AllKindsModel)
      .where(contradiction)
      .count();
    expect(await countAllStatement.execute(ctx)).toBe(0);

    const countDistinctStatement = new CouchDBStatement<any, any, any>(adapter)
      .from(AllKindsModel)
      .where(contradiction)
      .count("bucket")
      .distinct();
    expect(await countDistinctStatement.execute(ctx)).toBe(0);

    const sumStatement = new CouchDBStatement<any, any, any>(adapter)
      .from(AllKindsModel)
      .where(contradiction)
      .sum("bucket");
    expect(await sumStatement.execute(ctx)).toBe(0);

    const avgStatement = new CouchDBStatement<any, any, any>(adapter)
      .from(AllKindsModel)
      .where(contradiction)
      .avg("bucket");
    expect(await avgStatement.execute(ctx)).toBe(0);

    const minStatement = new CouchDBStatement<any, any, any>(adapter)
      .from(AllKindsModel)
      .where(contradiction)
      .min("bucket");
    expect(await minStatement.execute(ctx)).toBeNull();

    const maxStatement = new CouchDBStatement<any, any, any>(adapter)
      .from(AllKindsModel)
      .where(contradiction)
      .max("bucket");
    expect(await maxStatement.execute(ctx)).toBeNull();

    const distinctStatement = new CouchDBStatement<any, any, any>(adapter)
      .from(AllKindsModel)
      .where(contradiction)
      .distinct("bucket");
    expect(await distinctStatement.execute(ctx)).toEqual([]);

    const groupStatement = new CouchDBStatement<any, any, any>(adapter)
      .from(AllKindsModel)
      .where(contradiction)
      .groupBy("bucket");
    const grouped = await groupStatement.execute(ctx);
    expect(grouped).toEqual({});
    expect(Object.getPrototypeOf(grouped)).toBe(Object.prototype);

    expect(adapter.raw).not.toHaveBeenCalled();
    expect(adapter.view).not.toHaveBeenCalled();
  });
});

describe("CouchDBStatement groupBy view and fallback paths", () => {
  const rows = [
    { key: "a", value: { id: "1", bucket: "a" } },
    { key: "a", value: { id: "2", bucket: "a" } },
    { key: "b", value: { id: "3", bucket: "b" } },
  ];

  it("uses the @groupBy view with reduce:false and returns model instances", async () => {
    const adapter = createFakeAdapter();
    adapter.view.mockResolvedValue({ rows });

    const result = await execute(
      statementFor(adapter, GroupByModel).groupBy("bucket")
    );

    expect(adapter.raw).not.toHaveBeenCalled();
    expect(adapter.view).toHaveBeenCalledTimes(1);
    const [, view, options] = adapter.view.mock.calls[0];
    expect(view).toContain("group_by_bucket");
    expect(options).toEqual({ reduce: false, limit: 50001 });
    expect(Object.keys(result).sort()).toEqual(["a", "b"]);
    expect(result.a).toHaveLength(2);
    expect(result.b).toHaveLength(1);
    result.a.forEach((item: any) => expect(item).toBeInstanceOf(GroupByModel));
  });

  it("propagates compiled filters into the groupBy view query", async () => {
    const adapter = createFakeAdapter();
    adapter.view.mockResolvedValue({
      rows: [{ key: "a", value: { id: "1", bucket: "a" } }],
    });

    const result = await execute(
      statementFor(adapter, GroupByModel)
        .where(Condition.attribute<GroupByModel>("bucket").eq("a"))
        .groupBy("bucket")
    );

    expect(adapter.raw).not.toHaveBeenCalled();
    const [, , options] = adapter.view.mock.calls[0];
    expect(options).toEqual({ reduce: false, key: "a", limit: 50001 });
    expect(result.a).toHaveLength(1);
  });

  it("falls back to manual grouping when returnDocs is false", async () => {
    const adapter = createFakeAdapter();
    adapter.raw.mockResolvedValue({
      docs: [
        { id: "1", bucket: "a" },
        { id: "2", bucket: "a" },
        { id: "3", bucket: "b" },
      ],
    });

    const result = await execute(
      statementFor(adapter, GroupByReturnDocsFalseModel).groupBy("bucket")
    );

    expect(adapter.view).not.toHaveBeenCalled();
    expect(adapter.raw).toHaveBeenCalledTimes(1);
    expect(result.a).toHaveLength(2);
    expect(result.b).toHaveLength(1);
    result.a.forEach((item: any) =>
      expect(item).toBeInstanceOf(GroupByReturnDocsFalseModel)
    );
    const warning = String(adapter.log.warn.mock.calls[0][0]);
    expect(warning).toContain("returnDocs: false");
    expect(warning).toContain("@groupBy({ ... })");
  });

  it("falls back to manual grouping for custom map, uncompilable filters, and missing metadata", async () => {
    const docs = [
      { id: "1", bucket: "a", counter: 10 },
      { id: "2", bucket: "a", counter: 1 },
      { id: "3", bucket: "b", counter: 11 },
    ];

    const customMapAdapter = createFakeAdapter();
    customMapAdapter.raw.mockResolvedValue({ docs });
    const customMapResult = await execute(
      statementFor(customMapAdapter, GroupByCustomMapModel).groupBy("bucket")
    );
    expect(customMapResult.a).toHaveLength(2);
    expect(customMapAdapter.view).not.toHaveBeenCalled();
    expect(customMapAdapter.raw).toHaveBeenCalledTimes(1);
    expect(
      String(customMapAdapter.log.warn.mock.calls[0][0])
    ).toContain("custom map function");

    const uncompilableAdapter = createFakeAdapter();
    uncompilableAdapter.raw.mockResolvedValue({
      docs: [docs[0], docs[2]],
    });
    const uncompilableResult = await execute(
      statementFor(uncompilableAdapter, GroupByUncompilableModel)
        .where(
          Condition.attribute<GroupByUncompilableModel>("counter").gt(5)
        )
        .groupBy("bucket")
    );
    expect(uncompilableResult.a).toHaveLength(1);
    expect(uncompilableResult.b).toHaveLength(1);
    expect(uncompilableAdapter.view).not.toHaveBeenCalled();
    expect(uncompilableAdapter.raw).toHaveBeenCalledTimes(1);
    expect(
      String(uncompilableAdapter.log.warn.mock.calls[0][0])
    ).toContain("not covered by the view leading key");

    const noMetadataAdapter = createFakeAdapter();
    noMetadataAdapter.raw.mockResolvedValue({ docs });
    const noMetadataResult = await execute(
      statementFor(noMetadataAdapter, NoGroupByModel).groupBy("bucket")
    );
    expect(noMetadataResult.a).toHaveLength(2);
    expect(noMetadataAdapter.view).not.toHaveBeenCalled();
    expect(noMetadataAdapter.raw).toHaveBeenCalledTimes(1);
    const noMetadataWarning = String(
      noMetadataAdapter.log.warn.mock.calls[0][0]
    );
    expect(noMetadataWarning).toContain("no @groupBy view metadata");
    expect(noMetadataWarning).toContain("@groupBy({ ... })");
  });
});

describe("CouchDBStatement manual pagination and guards", () => {
  const dataset = Array.from({ length: 5 }, (_, index) => ({
    id: String(index),
    bucket: `b-${index}`,
    counter: index,
    label: "l",
  }));

  function pagedRaw(
    docs: any[],
    options: {
      bookmark?: () => string | undefined;
    } = {}
  ) {
    return (query: any) => {
      const skip = query.skip ?? 0;
      const limit = query.limit ?? docs.length;
      const page = docs.slice(skip, skip + limit);
      return {
        docs: page,
        bookmark: options.bookmark ? options.bookmark() : "nil",
      };
    };
  }

  it("pages with skip/limit when response.bookmark is PouchDB's 'nil'", async () => {
    const adapter = createFakeAdapter();
    adapter.raw.mockImplementation(pagedRaw(dataset, { bookmark: () => "nil" }));

    const result = await execute(
      statementFor(adapter, SingleKeyModel, {
        aggregatePageSize: 2,
        aggregateMaxDocs: 0,
      })
        .where(Condition.attribute<SingleKeyModel>("counter").gt(-1))
        .sum("counter")
    );

    expect(result).toBe(10);
    expect(adapter.raw).toHaveBeenCalledTimes(3);
    const queries = adapter.raw.mock.calls.map(([query]) => query);
    expect(queries.map((query) => query.limit)).toEqual([2, 2, 2]);
    expect(queries.map((query) => query.skip)).toEqual([undefined, 2, 4]);
    expect(queries.every((query) => query.bookmark === undefined)).toBe(true);
    expect(adapter.raw.mock.calls.every((call) => call[1] === false)).toBe(true);
  });

  it("follows adapter bookmarks when a valid bookmark is returned", async () => {
    const adapter = createFakeAdapter();
    let call = 0;
    adapter.raw.mockImplementation(() => {
      call += 1;
      if (call === 1) {
        return {
          docs: dataset.slice(0, 2),
          bookmark: "bm-1",
        };
      }
      if (call === 2) {
        return {
          docs: dataset.slice(2, 4),
          bookmark: "bm-2",
        };
      }
      return { docs: dataset.slice(4, 5), bookmark: "nil" };
    });

    const result = await execute(
      statementFor(adapter, SingleKeyModel, {
        aggregatePageSize: 2,
        aggregateMaxDocs: Infinity,
      })
        .where(Condition.attribute<SingleKeyModel>("counter").gt(-1))
        .sum("counter")
    );

    expect(result).toBe(10);
    expect(adapter.raw).toHaveBeenCalledTimes(3);
    const queries = adapter.raw.mock.calls.map(([query]) => query);
    expect(queries[0].bookmark).toBeUndefined();
    expect(queries[1].bookmark).toBe("bm-1");
    expect(queries[1].skip).toBeUndefined();
    expect(queries[2].bookmark).toBe("bm-2");
    expect(queries.every((query) => query.bookmark !== "nil")).toBe(true);
  });

  it("honors aggregatePageSize with user limit, offset, and page boundaries", async () => {
    const adapter = createFakeAdapter();
    let call = 0;
    let collectedBefore = 0;
    adapter.raw.mockImplementation((query: any) => {
      call += 1;
      const skip = query.skip ?? 0;
      const limit = query.limit ?? dataset.length;
      collectedBefore = skip;
      return { docs: dataset.slice(skip, skip + limit), bookmark: "nil" };
    });

    const result = await execute(
      statementFor(adapter, SingleKeyModel, {
        aggregatePageSize: 2,
        aggregateMaxDocs: 0,
      })
        .where(Condition.attribute<SingleKeyModel>("counter").gt(-1))
        .limit(3)
        .offset(1)
        .sum("counter")
    );

    expect(result).toBe(1 + 2 + 3);
    expect(call).toBe(2);
    const queries = adapter.raw.mock.calls.map(([query]) => query);
    expect(queries[0]).toMatchObject({ limit: 2, skip: 1 });
    expect(queries[1]).toMatchObject({ limit: 1, skip: 3 });
    expect(collectedBefore).toBe(3);
  });

  it("throws QueryError when matching documents exceed aggregateMaxDocs", async () => {
    const adapter = createFakeAdapter();
    adapter.raw.mockImplementation(pagedRaw(dataset, { bookmark: () => "nil" }));

    const statement = statementFor(adapter, SingleKeyModel, {
      aggregatePageSize: 2,
      aggregateMaxDocs: 2,
    })
      .where(Condition.attribute<SingleKeyModel>("counter").gt(-1))
      .sum("counter");

    await expect(execute(statement)).rejects.toThrow(QueryError);
    await expect(execute(statementFor(adapter, SingleKeyModel, {
      aggregatePageSize: 2,
      aggregateMaxDocs: 2,
    })
      .where(Condition.attribute<SingleKeyModel>("counter").gt(-1))
      .sum("counter"))).rejects.toThrow(/aggregateMaxDocs guard of 2/);

    expect(adapter.raw).toHaveBeenCalledTimes(4);
    const queries = adapter.raw.mock.calls.map(([query]) => query);
    expect(queries.map((query) => query.limit)).toEqual([2, 1, 2, 1]);
  });

  it("throws before scanning when aggregateFallback is 'error'", async () => {
    const adapter = createFakeAdapter();
    const statement = statementFor(adapter, SingleKeyModel, {
      aggregateFallback: "error",
    })
      .where(Condition.attribute<SingleKeyModel>("counter").gt(-1))
      .sum("counter");

    await expect(execute(statement)).rejects.toThrow(QueryError);
    expect(adapter.raw).not.toHaveBeenCalled();
    expect(adapter.view).not.toHaveBeenCalled();

    const errorStatement = statementFor(adapter, SingleKeyModel, {
      aggregateFallback: "error",
    })
      .where(Condition.attribute<SingleKeyModel>("counter").gt(-1))
      .sum("counter");
    await expect(execute(errorStatement)).rejects.toThrow(
      /aggregateFallback: "error"/
    );
  });

  it("disables the guard for aggregateMaxDocs 0 and Infinity", async () => {
    for (const aggregateMaxDocs of [0, Infinity]) {
      const adapter = createFakeAdapter();
      adapter.raw.mockImplementation(
        pagedRaw(dataset, { bookmark: () => "nil" })
      );

      const result = await execute(
        statementFor(adapter, SingleKeyModel, {
          aggregatePageSize: 10,
          aggregateMaxDocs,
        })
          .where(Condition.attribute<SingleKeyModel>("counter").gt(-1))
          .sum("counter")
      );

      expect(result).toBe(10);
      expect(adapter.raw).toHaveBeenCalledTimes(1);
      expect(adapter.raw.mock.calls[0][0].limit).toBe(10);
    }
  });

  it("caps reduce:false groupBy view rows with aggregateMaxDocs", async () => {
    const adapter = createFakeAdapter();
    adapter.view.mockResolvedValue({
      rows: [
        { key: "a", value: { id: "1", bucket: "a" } },
        { key: "b", value: { id: "2", bucket: "b" } },
        { key: "c", value: { id: "3", bucket: "c" } },
      ],
    });

    const statement = statementFor(adapter, GroupByModel, {
      aggregateMaxDocs: 2,
    }).groupBy("bucket");

    await expect(execute(statement)).rejects.toThrow(
      /groupBy view returned more than the aggregateMaxDocs guard of 2/
    );
    const [, , options] = adapter.view.mock.calls[0];
    expect(options.limit).toBe(3);
  });

  it("caps reduce:false non-groupBy view rows with aggregateMaxDocs", async () => {
    const adapter = createFakeAdapter();
    adapter.view.mockResolvedValue({
      rows: [
        { key: 1, value: { id: "1", amount: 1 } },
        { key: 2, value: { id: "2", amount: 2 } },
        { key: 3, value: { id: "3", amount: 3 } },
      ],
    });

    const statement = statementFor(adapter, ReturnDocsCountModel, {
      aggregateMaxDocs: 2,
    }).count("amount");

    await expect(execute(statement)).rejects.toThrow(
      /view returned more than the aggregateMaxDocs guard of 2 rows/
    );
    const [, , options] = adapter.view.mock.calls[0];
    expect(options.limit).toBe(3);
    expect(options.reduce).toBe(false);
  });
});

describe("CouchDBStatement safe grouping internals", () => {
  const dangerousKeys = [
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
  ];
  const docs = dangerousKeys.map((key, index) => ({
    id: String(index),
    bucket: key,
  }));

  function expectSafeGroups(grouped: Record<string, any[]>) {
    expect(Object.getPrototypeOf(grouped)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(grouped, "__proto__")).toBe(
      true
    );
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.prototype.constructor).toBe(Object);
    for (const key of dangerousKeys) {
      expect(Object.prototype.hasOwnProperty.call(grouped, key)).toBe(true);
      const descriptor = Object.getOwnPropertyDescriptor(grouped, key);
      expect(descriptor).toMatchObject({
        enumerable: true,
        writable: true,
        configurable: true,
      });
      expect(grouped[key]).toHaveLength(1);
    }
    expect(Object.keys(grouped).sort()).toEqual([...dangerousKeys].sort());
    const parsed = JSON.parse(JSON.stringify(grouped));
    expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(
      true
    );
    expect(parsed["__proto__"]).toHaveLength(1);
  }

  it("computeGroupBy keeps dangerous group keys as own enumerable properties", () => {
    const adapter = createFakeAdapter();
    const statement: any = statementFor(adapter, GroupByModel).groupBy(
      "bucket"
    );

    const grouped = statement.computeGroupBy(docs, "bucket");

    expectSafeGroups(grouped);
  });

  it("groupSelectResults keeps dangerous group keys as own enumerable properties", () => {
    const adapter = createFakeAdapter();
    const statement: any = statementFor(adapter, NoGroupByModel).groupBy(
      "bucket"
    );

    const grouped = statement.groupSelectResults(docs);

    expectSafeGroups(grouped);
  });
});
