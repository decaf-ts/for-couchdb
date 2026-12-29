import { it } from "@decaf-ts/for-testing";
import { Condition } from "@decaf-ts/core";
import {
  appendToGroupMap,
  compileAggregateViewFilter,
  conditionsEquivalent,
  createGroupMap,
  evaluateGroupByViewEligibility,
  groupMapToRecord,
} from "../../../src/query/aggregate";
import { prefixRange } from "../../../src/query/range";
import { CouchDBViewMetadata } from "../../../src/views/types";

const identity = (attribute: string) => attribute;

function viewMeta(
  overrides: Partial<CouchDBViewMetadata> = {}
): CouchDBViewMetadata {
  return {
    kind: "count",
    attribute: "bucket",
    ...overrides,
  } as CouchDBViewMetadata;
}

describe("compileAggregateViewFilter", () => {
  it("returns an unconstrained view plan when there is no where condition", () => {
    const plan = compileAggregateViewFilter(
      undefined,
      viewMeta(),
      identity
    );

    expect(plan).toEqual({
      mode: "view",
      options: {},
      empty: false,
      keyFields: ["bucket"],
      matchedViewCondition: false,
    });
  });

  it("accepts a view metadata condition equivalent to the where clause", () => {
    const where = Condition.attribute<any>("status").eq("active");
    const serialized = JSON.parse(JSON.stringify(where));

    const plan = compileAggregateViewFilter(
      where,
      viewMeta({ condition: serialized }),
      identity
    );

    expect(plan).toEqual({
      mode: "view",
      options: {},
      empty: false,
      keyFields: ["bucket"],
      matchedViewCondition: true,
    });
  });

  it("accepts a conjunctive subset of where leaves and compiles the remaining leading-key leaf", () => {
    const status = Condition.attribute<any>("status").eq("active");
    const where = status.and(
      Condition.attribute<any>("bucket").between(2, 5)
    );

    const plan = compileAggregateViewFilter(
      where,
      viewMeta({ condition: status }),
      identity
    );

    expect(plan).toEqual({
      mode: "view",
      options: { startkey: 2, endkey: 5 },
      empty: false,
      keyFields: ["bucket"],
      matchedViewCondition: true,
    });
  });

  it("rejects a metadata condition stricter than the where clause", () => {
    const stricter = Condition.attribute<any>("status")
      .eq("active")
      .and(Condition.attribute<any>("category").eq("a"));
    const where = Condition.attribute<any>("status").eq("active");

    const plan = compileAggregateViewFilter(
      where,
      viewMeta({ condition: stricter }),
      identity
    );

    expect(plan).toEqual({
      mode: "manual",
      reason:
        "view map condition imposes a different filter than the query where clause",
    });
  });

  it("rejects a raw string view map condition", () => {
    const plan = compileAggregateViewFilter(
      Condition.attribute<any>("status").eq("active"),
      viewMeta({ condition: "doc.status === 'active'" }),
      identity
    );

    expect(plan).toEqual({
      mode: "manual",
      reason:
        "view has a raw map condition that cannot be verified against the query filter",
    });
  });

  it("compiles equality on the leading key to a single view key", () => {
    const plan = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").eq("b"),
      viewMeta(),
      identity
    );

    expect(plan).toEqual({
      mode: "view",
      options: { key: "b" },
      empty: false,
      keyFields: ["bucket"],
      matchedViewCondition: false,
    });
  });

  it("compiles a single-item IN to a single view key", () => {
    const plan = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").in(["b"]),
      viewMeta(),
      identity
    );

    expect(plan).toEqual({
      mode: "view",
      options: { key: "b" },
      empty: false,
      keyFields: ["bucket"],
      matchedViewCondition: false,
    });
  });

  it("marks an empty IN as an empty view plan", () => {
    const plan = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").in([]),
      viewMeta(),
      identity
    );

    expect(plan).toEqual({
      mode: "view",
      options: {},
      empty: true,
      keyFields: ["bucket"],
      matchedViewCondition: false,
    });
  });

  it("falls back for multi-value IN", () => {
    const plan = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").in(["a", "b"]),
      viewMeta(),
      identity
    );

    expect(plan.mode).toBe("manual");
    expect((plan as any).reason).toContain("multiple values");
  });

  it("compiles STARTS_WITH to a half-open view range", () => {
    const plan = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").startsWith("abc"),
      viewMeta(),
      identity
    );

    const range = prefixRange("abc");
    expect(plan).toEqual({
      mode: "view",
      options: {
        startkey: range.start,
        endkey: range.end,
        inclusive_end: false,
      },
      empty: false,
      keyFields: ["bucket"],
      matchedViewCondition: false,
    });
  });

  it("compiles BETWEEN, >=, <=, and < on the leading key", () => {
    const between = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").between(2, 5),
      viewMeta(),
      identity
    );
    expect(between).toMatchObject({
      mode: "view",
      options: { startkey: 2, endkey: 5 },
    });

    const gte = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").gte(5),
      viewMeta(),
      identity
    );
    expect(gte).toMatchObject({ mode: "view", options: { startkey: 5 } });

    const lte = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").lte(5),
      viewMeta(),
      identity
    );
    expect(lte).toMatchObject({ mode: "view", options: { endkey: 5 } });

    const lt = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").lt(5),
      viewMeta(),
      identity
    );
    expect(lt).toMatchObject({
      mode: "view",
      options: { endkey: 5, inclusive_end: false },
    });
  });

  it("tightens multiple lower and upper bounds to the strictest range", () => {
    const plan = compileAggregateViewFilter(
      Condition.attribute<any>("bucket")
        .gte(3)
        .and(Condition.attribute<any>("bucket").gte(5))
        .and(Condition.attribute<any>("bucket").lte(9))
        .and(Condition.attribute<any>("bucket").lte(7)),
      viewMeta(),
      identity
    );

    expect(plan).toMatchObject({
      mode: "view",
      options: { startkey: 5, endkey: 7 },
    });
  });

  it("falls back for an exclusive lower bound on a single-key view", () => {
    const plan = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").gt(5),
      viewMeta(),
      identity
    );

    expect(plan.mode).toBe("manual");
    expect((plan as any).reason).toContain("exclusive lower bound");
  });

  it("rejects filters on attributes that are not the leading key", () => {
    const plan = compileAggregateViewFilter(
      Condition.attribute<any>("counter").gt(5),
      viewMeta(),
      identity
    );

    expect(plan.mode).toBe("manual");
    expect((plan as any).reason).toContain(
      'not covered by the view leading key "bucket"'
    );
  });

  it("falls back for regex and different operators", () => {
    const regex = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").regexp("^a"),
      viewMeta(),
      identity
    );
    expect(regex.mode).toBe("manual");
    expect((regex as any).reason).toContain("REGEXP");

    const different = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").dif("a"),
      viewMeta(),
      identity
    );
    expect(different.mode).toBe("manual");
    expect((different as any).reason).toContain("DIFFERENT");
  });

  it("returns empty plans for contradictory ranges and eq+range mismatches", () => {
    const between = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").between(10, 2),
      viewMeta(),
      identity
    );
    expect(between).toMatchObject({ mode: "view", empty: true, options: {} });

    const eqRange = compileAggregateViewFilter(
      Condition.attribute<any>("bucket")
        .eq(5)
        .and(Condition.attribute<any>("bucket").lte(3)),
      viewMeta(),
      identity
    );
    expect(eqRange).toMatchObject({ mode: "view", empty: true, options: {} });

    const rangeBelowEq = compileAggregateViewFilter(
      Condition.attribute<any>("bucket")
        .eq(5)
        .and(Condition.attribute<any>("bucket").gte(6)),
      viewMeta(),
      identity
    );
    expect(rangeBelowEq).toMatchObject({
      mode: "view",
      empty: true,
      options: {},
    });
  });

  it("compiles composite view key bounds", () => {
    const composite = viewMeta({ key: ["bucket", "createdAt"] });

    const eq = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").eq(5),
      composite,
      identity
    );
    expect(eq).toMatchObject({
      mode: "view",
      keyFields: ["bucket", "createdAt"],
      options: { startkey: [5], endkey: [5, {}] },
    });

    const between = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").between(2, 5),
      composite,
      identity
    );
    expect(between).toMatchObject({
      mode: "view",
      options: { startkey: [2], endkey: [5, {}] },
    });

    const gte = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").gte(5),
      composite,
      identity
    );
    expect(gte).toMatchObject({ mode: "view", options: { startkey: [5] } });

    const gt = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").gt(5),
      composite,
      identity
    );
    expect(gt).toMatchObject({
      mode: "view",
      options: { startkey: [5, {}] },
    });

    const lte = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").lte(5),
      composite,
      identity
    );
    expect(lte).toMatchObject({ mode: "view", options: { endkey: [5, {}] } });

    const lt = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").lt(5),
      composite,
      identity
    );
    expect(lt).toMatchObject({
      mode: "view",
      options: { endkey: [5], inclusive_end: false },
    });

    const range = prefixRange("abc");
    const startsWith = compileAggregateViewFilter(
      Condition.attribute<any>("bucket").startsWith("abc"),
      composite,
      identity
    );
    expect(startsWith).toMatchObject({
      mode: "view",
      options: {
        startkey: ["abc"],
        endkey: [range.end],
        inclusive_end: false,
      },
    });
  });

  it("maps model attributes to column names when resolving the leading key", () => {
    const plan = compileAggregateViewFilter(
      Condition.attribute<any>("bucketName").eq("b"),
      viewMeta({ attribute: "bucket", key: "bucket" }),
      (attribute) => (attribute === "bucketName" ? "bucket" : attribute)
    );

    expect(plan).toMatchObject({
      mode: "view",
      options: { key: "b" },
      keyFields: ["bucket"],
    });
  });

  it("compares conditions canonically across instances, plain objects, key orders, and dates", () => {
    const serialized = JSON.parse(
      JSON.stringify(Condition.attribute<any>("status").eq("active"))
    );
    expect(
      conditionsEquivalent(
        Condition.attribute<any>("status").eq("active"),
        serialized
      )
    ).toBe(true);

    expect(
      conditionsEquivalent(
        Condition.attribute<any>("meta").eq({ b: 2, a: 1 }),
        Condition.attribute<any>("meta").eq({ a: 1, b: 2 })
      )
    ).toBe(true);

    expect(
      conditionsEquivalent(
        Condition.attribute<any>("at").eq(new Date("2024-01-01T00:00:00Z")),
        Condition.attribute<any>("at").eq(new Date("2024-01-01T00:00:00Z"))
      )
    ).toBe(true);
    expect(
      conditionsEquivalent(
        Condition.attribute<any>("at").eq(new Date("2024-01-01T00:00:00Z")),
        Condition.attribute<any>("at").eq(new Date("2024-01-02T00:00:00Z"))
      )
    ).toBe(false);
  });
});

