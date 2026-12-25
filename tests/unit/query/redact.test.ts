import { it } from "@decaf-ts/for-testing";
import {
  BoundedWarningDedupSet,
  MAX_WARNING_DEDUP_KEYS,
  buildRedactedMangoWarningDetails,
  redactSelectorShape,
  safeJsonStringify,
} from "../../../src/query/redact";
import { MangoQuery } from "../../../src/types";

describe("BoundedWarningDedupSet", () => {
  it("defaults to the module warning cap", () => {
    const set = new BoundedWarningDedupSet();
    for (let i = 0; i < MAX_WARNING_DEDUP_KEYS; i += 1) {
      expect(set.track(`key-${i}`)).toBe(true);
    }
    expect(set.size).toBe(MAX_WARNING_DEDUP_KEYS);
  });

  it("evicts the oldest key once the configured limit is exceeded", () => {
    const set = new BoundedWarningDedupSet(3);

    expect(set.track("a")).toBe(true);
    expect(set.track("b")).toBe(true);
    expect(set.track("c")).toBe(true);
    expect(set.size).toBe(3);
    expect(set.has("a")).toBe(true);

    expect(set.track("d")).toBe(true);
    expect(set.size).toBe(3);
    expect(set.has("a")).toBe(false);
    expect(set.has("b")).toBe(true);
    expect(set.has("c")).toBe(true);
    expect(set.has("d")).toBe(true);
  });

  it("refreshes recently seen keys so they are not evicted as oldest", () => {
    const set = new BoundedWarningDedupSet(3);
    set.track("a");
    set.track("b");
    set.track("c");

    expect(set.track("a")).toBe(false);
    set.add("d");

    expect(set.size).toBe(3);
    expect(set.has("a")).toBe(true);
    expect(set.has("b")).toBe(false);
    expect(set.has("c")).toBe(true);
    expect(set.has("d")).toBe(true);
  });

  it("reports newly tracked keys once and supports has/add/clear", () => {
    const set = new BoundedWarningDedupSet(2);

    expect(set.track("shape")).toBe(true);
    expect(set.track("shape")).toBe(false);
    expect(set.size).toBe(1);
    expect(set.has("shape")).toBe(true);

    set.add("shape");
    expect(set.size).toBe(1);

    set.add("other");
    expect(set.size).toBe(2);

    set.clear();
    expect(set.size).toBe(0);
    expect(set.has("shape")).toBe(false);
    expect(set.track("shape")).toBe(true);
  });

  it("clamps invalid limits to a one-key bound", () => {
    for (const limit of [0, -5, 0.5, Number.NaN]) {
      const set = new BoundedWarningDedupSet(limit);
      set.track("a");
      set.track("b");
      expect(set.size).toBe(1);
      expect(set.has("a")).toBe(false);
      expect(set.has("b")).toBe(true);
    }
  });
});

describe("safeJsonStringify", () => {
  it("serializes BigInt values as placeholders without throwing", () => {
    const output = safeJsonStringify({ amount: 9007199254740993n, ok: true });
    expect(output).toBe('{"amount":"<bigint>","ok":true}');
  });

  it("returns an unserializable placeholder for circular values", () => {
    const circular: Record<string, unknown> = { label: "secret" };
    circular.self = circular;

    expect(() => safeJsonStringify(circular)).not.toThrow();
    expect(safeJsonStringify(circular)).toBe("<unserializable>");
  });

  it("handles undefined and supports indentation", () => {
    expect(safeJsonStringify(undefined)).toBe("undefined");

    const pretty = safeJsonStringify({ a: 1 }, 2);
    expect(pretty).toContain("\n");
    expect(pretty).toContain('"a": 1');
  });
});

