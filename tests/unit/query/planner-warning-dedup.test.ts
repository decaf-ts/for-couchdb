import { it } from "@decaf-ts/for-testing";
import { BaseModel } from "@decaf-ts/core";
import { Model } from "@decaf-ts/decorator-validation";
import {
  attachGeneratedUseIndex,
  warnScanProneMangoOperators,
} from "../../../src/query/planner";
import { MangoQuery } from "../../../src/types";

class ShapeWarningModel extends BaseModel {}

function mockModelMetadata(): void {
  jest.spyOn(Model, "tableName").mockReturnValue("shape_warning_table");
  jest.spyOn(Model, "indexes").mockReturnValue({} as any);
  jest.spyOn(Model, "defaultQueryAttributes").mockReturnValue([] as any);
}

describe("planner warning dedup by redacted selector shape", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("dedupes unattachable $or warnings across literal values with the same shape", () => {
    mockModelMetadata();
    const log = { debug: jest.fn(), warn: jest.fn() };
    const queryA: MangoQuery = {
      selector: {
        $or: [
          { orEmail: { $eq: "alice@example.com" } },
          { orToken: { $eq: "token-aaa" } },
        ],
      },
    };
    const queryB: MangoQuery = {
      selector: {
        $or: [
          { orEmail: { $eq: "bob@example.org" } },
          { orToken: { $eq: "token-bbb" } },
        ],
      },
    };
    const queryDifferentShape: MangoQuery = {
      selector: {
        $or: [
          { orEmail: { $eq: "carol@example.net" } },
          { orToken: { $regex: "^token-ccc" } },
        ],
      },
    };

    attachGeneratedUseIndex(ShapeWarningModel, queryA, log, {
      forceNamedIndexes: true,
    });
    attachGeneratedUseIndex(ShapeWarningModel, queryB, log, {
      forceNamedIndexes: true,
    });

    expect(log.warn).toHaveBeenCalledTimes(1);
    const firstMessage = String(log.warn.mock.calls[0][0]);
    expect(firstMessage).toContain("$or/$nor");
    expect(firstMessage).not.toContain("alice@example.com");
    expect(firstMessage).not.toContain("token-aaa");

    attachGeneratedUseIndex(ShapeWarningModel, queryDifferentShape, log, {
      forceNamedIndexes: true,
    });
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("dedupes unattachable $nor warnings across literal values with the same shape", () => {
    mockModelMetadata();
    const log = { debug: jest.fn(), warn: jest.fn() };
    const queryA: MangoQuery = {
      selector: {
        $nor: [
          { norEmail: { $eq: "alice@example.com" } },
          { norToken: { $eq: "nor-token-aaa" } },
        ],
      },
    };
    const queryB: MangoQuery = {
      selector: {
        $nor: [
          { norEmail: { $eq: "bob@example.org" } },
          { norToken: { $eq: "nor-token-bbb" } },
        ],
      },
    };
    const queryDifferentField: MangoQuery = {
      selector: {
        $nor: [
          { norEmail: { $eq: "carol@example.net" } },
          { norOtherToken: { $eq: "nor-token-ccc" } },
        ],
      },
    };

    attachGeneratedUseIndex(ShapeWarningModel, queryA, log, {
      forceNamedIndexes: true,
    });
    attachGeneratedUseIndex(ShapeWarningModel, queryB, log, {
      forceNamedIndexes: true,
    });
    expect(log.warn).toHaveBeenCalledTimes(1);

    attachGeneratedUseIndex(ShapeWarningModel, queryDifferentField, log, {
      forceNamedIndexes: true,
    });
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("treats literal type changes as distinct selector shapes", () => {
    mockModelMetadata();
    const log = { debug: jest.fn(), warn: jest.fn() };
    const stringQuery: MangoQuery = {
      selector: { $or: [{ typedField: "text-value" }] },
    };
    const numberQuery: MangoQuery = {
      selector: { $or: [{ typedField: 12345 }] },
    };

    attachGeneratedUseIndex(ShapeWarningModel, stringQuery, log, {
      forceNamedIndexes: true,
    });
    attachGeneratedUseIndex(ShapeWarningModel, numberQuery, log, {
      forceNamedIndexes: true,
    });

    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("dedupes scan-prone warnings across $regex literals with the same shape", () => {
    const log = { warn: jest.fn() };
    const first = {
      scanEmail: { $regex: "^alice-secret-.*$" },
    };
    const second = {
      scanEmail: { $regex: "^bob-secret-.*$" },
    };
    const differentShape = {
      scanToken: { $regex: "^carol-secret-.*$" },
    };

    warnScanProneMangoOperators(first, log);
    warnScanProneMangoOperators(second, log);

    expect(log.warn).toHaveBeenCalledTimes(1);
    const message = String(log.warn.mock.calls[0][0]);
    expect(message).toContain("$regex");
    expect(message).not.toContain("alice-secret");

    warnScanProneMangoOperators(differentShape, log);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("keeps $in selectors out of scan-prone warnings", () => {
    const log = { warn: jest.fn() };
    warnScanProneMangoOperators(
      { scanInField: { $in: ["in-a", "in-b"] } },
      log
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("bounds the module-level scan-prone dedup set at 1000 shapes (LRU)", () => {
    const log = { warn: jest.fn() };
    const shapes = Array.from({ length: 1001 }, (_, index) => ({
      [`boundedScanField${index}`]: { $regex: `^bounded-regex-${index}$` },
    }));

    shapes.forEach((selector) =>
      warnScanProneMangoOperators(selector, log)
    );
    expect(log.warn).toHaveBeenCalledTimes(1001);

    log.warn.mockClear();
    warnScanProneMangoOperators(shapes[0], log);
    expect(log.warn).toHaveBeenCalledTimes(1);

    log.warn.mockClear();
    warnScanProneMangoOperators(shapes[shapes.length - 1], log);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("bounds the module-level unattachable-index dedup set at 1000 shapes (LRU)", () => {
    mockModelMetadata();
    const log = { debug: jest.fn(), warn: jest.fn() };
    const queries: MangoQuery[] = Array.from({ length: 1001 }, (_, index) => ({
      selector: {
        $or: [{ [`boundedOrField${index}`]: `bounded-or-literal-${index}` }],
      },
    }));

    queries.forEach((query) =>
      attachGeneratedUseIndex(ShapeWarningModel, query, log, {
        forceNamedIndexes: true,
      })
    );
    expect(log.warn).toHaveBeenCalledTimes(1001);

    log.warn.mockClear();
    attachGeneratedUseIndex(ShapeWarningModel, queries[0], log, {
      forceNamedIndexes: true,
    });
    expect(log.warn).toHaveBeenCalledTimes(1);

    log.warn.mockClear();
    attachGeneratedUseIndex(
      ShapeWarningModel,
      queries[queries.length - 1],
      log,
      { forceNamedIndexes: true }
    );
    expect(log.warn).not.toHaveBeenCalled();
  });
});
