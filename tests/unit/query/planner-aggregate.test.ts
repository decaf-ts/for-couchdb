import { it } from "@decaf-ts/for-testing";
import {
  manualAggregateViewHint,
  warnManualAggregateScan,
} from "../../../src/query/planner";

class HintModel {}

describe("manualAggregateViewHint", () => {
  it("describes the view hint without a filter clause when unfiltered", () => {
    const hint = manualAggregateViewHint(HintModel, "count", "total");

    expect(hint).toContain("@count(...)");
    expect(hint).toContain('on "total" for HintModel');
    expect(hint).toContain("server-side view/reduce");
    expect(hint).not.toContain("Add an equivalent condition");
  });

  it("adds filtered guidance and the decorator for each aggregate kind", () => {
    const countHint = manualAggregateViewHint(HintModel, "count", "total", {
      filtered: true,
      reason: "custom reason",
    });
    expect(countHint).toContain("Add an equivalent condition to the @count(...) metadata");
    expect(countHint).toContain("constrain the filter to the view leading key attribute");
    expect(countHint).toContain("(custom reason)");

    const groupHint = manualAggregateViewHint(HintModel, "groupBy", "bucket", {
      filtered: true,
    });
    expect(groupHint).toContain("@groupBy({ ... })");

    const avgHint = manualAggregateViewHint(HintModel, "avg", "score", {
      filtered: true,
    });
    expect(avgHint).toContain("@sum() and @count()");
  });

  it("falls back to placeholder model and attribute names", () => {
    const hint = manualAggregateViewHint(undefined, "sum", undefined);

    expect(hint).toContain("<unknown model>");
    expect(hint).toContain("<attribute>");
    expect(hint).toContain("@sum(...)");
  });
});

describe("warnManualAggregateScan", () => {
  it("does nothing when no logger with warn is provided", () => {
    expect(() =>
      warnManualAggregateScan(HintModel, "count", "total")
    ).not.toThrow();
    expect(() =>
      warnManualAggregateScan(HintModel, "count", "total", {} as any)
    ).not.toThrow();
  });

  it("emits an actionable warning with bounds and hint", () => {
    class BoundedWarnModel {}
    const log = { warn: jest.fn() };

    warnManualAggregateScan(
      BoundedWarnModel,
      "count",
      "counter",
      log,
      {
        reason: "filter not covered",
        filtered: true,
        maxDocs: 500,
        pageSize: 100,
      }
    );

    expect(log.warn).toHaveBeenCalledTimes(1);
    const message = String(log.warn.mock.calls[0][0]);
    expect(message).toContain(
      'Manual CouchDB count aggregation on "counter" for BoundedWarnModel'
    );
    expect(message).toContain("paginated Mango document scan");
    expect(message).toContain("(filter not covered)");
    expect(message).toContain(
      "bounded to 500 matching documents in pages of 100"
    );
    expect(message).toContain("@count(...)");
    expect(message).toContain("Add an equivalent condition");
  });

  it("reports when the scan guard is disabled", () => {
    class UnboundedWarnModel {}
    const log = { warn: jest.fn() };

    warnManualAggregateScan(
      UnboundedWarnModel,
      "groupBy",
      "bucket",
      log,
      { maxDocs: Infinity, filtered: false }
    );

    expect(log.warn).toHaveBeenCalledTimes(1);
    const message = String(log.warn.mock.calls[0][0]);
    expect(message).toContain("The document scan guard is disabled.");
    expect(message).toContain("@groupBy({ ... })");
    expect(message).not.toContain("Add an equivalent condition");
  });

  it("dedupes repeated warnings for the same query shape", () => {
    class DedupWarnModel {}
    const log = { warn: jest.fn() };

    warnManualAggregateScan(
      DedupWarnModel,
      "count",
      "counter",
      log,
      { reason: "not covered", filtered: true, maxDocs: 100, pageSize: 10 }
    );
    warnManualAggregateScan(
      DedupWarnModel,
      "count",
      "counter",
      log,
      { reason: "not covered", filtered: true, maxDocs: 200, pageSize: 20 }
    );

    expect(log.warn).toHaveBeenCalledTimes(1);

    warnManualAggregateScan(
      DedupWarnModel,
      "count",
      "counter",
      log,
      { reason: "not covered", filtered: false, maxDocs: 100, pageSize: 10 }
    );
    expect(log.warn).toHaveBeenCalledTimes(2);

    warnManualAggregateScan(
      DedupWarnModel,
      "sum",
      "counter",
      log,
      { reason: "not covered", filtered: true, maxDocs: 100, pageSize: 10 }
    );
    expect(log.warn).toHaveBeenCalledTimes(3);

    warnManualAggregateScan(
      DedupWarnModel,
      "count",
      "other",
      log,
      { reason: "not covered", filtered: true, maxDocs: 100, pageSize: 10 }
    );
    expect(log.warn).toHaveBeenCalledTimes(4);

    warnManualAggregateScan(
      DedupWarnModel,
      "count",
      "counter",
      log,
      { reason: "different reason", filtered: true, maxDocs: 100, pageSize: 10 }
    );
    expect(log.warn).toHaveBeenCalledTimes(5);
  });

  it("bounds the manual aggregate dedup set at 1000 shapes (LRU)", () => {
    class BoundedDedupModel {}
    const log = { warn: jest.fn() };

    for (let index = 0; index < 1001; index += 1) {
      warnManualAggregateScan(
        BoundedDedupModel,
        "count",
        `attr${index}`,
        log,
        { reason: "same reason", filtered: true }
      );
    }
    expect(log.warn).toHaveBeenCalledTimes(1001);

    log.warn.mockClear();
    warnManualAggregateScan(
      BoundedDedupModel,
      "count",
      "attr0",
      log,
      { reason: "same reason", filtered: true }
    );
    expect(log.warn).toHaveBeenCalledTimes(1);

    log.warn.mockClear();
    warnManualAggregateScan(
      BoundedDedupModel,
      "count",
      "attr1000",
      log,
      { reason: "same reason", filtered: true }
    );
    expect(log.warn).not.toHaveBeenCalled();
  });
});
