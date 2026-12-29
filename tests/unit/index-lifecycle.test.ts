import { it } from "@decaf-ts/for-testing";
/* eslint-disable @typescript-eslint/no-unused-vars */
import {
  Adapter,
  BaseModel,
  column,
  index,
  OrderDirection,
  pk,
  table,
  view,
} from "@decaf-ts/core";
import { Model, model, ModelArg } from "@decaf-ts/decorator-validation";
import { uses } from "@decaf-ts/decoration";
import { CouchDBAdapter } from "../../src/adapter";
import type { MangoQuery } from "../../src/types";
import type { Constructor } from "@decaf-ts/decoration";
import type { CreateIndexRequest } from "../../src/types";
import { generateIndexes } from "../../src/indexes/generator";
import {
  attachGeneratedUseIndex,
  getEqualitySelectorFields,
  warnScanProneMangoOperators,
} from "../../src/query/planner";
import {
  generateViews,
  resolveViewKey,
} from "../../src/views/generator";

Model.setBuilder(Model.fromModel);

type DuplicateIndexFieldIssue = {
  index: string;
  field: string;
  fields: string[];
};

function generatedIndexFieldName(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const keys = Object.keys(entry as Record<string, unknown>);
    return keys.length ? keys[0] : undefined;
  }
  return undefined;
}

function findDuplicateIndexFields(
  indexes: CreateIndexRequest[]
): DuplicateIndexFieldIssue[] {
  const issues: DuplicateIndexFieldIssue[] = [];
  indexes.forEach((idx) => {
    const rawFields = (idx?.index as any)?.fields;
    if (!Array.isArray(rawFields)) return;
    const fields = rawFields
      .map(generatedIndexFieldName)
      .filter((field): field is string => !!field);
    const seen = new Set<string>();
    fields.forEach((field) => {
      if (seen.has(field)) {
        issues.push({
          index: idx.name ?? idx.ddoc ?? "<unnamed>",
          field,
          fields,
        });
      }
      seen.add(field);
    });
  });
  return issues;
}

function expectNoDuplicateIndexFields(indexes: CreateIndexRequest[]): void {
  expect(findDuplicateIndexFields(indexes)).toEqual([]);
}

class LifecycleTestAdapter extends CouchDBAdapter<any, any, any> {
  constructor(
    readonly testFlavour: string,
    readonly testAlias: string
  ) {
    super({}, testFlavour, testAlias);
  }

  protected async index<M extends Model>(
    ..._models: Constructor<M>[]
  ): Promise<void> {
    return;
  }

  async raw<R, D extends boolean>(
    _rawInput: MangoQuery,
    _docsOnly: D,
    ..._args: any[]
  ): Promise<any> {
    throw new Error("not implemented");
  }

  async view<R>(
    _ddoc: string,
    _view: string,
    _options: Record<string, any>,
    ..._args: any[]
  ): Promise<any> {
    throw new Error("not implemented");
  }

  async create<M extends Model>(
    _clazz: Constructor<M>,
    _id: any,
    _model: Record<string, any>,
    ..._args: any[]
  ): Promise<Record<string, any>> {
    throw new Error("not implemented");
  }

  async read<M extends Model>(
    _clazz: Constructor<M>,
    _id: any,
    ..._args: any[]
  ): Promise<Record<string, any>> {
    throw new Error("not implemented");
  }

  async update<M extends Model>(
    _clazz: Constructor<M>,
    _id: any,
    _model: Record<string, any>,
    ..._args: any[]
  ): Promise<Record<string, any>> {
    throw new Error("not implemented");
  }

  async delete<M extends Model>(
    _clazz: Constructor<M>,
    _id: any,
    ..._args: any[]
  ): Promise<Record<string, any>> {
    throw new Error("not implemented");
  }
}

const unique = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

@table("duplicate_composition_fixture")
@model()
class DuplicateCompositionFixture extends Model {
  @pk()
  id!: string;

  @column()
  @index([OrderDirection.ASC], ["status"])
  status!: string;

  constructor(arg?: ModelArg<DuplicateCompositionFixture>) {
    super(arg);
  }
}

@table("webhook_shaped_fixture")
@model()
class WebhookShapedFixture extends Model {
  @pk()
  id!: string;

  @column()
  @index([OrderDirection.ASC, OrderDirection.DSC], ["createdAt", "id"])
  eventId!: string;

  @column()
  @index([OrderDirection.ASC, OrderDirection.DSC], ["createdAt", "id"])
  topic!: string;