describe("evaluateGroupByViewEligibility", () => {
  it("accepts the default document-emitting groupBy view", () => {
    expect(
      evaluateGroupByViewEligibility(
        viewMeta({ kind: "groupBy", returnDocs: true })
      )
    ).toEqual({ eligible: true });
  });

  it("treats value: 'doc' and compositions as eligible", () => {
    expect(
      evaluateGroupByViewEligibility(
        viewMeta({
          kind: "groupBy",
          value: "doc",
          compositions: ["createdAt"],
        })
      )
    ).toEqual({ eligible: true });

    expect(
      evaluateGroupByViewEligibility(
        viewMeta({
          kind: "groupBy",
          key: ["bucket", "createdAt"],
        })
      )
    ).toEqual({ eligible: true });
  });

  it("rejects returnDocs: false", () => {
    const eligibility = evaluateGroupByViewEligibility(
      viewMeta({ kind: "groupBy", returnDocs: false })
    );
    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reason).toContain("returnDocs: false");
  });

  it("rejects custom emitted values and custom map functions", () => {
    const customValue = evaluateGroupByViewEligibility(
      viewMeta({ kind: "groupBy", value: "bucket" })
    );
    expect(customValue.eligible).toBe(false);
    expect(customValue.reason).toContain("custom value");

    const customMap = evaluateGroupByViewEligibility(
      viewMeta({
        kind: "groupBy",
        map: "function (doc) { emit(doc.bucket, doc); }",
      })
    );
    expect(customMap.eligible).toBe(false);
    expect(customMap.reason).toContain("custom map function");
  });

  it("rejects a view key that does not start with the grouped attribute", () => {
    const eligibility = evaluateGroupByViewEligibility(
      viewMeta({ kind: "groupBy", key: "other" })
    );
    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reason).toContain("does not start with");
  });
});