describe("redactSelectorShape", () => {
  it("preserves field names and operators while replacing literals with type tags", () => {
    const shape = redactSelectorShape({
      $or: [
        {
          email: { $eq: "alice@example.com" },
          amount: { $gt: 42 },
        },
        {
          active: true,
          deletedAt: null,
          missing: undefined,
          createdAt: { $gte: new Date("2024-01-02T03:04:05.000Z") },
          name: { $regex: /secret-pattern/i },
          big: 9007199254740993n,
        },
      ],
    });

    expect(shape).toEqual({
      $or: [
        {
          email: { $eq: "<string>" },
          amount: { $gt: "<number>" },
        },
        {
          active: "<boolean>",
          deletedAt: "<null>",
          missing: "<undefined>",
          createdAt: { $gte: "<date>" },
          name: { $regex: "<regexp>" },
          big: "<bigint>",
        },
      ],
    });
  });

  it("never includes raw literal values in the redacted output", () => {
    const serialized = safeJsonStringify(
      redactSelectorShape({
        email: { $eq: "alice@example.com" },
        token: "super-secret-token-12345",
        amount: 987654321,
        createdAt: { $gte: new Date("2024-01-02T03:04:05.000Z") },
        pattern: /secret-pattern/i,
      })
    );

    expect(serialized).toContain("email");
    expect(serialized).toContain("$eq");
    expect(serialized).toContain("<string>");
    expect(serialized).toContain("<number>");
    expect(serialized).toContain("<date>");
    expect(serialized).toContain("<regexp>");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("super-secret-token-12345");
    expect(serialized).not.toContain("987654321");
    expect(serialized).not.toContain("2024-01-02");
    expect(serialized).not.toContain("secret-pattern");
  });

  it("replaces circular references with a placeholder", () => {
    const selector: Record<string, unknown> = {
      email: { $eq: "alice@example.com" },
    };
    selector.self = selector;

    const shape = redactSelectorShape(selector) as Record<string, unknown>;
    expect(shape.email).toEqual({ $eq: "<string>" });
    expect(shape.self).toBe("<circular>");
  });

  it("guards against deeply nested and oversized selectors", () => {
    let deep: Record<string, unknown> = { leaf: "secret" };
    for (let i = 0; i < 40; i += 1) {
      deep = { nested: deep };
    }
    expect(() => redactSelectorShape(deep)).not.toThrow();
    expect(safeJsonStringify(redactSelectorShape(deep))).toContain(
      "<max-depth>"
    );

    const wide = Array.from({ length: 5000 }, (_, index) => `value-${index}`);
    let oversized: unknown;
    expect(() => {
      oversized = redactSelectorShape(wide);
    }).not.toThrow();
    expect(safeJsonStringify(oversized)).toContain("<truncated>");
  });

  it("handles non-JSON primitive types without throwing", () => {
    expect(redactSelectorShape(Symbol("secret"))).toBe("<symbol>");
    expect(redactSelectorShape(() => "secret")).toBe("<function>");
  });
});

describe("buildRedactedMangoWarningDetails", () => {
  it("builds redacted details and a shape-stable key", () => {
    const warning = "No matching index found";
    const queryA: MangoQuery = {
      selector: {
        email: { $eq: "alice@example.com" },
        token: { $regex: "^token-a" },
      },
      sort: [{ createdAt: "desc" }],
      fields: ["email", "token"],
      use_index: "custom-index",
      limit: 25,
      skip: 5,
    };
    const queryB: MangoQuery = {
      selector: {
        email: { $eq: "bob@example.org" },
        token: { $regex: "^token-b" },
      },
      sort: [{ createdAt: "desc" }],
      fields: ["email", "token"],
      use_index: "custom-index",
      limit: 25,
      skip: 5,
    };
    const queryChangedType: MangoQuery = {
      selector: {
        email: { $eq: 123 },
        token: { $regex: "^token-a" },
      },
      sort: [{ createdAt: "desc" }],
      fields: ["email", "token"],
      use_index: "custom-index",
      limit: 25,
      skip: 5,
    };

    const first = buildRedactedMangoWarningDetails(queryA, warning);
    const second = buildRedactedMangoWarningDetails(queryB, warning);
    const changedType = buildRedactedMangoWarningDetails(
      queryChangedType,
      warning
    );

    expect(Object.keys(first.details).sort()).toEqual([
      "fields",
      "limit",
      "selector",
      "skip",
      "sort",
      "use_index",
      "warning",
    ]);
    expect(first.details.warning).toBe(warning);
    expect(first.details.selector).toEqual({
      email: { $eq: "<string>" },
      token: { $regex: "<string>" },
    });
    expect(first.details.sort).toEqual([{ createdAt: "desc" }]);
    expect(first.details.fields).toEqual(["email", "token"]);
    expect(first.details.use_index).toBe("custom-index");
    expect(first.details.limit).toBe(25);
    expect(first.details.skip).toBe(5);
    expect(first.key).toBe(safeJsonStringify(first.details));

    expect(first.key).toBe(second.key);
    expect(first.key).not.toContain("alice@example.com");
    expect(first.key).not.toContain("bob@example.org");
    expect(first.key).not.toContain("token-a");
    expect(first.key).not.toContain("token-b");
    expect(changedType.key).not.toBe(first.key);
    expect(changedType.key).toContain("<number>");
  });

  it("handles undefined queries and circular or BigInt selectors", () => {
    const empty = buildRedactedMangoWarningDetails(undefined, "warning");
    expect(empty.details.selector).toBe("<undefined>");
    expect(empty.details.sort).toBeUndefined();

    const circular: Record<string, unknown> = {
      email: { $eq: "alice@example.com" },
    };
    circular.self = circular;
    const circularResult = buildRedactedMangoWarningDetails(
      { selector: circular } as MangoQuery,
      "warning"
    );
    expect(() => circularResult.key).not.toThrow();
    expect(circularResult.key).toContain("<circular>");
    expect(circularResult.key).not.toContain("alice@example.com");

    const bigintResult = buildRedactedMangoWarningDetails(
      { selector: { amount: { $gt: 9007199254740993n } } } as any,
      "warning"
    );
    expect(bigintResult.key).toContain("<bigint>");
    expect(bigintResult.key).not.toContain("9007199254740993");
  });
});