  @column()
  @index([OrderDirection.ASC, OrderDirection.DSC], ["nextAttemptAt"])
  status!: string;

  @column()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  nextAttemptAt!: Date;

  @column()
  @index([OrderDirection.ASC, OrderDirection.DSC], ["createdAt", "id"])
  active!: boolean;

  @column()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  createdAt!: Date;

  constructor(arg?: ModelArg<WebhookShapedFixture>) {
    super(arg);
  }
}

@table("view_generation_fixture")
@model()
class ViewGenerationFixture extends Model {
  @pk()
  id!: string;

  @column()
  @view({ name: "by_status", ddoc: "silent_view_ddoc" })
  status!: string;

  constructor(arg?: ModelArg<ViewGenerationFixture>) {
    super(arg);
  }
}

describe("generated index dedupe and test-only duplicate invariant", () => {
  it("dedupes a field repeated in its own composition on the first pass", () => {
    const generated = generateIndexes([DuplicateCompositionFixture]);
    const table = Model.tableName(DuplicateCompositionFixture);

    const base = generated.find((idx) => idx.name === `${table}_status_index`);
    expect(base).toBeDefined();
    expect(base?.index.fields).toEqual(["??table", "status"]);
    expect(base?.name).not.toMatch(/status.*status/);

    const sorted = generated.find(
      (idx) => idx.name === `${table}_status_asc_index`
    );
    expect(sorted).toBeDefined();
    expect(sorted?.index.fields).toEqual([
      { "??table": OrderDirection.ASC },
      { status: OrderDirection.ASC },
    ]);
    expect(sorted?.name).not.toMatch(/status.*status/);
    expectNoDuplicateIndexFields(generated);
  });

  it("accepts fixed webhook-shaped index declarations without duplicate fields", () => {
    const generated = generateIndexes([WebhookShapedFixture]);
    expectNoDuplicateIndexFields(generated);

    const due = generated.find((idx) =>
      (idx.name || "").includes("status_nextAttemptAt")
    );
    expect(due).toBeDefined();
    expect(due?.index.fields).toEqual([
      "??table",
      "status",
      "nextAttemptAt",
    ]);

    const event = generated.find((idx) =>
      (idx.name || "").includes("eventId_createdAt_id")
    );
    expect(event).toBeDefined();
    expect(event?.index.fields).toEqual([
      "??table",
      "eventId",
      "createdAt",
      "id",
    ]);
  });

  it("test-only duplicate detector flags a repeated field", () => {
    const indexes = [
      {
        name: "custom_duplicate_index",
        ddoc: "custom_duplicate_index",
        type: "json",
        index: {
          fields: ["??table", "status", "status"],
        },
      },
    ] as any;

    const issues = findDuplicateIndexFields(indexes);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toEqual({
      index: "custom_duplicate_index",
      field: "status",
      fields: ["??table", "status", "status"],
    });
  });

  it("accepts valid generated declarations and object-form sort fields", () => {
    const indexes = [
      {
        name: "valid_asc_index",
        ddoc: "valid_asc_index",
        type: "json",
        index: {
          fields: [
            { "??table": OrderDirection.ASC },
            { status: OrderDirection.ASC },
          ],
        },
      },
    ] as any;

    expectNoDuplicateIndexFields(indexes);
  });
});

describe("view key normalization", () => {
  it("dedupes explicit key fields while preserving first-occurrence order", () => {
    expect(
      resolveViewKey({
        key: ["status", "createdAt", "status"],
      } as any)
    ).toEqual(["status", "createdAt"]);
  });

  it("dedupes attribute and composition fields", () => {
    expect(
      resolveViewKey({
        attribute: "status",
        compositions: ["status", "createdAt", "createdAt"],
      } as any)
    ).toEqual(["status", "createdAt"]);
  });
});