describe("safe grouping helpers", () => {
  const dangerousKeys = [
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
  ];

  it("creates a Map with append semantics", () => {
    const map = createGroupMap();
    appendToGroupMap(map, "a", 1);
    appendToGroupMap(map, "a", 2);
    appendToGroupMap(map, "b", 3);

    expect(map).toBeInstanceOf(Map);
    expect(map.get("a")).toEqual([1, 2]);
    expect(map.get("b")).toEqual([3]);
  });

  it("returns a normal-prototype object with own enumerable properties for dangerous keys", () => {
    const map = createGroupMap();
    dangerousKeys.forEach((key, index) => {
      appendToGroupMap(map, key, { key, index });
    });
    appendToGroupMap(map, "__proto__", { key: "__proto__", index: 4 });

    const record = groupMapToRecord(map) as Record<string, any[]>;

    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(record, "__proto__")).toBe(
      true
    );
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.prototype.constructor).toBe(Object);
    expect(({} as any).toString).toBe(Object.prototype.toString);
    const protoDescriptor = Object.getOwnPropertyDescriptor(
      Object.prototype,
      "__proto__"
    );
    expect(protoDescriptor?.set).toBeDefined();

    dangerousKeys.forEach((key) => {
      expect(Object.prototype.hasOwnProperty.call(record, key)).toBe(true);
      const descriptor = Object.getOwnPropertyDescriptor(record, key);
      expect(descriptor).toMatchObject({
        enumerable: true,
        writable: true,
        configurable: true,
      });
      expect(Array.isArray(record[key])).toBe(true);
    });

    expect(record["__proto__"]).toEqual([
      { key: "__proto__", index: 0 },
      { key: "__proto__", index: 4 },
    ]);
    expect(record["constructor"]).toHaveLength(1);
    expect(Object.keys(record).sort()).toEqual([...dangerousKeys].sort());

    const serialized = JSON.stringify(record);
    expect(serialized).toContain("__proto__");
    const parsed = JSON.parse(serialized);
    expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(
      true
    );
    expect(parsed["__proto__"]).toHaveLength(2);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });
});