describe("generateViews console silence", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("emits no console or stdout output for models with and without views", () => {
    const logSpy = jest
      .spyOn(console, "log")
      .mockImplementation(() => undefined);
    const writeSpy = jest
      .spyOn(process.stdout, "write")
      .mockImplementation((() => true) as any);
    try {
      const views = generateViews([
        WebhookShapedFixture,
        ViewGenerationFixture,
      ]);

      expect(views.length).toBeGreaterThan(0);
      expect(
        views.some((doc) => doc._id === "_design/silent_view_ddoc")
      ).toBe(true);
      expect(logSpy).not.toHaveBeenCalled();
      expect(writeSpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});

describe("query planner $in resolution and warning dedupe", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockMetadata(
    name: string,
    tableName: string,
    indexes: Record<string, any>
  ) {
    class QueryModel extends BaseModel {}
    Object.defineProperty(QueryModel, "name", { value: name });
    table(tableName)(QueryModel);
    Object.entries(indexes).forEach(([field, variants]) => {
      Object.values(variants || {}).forEach((meta: any) => {
        if (!meta) return;
        (index as any)(meta.directions, meta.compositions, meta.name)(
          QueryModel.prototype,
          field
        );
      });
    });
    return QueryModel as unknown as Constructor<BaseModel>;
  }

  it("rejects the CouchDB-invalid $in composite and selects the nextAttemptAt self-index", () => {
    const model = mockMetadata(
      unique("PlannerInModel"),
      "webhook_deliveries",
      {
        status: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: ["nextAttemptAt"],
          },
        },
        nextAttemptAt: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: [],
          },
        },
      }
    );

    const query: MangoQuery = {
      selector: {
        "??table": "webhook_deliveries",
        status: { $in: ["pending", "failed"] },
        nextAttemptAt: { $lte: new Date() },
      },
      sort: [{ nextAttemptAt: OrderDirection.ASC }],
      limit: 10,
    };

    const log = { debug: jest.fn(), warn: jest.fn() };
    attachGeneratedUseIndex(model, query, log, {
      forceNamedIndexes: true,
    });

    expect(Array.from(getEqualitySelectorFields(query.selector))).toEqual(
      expect.arrayContaining(["status"])
    );
    expect(query.use_index).toEqual([
      "webhook_deliveries_nextAttemptAt_asc_index",
      "webhook_deliveries_nextAttemptAt_asc_index",
    ]);
    expect(log.warn).not.toHaveBeenCalled();

    warnScanProneMangoOperators(query.selector, log);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("attaches no use_index and logs no warning when only the CouchDB-invalid $in composite exists", () => {
    const model = mockMetadata(
      unique("PlannerInCompositeModel"),
      "webhook_deliveries",
      {
        status: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: ["nextAttemptAt"],
          },
        },
      }
    );

    const query: MangoQuery = {
      selector: {
        "??table": "webhook_deliveries",
        status: { $in: ["pending", "failed"] },
        nextAttemptAt: { $lte: new Date() },
      },
      sort: [{ nextAttemptAt: OrderDirection.ASC }],
      limit: 10,
    };

    const log = { debug: jest.fn(), warn: jest.fn() };
    attachGeneratedUseIndex(model, query, log, {
      forceNamedIndexes: true,
    });

    expect(Array.from(getEqualitySelectorFields(query.selector))).toEqual(
      expect.arrayContaining(["status"])
    );
    expect(query.use_index).toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("keeps $in equality-like scoring for a self-index on the $in field", () => {
    const model = mockMetadata(
      unique("PlannerInSelfModel"),
      "webhook_deliveries",
      {
        status: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: [],
          },
        },
      }
    );

    const query: MangoQuery = {
      selector: {
        "??table": "webhook_deliveries",
        status: { $in: ["pending", "failed"] },
      },
      sort: [{ status: OrderDirection.ASC }],
      limit: 10,
    };

    const log = { debug: jest.fn(), warn: jest.fn() };
    attachGeneratedUseIndex(model, query, log, {
      forceNamedIndexes: true,
    });

    expect(Array.from(getEqualitySelectorFields(query.selector))).toEqual(
      expect.arrayContaining(["status"])
    );
    expect(query.use_index).toEqual([
      "webhook_deliveries_status_asc_index",
      "webhook_deliveries_status_asc_index",
    ]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("rejects the trailing id composite for event topic fallback and selects the createdAt self-index", () => {
    const model = mockMetadata(unique("PlannerEventModel"), "webhook_events", {
      topic: {
        index: {
          directions: [OrderDirection.ASC, OrderDirection.DSC],
          compositions: ["createdAt", "id"],
        },
      },
      createdAt: {
        index: {
          directions: [OrderDirection.ASC, OrderDirection.DSC],
          compositions: [],
        },
      },
    });

    const query: MangoQuery = {
      selector: {
        "??table": "webhook_events",
        topic: "test.created",
      },
      sort: [{ createdAt: OrderDirection.DSC }],
      limit: 10,
    };

    const log = { debug: jest.fn(), warn: jest.fn() };
    attachGeneratedUseIndex(model, query, log, {
      forceNamedIndexes: true,
    });

    expect(query.use_index).toEqual([
      "webhook_events_createdAt_desc_index",
      "webhook_events_createdAt_desc_index",
    ]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("selects the topic/createdAt/id composite when the sort includes trailing id", () => {
    const model = mockMetadata(
      unique("PlannerEventSortModel"),
      "webhook_events",
      {
        topic: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: ["createdAt", "id"],
          },
        },
        createdAt: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: [],
          },
        },
      }
    );

    const query: MangoQuery = {
      selector: {
        "??table": "webhook_events",
        topic: "test.created",
      },
      sort: [
        { createdAt: OrderDirection.DSC },
        { id: OrderDirection.DSC },
      ],
      limit: 10,
    };

    const log = { debug: jest.fn(), warn: jest.fn() };
    attachGeneratedUseIndex(model, query, log, {
      forceNamedIndexes: true,
    });

    expect(query.use_index).toEqual([
      "webhook_events_topic_createdAt_id_desc_index",
      "webhook_events_topic_createdAt_id_desc_index",
    ]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("rejects a non-contiguous sort segment on a composite index", () => {
    const model = mockMetadata(
      unique("PlannerNonContiguousModel"),
      "webhook_deliveries",
      {
        topic: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: ["createdAt", "id"],
          },
        },
        createdAt: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: [],
          },
        },
      }
    );

    const query: MangoQuery = {
      selector: {
        "??table": "webhook_deliveries",
        topic: "test.created",
      },
      sort: [
        { topic: OrderDirection.ASC },
        { id: OrderDirection.ASC },
      ],
      limit: 10,
    };

    const log = { debug: jest.fn(), warn: jest.fn() };
    attachGeneratedUseIndex(model, query, log, {
      forceNamedIndexes: true,
    });

    expect(query.use_index).toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("accepts a trailing candidate field constrained by $in", () => {
    const model = mockMetadata(
      unique("PlannerTrailingInModel"),
      "webhook_events",
      {
        topic: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: ["createdAt", "id"],
          },
        },
        createdAt: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: [],
          },
        },
      }
    );

    const query: MangoQuery = {
      selector: {
        "??table": "webhook_events",
        topic: "test.created",
        id: { $in: ["event-1", "event-2"] },
      },
      sort: [{ createdAt: OrderDirection.DSC }],
      limit: 10,
    };

    const log = { debug: jest.fn(), warn: jest.fn() };
    attachGeneratedUseIndex(model, query, log, {
      forceNamedIndexes: true,
    });

    expect(query.use_index).toEqual([
      "webhook_events_topic_createdAt_id_desc_index",
      "webhook_events_topic_createdAt_id_desc_index",
    ]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("accepts a trailing candidate field constrained by a range", () => {
    const model = mockMetadata(
      unique("PlannerTrailingRangeModel"),
      "webhook_events",
      {
        topic: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: ["createdAt", "id"],
          },
        },
        createdAt: {
          index: {
            directions: [OrderDirection.ASC, OrderDirection.DSC],
            compositions: [],
          },
        },
      }
    );

    const query: MangoQuery = {
      selector: {
        "??table": "webhook_events",
        topic: "test.created",
        id: { $gte: "event-a" },
      },
      sort: [{ createdAt: OrderDirection.DSC }],
      limit: 10,
    };

    const log = { debug: jest.fn(), warn: jest.fn() };
    attachGeneratedUseIndex(model, query, log, {
      forceNamedIndexes: true,
    });

    expect(query.use_index).toEqual([
      "webhook_events_topic_createdAt_id_desc_index",
      "webhook_events_topic_createdAt_id_desc_index",
    ]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("dedupes the unattachable $or warning per query shape", () => {
    const model = mockMetadata(unique("PlannerOrModel"), "or_table", {});
    const suffix = unique("or");
    const query: MangoQuery = {
      selector: {
        $or: [{ name: `a-${suffix}` }, { name: `b-${suffix}` }],
      },
    };
    const log = { debug: jest.fn(), warn: jest.fn() };

    attachGeneratedUseIndex(model, query, log, { forceNamedIndexes: true });
    attachGeneratedUseIndex(model, query, log, { forceNamedIndexes: true });

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toContain("$or/$nor");
  });

  it("dedupes the unattachable $nor warning per query shape", () => {
    const model = mockMetadata(unique("PlannerNorModel"), "nor_table", {});
    const suffix = unique("nor");
    const query: MangoQuery = {
      selector: {
        $nor: [{ name: `a-${suffix}` }, { name: `b-${suffix}` }],
      },
    };
    const log = { debug: jest.fn(), warn: jest.fn() };

    attachGeneratedUseIndex(model, query, log, { forceNamedIndexes: true });
    attachGeneratedUseIndex(model, query, log, { forceNamedIndexes: true });

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toContain("$or/$nor");
  });

  it("dedupes scan-prone operator warnings and ignores $in", () => {
    const suffix = unique("scan");
    const log = { warn: jest.fn() };
    const scanProne = {
      "??table": "assets",
      name: { $regex: `^scan-${suffix}` },
    };

    warnScanProneMangoOperators(scanProne, log);
    warnScanProneMangoOperators(scanProne, log);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toContain("$regex");

    log.warn.mockClear();
    warnScanProneMangoOperators(
      {
        "??table": "assets",
        status: { $in: [`in-${suffix}`, `in2-${suffix}`] },
      },
      log
    );
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe("CouchDBAdapter index lifecycle", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function lifecycleAdapter() {
    const flavour = unique("lifecycle-flavour");
    const alias = unique("lifecycle-alias");
    const adapter = new LifecycleTestAdapter(flavour, alias);
    const indexSpy = jest.fn(async () => undefined);
    (adapter as any).index = indexSpy;
    return { adapter, flavour, alias, indexSpy };
  }

  function indexedModels(indexSpy: jest.Mock): Set<unknown> {
    const models = new Set<unknown>();
    indexSpy.mock.calls.forEach((call) => {
      call.forEach((arg) => {
        if (arg) models.add(arg);
      });
    });
    return models;
  }

  it("indexes the union of flavour, alias, and registered models on initialize", async () => {
    const { adapter, flavour, alias, indexSpy } = lifecycleAdapter();

    @uses(flavour)
    @model()
    class FlavourLifecycleModel extends Model {
      constructor(arg?: ModelArg<FlavourLifecycleModel>) {
        super(arg);
      }
    }
    @uses(alias)
    @model()
    class AliasLifecycleModel extends Model {
      constructor(arg?: ModelArg<AliasLifecycleModel>) {
        super(arg);
      }
    }
    class RegisteredLifecycleModel extends Model {
      constructor(arg?: ModelArg<RegisteredLifecycleModel>) {
        super(arg);
      }
    }

    adapter.registerModel(RegisteredLifecycleModel as any);
    adapter.registerModel(RegisteredLifecycleModel as any);
    expect(indexSpy).not.toHaveBeenCalled();

    await adapter.initialize();

    const indexed = indexedModels(indexSpy);
    expect(indexed.has(FlavourLifecycleModel)).toBe(true);
    expect(indexed.has(AliasLifecycleModel)).toBe(true);
    expect(indexed.has(RegisteredLifecycleModel)).toBe(true);
    expect(indexSpy).toHaveBeenCalledTimes(3);
    Adapter.unregister(alias);
  });

  it("is idempotent across repeated initialize calls and only indexes the missing model", async () => {
    const { adapter, alias, indexSpy } = lifecycleAdapter();

    class FirstLifecycleModel extends Model {
      constructor(arg?: ModelArg<FirstLifecycleModel>) {
        super(arg);
      }
    }
    class LaterLifecycleModel extends Model {
      constructor(arg?: ModelArg<LaterLifecycleModel>) {
        super(arg);
      }
    }

    adapter.registerModel(FirstLifecycleModel as any);
    await adapter.initialize();
    expect(indexSpy).toHaveBeenCalledTimes(1);

    await expect(adapter.initialize()).resolves.toBeUndefined();
    expect(indexSpy).toHaveBeenCalledTimes(1);

    adapter.registerModel(LaterLifecycleModel as any);
    await (adapter as any).settleIndexes();
    expect(indexedModels(indexSpy).has(LaterLifecycleModel)).toBe(true);
    expect(indexSpy).toHaveBeenCalledTimes(2);
    expect(indexSpy.mock.calls[1]).toEqual([LaterLifecycleModel]);

    adapter.registerModel(LaterLifecycleModel as any);
    await (adapter as any).settleIndexes();
    expect(indexSpy).toHaveBeenCalledTimes(2);
    Adapter.unregister(alias);
  });

  it("coalesces concurrent ensureIndexes calls for the same model", async () => {
    const { adapter, alias, indexSpy } = lifecycleAdapter();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    indexSpy.mockImplementation(async () => pending);

    class CoalescedLifecycleModel extends Model {
      constructor(arg?: ModelArg<CoalescedLifecycleModel>) {
        super(arg);
      }
    }

    const first = adapter.ensureIndexes(CoalescedLifecycleModel as any);
    const second = adapter.ensureIndexes(CoalescedLifecycleModel as any);

    expect(indexSpy).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(indexSpy).toHaveBeenCalledTimes(1);
    Adapter.unregister(alias);
  });

  it("logs per-model index failures without rejecting initialize", async () => {
    const { adapter, alias, indexSpy } = lifecycleAdapter();
    class FailingLifecycleModel extends Model {
      constructor(arg?: ModelArg<FailingLifecycleModel>) {
        super(arg);
      }
    }
    class HealthyLifecycleModel extends Model {
      constructor(arg?: ModelArg<HealthyLifecycleModel>) {
        super(arg);
      }
    }
    indexSpy.mockImplementation(async (model: any) => {
      if (model === FailingLifecycleModel) {
        throw new Error("index boom");
      }
    });
    const logger = (adapter as any).log;
    const errorSpy = jest
      .spyOn(logger, "error")
      .mockImplementation(() => logger);

    adapter.registerModel(FailingLifecycleModel as any);
    adapter.registerModel(HealthyLifecycleModel as any);

    await expect(adapter.initialize()).resolves.toBeUndefined();
    expect(indexedModels(indexSpy).has(HealthyLifecycleModel)).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("FailingLifecycleModel")
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("index boom")
    );
    Adapter.unregister(alias);
  });

  it("shutdown awaits a pending coalesced index promise before completing", async () => {
    const { adapter, alias, indexSpy } = lifecycleAdapter();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    indexSpy.mockImplementation(async () => pending);

    class ShutdownLifecycleModel extends Model {
      constructor(arg?: ModelArg<ShutdownLifecycleModel>) {
        super(arg);
      }
    }

    const first = adapter.ensureIndexes(ShutdownLifecycleModel as any);
    const second = adapter.ensureIndexes(ShutdownLifecycleModel as any);
    expect(indexSpy).toHaveBeenCalledTimes(1);

    let shutdownResolved = false;
    const shutdownPromise = adapter.shutdown().then(() => {
      shutdownResolved = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(shutdownResolved).toBe(false);

    release();
    await Promise.all([first, second, shutdownPromise]);
    expect(shutdownResolved).toBe(true);
    Adapter.unregister(alias);
  });

  it("coalesces concurrent initialize calls and registerModel during initialization", async () => {
    const { adapter, alias, indexSpy } = lifecycleAdapter();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    indexSpy.mockImplementation(async () => pending);

    class ConcurrentInitModel extends Model {
      constructor(arg?: ModelArg<ConcurrentInitModel>) {
        super(arg);
      }
    }
    class LateDuringInitModel extends Model {
      constructor(arg?: ModelArg<LateDuringInitModel>) {
        super(arg);
      }
    }

    adapter.registerModel(ConcurrentInitModel as any);
    const first = adapter.initialize();
    const second = adapter.initialize();
    adapter.registerModel(LateDuringInitModel as any);

    expect(indexSpy).toHaveBeenCalledTimes(2);
    expect(indexedModels(indexSpy)).toEqual(
      new Set([ConcurrentInitModel, LateDuringInitModel])
    );

    release();
    await Promise.all([first, second]);
    await adapter.initialize();
    expect(indexSpy).toHaveBeenCalledTimes(2);
    Adapter.unregister(alias);
  });

  it("does not mark a failed model as indexed and retries it on a later call", async () => {
    const { adapter, alias, indexSpy } = lifecycleAdapter();
    let failNext = true;
    indexSpy.mockImplementation(async () => {
      if (failNext) {
        failNext = false;
        throw new Error("transient index failure");
      }
    });
    const logger = (adapter as any).log;
    const errorSpy = jest
      .spyOn(logger, "error")
      .mockImplementation(() => logger);

    class RetryLifecycleModel extends Model {
      constructor(arg?: ModelArg<RetryLifecycleModel>) {
        super(arg);
      }
    }

    adapter.registerModel(RetryLifecycleModel as any);
    await expect(adapter.initialize()).resolves.toBeUndefined();
    expect(indexSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("transient index failure")
    );

    await adapter.ensureIndexes(RetryLifecycleModel as any);
    expect(indexSpy).toHaveBeenCalledTimes(2);

    await adapter.ensureIndexes(RetryLifecycleModel as any);
    await adapter.initialize();
    expect(indexSpy).toHaveBeenCalledTimes(2);
    Adapter.unregister(alias);
  });
});
